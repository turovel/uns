import { setTimeout as delay } from 'node:timers/promises';

export const WEEKLY_DEPTH = 50;
export const WEEKLY_KEYWORDS = ['HVAC contractor', 'AC repair'];

const endpoint = 'https://places.googleapis.com/v1/places:searchText';
const pageSize = 20;
const pageIntervalMs = 120;

export async function requestPlacesTextPage({ key, fields, search, signal, fetchPage = fetch }) {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetchPage(endpoint, {
    method: 'POST',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': key,
      'x-goog-fieldmask': fields,
    },
    body: JSON.stringify(search),
  });
  if (!response.ok) {
    const status = response.status;
    if ([400, 401, 403, 404].includes(status)) {
      const error = new Error(`Places API вернул ${status}. Проверьте Places API (New), ключ и доступ для серверных запросов.`);
      error.retryAfterMs = 60 * 60 * 1000;
      throw error;
    }
    if (status === 429) {
      const error = new Error('Places API достиг квоты. Повторите замер позже.');
      const retryAfter = response.headers.get('retry-after');
      const wait = Number(retryAfter) * 1000 || Date.parse(retryAfter) - Date.now();
      error.retryAfterMs = Math.max(15 * 60 * 1000, wait || 0);
      throw error;
    }
    throw new Error(`Places API временно недоступен (${status}).`);
  }
  const { places = [], nextPageToken } = await response.json();
  if (!Array.isArray(places) || places.some(({ id } = {}) => typeof id !== 'string' || !id)) {
    throw new Error('Places API вернул неполную страницу Place ID.');
  }
  return { places, nextPageToken };
}

export function createWeeklyPlacesReader(key, fetchPage = fetch) {
  let nextPageAt = 0;
  return async function readPlaceIds({ lat, lng }, keyword, signal) {
    const search = {
      textQuery: keyword,
      languageCode: 'en',
      regionCode: 'US',
      rankPreference: 'RELEVANCE',
      includePureServiceAreaBusinesses: true,
      locationBias: { circle: { center: { latitude: lat, longitude: lng }, radius: 1000 } },
      pageSize,
    };
    const placeIds = [];
    let pageToken;
    for (let page = 0; page < Math.ceil(WEEKLY_DEPTH / pageSize); page++) {
      signal.throwIfAborted();
      const now = performance.now();
      const wait = Math.max(0, nextPageAt - now);
      nextPageAt = now + wait + pageIntervalMs;
      if (wait) await delay(wait, null, { signal });
      const { places, nextPageToken } = await requestPlacesTextPage({
        key, fields: 'places.id,nextPageToken', search: { ...search, pageToken }, signal, fetchPage,
      });
      for (const { id } of places) placeIds.push(id);
      pageToken = nextPageToken;
      if (placeIds.length >= WEEKLY_DEPTH || !pageToken) return placeIds.slice(0, WEEKLY_DEPTH);
    }
    return placeIds;
  };
}
