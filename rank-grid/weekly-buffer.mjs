import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_WEEKLY_CARDS, bestRankInList, parsePlaceId } from './rank-grid.mjs';
import { WEEKLY_DEPTH, WEEKLY_KEYWORDS } from './weekly-places.mjs';

const weekMs = 7 * 24 * 60 * 60 * 1000;
const retryMs = 5 * 60 * 1000;
const groupSize = 6;
const groupIntervalMs = 2000;
const before = (value) => Number.isFinite(value) && value > Date.now();
const response = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

export async function createWeeklyBuffer({ area, directory, readPlaceIds, intervalMs = groupIntervalMs }) {
  const { points } = area;
  const pointsById = new Map(points.map((point) => [String(point.id), point]));
  const jobs = points.flatMap((point, index) => WEEKLY_KEYWORDS.map((keyword, query) => ({ index, query, keyword, point })));
  const version = createHash('sha256').update(JSON.stringify([1, points, WEEKLY_KEYWORDS, WEEKLY_DEPTH])).digest('hex');
  const file = new URL('weekly.json', directory);
  const temporary = new URL(`weekly-${process.pid}.tmp`, directory);
  const formatRows = (run) => run && Number.isFinite(run.startedAt) && run.rows?.length === WEEKLY_KEYWORDS.length &&
    run.rows.every((row) => Array.isArray(row) && row.length === points.length && row.every((ids) =>
      ids === null || (Array.isArray(ids) && ids.length <= WEEKLY_DEPTH && ids.every((id) => typeof id === 'string' && id.length))));

  let state = { version, complete: null, pending: null };
  try {
    const stored = JSON.parse(await readFile(file, 'utf8'));
    if (stored.version === version) {
      if (formatRows(stored.complete) && Number.isFinite(stored.complete.completedAt) &&
          stored.complete.rows.every((row) => row.every(Array.isArray))) state.complete = stored.complete;
      if (formatRows(stored.pending)) state.pending = stored.pending;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Не удалось прочитать недельный буфер.');
  }

  let busy = null;
  let timer;
  let storageIssue = '';
  let storageRetryAt = 0;
  const controller = new AbortController();
  const visible = () => state.complete ?? state.pending;
  const count = (run) => run ? run.rows.map((row) => row.filter(Array.isArray).length) : WEEKLY_KEYWORDS.map(() => 0);

  function status() {
    return {
      configured: Boolean(readPlaceIds),
      refreshing: Boolean(busy),
      available: count(visible()),
      pending: state.pending ? count(state.pending) : null,
      startedAt: visible()?.startedAt ?? null,
      completedAt: state.complete?.completedAt ?? null,
      retryAt: storageRetryAt || state.pending?.retryAt || null,
      nextAt: state.complete ? state.complete.completedAt + weekMs : null,
      problem: storageIssue || state.pending?.problem || '',
    };
  }

  async function save(next) {
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, JSON.stringify(next));
    await rename(temporary, file);
    state = next;
  }

  async function collect() {
    const startedAt = state.pending?.startedAt ?? Date.now();
    let rows = state.pending?.rows ?? WEEKLY_KEYWORDS.map(() => points.map(() => null));
    const missing = jobs.filter(({ index, query }) => rows[query][index] === null);
    for (let offset = 0; offset < missing.length; offset += groupSize) {
      if (controller.signal.aborted) return;
      const started = Date.now();
      const group = missing.slice(offset, offset + groupSize);
      const results = await Promise.allSettled(group.map(({ point, keyword }) => readPlaceIds(point, keyword, controller.signal)));
      const nextRows = rows.map((row) => [...row]);
      results.forEach((result, index) => {
        if (result.status !== 'fulfilled') return;
        const job = group[index];
        nextRows[job.query][job.index] = result.value;
      });
      rows = nextRows;
      const failed = results.filter(({ status: itemStatus }) => itemStatus === 'rejected')
        .sort((a, b) => (b.reason?.retryAfterMs ?? 0) - (a.reason?.retryAfterMs ?? 0))[0];
      if (failed) {
        const problem = failed.reason?.retryAfterMs ? failed.reason.message : 'Запрос к Places API прервался. Обновление продолжится позже.';
        const retryAt = Date.now() + (failed.reason?.retryAfterMs || retryMs);
        await save({ ...state, pending: { startedAt, rows, problem, retryAt } });
        return;
      }
      if (offset + group.length === missing.length) break;
      await save({ ...state, pending: { startedAt, rows } });
      const wait = Math.max(0, intervalMs - (Date.now() - started));
      await delay(wait, null, { signal: controller.signal, ref: false });
    }
    await save({ version, complete: { startedAt, completedAt: Date.now(), rows }, pending: null });
  }

  function refresh(force = false) {
    if (!readPlaceIds || busy || controller.signal.aborted || before(storageRetryAt) || before(state.pending?.retryAt)) return false;
    if (!force && !state.pending && before(state.complete?.completedAt + weekMs)) return false;
    storageIssue = '';
    storageRetryAt = 0;
    busy = collect().catch(() => {
      if (controller.signal.aborted) return;
      storageIssue = 'Не удалось сохранить недельный буфер на диск. Повторим позже.';
      storageRetryAt = Date.now() + retryMs;
      console.warn(storageIssue);
    }).finally(() => { busy = null; });
    return true;
  }

  function start() {
    if (timer || !readPlaceIds) return;
    refresh();
    timer = setInterval(refresh, 30000);
    timer.unref();
  }

  async function close() {
    clearInterval(timer);
    controller.abort();
    await busy;
  }

  async function checkLiveBatch(request, url) {
    if (request.headers.get('origin') !== url.origin) return response({ error: 'Запустите замер из локального приложения.' }, 403);
    const keyword = url.searchParams.get('keyword');
    const ids = url.searchParams.getAll('id');
    if (!WEEKLY_KEYWORDS.includes(keyword) || !ids.length || ids.length > groupSize ||
        new Set(ids).size !== ids.length || ids.some((id) => !pointsById.has(id))) {
      return response({ error: 'Выберите поисковую фразу и точки фиксированной сетки.' }, 400);
    }
    if (!readPlaceIds) return response({ error: 'Для замера подключите серверный ключ Places API.' }, 503);

    const signal = AbortSignal.any([request.signal, controller.signal]);
    const results = await Promise.allSettled(ids.map((id) => readPlaceIds(pointsById.get(id), keyword, signal)));
    const checked = [];
    let problem = '';
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') checked.push({ id: Number(ids[index]), placeIds: result.value });
      else if (result.reason?.retryAfterMs) problem = result.reason.message;
      else if (!problem) problem = 'Запрос к Places API прервался. Замер остановлен.';
    }
    return response({ checked, problem });
  }

  function serve(request, url) {
    const route = url.pathname.slice('/api/weekly/'.length);
    if (request.method === 'POST' && route === 'live') return checkLiveBatch(request, url);
    if (request.method === 'POST' && route === 'refresh') {
      if (request.headers.get('origin') !== url.origin) return response({ error: 'Обновляйте буфер из локального приложения.' }, 403);
      refresh(true);
      return response(status());
    }
    if (request.method !== 'GET') return response({ error: 'Маршрут не найден.' }, 404);
    if (route === 'status') return response(status());
    if (route === 'area') return response({ ...area, keywords: WEEKLY_KEYWORDS, depth: WEEKLY_DEPTH, liveBatchSize: groupSize });
    if (route !== 'point' && route !== 'lookup') return response({ error: 'Маршрут не найден.' }, 404);
    const query = WEEKLY_KEYWORDS.indexOf(url.searchParams.get('keyword'));
    if (query === -1) return response({ error: 'Выберите поисковую фразу из буфера.' }, 400);
    const run = visible();
    const row = run?.rows[query];
    if (route === 'point') {
      const index = points.findIndex(({ id }) => String(id) === url.searchParams.get('id'));
      if (index === -1) return response({ error: 'Точка вне зоны буфера.' }, 404);
      return response({ placeIds: row?.[index] ?? null, startedAt: run?.startedAt ?? null });
    }
    const inputs = url.searchParams.getAll('placeId');
    const placeIds = [...new Set(inputs.map(parsePlaceId))];
    if (!placeIds.length || placeIds.length > MAX_WEEKLY_CARDS || placeIds.includes('')) {
      return response({ error: 'Укажите корректные Place ID или полные ссылки на карточки.' }, 400);
    }
    return response({
      ranks: points.map((_, index) => bestRankInList(row?.[index], placeIds)),
      startedAt: run?.startedAt ?? null,
    });
  }

  return { start, close, serve };
}
