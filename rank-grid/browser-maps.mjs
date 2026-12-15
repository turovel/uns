import { chromium } from 'playwright-core';
import { freemem } from 'node:os';
import { BROWSER_DEPTH, MAP_SCAN_ZOOM, mapViewUrl, parsePlaceId, pointResult } from './rank-grid.mjs';

const MAPS_ORIGIN = 'https://www.google.com';
const VIEWPORT = { width: 1440, height: 900 };
const CARD_LINK = 'a[href*="/maps/place/"]';
const LAST_RESULT = /reached the end of the list|end of the results|конец списка|до конца списка|больше результатов нет|вы просмотрели все результаты/i;
const NO_RESULTS = /Google Maps can['’]t find|no results found|no results for|Карты не могут найти|ничего не найдено|нет результатов по запросу/i;
const CHECK_TEXT = /our systems have detected unusual traffic|(?:подозрительный|необычный) трафик/i;
const AD_LABEL = /^(?:sponsored|ad|advertisement|реклама)(?:[·:].*)?$/i;
export const BROWSER_CONCURRENCY = 10;
const MiB = 1024 * 1024;

export function browserParallelism(limit = BROWSER_CONCURRENCY, available = freemem()) {
  return Math.min(limit, Math.max(2, Math.floor((available / MiB - 500) / 400)));
}

export const tryDirectSearch = (message) => typeof message === 'string' &&
  /сместил центр|изменил масштаб|не подтвердил область выдачи|не показал список результатов/i.test(message);

class ScanFailure extends Error {
  constructor(message, stop = false) {
    super(message);
    this.stop = stop;
  }
}

function locationDelivery({ lat, lng, origin }) {
  if (window !== window.top || location.origin !== origin) return;
  const geolocation = navigator.geolocation;
  if (!geolocation) return;
  let delivered = false;
  Object.defineProperty(window, '__localRankLocationDelivered', { get: () => delivered });
  // Observe successful native callbacks without changing the coordinates or the site's search.
  for (const method of ['getCurrentPosition', 'watchPosition']) {
    const original = geolocation[method].bind(geolocation);
    geolocation[method] = (success, ...args) => original((position) => {
      const { latitude, longitude } = position.coords;
      success(position);
      delivered ||= Math.abs(latitude - lat) < 0.00001 && Math.abs(longitude - lng) < 0.00001;
    }, ...args);
  }
}

function locationReceived() {
  return window.__localRankLocationDelivered === true;
}

function viewportAt(url, acceptParameters = false) {
  const parsed = new URL(url);
  if (acceptParameters && parsed.searchParams.get('map_action') === 'map' && parsed.searchParams.has('center')) {
    const [lat, lng] = parsed.searchParams.get('center').split(',').map(Number);
    return { lat, lng, scale: Number(parsed.searchParams.get('zoom')), unit: 'z' };
  }
  const match = parsed.pathname.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)([zm])(?:[\/,]|$)/);
  return match && { lat: Number(match[1]), lng: Number(match[2]), scale: Number(match[3]), unit: match[4] };
}

function verifiedViewport(url, point, initial) {
  const view = viewportAt(url, !initial);
  if (!view || !Number.isFinite(view.lat) || !Number.isFinite(view.lng)) {
    throw new ScanFailure('Google Maps не подтвердил центр поиска.');
  }
  const lngDelta = ((view.lng - point.lng + 540) % 360) - 180;
  const latScale = Math.cos(point.lat * Math.PI / 180);
  const meters = Math.hypot(view.lat - point.lat, lngDelta * latScale) * 111_195;
  const rightScale = view.unit === 'z'
    ? Math.abs(view.scale - MAP_SCAN_ZOOM) < 0.1
    : !initial || (initial.unit === 'm' && Math.abs(view.scale - initial.scale) / initial.scale < 0.05);
  if (meters > 100) throw new ScanFailure(`Google Maps сместил центр поиска на ${Math.round(meters)} м.`);
  if (!rightScale) throw new ScanFailure('Google Maps изменил масштаб области поиска.');
  return view;
}

async function checkViewport(page, point, initial) {
  try {
    return verifiedViewport(page.url(), point, initial);
  } catch {
    // The results panel can briefly move the URL's camera during its layout transition.
    await page.waitForURL((url) => {
      try { return Boolean(verifiedViewport(url.href, point, initial)); }
      catch { return false; }
    }, { timeout: 5000, waitUntil: 'commit' }).catch(() => {});
    return verifiedViewport(page.url(), point, initial);
  }
}

function protectionScreen(page) {
  return page.locator('#captcha-form, form[action*="/sorry/"]').or(page.getByText(CHECK_TEXT)).first();
}

async function checkProtection(page) {
  if (/\/sorry(?:\/|$)/.test(new URL(page.url()).pathname) || await protectionScreen(page).isVisible()) {
    throw new ScanFailure('Google Maps показал экран проверки. Браузерный замер остановлен.', true);
  }
}

