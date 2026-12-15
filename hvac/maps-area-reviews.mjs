import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { collectMapReviewsWithLogin, launchReviewBrowser, mapsReviewUrl } from './export-maps-reviews.mjs';
import { requestPlacesTextPage, WEEKLY_KEYWORDS } from '../rank-grid/weekly-places.mjs';

// Новые прогоны (sku 'ids_only'): поиск просит только Place ID — SKU Text Search IDs Only, бесплатно и без лимита.
// Адрес, город, координаты и общие типы каждой новой карточки берутся один раз через Place Details Essentials
// ($5/1000, 10 000 в месяц бесплатно). Название, категорию Google и «закрыто навсегда» Chrome читает на самой карточке
// и отсеивает чужие категории до сбора отзывов. Сохранённые прогоны пересчитываются в своём SKU: 'pro' — поля ниже
// (run5, 2026-12-10), без places_sku — Enterprise (ещё userRatingCount, rating, websiteUri, nationalPhoneNumber).
export const PLACES_SEARCH_SKU = 'ids_only';
const IDS_FIELDS = 'nextPageToken,places.id';
export const ESSENTIALS_FIELDS = 'id,formattedAddress,postalAddress,location,types';
const FIELDS = [
  'nextPageToken', 'places.id', 'places.displayName', 'places.formattedAddress', 'places.googleMapsUri',
  'places.googleMapsTypeLabel', 'places.primaryType', 'places.businessStatus',
].join(',');
const RESEARCH_FIELDS = [
  'location', 'types', 'primaryTypeDisplayName', 'pureServiceAreaBusiness',
].map(field => 'places.' + field).join(',');

// Магазины, поставщики и автосервисы не выезжают к клиенту; всё остальное из выдачи по нашим фразам берётся (сантехники, электрики и т. п.).
// Явный список категорий важнее этого фильтра: выездные компании бывают записаны как «supplier» (Garage door supplier, Fire alarm supplier).
// Отсеянные записываются в rejected_by_category, остальные отсеянные поиском — в dropped_places; всё это попадает в ограничения отчёта.
const STORE_CATEGORY = /\b(?:store|shop|supplier|wholesaler|dealer|manufacturer|showroom|outlet)\b/i;
export const isStoreCategory = (label, primaryType) =>
  STORE_CATEGORY.test(label ?? '') || /(?:^|_)(?:store|supplier|wholesaler|manufacturer)$|^car_repair$/.test(primaryType ?? '');
// Поиск по участку добивает выдачу чем попало (мост, сауна, риелтор), поэтому без явного списка категорий
// берутся только выездные мастера и подрядчики: HVAC, сантехники, электрики, ремонт техники, общестрой и т. п.
const SERVICE_TRADE = /hvac|air condition|heating|furnace|boiler|heat pump|duct|dryer vent|ventilation|mechanical|sheet metal|refrigerat|plumb|electrician|electrical|appliance|contractor|construction|insulation|handyman|chimney|fire protection|repair service/i;
export const isServiceTrade = (label, primaryType, types = []) =>
  [label, primaryType, ...types].some(value => SERVICE_TRADE.test(String(value ?? '').replace(/_/g, ' ')));

function categoryKey(value) {
  return value?.trim().toLowerCase().replace(/[_\s]+/g, ' ');
}

// Совпадения карточки со списком категорий района; null — карточка не подходит. Одна проверка для поиска (Pro/Enterprise)
// и для Chrome (категория с карточки при поиске по ID).
export function categoryVerdict(area, label, primaryType, types = []) {
  const categories = new Set((area?.categories ?? []).map(categoryKey));
  const matches = [...new Set([label, primaryType, ...types].map(categoryKey).filter(value => categories.has(value)))];
  if (categories.size) return matches.length ? matches : null;
  return !isStoreCategory(label, primaryType) && isServiceTrade(label, primaryType, types) ? [] : null;
}

