import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { parsePlaceId } from '../rank-grid/rank-grid.mjs';

const MAPS = 'https://www.google.com/maps';
const MAP_HOST = /^(?:(?:www|maps)\.)?google\.(?:com(?:\.[a-z]{2})?|co\.[a-z]{2}|[a-z]{2})$/i;
const REVIEW_CARD = 'div.jftiEf[data-review-id]';
const REVIEW_TEXT = '.MyEned .wiI7pd';
const EXPAND_TEXT = 'button[aria-expanded="false"][jsaction*=".review.expandReview"]';
const ORIGINAL_TEXT = 'button[role="switch"][aria-checked="true"][jsaction$=".review.showReviewInOriginal"]';
const OWNER_RESPONSE = '.CDe7pd .wiI7pd, [data-owner-response]';
const EXPAND_OWNER_RESPONSE = 'button[aria-expanded="false"][jsaction*=".review.expandOwnerResponse"]';
const NO_REVIEWS = /^(?:no reviews(?: yet)?|be the first to (?:write a review|review)|отзывов пока нет|пока нет отзывов|нет отзывов)[.!]?$/i;
const END_OF_REVIEWS = /^(?:you(?:'|’)ve reached the end of the (?:list|reviews)|end of (?:the )?reviews|вы просмотрели все отзывы|конец списка)[.!]?$/i;
const BLOCKED = /our systems have detected unusual traffic|подозрительный трафик|необычный трафик/i;
const LIMITED_VIEW = /^you(?:'|’)re seeing a limited view of Google Maps|^это ограниченная версия Google Карт/i;
const SORT_LABELS = {
  default: /^(?:most relevant|самые релевантные)$/i,
  newest: /^(?:newest(?: first)?|most recent|сначала новые|недавние|новейшие|по новизне)$/i,
};

export function mapsReviewUrl(value) {
  const input = value.trim();
  const featureId = input.match(/^0x[\da-f]+:(0x[\da-f]+)$/i)?.[1];
  const cid = featureId ? BigInt(featureId).toString() : input.match(/^(?:cid:\s*)?(\d+)$/i)?.[1];
  if (cid && BigInt(cid) > 0n && BigInt(cid) < 2n ** 64n) return `${MAPS}?cid=${cid}&hl=en`;

  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const mapsHost = MAP_HOST.test(url.hostname) &&
      (url.hostname.startsWith('maps.') || /^\/maps(?:\/|$)/.test(url.pathname));
    const shortLink = ['maps.app.goo.gl', 'g.page', 'share.google'].includes(url.hostname) ||
      (url.hostname === 'goo.gl' && url.pathname.startsWith('/maps/'));
    if ((!mapsHost && !shortLink) || url.username || url.password || url.port) {
      throw new Error('Вставьте прямую ссылку на карточку Google Maps или её ID.');
    }
    url.protocol = 'https:';
    if (mapsHost) url.searchParams.set('hl', 'en');
    return url.href;
  }

  const placeId = parsePlaceId(input);
  if (!placeId) throw new Error('Ожидается ссылка Google Maps, Place ID или числовой CID.');
  const params = new URLSearchParams({ api: '1', query: placeId, query_place_id: placeId, hl: 'en' });
  return `${MAPS}/search/?${params}`;
}

async function siteBlocked(page) {
  return /\/sorry(?:\/|\?)/.test(page.url()) || await page.getByText(BLOCKED).first().isVisible();
}

async function readReviewCount(main) {
  return main.evaluate((root, { card, noReviews }) => {
    const labels = [...root.querySelectorAll('[aria-label], span, button, div')]
      .filter(el => !el.closest(card) && el.getClientRects().length)
      .flatMap(el => [el.getAttribute('aria-label'), el.childElementCount ? '' : el.innerText]);
    const countPattern = /^(?:(?:reviews|ratings|отзывов|оценок):\s*([\d.,\s]+)|([\d.,\s]+)\s+(?:reviews?|ratings?|отзыв\p{L}*|оцен\p{L}*))$/iu;
    const zero = new RegExp(noReviews, 'i');
    for (const label of labels) {
      const clean = label?.trim();
      const match = clean?.match(countPattern);
      if (match) return Number((match[1] ?? match[2]).replace(/[^\d]/g, ''));
      if (clean && zero.test(clean)) return 0;
    }
    return null;
  }, { card: REVIEW_CARD, noReviews: NO_REVIEWS.source });
}

async function selectReviewSort(page, main, order) {
  const label = SORT_LABELS[order];
  const button = main.getByRole('button', { name: /^(?:most relevant|самые релевантные|newest|most recent|недавние|сначала новые|sort(?: reviews)?|сортиров(?:ка|ать(?: отзывы)?))(?:$|[ :,.])/i }).first();
  const cards = main.locator(REVIEW_CARD);
  await button.or(cards.first()).first().waitFor({ timeout: 10_000 }).catch(() => {});
  if (!await button.isVisible()) return false;
  const shown = await button.getAttribute('aria-label') || (await button.innerText()).split('\n')[0].trim();
  if (label.test(shown)) return true;
  const before = await cards.evaluateAll(elements => ({
    count: elements.length, first: elements[0]?.getAttribute('data-review-id'),
  }));
  if (!await button.click({ timeout: 4000 }).then(() => true, () => false)) return false;
  const menu = page.getByRole('menuitemradio', { name: label }).or(page.getByRole('menuitem', { name: label })).first();
  const selected = await menu.click({ timeout: 2500 }).then(() => true, () => false) ||
    await page.getByText(label, { exact: true }).first().evaluate(element => {
      (element.closest('[role="menuitemradio"], [role="menuitem"]') ?? element).click();
      return true;
    }, undefined, { timeout: 2000 }).catch(() => false);
  if (!selected) {
    await page.keyboard.press('Escape');
    return false;
  }
  if (before.count) {
    const change = await page.waitForFunction(({ selector, count, first }) => {
      const current = document.querySelectorAll(selector);
      return current.length !== count || current[0]?.getAttribute('data-review-id') !== first;
    }, { selector: REVIEW_CARD, ...before }, { timeout: 3000, polling: 160 }).catch(() => null);
    await change?.dispose();
  }
  return true;
}

async function openReviewList(page, url, screen) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  if (response?.status() === 429 || await siteBlocked(page)) throw new Error('Google ограничил доступ к карточке.');
  const overview = page.getByRole('tab', { name: /^(?:overview\b|обзор)/i }).first();
  const reviewsTab = page.getByRole('tab', { name: /^(?:reviews\b|отзывы)/i }).first();
  const reject = page.getByRole('button', { name: /^(?:reject all|отклонить все)$/i }).first();
  const listingHeading = page.getByRole('main').getByRole('heading', { level: 1 }).first();
  await listingHeading.or(overview).or(reject).first().waitFor({ timeout: 18_000 }).catch(() => {});
  if (await reject.isVisible()) await reject.click();
  await listingHeading.or(overview).first().waitFor({ timeout: 12_000 }).catch(() => {});
  if (await siteBlocked(page)) throw new Error('Google ограничил доступ к карточке.');
  if (!MAP_HOST.test(new URL(page.url()).hostname) || !(await listingHeading.isVisible() || await overview.isVisible())) {
    throw new Error('Google не открыл конкретную карточку. Проверьте ссылку или ID.');
  }
  if (await overview.isVisible() && await overview.getAttribute('aria-selected') !== 'true') await overview.click();
  const main = page.getByRole('main').filter({ has: page.getByRole('heading', { level: 1 }) }).first();
  const heading = main.getByRole('heading', { level: 1 });
  const name = (await heading.innerText({ timeout: 10_000 })).trim();
  const addressButton = main.getByRole('button', { name: /^(?:address|адрес):/i }).first();
  const address = await addressButton.isVisible() ? await addressButton.innerText() : '';
  const expected = await readReviewCount(main);
  const source = new URL(page.url());
  for (const parameter of ['entry', 'g_ep', 'authuser']) source.searchParams.delete(parameter);
  // Категория Google — кнопка под названием (та же подпись, что googleMapsTypeLabel в Places API).
  const category = (await main.locator('button[jsaction*="category"]').first().innerText({ timeout: 2_000 }).catch(() => '')).trim() || null;
  const closed = await main.getByText(/^(?:permanently closed|закрыто навсегда)$/i).first().isVisible().catch(() => false);
  const business = { name, address: address.replace(/^\s*[\uE000-\uF8FF]\s*/u, '').trim() || null, source_url: source.href,
    category, ...(closed && { permanently_closed: true }) };
  // screen решает до вкладки отзывов, нужна ли карточка: чужую категорию не листаем.
  const skipped = screen?.(business) ?? null;
  if (skipped) return { business, expected, main, sort: null, blocked: null, skipped };

  if (expected === 0) return { business, expected, main, sort: null, blocked: null };
  const opened = await reviewsTab.click({ timeout: 5_000 }).then(() => true, () => false);
  if (!opened) {
    const limited = await page.getByText(LIMITED_VIEW).first().isVisible();
    const signedOut = await page.getByRole('link', { name: /^(?:sign in|войти)$/i }).first().isVisible();
    const signedIn = await page.getByRole('button', { name: /^(?:google account|аккаунт google)/i }).first().isVisible();
    const blocked = signedOut || (limited && !signedIn) ? 'sign_in_required' : limited ? 'google_access_limited' : 'reviews_tab_unavailable';
    return { business, expected, main, sort: null, blocked };
  }
  // The place heading can be replaced by the review summary after switching tabs.
  const reviewsMain = page.getByRole('main').filter({ has: reviewsTab }).first();
  const sort = await selectReviewSort(page, reviewsMain, 'newest') ? 'newest' : 'default';
  return { business, expected: await readReviewCount(reviewsMain) ?? expected, main: reviewsMain, sort, blocked: null };
}

async function readReviewWindow(cards, known, targets = [], delay = 150) {
  const selectors = { cardSelector: REVIEW_CARD, expandText: EXPAND_TEXT, showOriginal: ORIGINAL_TEXT,
    expandReply: EXPAND_OWNER_RESPONSE, textSelector: REVIEW_TEXT, ownerSelector: OWNER_RESPONSE };
  return cards.evaluateAll(async (elements, {
    known, targets, delay, cardSelector, expandText, showOriginal, expandReply, textSelector, ownerSelector,
  }) => {
    const knownIds = new Set(known);
    const root = elements[0]?.closest('[role="main"], main') ?? document;
    const ids = elements.map(card => card.getAttribute('data-review-id')).filter(Boolean);
    const pending = new Set(targets.length ? targets : ids.filter(id => !knownIds.has(id)));
    const candidates = () => [...root.querySelectorAll(cardSelector)].filter(card => pending.has(card.getAttribute('data-review-id')));
    const controlsOf = (card, selector) => [...card.querySelectorAll(selector)]
      .filter(element => element.checkVisibility({ checkVisibilityCSS: true }));
    const pause = async () => { await new Promise(resolve => setTimeout(resolve, delay)); };
    const clickControls = async selector => {
      const buttons = candidates().flatMap(card => controlsOf(card, selector));
      for (const button of buttons) if (button.isConnected) button.click();
      if (buttons.length) await pause();
    };
    if (targets.length) {
      await clickControls(expandText + ', ' + expandReply);
      await clickControls(showOriginal);
      await clickControls(expandText);
      await clickControls(expandReply);
      if (pending.size) await pause();
    }

    return {
      ids,
      records: candidates().flatMap(card => {
        const id = card.getAttribute('data-review-id');
        if (!id || !card.isConnected) return [];
        const owner = card.querySelector(ownerSelector);
        return [{
          review_id: id,
          rating: Number(card.querySelector('.kvMYJc')?.getAttribute('aria-label')?.match(/[1-5]/)?.[0]) || null,
          review_age: card.querySelector('.rsqaWe')?.innerText.trim() || null,
          published_at: card.querySelector('time[datetime]')?.getAttribute('datetime') || null,
          review_text: card.querySelector(textSelector)?.innerText.trim() || null,
          review_text_incomplete: controlsOf(card, expandText + ', ' + showOriginal).length > 0,
          owner_response_text: owner?.innerText.trim() || null,
          owner_response_incomplete: controlsOf(card, expandReply).length > 0,
          owner_response_translated: Boolean(owner && /translated by google|переведено google/i.test(owner.parentElement?.innerText ?? '')),
        }];
      }),
    };
  }, { known, targets, delay, ...selectors });
}

const REVIEW_RPC = 'qv9Egd';
const reviewText = parts => Array.isArray(parts?.[0]) && typeof parts[0][0] === 'string' ? parts[0][0].trim() || null : null;
const microsToIso = value => Number.isFinite(value) && value > 0 ? new Date(value / 1000).toISOString() : null;

function reviewFromRpc(item) {
  const [id, author, content, response] = Array.isArray(item) ? item : [];
  const rating = content?.[0]?.[0];
  if (typeof id !== 'string' || !Number.isInteger(rating) || rating < 1 || rating > 5) return null;
  // [15][0] — текст на языке автора, [15][1] — перевод Google; берём оригинал, как и при чтении со страницы.
  const responseText = reviewText(response?.[14]);
  return {
    place: typeof author?.[0] === 'string' && /^0x[\da-f]+:(0x[\da-f]+)$/i.test(author[0]) ? 'cid:' + BigInt(author[0].split(':')[1]).toString() : null,
    record: {
      review_id: id, rating, review_age: typeof author?.[6] === 'string' ? author[6] : null, published_at: microsToIso(author?.[2]),
      review_text: reviewText(content?.[15]), review_text_incomplete: false,
      owner_response_text: responseText, owner_response_incomplete: false, owner_response_translated: false,
    },
  };
}

// Google Maps подгружает отзывы пачками по 10 через batchexecute (rpcids=qv9Egd); в пачке уже полный текст и ответ владельца.
export function parseReviewBatch(body) {
  const items = [];
  let batches = 0;
  let end = false;
  for (const line of String(body).split('\n')) {
    if (!line.startsWith('[[')) continue;
    let envelope;
    try { envelope = JSON.parse(line); } catch { continue; }
    for (const entry of Array.isArray(envelope) ? envelope : []) {
      if (entry?.[0] !== 'wrb.fr' || entry[1] !== REVIEW_RPC || typeof entry[2] !== 'string') continue;
      const data = JSON.parse(entry[2]);
      if (!Array.isArray(data)) continue;
      batches++;
      if (!data[1]) end = true;
      for (const review of Array.isArray(data[2]) ? data[2] : []) {
        const parsed = reviewFromRpc(review?.[0]);
        if (parsed) items.push(parsed);
      }
    }
  }
  return { items, batches, end };
}

function watchReviewResponses(page) {
  const items = new Map();
  const pending = new Set();
  const state = { items, end: false, errors: 0, batches: 0 };
  const listener = response => {
    const url = response.url();
    if (!url.includes('/batchexecute') || !url.includes('rpcids=' + REVIEW_RPC)) return;
    const job = response.text().then(body => {
      const batch = parseReviewBatch(body);
      state.batches += batch.batches;
      if (batch.end) state.end = true;
      for (const item of batch.items) items.set(item.record.review_id, item);
    }).catch(() => { state.errors++; }).finally(() => pending.delete(job));
    pending.add(job);
  };
  page.on('response', listener);
  return Object.assign(state, {
    settle: () => Promise.all([...pending]),
    stop: () => page.off('response', listener),
  });
}

function stopReason(signal) {
  return signal?.reason?.name === 'TimeoutError' ? 'review_time_limit' : 'run_paused';
}

async function readReviewOrder(page, main, { signal, expected, capture }) {
  const cards = main.locator(REVIEW_CARD);
  const more = main.getByRole('button', { name: /^(?:show more reviews|more reviews|показать другие отзывы|ещё отзывы)/i }).first();
  const signIn = page.getByRole('button', { name: /^(?:sign in|войти)$/i }).first();
  const end = main.getByText(END_OF_REVIEWS).first();
  await cards.first().waitFor({ state: 'attached', timeout: 8_000 }).catch(() => {});
  // У части карточек над списком длинный блок тем отзывов, и Google не грузит первые отзывы, пока панель не прокручена.
  for (let attempt = 0; attempt < 4 && !signal?.aborted && !await cards.count(); attempt++) {
    await main.evaluate(root => {
      for (const panel of root.querySelectorAll('*')) {
        if (/^(?:auto|scroll)$/.test(getComputedStyle(panel).overflowY) && panel.scrollHeight > panel.clientHeight) panel.scrollTo(0, panel.scrollHeight);
      }
    }).catch(() => {});
    await cards.first().waitFor({ state: 'attached', timeout: 3_000 }).catch(() => {});
  }
  let stalled = 0;
  let listEnded = false;
  let previousIds = null;
  while (!signal?.aborted) {
    if (await siteBlocked(page)) return 'google_access_limited';
    const window = await capture(cards);
    if (signal?.aborted) return stopReason(signal);
    if (expected !== null && window.total >= expected && window.ids.length) break;
    if (window.end && window.ids.length) {
      listEnded = true;
      break;
    }
    if (await signIn.isVisible()) return 'sign_in_required';
    if (await end.isVisible()) break;
    if (!window.ids.length) return 'review_list_stopped_early';
    const lastId = window.ids.at(-1);
    const signature = window.ids.length + ':' + lastId;
    stalled = signature === previousIds ? stalled + 1 : 0;
    previousIds = signature;
    if (stalled >= 6) break;
    if (await more.isVisible()) {
      await more.click({ timeout: 4000 });
    } else {
      await cards.first().evaluate(async (card, retry) => {
        let panel = card.parentElement;
        while (panel && !/^(?:auto|scroll)$/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement;
        if (!panel) {
          card.scrollIntoView({ block: 'end' });
          return;
        }
        if (retry) {
          panel.scrollTo(0, Math.max(0, panel.scrollTop - 700));
          await new Promise(resolve => setTimeout(resolve, 130));
        }
        panel.scrollTo(0, panel.scrollHeight);
      }, stalled === 4, { timeout: 4000 });
    }
    const change = await page.waitForFunction(({ selector, count, lastId }) => {
      const current = document.querySelectorAll(selector);
      return current.length !== count || current[current.length - 1]?.getAttribute('data-review-id') !== lastId;
    }, { selector: REVIEW_CARD, count: window.ids.length, lastId }, { timeout: stalled ? 6500 : 4500, polling: 160 }).catch(() => null);
    await change?.dispose();
  }
  if (signal?.aborted) return stopReason(signal);
  const last = await capture(cards);
  if (expected === null) return await end.isVisible() ? null : 'total_not_verified';
  // Google сам сообщил, что страниц больше нет: недостающие до счётчика отзывы он не показывает (скрыты или удалены).
  return last.total >= expected ? null : listEnded ? 'google_list_ended' : 'review_list_stopped_early';
}

function listingIdentity(value) {
  if (!value) return null;
  const url = new URL(mapsReviewUrl(value));
  const cid = url.searchParams.get('cid') ?? url.pathname.match(/!1s0x[\da-f]+:(0x[\da-f]+)/i)?.[1];
  if (cid && /^(?:\d+|0x[\da-f]+)$/i.test(cid)) return 'cid:' + BigInt(cid).toString();
  const id = url.searchParams.get('query_place_id') ?? url.searchParams.get('place_id');
  if (id) return 'place_id:' + id;
  for (const key of ['hl', 'entry', 'g_ep', 'g_mp', 'authuser']) url.searchParams.delete(key);
  return url.href;
}

export function reconcileReviewRecord(current, earlier) {
  if (!earlier || current.review_id !== earlier.review_id) return current;
  const result = { ...current };
  for (const [field, flag] of [['review_text', 'review_text_incomplete'], ['owner_response_text', 'owner_response_incomplete']]) {
    if (!current[flag] || earlier[flag] === true || !current[field] || !earlier[field]) continue;
    const ellipsis = /(?:…|\.{3})\s*$/u;
    const prefix = current[field].replace(ellipsis, '').trimEnd();
    const exact = current[field] === earlier[field];
    const extendsTruncated = ellipsis.test(current[field]) && earlier[field].length > current[field].length &&
      prefix.length >= 20 && earlier[field].startsWith(prefix);
    if ((exact || extendsTruncated) && (earlier[flag] === false || !ellipsis.test(earlier[field]))) {
      result[field] = earlier[field];
      result[flag] = false;
    }
  }
  return result;
}

export async function collectMapReviews(page, url, report = () => {}, {
  signal, expectedCount, previous, onCheckpoint, screen,
} = {}) {
  const network = watchReviewResponses(page);
  try {
    return await collectOpenedReviews(page, url, report, { signal, expectedCount, previous, onCheckpoint, network, screen });
  } finally {
    network.stop();
  }
}

async function collectOpenedReviews(page, url, report, { signal, expectedCount, previous, onCheckpoint, network, screen }) {
  const { business, expected: browserCount, main, sort, blocked, skipped } = await openReviewList(page, url, screen);
  // Отсеянная карточка — законченный результат без отзывов: при --resume её не открываем снова.
  if (skipped) return { business, collected_on: new Date().toLocaleDateString('sv-SE'), skipped, complete: true, incomplete_reason: null,
    google_review_count: browserCount, browser_review_count: browserCount, browsed_review_count: 0, review_count: 0,
    review_count_verified: false, text_review_count: 0, reviews: [] };
  const counters = [browserCount, expectedCount].filter(Number.isInteger);
  const expected = counters.length ? Math.max(...counters) : null;
  const previousIdentity = listingIdentity(previous?.business?.source_url);
  const sameListing = previousIdentity && [business.source_url, url].some(value => listingIdentity(value) === previousIdentity);
  const saved = new Map((sameListing ? previous.reviews ?? [] : []).map(review => [review.review_id, review]));
  const scanned = new Map();
  let orders = 0;
  let lastCount = 0;
  let lastCheckpointAt = Date.now();

  const snapshot = reason => {
    const archived = [...saved].filter(([id]) => !scanned.has(id)).map(([, review]) => review);
    const reviews = [...scanned.values(), ...archived];
    return {
      business, collected_on: new Date().toLocaleDateString('sv-SE'), sort: orders > 1 || archived.length ? 'mixed' : sort,
      complete: reason === null, incomplete_reason: reason, google_review_count: expected, browser_review_count: browserCount,
      browsed_review_count: scanned.size, review_count: reviews.length,
      review_count_verified: expected !== null && scanned.size === expected,
      text_review_count: reviews.filter(review => review.review_text !== null).length, reviews,
    };
  };

  const saveWindow = window => {
    const newById = new Map(window.records.map(record => [record.review_id, record]));
    for (const id of window.ids) {
      const previousReview = scanned.get(id) ?? saved.get(id);
      const incoming = newById.get(id);
      const review = incoming ? reconcileReviewRecord(incoming, previousReview) : previousReview;
      if (review) scanned.set(id, review);
    }
  };
  const target = listingIdentity(business.source_url) ?? listingIdentity(url);
  const fromNetwork = () => [...network.items.values()]
    .filter(item => !item.place || !target?.startsWith('cid:') || item.place === target);
  const capture = async cards => {
    await network.settle();
    const fetched = fromNetwork();
    let window;
    if (fetched.length) {
      // Полные записи из ответов Google: страницу не разбираем и «More» не нажимаем.
      for (const { record } of fetched) scanned.set(record.review_id, record);
      // Сохранённые отзывы убираем со страницы, оставляя хвост для прокрутки: на длинных списках Google Maps иначе тормозит и падает.
      window = { ids: await cards.evaluateAll((elements, { saved, keep }) => {
        const known = new Set(saved);
        for (const card of elements.slice(0, -keep)) if (known.has(card.getAttribute('data-review-id'))) card.remove();
        return elements.filter(card => card.isConnected).map(card => card.getAttribute('data-review-id')).filter(Boolean);
      }, { saved: [...scanned.keys()], keep: 20 }) };
    } else {
      window = await readReviewWindow(cards, [...scanned.keys()]);
      saveWindow(window);
    }
    if (scanned.size > lastCount && (scanned.size - lastCount >= 50 || Date.now() - lastCheckpointAt >= 15_000)) {
      const current = snapshot('collection_in_progress');
      await onCheckpoint?.(current);
      lastCount = scanned.size;
      lastCheckpointAt = Date.now();
      const progress = scanned.size + (expected === null ? '' : ' из ' + expected);
      report(current.review_count === scanned.size ? (onCheckpoint ? 'Сохранено ' : 'Получено ') + progress + ' отзывов' :
        'Проверено в Chrome ' + progress + ' отзывов, в архиве ' + current.review_count);
    }
    return { ids: window.ids, total: scanned.size, end: network.end && fetched.length > 0 };
  };

  let reason = blocked ?? (signal?.aborted ? stopReason(signal) : null);
  if (!reason && expected !== 0) {
    orders++;
    try {
      reason = await readReviewOrder(page, main, { signal, expected, capture });
      if (reason === 'review_list_stopped_early' && scanned.size > 0 && !signal?.aborted) {
        const alternate = sort === 'newest' ? 'default' : 'newest';
        if (await selectReviewSort(page, main, alternate)) {
          orders++;
          network.end = false;
          report('Проверяю недостающие отзывы в другой сортировке Google Maps.');
          reason = await readReviewOrder(page, main, { signal, expected, capture });
        }
      }
      if (!signal?.aborted && !['sign_in_required', 'google_access_limited'].includes(reason)) {
        const cards = main.locator(REVIEW_CARD);
        const liveIds = new Set(await cards.evaluateAll(elements => elements.map(card => card.getAttribute('data-review-id'))));
        const unexpanded = () => [...scanned.values()].filter(review => liveIds.has(review.review_id) &&
          (review.review_text_incomplete || review.owner_response_incomplete)).map(review => review.review_id);
        // Google Maps раскрывает не все «More» за один щелчок по пачке, поэтому повторяем мельче и медленнее, пока есть прогресс.
        let incomplete = unexpanded();
        if (incomplete.length) report('Проверяю раскрытие текстов и ответов в ' + incomplete.length + ' записях.');
        for (const [size, delay] of [[24, 150], [8, 500], [1, 400]]) {
          if (!incomplete.length || signal?.aborted) break;
          for (let start = 0; start < incomplete.length && !signal?.aborted; start += size) {
            saveWindow(await readReviewWindow(cards, [], incomplete.slice(start, start + size), delay));
            if (start % 96 < size) await onCheckpoint?.(snapshot('collection_in_progress'));
          }
          const left = unexpanded();
          if (left.length && left.length < incomplete.length) report('Не раскрылось ' + left.length + ' записей, повторяю медленнее.');
          incomplete = left;
        }
      }
    } catch (error) {
      if (!scanned.size && !signal?.aborted) throw error;
      reason = signal?.aborted ? stopReason(signal) : 'review_window_error';
      if (reason === 'review_window_error') report(error.message.split('\n')[0]);
    }
  }
  if (signal?.aborted && !reason) reason = stopReason(signal);
  if (!reason && expected !== null && scanned.size !== expected) reason = 'review_count_mismatch';
  if (!reason && [...scanned.values()].some(review => review.review_text_incomplete || review.rating === null)) reason = 'review_data_incomplete';
  if (!reason) saved.clear();
  return snapshot(reason);
}

export function launchReviewBrowser({ headless = false } = {}) {
  const profile = join(process.env.LOCALAPPDATA || homedir(), 'GoogleMapsReviewExport', 'Chrome');
  return chromium.launchPersistentContext(profile, {
    channel: 'chrome', headless, chromiumSandbox: true, args: ['--blink-settings=imagesEnabled=false'],
    locale: 'en-US', viewport: { width: 1400, height: 900 }, timeout: 15_000,
  });
}

export async function collectMapReviewsWithLogin(page, url, { report, signIn } = {}) {
  const result = await collectMapReviews(page, url, report);
  if (result.incomplete_reason !== 'sign_in_required' || !signIn) return result;
  await signIn();
  return collectMapReviews(page, url, report);
}

async function run() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    output: { type: 'string', short: 'o' }, headless: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('node hvac/export-maps-reviews.mjs [ссылка Google Maps | Place ID | CID] [-o файл.json | -] [--headless]');
    return;
  }
  if (positionals.length > 1 || (!positionals.length && !process.stdin.isTTY)) throw new Error('Укажите одну ссылку или ID.');
  const prompt = process.stdin.isTTY && createInterface({ input: process.stdin, output: process.stderr });
  try {
    const url = mapsReviewUrl(positionals[0] ?? await prompt.question('Вставьте ссылку Google Maps, Place ID или CID: '));
    const context = await launchReviewBrowser({ headless: values.headless });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      const data = await collectMapReviewsWithLogin(page, url, {
        report: console.error,
        signIn: prompt && !values.headless ? () => prompt.question('Войдите в Google в открытом Chrome и после входа нажмите Enter здесь. ') : undefined,
      });
      const json = JSON.stringify(data, null, 2) + '\n';
      if (values.output === '-') {
        process.stdout.write(json);
      } else {
        const stamp = new Date().toISOString().replaceAll(':', '-');
        const output = values.output ? resolve(values.output) : join(homedir(), 'Downloads', `google-maps-reviews-${stamp}.json`);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, json, { encoding: 'utf8', flag: 'wx' });
        console.error(`JSON: ${output}`);
      }
      console.error(`Записей: ${data.review_count}. С текстом: ${data.text_review_count}.`);
      if (!data.complete) {
        console.error(`Выгрузка неполная (${data.incomplete_reason}).`);
        process.exitCode = 2;
      }
    } finally {
      await context.close();
    }
  } finally {
    if (prompt) prompt.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