async function openMap(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    .catch(() => { throw new ScanFailure('Chrome не смог открыть Google Maps в этой точке.'); });
  if (response?.status() === 429) throw new ScanFailure('Google Maps ограничил частоту обращений. Замер остановлен.', true);
  const search = page.locator('input[role="combobox"], input#searchboxinput').first();
  const reject = page.getByRole('button', { name: /^(Reject all|Отклонить все)$/i }).first();
  await search.or(reject).or(protectionScreen(page)).first().waitFor({ timeout: 12_000 }).catch(() => {});
  await checkProtection(page);
  if (await reject.isVisible()) await reject.click();
  await search.waitFor().catch(() => {
    throw new ScanFailure('В Chrome не загрузилась строка поиска Google Maps.');
  });
  if (new URL(page.url()).origin !== MAPS_ORIGIN) {
    throw new ScanFailure('Google Maps открылся на другом домене. Геолокация привязана к www.google.com.', true);
  }
  return search;
}

async function requestLocation(page) {
  if (!(await page.evaluate(locationReceived))) {
    const locate = page.getByRole('button', { name: /^(?:(?:show|go to|center on) )?(?:(?:my|your|current) location|мо[её] местоположение)$/i })
      .or(page.locator('button[data-tooltip*="Your location" i], button[title*="Your location" i]')).first();
    // Some views load the map controls and request location only after the search begins.
    const clicked = await locate.click({ timeout: 3500 }).then(() => true, () => false);
    if (clicked) await page.waitForFunction(locationReceived, null, { timeout: 3500 }).catch(() => {});
  }
}

async function readPanel(feed) {
  return feed.evaluate((list, { link, ad, end }) => {
    const markers = new Set();
    const rows = [];
    for (const anchor of list.querySelectorAll(link)) {
      const card = anchor.closest('.Nv2PK, [role="article"]') ?? anchor.parentElement;
      if (markers.has(card) || !anchor.getClientRects().length) continue;
      markers.add(card);
      const adLabel = new RegExp(ad, 'i');
      const sponsored = card.querySelector('a[href*="/aclk?"], a[href*="/pagead/aclk?"]') ||
        [...card.querySelectorAll('[aria-label], span, div')].some((element) =>
          adLabel.test(element.getAttribute('aria-label') ?? '') ||
          (!element.childElementCount && adLabel.test(element.textContent.trim())));
      if (!sponsored) rows.push(anchor.href);
    }
    return { rows, ended: new RegExp(end, 'i').test(list.innerText) };
  }, { link: CARD_LINK, ad: AD_LABEL.source, end: LAST_RESULT.source });
}

function cardPlaceId(href) {
  const parsed = parsePlaceId(href);
  if (parsed) return parsed;
  try {
    const url = new URL(href);
    const data = decodeURIComponent(url.pathname) + (url.searchParams.get('data') ?? '');
    const feature = data.match(/!1s0x([\da-f]{1,16}):0x([\da-f]{1,16})(?=!|$)/i);
    if (!feature) return '';
    const id = Buffer.from('0a12090000000000000000110000000000000000', 'hex');
    id.writeBigUInt64LE(BigInt(`0x${feature[1]}`), 3);
    id.writeBigUInt64LE(BigInt(`0x${feature[2]}`), 12);
    return id.toString('base64url');
  } catch {
    return '';
  }
}

async function orderedPlaceIds(page, feed, depth) {
  while (true) {
    const { rows, ended } = await readPanel(feed);
    if (rows.length >= depth || ended) return rows.slice(0, depth).map((href) => cardPlaceId(href) || null);
    const previousCount = await feed.evaluate((list, link) => {
      const count = list.querySelectorAll(link).length;
      list.scrollTop = list.scrollHeight;
      return count;
    }, CARD_LINK);
    const waitForMore = (timeout) => page.waitForFunction(({ link, count, end }) => {
      const list = document.querySelector('[role="feed"]');
      return list && (list.querySelectorAll(link).length > count || new RegExp(end, 'i').test(list.innerText));
    }, { link: CARD_LINK, count: previousCount, end: LAST_RESULT.source }, { timeout }).then(() => true, () => false);
    if (!(await waitForMore(3_500))) {
      await checkProtection(page);
      await feed.evaluate((list) => { list.scrollTop -= list.clientHeight / 2; });
      await feed.hover({ timeout: 2_500 });
      await page.mouse.wheel(0, 1500);
      if (!(await waitForMore(4_000))) {
        await checkProtection(page);
        throw new ScanFailure(`Google Maps не догрузил список до топ-${depth}.`);
      }
    }
  }
}