// Грубый отсев по типам Essentials до открытия Chrome: убираются только карточки, у которых есть типы, но среди них
// нет ни «service», ни ремесла (рестораны, аптеки, университеты, бары). Карточки без типов идут в Chrome.
// Отсеянные записываются в dropped_places с причиной non_service_type и типами — это строка ограничений отчёта.
const TRADE_TYPE = /service|contractor|plumber|electrician|locksmith|painter|roofing|moving_company|repair|hvac|laundry/;
export const nonServiceTypes = types => Array.isArray(types) && types.length > 0 &&
  !types.some(type => TRADE_TYPE.test(type)) && types.some(type => !['point_of_interest', 'establishment'].includes(type));

export async function requestEssentials({ key, placeId, signal, fetchPage = fetch }) {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetchPage('https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId), {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'x-goog-api-key': key, 'x-goog-fieldmask': ESSENTIALS_FIELDS },
  });
  // 404: карточки с таким Place ID в Google больше нет — это результат, а не сбой.
  if (response.status === 404) return { id: placeId, not_found: true };
  if (!response.ok) {
    const error = new Error('Place Details Essentials вернул ' + response.status + ' для ' + placeId + '.');
    if ([400, 401, 403, 429].includes(response.status)) error.retryAfterMs = 15 * 60 * 1000;
    throw error;
  }
  return { ...await response.json(), id: placeId };
}

// Карточка из поиска по ID получает название и категорию с самой страницы Google Maps.
export function placeFromBrowser(area, place, business) {
  const label = business?.category ?? null;
  const types = place.place_types ?? [];
  return { name: business?.name ?? place.name ?? null, category: label,
    categories: [...new Set([label, ...types].filter(Boolean))], matched_categories: categoryVerdict(area, label, null, types) ?? [] };
}
// Что Chrome решил о карточке до сбора отзывов: null — собирать; иначе причина отсева.
export function browserVerdict(area, place, business) {
  if (business?.permanently_closed) return 'closed_permanently';
  return categoryVerdict(area, business?.category ?? null, null, place.place_types ?? []) ? null : 'category';
}
// Отсеянные Chrome карточки уходят из списка и попадают в те же поля, что и отсев поиска: rejected_by_category и dropped_places.
export function screenDiscovery(discovery, entries) {
  const out = entries.filter(entry => entry.reviews?.skipped);
  const kept = entries.filter(entry => !entry.reviews?.skipped);
  if (!discovery?.category_pending) return { discovery, kept, screened: out };
  const rejected = { ...discovery.rejected_by_category };
  const dropped = [...discovery.dropped_places ?? []];
  for (const { place, reviews } of out) {
    if (reviews.skipped === 'closed_permanently') {
      dropped.push({ place_id: place.place_id, name: reviews.business?.name ?? null, address: place.address ?? null, reason: 'closed_permanently' });
    } else {
      const label = reviews.business?.category ?? 'без категории';
      rejected[label] = (rejected[label] ?? 0) + 1;
    }
  }
  const checked = kept.filter(entry => entry.reviews?.business);
  const categoryMatches = discovery.area?.categories?.length ? Object.fromEntries(discovery.area.categories.map(category => [category,
    checked.filter(entry => entry.place.matched_categories?.includes(categoryKey(category))).length])) : undefined;
  return { kept, screened: out, discovery: { ...discovery,
    rejected_by_category: Object.fromEntries(Object.entries(rejected).sort((a, b) => b[1] - a[1])),
    dropped_places: dropped, ...(categoryMatches && { category_matches: categoryMatches }),
    category_unchecked: kept.length - checked.length } };
}

export const INNER_SUNSET_AREA = {
  name: 'Inner Sunset',
  city: 'San Francisco, CA',
  bounds: { south: 37.755, west: -122.4775, north: 37.7673, east: -122.4573 },
};

function searchTiles(bounds, grid) {
  if (!grid) return [{ bounds }];
  const { rows, columns } = grid;
  if (![rows, columns].every(value => Number.isInteger(value) && value > 0)) {
    throw new Error('В grid укажите положительные целые rows и columns.');
  }
  const { south, west, north, east } = bounds;
  return Array.from({ length: rows * columns }, (_, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    return { tile: `${row + 1}-${column + 1}`, bounds: {
      south: south + (north - south) * (row / rows), north: south + (north - south) * ((row + 1) / rows),
      west: west + (east - west) * (column / columns), east: west + (east - west) * ((column + 1) / columns),
    } };
  });
}

