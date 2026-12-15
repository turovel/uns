// Телефон, сайт и рейтинг из Google Places (Place Details). Хранится отдельно от карточки (companies/<id>/place-details.json),
// чтобы не сбрасывать кэш анализа: он завязан на содержимое карточки.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PLACE_DETAILS_VERSION = 1;
export const PLACE_DETAILS_FIELDS = 'nationalPhoneNumber,internationalPhoneNumber,websiteUri,rating';
// Поля телефона и сайта относятся к SKU Place Details Enterprise.
export const PLACE_DETAILS_PRICING = { sku: 'Places API Place Details Enterprise', usd_per_1000: 20, free_per_month: 1000,
  checked_on: '2026-12-08', source: 'https://developers.google.com/maps/billing-and-pricing/pricing' };

export const placeDetailsPath = (folder, placeId) => join(folder, 'companies', placeId, 'place-details.json');

export async function readPlaceDetails(folder, placeId) {
  const data = JSON.parse(await readFile(placeDetailsPath(folder, placeId), 'utf8').catch(() => 'null'));
  return data?.version === PLACE_DETAILS_VERSION ? data : null;
}

export async function requestPlaceDetails({ key, placeId, signal, fetchPage = fetch }) {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetchPage('https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId), {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'x-goog-api-key': key, 'x-goog-fieldmask': PLACE_DETAILS_FIELDS },
  });
  // 404: карточки с таким Place ID в Google больше нет (удалена или закрыта) — это тоже результат.
  if (response.status === 404) return { status: 'not_found', phone: null, website: null, rating: null };
  if (!response.ok) throw new Error('Place Details вернул ' + response.status + ' для ' + placeId + '.');
  const data = await response.json();
  return { status: 'ok',
    phone: data.internationalPhoneNumber ?? data.nationalPhoneNumber ?? null,
    website: data.websiteUri ?? null, rating: Number.isFinite(data.rating) ? data.rating : null,
  };
}

// Запрашивает только карточки без сохранённых данных; refresh — заново для всех.
export async function fetchPlaceDetails(folder, entries, { key, signal, log = console.log, refresh = false, fetchPage } = {}) {
  if (!key) throw new Error('Нет GOOGLE_MAPS_BROWSER_KEY для Place Details.');
  const stats = { requested: 0, cached: 0, failed: 0 };
  const queue = entries.filter(entry => {
    if (entry.place_details && !refresh) { stats.cached++; return false; }
    return true;
  });
  for (let start = 0; start < queue.length; start += 5) {
    await Promise.all(queue.slice(start, start + 5).map(async entry => {
      if (signal?.aborted) return;
      try {
        const result = await requestPlaceDetails({ key, placeId: entry.place.place_id, signal, fetchPage });
        stats.requested++;
        entry.place_details = { version: PLACE_DETAILS_VERSION, ...result, checked_at: new Date().toISOString(),
          requests: (entry.place_details?.requests ?? 0) + 1 };
        await writeFile(placeDetailsPath(folder, entry.place.place_id), JSON.stringify(entry.place_details, null, 2), 'utf8');
      } catch (error) {
        stats.failed++;
        log('Place Details · ' + (entry.place.name ?? entry.place.place_id) + ': ' + error.message);
      }
    }));
  }
  log('Place Details: запрошено ' + stats.requested + ', уже было ' + stats.cached + ', ошибок ' + stats.failed +
    ', карточки нет в Google: ' + entries.filter(entry => entry.place_details?.status === 'not_found').length);
  return stats;
}
