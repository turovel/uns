import { readFile } from 'node:fs/promises';
import { requestPlacesTextPage } from '../rank-grid/weekly-places.mjs';

export const HVAC_CATEGORIES = [
  'HVAC contractor', 'Air conditioning repair service', 'Air conditioning contractor',
  'Heating contractor', 'Furnace repair service', 'Air duct cleaning service',
  'Mechanical contractor', 'Ventilation contractor',
];

// Широкий список выездных услуг: несколько техников, короткие заказы, несколько выездов в день.
// Названия сверены с полным списком категорий Google Business Profile (daltonluka.com, 4131 название, 10.12.2026).
// Не вошли объектные работы (General contractor, Construction company, Mechanical contractor, кровля),
// маршруты на десятки точек (Pool cleaning service, Lawn care service), салоны (Pet groomer, Car detailing service), мастерские (Auto glass shop),
// работа по вызову без плана на день (Towing service, Emergency locksmith service — к тому же много фейковых карточек)
// и многодневные объекты (Fire damage restoration service).
// Поисковых фраз меньше, чем категорий: одна фраза находит несколько соседних категорий.
export const FIELD_SERVICE = {
  categories: [
    'HVAC contractor', 'Air conditioning repair service', 'Air conditioning contractor', 'Heating contractor',
    'Furnace repair service', 'Air duct cleaning service',
    'Plumber', 'Drainage service', 'Septic system service', 'Water damage restoration service',
    'Water softening equipment supplier', 'Water treatment supplier',
    'Electrician', 'Electrical installation service', 'Electric generator shop', 'Solar energy system service', 'Solar panel maintenance service',
    'Appliance repair service', 'Refrigerator repair service', 'Washer & dryer repair service',
    'Dryer vent cleaning service', 'Chimney sweep', 'Chimney services', 'Carpet cleaning service', 'Upholstery cleaning service',
    'Tile cleaning service', 'Window cleaning service', 'Gutter cleaning service', 'Gutter service', 'Pressure washing service',
    'House cleaning service',
    'Garage door supplier', 'Locksmith', 'Security system installation service',
    'Fire protection service', 'Fire alarm supplier', 'Elevator service', 'Lawn sprinkler system contractor',
    'Swimming pool repair service', 'Hot tub repair service', 'Handyman/Handywoman/Handyperson', 'Pest control service',
    'Junk removal service', 'Home inspector', 'Auto glass repair service',
  ],
  keywords: [
    'HVAC contractor', 'AC repair', 'heating contractor', 'furnace repair', 'air duct cleaning',
    'plumber', 'drain cleaning', 'septic service', 'water damage restoration', 'water softener service',
    'electrician', 'generator repair', 'solar panel repair', 'appliance repair',
    'dryer vent cleaning', 'chimney sweep', 'carpet cleaning', 'window cleaning', 'gutter cleaning', 'pressure washing', 'house cleaning',
    'garage door repair', 'locksmith', 'security system installation', 'fire sprinkler inspection', 'elevator repair',
    'sprinkler repair', 'pool and spa repair', 'handyman', 'pest control', 'junk removal', 'home inspection', 'auto glass repair',
  ],
};
export const FIELD_SERVICE_NAMES = new Set(['field-service', 'field service', 'выезд', 'выездные']);

const queryFor = new Map([
  ['air conditioning repair service', 'AC repair'],
  ['furnace repair service', 'furnace repair'],
  ['air conditioning contractor', 'air conditioning installation'],
  ['air duct cleaning service', 'air duct cleaning'],
]);

const categoryAliases = new Map([
  ['hvac', 'HVAC contractor'], ['ac repair', 'Air conditioning repair service'],
  ['a/c repair', 'Air conditioning repair service'], ['air conditioning repair', 'Air conditioning repair service'],
  ['furnace repair', 'Furnace repair service'], ['air duct cleaning', 'Air duct cleaning service'],
]);

export function normalizeCategory(category) {
  return categoryAliases.get(category.trim().toLowerCase()) ?? category.trim();
}

export function keywordsFor(categories) {
  return categories.map(category => queryFor.get(category.toLowerCase()) ?? category);
}

const file = name => new URL(name, import.meta.url);
const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const countySource = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/25';

function polygonsOf(feature) {
  const { type, coordinates } = feature.geometry ?? {};
  if (type === 'Polygon') return [coordinates];
  if (type === 'MultiPolygon') return coordinates;
  throw new Error('В GeoJSON территории допустимы только Polygon и MultiPolygon.');
}