function matchesLocality(place, locality) {
  const actual = place.postalAddress?.locality?.trim();
  if (actual) return actual.toLowerCase() === locality.toLowerCase();
  return place.formattedAddress?.split(',').some(part => part.trim().toLowerCase() === locality.toLowerCase()) ?? false;
}

async function searchTile({ area, task, key, signal, fetchPage, rich }) {
  const { keyword, tile, bounds } = task;
  const { south, west, north, east } = bounds;
  const region = area.queryRegion ?? (area.name === area.locality ? area.city : `${area.name}, ${area.city}`);
  const textQuery = `${keyword} in ${region}`;
  const search = {
    textQuery, languageCode: 'en', regionCode: 'US', pageSize: 20,
    includePureServiceAreaBusinesses: Boolean(area.includeServiceAreaBusinesses),
    locationRestriction: { rectangle: { low: { latitude: south, longitude: west }, high: { latitude: north, longitude: east } } },
  };
  const records = [];
  const fields = task.ids_only ? IDS_FIELDS
    : [FIELDS, area.locality && 'places.postalAddress', rich && RESEARCH_FIELDS].filter(Boolean).join(',');
  let pageToken;
  let pages = 0;
  do {
    signal?.throwIfAborted();
    const { places, nextPageToken } = await requestPlacesTextPage({
      key, fields,
      search: { ...search, pageToken }, signal, fetchPage,
    });
    pages++;
    records.push(...places);
    pageToken = nextPageToken;
  } while (pageToken && pages < 3);
  // При поиске по ID адреса ещё нет: город проверяется после Place Details Essentials.
  const places = area.locality && !task.ids_only ? records.filter(place => matchesLocality(place, area.locality)) : records;
  const outside = records.filter(place => !places.includes(place))
    .map(place => ({ place_id: place.id, name: place.displayName?.text ?? null, address: place.formattedAddress ?? null }));
  return { places, outside, query: {
    keyword, text_query: textQuery, tile, pages, found: records.length,
    outside_locality: records.length - places.length, result_limit_reached: Boolean(pageToken) || records.length >= 60,
  } };
}

