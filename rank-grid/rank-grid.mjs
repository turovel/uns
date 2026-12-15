const EARTH_RADIUS = 6_371_008.8;
const METERS_PER_DEGREE = Math.PI * EARTH_RADIUS / 180;
export const MAX_LATITUDE = 80;
export const MAX_POINTS = 81;
export const SEARCH_DEPTH = 20;
export const BROWSER_DEPTH = 50;
export const MAX_WEEKLY_CARDS = 20;
export const MAX_KEYWORD_LENGTH = 200;
export const MAP_SCAN_ZOOM = 16;

function pointCount(distance, spacing) {
  return Math.floor(distance / spacing + 1e-9) + 1;
}

function gridLimitError() {
  return new RangeError(`В одной проверке доступно до ${MAX_POINTS} точек. Уменьшите зону или увеличьте шаг сетки.`);
}

export function buildGrid({ bounds = {}, spacing } = {}) {
  const { south, west, north, east } = bounds ?? {};
  if (
    ![south, west, north, east].every(Number.isFinite) ||
    south < -MAX_LATITUDE || north > MAX_LATITUDE || south >= north ||
    west < -180 || east > 180 || west >= east
  ) {
    throw new RangeError('Выберите прямоугольную зону в пределах 80° северной и южной широты.');
  }
  if (!Number.isFinite(spacing) || spacing <= 0) {
    throw new RangeError('Укажите положительный шаг сетки в метрах.');
  }

  const rowCount = pointCount((north - south) * METERS_PER_DEGREE, spacing);
  if (rowCount > MAX_POINTS) throw gridLimitError();

  const centerLat = (south + north) / 2;
  const centerLng = (west + east) / 2;
  const latStep = spacing / METERS_PER_DEGREE;
  const rowHalfSpan = (rowCount - 1) / 2;
  const outermostLat = Math.abs(centerLat) + rowHalfSpan * latStep;
  // Keep the same number of columns in each row, even at the narrowest sampled latitude.
  const narrowestMetersPerDegree = METERS_PER_DEGREE * Math.cos(outermostLat * Math.PI / 180);
  const columnCount = pointCount((east - west) * narrowestMetersPerDegree, spacing);
  if (rowCount * columnCount > MAX_POINTS) throw gridLimitError();

  const points = [];
  const columnHalfSpan = (columnCount - 1) / 2;
  for (let row = 0; row < rowCount; row++) {
    const lat = Math.max(south, Math.min(north, centerLat + (rowHalfSpan - row) * latStep));
    const lngStep = spacing / (METERS_PER_DEGREE * Math.cos(lat * Math.PI / 180));
    for (let column = 0; column < columnCount; column++) {
      const lng = Math.max(west, Math.min(east, centerLng + (column - columnHalfSpan) * lngStep));
      points.push({ id: points.length + 1, lat, lng });
    }
  }
  return points;
}

export function pointResult(point, rank) {
  return { ...point, rank, status: rank === null ? 'not_found' : 'ranked' };
}

export function bestRankInList(placeIds, targetIds) {
  if (!Array.isArray(placeIds) || !targetIds.length) return null;
  return placeIds.findIndex((id) => targetIds.includes(id)) + 1;
}

function readPlaceId(value) {
  const id = value.trim().replace(/^(?:places\/|place_id:\s*)/i, '');
  return /^[\w-]{10,}$/.test(id) && /[a-z]/i.test(id) ? id : '';
}

export function parsePlaceId(value) {
  const input = value.trim();
  if (!/^https?:\/\//i.test(input)) return readPlaceId(input);

  try {
    const url = new URL(input);
    if (!/^(?:(?:www|maps)\.)?google\.(?:com(?:\.[a-z]{2})?|co\.[a-z]{2}|[a-z]{2})$/i.test(url.hostname)) return '';
    const parameter = url.searchParams.get('query_place_id') ?? url.searchParams.get('place_id');
    if (parameter !== null) return readPlaceId(parameter);

    const data = decodeURIComponent(url.pathname) + (url.searchParams.get('data') ?? '');
    const embedded = data.match(/!19s([\w-]+)(?=!|$)/)?.[1] ?? data.match(/!1s([\w-]+)(?=!|$)/)?.[1];
    return embedded ? readPlaceId(embedded) : '';
  } catch {
    return '';
  }
}

export function mapViewUrl({ lat, lng }, language) {
  const url = new URL('https://www.google.com/maps/@');
  url.search = new URLSearchParams({ api: '1', map_action: 'map', center: `${lat},${lng}`, zoom: String(MAP_SCAN_ZOOM), basemap: 'roadmap' });
  if (language) url.searchParams.set('hl', language);
  return url.href;
}

export function makeDemoResults(points, keyword, depth) {
  if (!points.length) return [];
  const first = points[0];
  const last = points.at(-1);
  const centerLat = (first.lat + last.lat) / 2;
  const centerLng = (first.lng + last.lng) / 2;
  const longitudeScale = Math.cos(centerLat * Math.PI / 180);
  const offset = [...keyword.toLowerCase()].reduce((sum, character) => sum + character.codePointAt(0), 0);

  return points.map((point) => {
    const north = ((point.lat - centerLat) * METERS_PER_DEGREE - 180) / 1000;
    const east = ((point.lng - centerLng) * longitudeScale * METERS_PER_DEGREE + 230) / 1000;
    const variation = (point.id * 11 + offset) % 8 - 3;
    const rank = Math.max(1, Math.round(2 + Math.hypot(north, east) * 19 + variation));
    return pointResult(point, rank <= depth ? rank : null);
  });
}