async function rankAtPoint(page, point, { keyword, direct, depth }) {
  let initial = { unit: 'z', scale: MAP_SCAN_ZOOM };
  if (direct) {
    const url = new URL(`/maps/search/${encodeURIComponent(keyword)}/@${point.lat},${point.lng},${MAP_SCAN_ZOOM}z`, MAPS_ORIGIN);
    url.searchParams.set('hl', 'en');
    await openMap(page, url.href);
  } else {
    const search = await openMap(page, mapViewUrl(point, 'en'));
    await requestLocation(page);
    if (viewportAt(page.url(), true)) initial = await checkViewport(page, point);
    await search.fill(keyword);
    await page.getByRole('button', { name: /^(Search|Поиск)$/i }).first().click();
  }

  const feed = page.getByRole('feed').first();
  const empty = page.getByText(NO_RESULTS).first();
  const results = feed.locator(CARD_LINK).first();
  await results.or(empty).or(protectionScreen(page)).first().waitFor({ timeout: 12_000 }).catch(() => {});
  await checkProtection(page);
  if (new URL(page.url()).pathname.startsWith('/maps/place/')) {
    throw new ScanFailure('Google Maps открыл одну карточку. Для сравнения позиций укажите поисковую фразу по услуге.');
  }
  const hasResults = await results.isVisible();
  if (!hasResults && !(await empty.isVisible())) {
    throw new ScanFailure('Google Maps не показал список результатов для этой точки.');
  }
  await page.waitForURL((url) => url.pathname.startsWith('/maps/search/') && Boolean(viewportAt(url.href)),
    { timeout: 4_000 }).catch(() => {
    throw new ScanFailure('Google Maps не подтвердил область выдачи после поиска.');
  });
  if (direct) await requestLocation(page);
  await page.waitForFunction(locationReceived, null, { timeout: 8_000 }).catch(() => {
    throw new ScanFailure('Google Maps не подтвердил получение заданной геолокации.');
  });
  await checkViewport(page, point, initial);
  return hasResults ? orderedPlaceIds(page, feed, depth) : [];
}

export function createBrowserScanner(concurrency = BROWSER_CONCURRENCY) {
  let instance;
  let launching;
  let active = 0;
  let idleTimer;
  let slotLimit = concurrency;
  const waiting = [];

  async function acquire(signal) {
    signal.throwIfAborted();
    if (!active) slotLimit = browserParallelism(concurrency);
    if (active < slotLimit) {
      active++;
      return;
    }
    await new Promise((resolve, reject) => {
      const next = () => {
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        waiting.splice(waiting.indexOf(next), 1);
        reject(signal.reason);
      };
      waiting.push(next);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async function close() {
    clearTimeout(idleTimer);
    if (launching) await launching.catch(() => {});
    const closing = instance;
    instance = null;
    await closing?.close().catch(() => {});
  }

  async function scanGroup({ lat, lng, keyword, placeIds, direct = false, depth = BROWSER_DEPTH }, signal) {
    await acquire(signal);
    clearTimeout(idleTimer);
    const deadline = AbortSignal.timeout(55_000);
    const lifetime = AbortSignal.any([signal, deadline]);
    let context;
    const cancel = () => { void context?.close().catch(() => {}); };
    lifetime.addEventListener('abort', cancel, { once: true });

    try {
      lifetime.throwIfAborted();
      if (!instance?.isConnected()) {
        launching ??= chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true, timeout: 15_000 }).then((browser) => {
          instance = browser;
        }, () => {
          throw new ScanFailure('Не удалось запустить Google Chrome. Проверьте, что он установлен на компьютере.', true);
        }).finally(() => { launching = null; });
        await launching;
      }
      lifetime.throwIfAborted();
      const point = { lat, lng };
      context = await instance.newContext({
        viewport: VIEWPORT,
        locale: 'en-US',
        geolocation: { latitude: lat, longitude: lng, accuracy: 10 },
        acceptDownloads: false,
      });
      lifetime.throwIfAborted();
      await context.grantPermissions(['geolocation'], { origin: MAPS_ORIGIN });
      await context.addInitScript(locationDelivery, { ...point, origin: MAPS_ORIGIN });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      const order = await rankAtPoint(page, point, { keyword, direct, depth });
      const ranks = placeIds.map((id) => (order.indexOf(id) + 1) || (order.includes(null) ? null : 0));
      return { status: 'checked', ranks, placeIds: order };
    } catch (error) {
      if (signal.aborted) throw error;
      return {
        status: 'error',
        rank: null,
        stop: error instanceof ScanFailure && error.stop,
        message: deadline.aborted ? 'Chrome не завершил проверку точки за 55 секунд.'
          : error instanceof ScanFailure ? error.message : 'Chrome прервал проверку этой точки.',
      };
    } finally {
      lifetime.removeEventListener('abort', cancel);
      await context?.close().catch(() => {});
      const next = waiting.shift();
      if (next) next();
      else if (--active === 0) {
        idleTimer = setTimeout(() => { void close(); }, 25_000);
        idleTimer.unref();
      }
    }
  }

  async function scan({ placeId, ...point }, signal) {
    const job = { ...point, placeIds: [placeId] };
    let result = await scanGroup(job, signal);
    if (!signal.aborted && !result.stop && tryDirectSearch(result.message)) {
      result = await scanGroup({ ...job, direct: true }, signal);
    }
    if (result.status === 'error') return result;
    const [position] = result.ranks;
    if (position === null) return { status: 'error', rank: null, message: 'В части карточек Google Maps не показал Place ID.' };
    const { rank, status } = pointResult(point, position || null);
    return { rank, status, placeIds: result.placeIds };
  }

  return { scan, scanGroup, close };
}