export async function discoverAreaPlaces({
  area, key, keywords = area?.keywords ?? WEEKLY_KEYWORDS, signal, fetchPage = fetch, report = () => {},
  rich = false, acceptTile = () => true, locate = () => true, refineDepth = 0,
  checkpointTile = (task, search) => search(), concurrency = area?.grid ? 4 : 1,
  sku = 'pro', checkpointDetails = (placeId, request) => request(),
}) {
  if (!['ids_only', 'pro', 'enterprise'].includes(sku)) throw new Error('Неизвестный SKU поиска: ' + sku);
  const idsOnly = sku === 'ids_only';
  if (!key?.trim()) throw new Error('Для поиска нужен GOOGLE_PLACES_API_KEY или GOOGLE_MAPS_BROWSER_KEY.');
  const { south, west, north, east } = area?.bounds ?? {};
  if (!area?.name?.trim() || !area?.city?.trim() || ![south, west, north, east].every(Number.isFinite) ||
      south < -90 || north > 90 || west < -180 || east > 180 || south >= north || west >= east) {
    throw new Error('Укажите название района, город и границы south, west, north, east.');
  }
  if (!Array.isArray(keywords) || !keywords.length || keywords.some(keyword => typeof keyword !== 'string' || !keyword.trim())) {
    throw new Error('Укажите хотя бы одну поисковую фразу.');
  }
  if (area.categories !== undefined && (!Array.isArray(area.categories) || area.categories.some(category => typeof category !== 'string' || !category.trim()))) {
    throw new Error('Категории задаются массивом непустых названий или типов Google Places.');
  }
  if (area.locality !== undefined && (typeof area.locality !== 'string' || !area.locality.trim())) {
    throw new Error('В locality укажите название города из адреса карточки.');
  }
  const categories = new Set((area.categories ?? []).map(categoryKey));
  const terms = [...new Set(keywords.map(value => value.trim()))];
  let tasks = searchTiles(area.bounds, area.grid).filter(({ bounds }) => acceptTile(bounds))
    .flatMap(tile => terms.map(keyword => ({ ...tile, tile: tile.tile ?? '1-1', keyword, depth: 0, ...(idsOnly && { ids_only: true }) })));
  const queries = [];
  const byId = new Map();
  // Поиск по ID: Place ID → фразы, по которым карточка нашлась.
  const found = new Map();
  // Карточки, которые нашлись, но не прошли фильтр категорий: считаем, чтобы фильтр не был скрытым.
  const rejected = new Map();
  // Сколько карточек дала каждая категория из списка: опечатка или несуществующее название даст 0 и попадёт в ограничения.
  const matchedBy = new Map();
  // Отсеянные раньше категории: закрытые навсегда, вне границы охвата, без координат, с другим городом в адресе.
  const dropped = new Map();
  const drop = (item, reason) => { if (!dropped.has(item.place_id)) dropped.set(item.place_id, { ...item, reason }); };
  const brief = place => ({ place_id: place.id, name: place.displayName?.text ?? null, address: place.formattedAddress ?? null });
  // Старые сохранённые участки хранят только число карточек с другим городом, без Place ID.
  let outsideUnidentified = 0;
  while (tasks.length) {
    signal?.throwIfAborted();
    const batch = tasks.splice(0, concurrency);
    const results = await Promise.allSettled(batch.map(task =>
      checkpointTile(task, () => searchTile({ area, task, key: key.trim(), signal, fetchPage, rich }))));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      const { places, query, outside } = result.value;
      if (outside) for (const item of outside) drop(item, 'outside_locality');
      else outsideUnidentified += query.outside_locality ?? 0;
      const task = batch[index];
      const children = query.result_limit_reached && task.depth < refineDepth
        ? searchTiles(task.bounds, { rows: 2, columns: 2 }).filter(({ bounds }) => acceptTile(bounds))
        : [];
      tasks = tasks.concat(children.map(({ tile, bounds }) => ({
        tile: `${task.tile}.${tile}`, bounds, keyword: task.keyword, depth: task.depth + 1, ...(idsOnly && { ids_only: true }),
      })));
      if (idsOnly) {
        for (const { id } of places) {
          const matched = found.get(id) ?? found.set(id, []).get(id);
          if (!matched.includes(query.keyword)) matched.push(query.keyword);
        }
        queries.push({ ...query, accepted: places.length, split_into: children.length });
        report(`Участок ${query.tile}, ${query.keyword}: ${places.length} Place ID (${query.pages} стр.)`);
        continue;
      }
      let accepted = 0;
      for (const place of places) {
        if (place.businessStatus === 'CLOSED_PERMANENTLY') {
          drop(brief(place), 'closed_permanently');
          continue;
        }
        const territory = locate(place);
        if (!territory) {
          drop(brief(place), place.location ? 'outside_territory' : 'no_location');
          continue;
        }
        const category = place.googleMapsTypeLabel?.text ?? place.primaryTypeDisplayName?.text ?? place.primaryType ?? null;
        const matches = [...new Set([category, place.primaryType, ...(place.types ?? [])].map(categoryKey)
          .filter(value => categories.has(value)))];
        const keep = categories.size ? matches.length > 0
          : !isStoreCategory(category, place.primaryType) && isServiceTrade(category, place.primaryType, place.types);
        if (!keep) {
          rejected.set(place.id, category ?? 'без категории');
          continue;
        }
        accepted++;
        for (const match of matches) (matchedBy.get(match) ?? matchedBy.set(match, new Set()).get(match)).add(place.id);
        let entry = byId.get(place.id);
        if (!entry) {
          entry = {
            place_id: place.id,
            name: place.displayName?.text ?? null,
            address: place.formattedAddress ?? null,
            category,
            maps_url: place.googleMapsUri ?? mapsReviewUrl(place.id),
            google_review_count: place.userRatingCount ?? null,
            matched_keywords: [],
            ...(rich && {
              categories: [...new Set([category, place.primaryType, ...(place.types ?? [])].filter(Boolean))],
              matched_categories: [],
              status: place.businessStatus ?? null,
              rating: place.rating ?? null,
              location: place.location ?? null,
              website: place.websiteUri ?? null,
              phone: place.nationalPhoneNumber ?? null,
              service_area_only: Boolean(place.pureServiceAreaBusiness),
              territory_match: typeof territory === 'string' ? territory : 'within_area',
            }),
          };
          byId.set(place.id, entry);
        }
        if (!entry.matched_keywords.includes(query.keyword)) entry.matched_keywords.push(query.keyword);
        if (rich) entry.matched_categories = [...new Set(entry.matched_categories.concat(matches))];
      }
      queries.push({ ...query, accepted, split_into: children.length });
      report(`Участок ${query.tile}, ${query.keyword}: ${accepted} карточек (${query.pages} стр.)`);
    }
  }
  if (idsOnly) {
    // Place Details Essentials — один раз на карточку; ответ хранится, повторный запуск Google не трогает.
    const ids = [...found.keys()];
    for (let start = 0; start < ids.length; start += concurrency * 5) {
      signal?.throwIfAborted();
      const batch = ids.slice(start, start + concurrency * 5);
      const details = await Promise.all(batch.map(id => checkpointDetails(id, () =>
        requestEssentials({ key: key.trim(), placeId: id, signal, fetchPage }))));
      for (const place of details) {
        const item = { place_id: place.id, name: null, address: place.formattedAddress ?? null };
        if (place.not_found) { drop(item, 'not_found'); continue; }
        if (area.locality && !matchesLocality(place, area.locality)) { drop(item, 'outside_locality'); continue; }
        const territory = locate(place);
        if (!territory) { drop(item, place.location ? 'outside_territory' : 'no_location'); continue; }
        if (nonServiceTypes(place.types)) { drop({ ...item, types: place.types }, 'non_service_type'); continue; }
        byId.set(place.id, {
          place_id: place.id, name: null, address: place.formattedAddress ?? null, category: null,
          maps_url: mapsReviewUrl(place.id), google_review_count: null, matched_keywords: found.get(place.id),
          category_pending: true, place_types: place.types ?? [],
          ...(rich && { categories: place.types ?? [], matched_categories: [], status: null, rating: null,
            location: place.location ?? null, website: null, phone: null, service_area_only: false,
            territory_match: typeof territory === 'string' ? territory : 'within_area' }),
        });
      }
      report(`Place Details Essentials: ${Math.min(start + batch.length, ids.length)} из ${ids.length}`);
    }
  }
  const places = [...byId.values()].sort((a, b) => (b.google_review_count ?? -1) - (a.google_review_count ?? -1));
  const rejectedByCategory = {};
  for (const [id, label] of rejected) if (!byId.has(id)) rejectedByCategory[label] = (rejectedByCategory[label] ?? 0) + 1;
  return { area, searched_at: new Date().toISOString(), places_sku: sku, queries, place_count: places.length, places,
    ...(idsOnly && { essentials_requests: found.size, category_pending: true }),
    ...(categories.size && { category_matches: Object.fromEntries((area.categories ?? []).map(category =>
      [category, matchedBy.get(categoryKey(category))?.size ?? 0])) }),
    rejected_by_category: Object.fromEntries(Object.entries(rejectedByCategory).sort((a, b) => b[1] - a[1])),
    dropped_places: [...dropped.values()].filter(item => !byId.has(item.place_id)),
    outside_locality_unidentified: outsideUnidentified };
}

