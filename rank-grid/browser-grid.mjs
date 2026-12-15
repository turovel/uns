import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { browserParallelism, tryDirectSearch } from './browser-maps.mjs';
import { BROWSER_DEPTH, SEARCH_DEPTH } from './rank-grid.mjs';
import { WEEKLY_KEYWORDS } from './weekly-places.mjs';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const weekMs = 7 * 24 * 60 * 60 * 1000;
const maxPasses = 3;
const loadFailure = /не смог открыть|не загрузилась строка|не показал список результатов|не догрузил список|Chrome не завершил|Chrome прервал/i;

export async function createBrowserGrid({ points, placeIds, directory, scanGroup, concurrency, depth = BROWSER_DEPTH }) {
  const cacheName = depth === SEARCH_DEPTH ? 'browser-grid' : `browser-grid-${depth}`;
  const file = new URL(`${cacheName}.json`, directory);
  const temporary = new URL(`${cacheName}-${process.pid}.tmp`, directory);
  const version = createHash('sha256').update(JSON.stringify([1, points, placeIds, WEEKLY_KEYWORDS, depth])).digest('hex');
  const validRanks = (row) => Array.isArray(row) && row.length === placeIds.length && row.every((rank) =>
    rank === null || (Number.isInteger(rank) && rank >= 0 && rank <= depth));
  const resolved = (row) => Array.isArray(row) && row.every(Number.isInteger);
  const validOrder = (order) => Array.isArray(order) && order.length <= depth && order.every((id) => typeof id === 'string' && id.length);
  const validGrid = (rows, validRow) => Array.isArray(rows) && rows.length === WEEKLY_KEYWORDS.length && rows.every((row) =>
    Array.isArray(row) && row.length === points.length && row.every(validRow));
  const isComplete = (rows) => validGrid(rows, resolved);
  const validRows = (rows) => validGrid(rows, (row) => row === null || typeof row === 'string' || validRanks(row));
  const validOrders = (orders) => validGrid(orders, (order) => order === null || validOrder(order));
  const emptyGrid = () => WEEKLY_KEYWORDS.map(() => points.map(() => null));
  const jobs = points.flatMap((point, index) => WEEKLY_KEYWORDS.map((keyword, query) => ({ point, index, keyword, query })));
  let state = { version, startedAt: null, updatedAt: null, problem: '', paused: false, rows: emptyGrid(), orders: emptyGrid(), previous: null };
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.version === version && validRows(saved.rows)) {
      state = { ...state, ...saved };
      if (!validOrders(state.orders)) state.orders = emptyGrid();
      if (!isComplete(state.previous?.rows) || !validOrders(state.previous.orders)) state.previous = null;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Не удалось прочитать браузерный замер.');
  }

  let active;
  let timer;
  let writing = Promise.resolve();

  function save() {
    const next = writing.then(async () => {
      await mkdir(directory, { recursive: true });
      await writeFile(temporary, JSON.stringify(state));
      await rename(temporary, file);
    });
    writing = next.catch(() => {});
    return next;
  }

  function status(query) {
    const rows = state.rows[query];
    const snapshot = state.previous ?? state;
    const complete = isComplete(state.rows);
    const snapshotAt = state.previous?.updatedAt ?? (complete ? state.updatedAt : null);
    return {
      running: Boolean(active),
      paused: state.paused,
      complete,
      depth,
      placeIds,
      rows: snapshot.rows[query],
      orders: snapshot.orders[query],
      attempted: rows.filter((entry) => entry !== null).length,
      done: rows.filter(resolved).length,
      failed: rows.filter((entry) => typeof entry === 'string').length,
      allDone: state.rows.reduce((total, row) => total + row.filter(resolved).length, 0),
      allTotal: jobs.length,
      total: points.length,
      startedAt: state.startedAt,
      updatedAt: state.updatedAt,
      snapshotAt,
      nextAt: snapshotAt && !active && complete ? snapshotAt + weekMs : null,
      parallelism: active?.parallelism ?? browserParallelism(concurrency),
      limit: concurrency,
      problem: state.problem,
    };
  }

  function start(firstQuery = 0, firstPoints = new Set()) {
    if (active) return;
    const priority = ({ query, point }) => query === firstQuery ? 1 + Number(firstPoints.has(String(point.id))) : 0;
    const recorded = ({ query, index }) => state.rows[query][index];
    const pending = () => jobs.filter((job) => !resolved(recorded(job))).sort((a, b) =>
      priority(b) - priority(a) || Number(recorded(a) !== null) - Number(recorded(b) !== null));
    if (isComplete(state.rows)) {
      state.previous = { rows: state.rows, orders: state.orders, updatedAt: state.updatedAt };
      state.rows = emptyGrid();
      state.orders = emptyGrid();
      state.startedAt = null;
      state.updatedAt = null;
    }
    state.paused = false;
    state.problem = '';
    state.startedAt ??= Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    const run = { controller, parallelism: browserParallelism(concurrency) };
    active = run;

    async function collect() {
      await save();
      for (let pass = 0; pass < maxPasses && !signal.aborted; pass++) {
        const missing = pending();
        if (!missing.length) break;
        if (pass) run.parallelism = Math.min(run.parallelism, 3);
        const recent = [];
        let cursor = 0;

        async function worker(slot) {
          try {
            while (!signal.aborted && slot < run.parallelism && cursor < missing.length) {
              const { point, index, keyword, query } = missing[cursor++];
              const direct = tryDirectSearch(state.rows[query][index]);
              const options = { ...point, keyword, placeIds, direct, depth };
              let result = await scanGroup(options, signal);
              if (!signal.aborted && !direct && !result.stop && tryDirectSearch(result.message)) {
                result = await scanGroup({ ...options, direct: true }, signal);
              }
              if (signal.aborted) return;
              const checked = result.status === 'checked' && validRanks(result.ranks) && resolved(result.ranks) && validOrder(result.placeIds);
              const row = checked ? result.ranks : result.message || 'Браузер не подтвердил все Place ID в выдаче.';
              state.rows[query][index] = row;
              state.orders[query][index] = checked ? result.placeIds : null;
              state.updatedAt = Date.now();
              if (result.stop) {
                state.problem = row;
                controller.abort();
              }
              recent.push(checked ? '' : loadFailure.test(result.message ?? '') ? 'load' : 'unconfirmed');
              if (recent.length > 6) recent.shift();
              if (run.parallelism > 2 && recent.length === 6 && recent.filter((status) => status === 'load').length >= 4) {
                run.parallelism = Math.max(2, Math.floor(run.parallelism / 2));
                recent.length = 0;
              } else if (run.parallelism > 4 && recent.length === 6 && recent.filter(Boolean).length >= 5) {
                run.parallelism = Math.max(4, Math.floor(run.parallelism * 0.7));
                recent.length = 0;
              }
              await save();
            }
          } catch {
            if (signal.aborted) return;
            state.problem = 'Браузерный замер прервался. Готовые точки доступны.';
            controller.abort();
          }
        }

        await Promise.all(Array.from({ length: Math.min(run.parallelism, missing.length) }, (_, slot) => worker(slot)));
      }
      if (signal.aborted) return;
      if (isComplete(state.rows)) state.previous = null;
      else state.problem = 'Часть точек не подтверждена после повторных проверок. Замер можно продолжить.';
    }

    run.done = collect().catch(() => {
      if (signal.aborted) return;
      state.problem = 'Браузерный замер прервался. Готовые точки доступны.';
      controller.abort();
    }).then(save).catch(() => {
        state.problem = 'Не удалось сохранить браузерный замер на диск.';
    }).finally(() => { active = null; });
  }

  function stop(pause) {
    if (!active) return;
    if (pause) state.paused = true;
    active.controller.abort();
  }

  function schedule() {
    if (timer) return;
    function refreshWhenDue() {
      if (!state.startedAt || state.paused || state.problem || active) return;
      if (!isComplete(state.rows) || state.updatedAt + weekMs <= Date.now()) start();
    }
    refreshWhenDue();
    timer = setInterval(refreshWhenDue, 60_000);
    timer.unref();
  }

  async function close() {
    clearInterval(timer);
    stop(false);
    await active?.done;
  }

  function serve(request, url) {
    const query = WEEKLY_KEYWORDS.indexOf(url.searchParams.get('keyword') ?? WEEKLY_KEYWORDS[0]);
    if (query === -1) return json({ error: 'Выберите поисковую фразу из геосетки.' }, 400);
    if (request.method === 'GET' && url.pathname === '/api/browser-grid') return json(status(query));
    if (request.method === 'POST' && ['/api/browser-grid/start', '/api/browser-grid/stop'].includes(url.pathname)) {
      if (request.headers.get('origin') !== url.origin) return json({ error: 'Запустите замер из локальной геосетки.' }, 403);
      if (url.pathname.endsWith('/start')) start(query, new Set(url.searchParams.getAll('priority')));
      else stop(true);
      return json(status(query));
    }
    return json({ error: 'Маршрут не найден.' }, 404);
  }

  return { serve, schedule, close };
}
