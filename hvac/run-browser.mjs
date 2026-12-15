import { setTimeout as wait } from 'node:timers/promises';
import { collectMapReviews, launchReviewBrowser, mapsReviewUrl } from './export-maps-reviews.mjs';
import { writeJson } from './json-files.mjs';
import { browserVerdict, placeFromBrowser } from './maps-area-reviews.mjs';
import { digest, errorText, pool, saveErrors } from './run-common.mjs';

// Карточка без отзывов: на странице нет ни вкладки, ни счётчика отзывов, и Google Places тоже не знает ни одного.
// Это полный сбор с нулём, а не сбой. Если хоть один источник называет число, карточка остаётся частичной.
export const markNoReviews = (fresh, place) => {
  if (fresh.incomplete_reason !== 'reviews_tab_unavailable' || fresh.review_count || fresh.google_review_count ||
    place.google_review_count) return fresh;
  return { ...fresh, complete: true, incomplete_reason: null, google_review_count: 0, review_count_verified: true, no_reviews: true };
};
// Пауза, когда Google перестаёт отдавать отзывы подряд у нескольких карточек: 30, 60, 120 минут, потом сбор приостанавливается.
export const THROTTLE_WAITS_MINUTES = [30, 60, 120];
// Карточка с отзывами, из которой Chrome не получил ни одного: признак того, что Google притормозил выдачу.
export const throttleSignal = (fresh, place) => {
  if (fresh.incomplete_reason === 'google_access_limited') return 'hard';
  if (fresh.no_reviews) return null;
  const total = place.google_review_count ?? fresh.google_review_count ?? 0;
  if (total > 0 && !fresh.browsed_review_count && ['reviews_tab_unavailable', 'review_list_stopped_early'].includes(fresh.incomplete_reason)) return 'soft';
  return fresh.complete || fresh.browsed_review_count ? 'ok' : null;
};
const reviewIssue = {
  review_time_limit: 'Истекло время сбора. Уже полученные отзывы сохранены.',
  review_list_stopped_early: 'Google Maps перестал подгружать отзывы до достижения счётчика.',
  google_list_ended: 'Google Maps отдал список отзывов до конца, но в нём меньше записей, чем в счётчике (скрытые или удалённые отзывы).',
  review_data_incomplete: 'Количество сверено. Часть записей требует повторной проверки текста или оценки.',
  reviews_tab_unavailable: 'Google Maps не показал вкладку отзывов.',
  run_paused: 'Прогон остановлен. Уже полученные отзывы сохранены.',
};

async function collectInPage(browser, url, { log, signal, reviewMinutes, place, previous, onCheckpoint, screen }) {
  signal.throwIfAborted();
  const page = await browser.newPage();
  page.setDefaultTimeout(9_000);
  // Поиск больше не отдаёт число отзывов: берём счётчик прошлой попытки, а если его нет — потолок 60 минут (≈2400 отзывов).
  // Это только предел ожидания: сбор заканчивается, когда Google отдал список до конца.
  const known = place.google_review_count ?? previous?.google_review_count;
  const minutes = reviewMinutes ?? (Number.isInteger(known) ? Math.min(120, Math.max(12, Math.ceil(known / 40))) : 60);
  const timeout = AbortSignal.timeout(minutes * 60_000);
  const stop = AbortSignal.any([signal, timeout]);
  try {
    stop.throwIfAborted();
    return await collectMapReviews(page, url, log, {
      signal: stop, expectedCount: place.google_review_count, previous, onCheckpoint, screen,
    });
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new Error('Истекло время сбора отзывов для карточки.');
    throw error;
  } finally {
    await page.close().catch(() => {});
  }
}