export async function collectAreaReviews(discovery, { readReviews, signal, report = () => {}, concurrency = 1 }) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Параллельность должна быть положительным целым числом.');
  const places = new Array(discovery.places.length);
  const remaining = discovery.places.entries();
  const collect = async worker => {
    for (const [index, place] of remaining) {
      signal?.throwIfAborted();
      report(`${place.name ?? place.place_id}: ${place.google_review_count ?? 'неизвестно'} оценок по Places API`);
      let reviewExport;
      try {
        reviewExport = place.google_review_count === 0
          ? { complete: true, review_count: 0, text_review_count: 0, reviews: [] }
          : await readReviews(place, worker);
        if (!Array.isArray(reviewExport?.reviews)) throw new Error('Модуль отзывов не вернул массив записей.');
      } catch (error) {
        signal?.throwIfAborted();
        report(`${place.name ?? place.place_id}: ${error.message.split('\n')[0]}`);
        reviewExport = { complete: false, incomplete_reason: 'review_export_failed', error: error.message, reviews: [] };
      }
      places[index] = { ...place, review_export: reviewExport };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, places.length) }, (_, worker) => collect(worker)));
  return {
    ...discovery,
    complete: !discovery.queries.some(query => query.result_limit_reached) && places.every(place => place.review_export.complete),
    complete_place_count: places.filter(place => place.review_export.complete).length,
    review_count: places.reduce((count, place) => count + place.review_export.reviews.length, 0),
    text_review_count: places.reduce((count, place) => count + place.review_export.reviews.filter(review => review.review_text).length, 0),
    places,
  };
}

