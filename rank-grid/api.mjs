import { BROWSER_DEPTH, MAX_KEYWORD_LENGTH, MAX_LATITUDE, MAX_POINTS, MAX_WEEKLY_CARDS, SEARCH_DEPTH, parsePlaceId } from './rank-grid.mjs';

const noCache = { 'cache-control': 'no-store' };

export function readWeeklyCards(value) {
  try {
    const records = JSON.parse(value ?? '[]');
    if (!Array.isArray(records)) return [];
    const cards = new Map();
    for (const record of records.slice(0, MAX_WEEKLY_CARDS)) {
      const placeId = typeof record?.id === 'string' ? parsePlaceId(record.id) : '';
      if (placeId && typeof record.label === 'string' && record.label.trim()) {
        cards.set(placeId, { id: placeId, label: record.label.trim() });
      }
    }
    return [...cards.values()];
  } catch {
    return [];
  }
}

async function browserPoint(request, url, scan) {
  const origin = request.headers.get('origin');
  if ((origin && origin !== url.origin) || !/^application\/json(?:$|;)/i.test(request.headers.get('content-type') ?? '')) {
    return Response.json({ error: 'Запустите замер из локальной геосетки.' }, { status: 403, headers: noCache });
  }

  let input;
  try {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > 2048) {
        reader.releaseLock();
        return Response.json({ error: 'Слишком большой запрос.' }, { status: 413, headers: noCache });
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    input = JSON.parse(body + decoder.decode());
  } catch {
    return Response.json({ error: 'Некорректный запрос браузерного замера.' }, { status: 400, headers: noCache });
  }

  const { lat, lng } = input ?? {};
  const keyword = typeof input?.keyword === 'string' ? input.keyword.trim() : '';
  const placeId = typeof input?.placeId === 'string' ? parsePlaceId(input.placeId) : '';
  if (!Number.isFinite(lat) || Math.abs(lat) > MAX_LATITUDE || !Number.isFinite(lng) || Math.abs(lng) > 180 ||
      !keyword || keyword.length > MAX_KEYWORD_LENGTH || !placeId) {
    return Response.json({ error: 'Укажите координаты точки, поисковую фразу и Place ID.' }, { status: 400, headers: noCache });
  }
  return Response.json(await scan({ lat, lng, keyword, placeId }, request.signal), { headers: noCache });
}

export function createApi({ scanInBrowser, browserParallelism, weeklyArea, browserGrid } = {}) {
  return function api(request, settings = {}) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === '/api/config' && request.method === 'GET') {
      return Response.json({
        googleMapsKey: settings.GOOGLE_MAPS_BROWSER_KEY?.trim() || null,
        depth: scanInBrowser ? BROWSER_DEPTH : SEARCH_DEPTH,
        maxPoints: MAX_POINTS,
        browserScan: Boolean(scanInBrowser),
        browserParallelism: browserParallelism?.() ?? 1,
        browserGrid: Boolean(browserGrid),
        weeklyBuffer: Boolean(browserGrid),
        weeklyPlaceId: browserGrid ? parsePlaceId(settings.WEEKLY_DEFAULT_PLACE_ID ?? '') || null : null,
        weeklyComparisonCards: browserGrid ? readWeeklyCards(settings.WEEKLY_COMPARISON_CARDS) : [],
      }, { headers: noCache });
    }
    if (pathname === '/api/browser-point' && request.method === 'POST' && scanInBrowser) {
      return browserPoint(request, url, scanInBrowser);
    }
    if (pathname === '/api/weekly/area' && request.method === 'GET' && weeklyArea) return Response.json(weeklyArea, { headers: noCache });
    if (browserGrid && (pathname === '/api/browser-grid' || pathname.startsWith('/api/browser-grid/'))) return browserGrid(request, url);
    return Response.json({ error: 'Маршрут не найден.' }, { status: 404 });
  };
}