export async function browserPhase(entries, options) {
  const { signal, log, issues, reviewWorkers, reviewMinutes, headless, ensureLogin,
    startBrowser = launchReviewBrowser, loadReview = collectInPage, promptVersion } = options;
  const requested = Boolean(options.resumePlaces?.length);
  // google_list_ended: Google отдал весь список до конца, повторный проход того же не даст; перепроверка — только по явному списку карточек.
  const pending = entries.filter(entry => !entry.reviews?.complete && (requested ||
    (entry.reviews?.incomplete_reason !== 'google_list_ended' &&
      (!entry.reviews?.review_count_verified ||
        ['review_data_incomplete', 'collection_in_progress'].includes(entry.reviews?.incomplete_reason)))));
  if (!pending.length || options.cachedOnly || signal.aborted) return;
  let browser;
  let gate;
  const waits = options.throttleWaits ?? THROTTLE_WAITS_MINUTES.map(minutes => minutes * 60_000);
  const pauseMs = (options.reviewPause ?? 0) * 1_000;
  const sleep = options.sleep ?? (ms => wait(ms, undefined, { signal }));
  const throttle = { streak: 0, level: 0, pauses: 0, waited: 0, cooling: null, deferred: [] };
  const cooldown = async () => {
    if (throttle.cooling) return throttle.cooling;
    if (throttle.level >= waits.length) {
      gate = 'google_throttled';
      return;
    }
    const ms = waits[throttle.level++];
    throttle.pauses++;
    throttle.waited += ms;
    log('Google не отдаёт отзывы у нескольких карточек подряд. Пауза ' + Math.round(ms / 60_000) + ' мин, потом сбор продолжится.');
    throttle.cooling = sleep(ms).catch(() => {}).finally(() => { throttle.cooling = null; });
    return throttle.cooling;
  };
  const account = async (entry, result) => {
    if (result === 'ok') Object.assign(throttle, { streak: 0, level: 0 });
    if (result !== 'soft' && result !== 'hard') return;
    if (!throttle.deferred.includes(entry)) throttle.deferred.push(entry);
    if (result === 'hard' || ++throttle.streak >= 2) {
      throttle.streak = 0;
      await cooldown();
    }
  };
  try {
    browser = await startBrowser({ headless });
    const area = options.manifest?.area;
    const collect = async entry => {
      const { place, paths } = entry;
      // Карточка из поиска по ID: категорию и название читает Chrome, чужую категорию и закрытые не листаем.
      const screen = place.category_pending ? business => browserVerdict(area, place, business) : undefined;
      const label = () => place.name ?? place.place_id;
      const saveReviews = async fresh => {
        if (place.category_pending && fresh.business) Object.assign(place, placeFromBrowser(area, place, fresh.business));
        if (!fresh.complete && entry.reviews && fresh.review_count < entry.reviews.review_count) return;
        await writeJson(paths.reviews, fresh);
        entry.reviews = fresh;
        entry.inputVersion = digest([fresh, place, promptVersion]);
        if (entry.research?.input_digest !== entry.inputVersion) {
          entry.research = null;
          entry.analysis_status = 'pending';
        }
        entry.reviews_status = fresh.complete ? 'complete' : 'partial';
      };
      try {
        const fresh = markNoReviews(await loadReview(browser, mapsReviewUrl(place.maps_url ?? place.place_id), {
          place, signal, reviewMinutes, previous: entry.reviews, onCheckpoint: saveReviews, screen,
          log: message => log(label() + ' · ' + message),
        }), place);
        await saveReviews(fresh);
        if (fresh.skipped) {
          entry.reviews_error = null;
          log(label() + ' · отсеяна до сбора отзывов: ' + (fresh.skipped === 'closed_permanently' ? 'закрыта навсегда'
            : 'категория «' + (fresh.business?.category ?? 'без категории') + '» не из списка'));
          await saveErrors(entry);
          return 'ok';
        }
        entry.reviews_error = fresh.incomplete_reason;
        if (fresh.incomplete_reason === 'sign_in_required') gate = fresh.incomplete_reason;
        const total = entry.reviews.google_review_count ?? place.google_review_count;
        const counts = entry.reviews.review_count + (total == null ? '' : ' из ' + total);
        log(label() + ' · ' + counts + ' отзывов, с текстом ' + entry.reviews.text_review_count +
          (fresh.no_reviews ? ' · отзывов у карточки нет (ни на странице, ни в Google Places)' :
            fresh.complete ? '' : ' · ' + (reviewIssue[fresh.incomplete_reason] ?? 'сбор частичный')));
        await saveErrors(entry);
        return throttleSignal(fresh, place);
      } catch (error) {
        if (signal.aborted) return;
        entry.reviews_error = errorText(error);
        entry.reviews_status = entry.reviews ? 'partial' : 'error';
        log(label() + ' · ' + entry.reviews_error);
        await saveErrors(entry);
        return entry.reviews_error.includes('Google ограничил доступ') ? 'hard' : null;
      }
    };
    const stopped = () => signal.aborted || Boolean(gate);
    const step = async entry => {
      if (throttle.cooling) await throttle.cooling;
      if (stopped()) return;
      await account(entry, await collect(entry));
      if (pauseMs && !stopped()) await sleep(pauseMs).catch(() => {});
    };
    const first = pending.shift();
    let firstResult = await collect(first);
    if (gate === 'sign_in_required' && !headless && ensureLogin && !signal.aborted) {
      if (await ensureLogin(browser, signal)) {
        gate = null;
        firstResult = await collect(first);
      }
    }
    if (!stopped()) await account(first, firstResult);
    await pool(pending, reviewWorkers, step, stopped);
    // Карточки, где Google ничего не отдал, повторяются один раз в конце: так отделяется пауза Google от закрытой карточки.
    const retry = throttle.deferred.splice(0).filter(entry => !entry.reviews?.complete);
    if (retry.length && !stopped()) {
      if (throttle.cooling) await throttle.cooling;
      log('Повторяю карточки, где Google не отдал отзывы: ' + retry.length);
      await pool(retry, 1, async entry => { await collect(entry); }, stopped);
    }
    if (throttle.pauses) issues.push('Google притормаживал выдачу отзывов: пауз ' + throttle.pauses + ', всего ' +
      Math.round(throttle.waited / 60_000) + ' мин.');
    if (gate === 'sign_in_required') issues.push('Google Maps запросил вход в отдельном профиле Chrome.');
    if (gate === 'google_throttled') issues.push('Google Maps не отдавал отзывы и после пауз ' + THROTTLE_WAITS_MINUTES.join(', ') +
      ' мин. Сбор приостановлен, продолжение — --resume.');
  } catch (error) {
    if (!signal.aborted) issues.push('Этап Chrome остановлен. ' + errorText(error));
  } finally {
    await browser?.close().catch(() => {});
  }
}