function boundsOf(points) {
  const bounds = { west: 180, east: -180, south: 90, north: -90 };
  for (const [longitude, latitude] of points) {
    bounds.west = Math.min(longitude, bounds.west);
    bounds.east = Math.max(longitude, bounds.east);
    bounds.south = Math.min(latitude, bounds.south);
    bounds.north = Math.max(latitude, bounds.north);
  }
  return bounds;
}

function insideRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideBounds(longitude, latitude, bounds) {
  return longitude >= bounds.west && longitude <= bounds.east && latitude >= bounds.south && latitude <= bounds.north;
}

function overlaps(a, b) {
  return a.west <= b.east && a.east >= b.west && a.south <= b.north && a.north >= b.south;
}

export function territoryFilters(area, boundary) {
  const polygons = (boundary?.features ?? []).flatMap(feature => polygonsOf(feature).map(rings => ({
    rings, bounds: boundsOf(rings[0]), region: feature.properties?.NAME ?? 'within_boundary',
  })));
  return {
    acceptTile: bounds => !polygons.length || polygons.some(part => overlaps(bounds, part.bounds)),
    locate(place) {
      const { latitude, longitude } = place.location ?? {};
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return place.pureServiceAreaBusiness && area.includeServiceAreaBusinesses ? 'service_area_unverified' : false;
      }
      if (!insideBounds(longitude, latitude, area.bounds)) return false;
      if (!polygons.length) return 'within_area';
      const part = polygons.find(({ rings, bounds }) => insideBounds(longitude, latitude, bounds) &&
        insideRing(longitude, latitude, rings[0]) && !rings.slice(1).some(ring => insideRing(longitude, latitude, ring)));
      return part?.region ?? false;
    },
  };
}

async function findCity(city, { googleKey, signal, fetchPage }) {
  if (!googleKey) throw new Error('Для поиска города по названию нужен ключ Places API.');
  const { places } = await requestPlacesTextPage({
    key: googleKey,
    fields: 'places.id,places.displayName,places.types,places.viewport,places.postalAddress,places.formattedAddress',
    search: { textQuery: city, languageCode: 'en', regionCode: 'US', pageSize: 5 },
    signal, fetchPage,
  });
  const input = city.split(',')[0].trim().toLowerCase();
  const found = places.find(place => place.types?.includes('locality') && place.viewport?.low &&
    [place.displayName?.text, place.postalAddress?.locality].some(name => name?.toLowerCase() === input));
  if (!found) throw new Error('Google Places не вернул границы города. Укажите город и штат или задайте территорию в JSON.');
  const { low, high } = found.viewport;
  return {
    name: found.displayName.text, city: found.formattedAddress ?? city,
    locality: found.postalAddress?.locality || found.displayName.text,
    queryRegion: city, grid: { rows: 4, columns: 4 },
    bounds: { south: low.latitude, west: low.longitude, north: high.latitude, east: high.longitude },
    boundary_source: 'Google Places city viewport and postal locality',
  };
}

export async function resolveTerritory(input, dependencies = {}) {
  const normalized = input.trim().toLowerCase();
  if (['bay', 'bay-area', 'bay area', 'sf bay area', 'san francisco bay area', 'sf bay'].includes(normalized)) {
    const boundary = await readJson(file('./bay-area.geojson'));
    const bounds = boundsOf(boundary.features.flatMap(feature => polygonsOf(feature).flatMap(rings => rings[0])));
    return {
      area: { name: 'Bay Area', city: 'California', queryRegion: 'San Francisco Bay Area, CA',
        bounds, grid: { rows: 8, columns: 8 }, boundary_source: countySource,
        counties: boundary.features.map(feature => feature.properties.NAME).sort(),
        includeServiceAreaBusinesses: true },
      boundary,
    };
  }
  if (['san francisco', 'san-francisco', 'sf', 'san francisco, ca'].includes(normalized)) {
    return { area: { ...(await readJson(file('./san-francisco-area.json'))), includeServiceAreaBusinesses: true } };
  }
  if (normalized.endsWith('.json')) {
    const { boundary, ...area } = await readJson(input);
    if (boundary && (!Array.isArray(boundary.features) || !boundary.features.length)) {
      throw new Error('В boundary задайте непустую коллекцию GeoJSON FeatureCollection.');
    }
    return { area, boundary };
  }
  return { area: await findCity(input.trim(), dependencies) };
}