function saveReviewCheckpoints(directory, readReviews) {
  return async (place, worker) => {
    if (!/^[\w-]+$/.test(place.place_id)) throw new Error('Некорректный Place ID для сохранения результата.');
    const file = join(directory, `${place.place_id}.json`);
    const previous = await readFile(file, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous?.complete) return previous;
    const result = await readReviews(place, worker);
    if (!result.complete && previous?.reviews?.length > result.reviews.length) return previous;
    if (result.reviews.length || result.complete) {
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(result));
      await rename(temporary, file);
    }
    return result;
  };
}

async function run() {
  const { values } = parseArgs({ options: {
    area: { type: 'string' }, output: { type: 'string', short: 'o' }, headless: { type: 'boolean' },
    discovery: { type: 'string' }, checkpoint: { type: 'string' }, concurrency: { type: 'string' },
    'discover-only': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('node --env-file-if-exists=.env hvac/maps-area-reviews.mjs [--area район.json | --discovery выборка.json] [--discover-only] [--headless] [--concurrency N] [--checkpoint папка] [-o результат.json | -]');
    return;
  }
  if (values.area && values.discovery) throw new Error('Выберите конфигурацию района или готовую выборку.');
  const concurrency = Number(values.concurrency ?? '1');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Параллельность должна быть положительным целым числом.');
  const discovery = values.discovery ? JSON.parse(await readFile(values.discovery, 'utf8')) : await discoverAreaPlaces({
    area: values.area ? JSON.parse(await readFile(values.area, 'utf8')) : INNER_SUNSET_AREA,
    key: process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_BROWSER_KEY,
    report: console.error,
  });
  let result = discovery;
  if (!values['discover-only']) {
    const prompt = process.stdin.isTTY && !values.headless && createInterface({ input: process.stdin, output: process.stderr });
    let browser;
    try {
      const pages = [];
      if (discovery.places.some(place => place.google_review_count !== 0)) {
        browser = await launchReviewBrowser({ headless: values.headless });
        pages.push(browser.pages()[0] ?? await browser.newPage());
        while (pages.length < Math.min(concurrency, discovery.places.length)) pages.push(await browser.newPage());
      }
      let accessBlocked;
      let login;
      const signIn = prompt ? () => {
        login ??= prompt.question('Войдите в Google в открытом Chrome и нажмите Enter здесь. ');
        return login;
      } : undefined;
      const readReviews = async (place, worker) => {
        if (accessBlocked) return { complete: false, incomplete_reason: accessBlocked, reviews: [] };
        const exported = await collectMapReviewsWithLogin(pages[worker], mapsReviewUrl(place.maps_url), {
          report: console.error,
          signIn,
        });
        if (['sign_in_required', 'google_access_limited'].includes(exported.incomplete_reason)) accessBlocked = exported.incomplete_reason;
        console.error(`${place.name ?? place.place_id}: выгружено ${exported.review_count}, с текстом ${exported.text_review_count}.`);
        return exported;
      };
      if (values.checkpoint) await mkdir(values.checkpoint, { recursive: true });
      result = await collectAreaReviews(discovery, {
        report: console.error, concurrency,
        readReviews: values.checkpoint ? saveReviewCheckpoints(values.checkpoint, readReviews) : readReviews,
      });
    } finally {
      if (browser) await browser.close();
      if (prompt) prompt.close();
    }
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  if (values.output === '-') {
    process.stdout.write(json);
  } else {
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const output = values.output ? resolve(values.output) : join(homedir(), 'Downloads', `google-maps-area-${stamp}.json`);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, json, { encoding: 'utf8', flag: 'wx' });
    console.error(`JSON: ${output}`);
  }
  if (result.complete === false) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
