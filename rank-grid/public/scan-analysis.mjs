import { pointResult } from '/rank-grid.mjs';

export const MAX_KEYWORDS = 6;
export const SOURCE_NAMES = { demo: 'Демо', live: 'Google API', browser: 'Google Maps · браузер' };

export function readKeywords(value) {
  const keywords = [];
  const seen = new Set();
  for (const line of value.split(/\r?\n/)) {
    const keyword = line.trim();
    const key = keyword.toLowerCase();
    if (!keyword || seen.has(key)) continue;
    seen.add(key);
    keywords.push(keyword);
  }
  return keywords;
}

export function summarize(points) {
  const ranked = points.filter(({ status }) => status === 'ranked');
  const completed = points.filter(({ status }) => status !== 'error').length;
  return {
    total: points.length,
    completed,
    found: ranked.length,
    top1: ranked.filter(({ rank }) => rank === 1).length,
    top3: ranked.filter(({ rank }) => rank <= 3).length,
    top10: ranked.filter(({ rank }) => rank <= 10).length,
    best: ranked.length ? Math.min(...ranked.map(({ rank }) => rank)) : null,
    average: ranked.length ? ranked.reduce((sum, { rank }) => sum + rank, 0) / ranked.length : null,
  };
}

export function findCompetitors(points, ownId) {
  const listings = new Map();
  for (const point of points) {
    if (point.status === 'error') continue;
    const seen = new Set();
    for (const [index, placeId] of (point.placeIds ?? []).entries()) {
      if (!placeId || placeId === ownId || seen.has(placeId)) continue;
      seen.add(placeId);
      const listing = listings.get(placeId) ?? { placeId, found: 0, top1: 0, top3: 0, top10: 0, rankSum: 0 };
      const rank = index + 1;
      listing.found++;
      listing.top1 += Number(rank === 1);
      listing.top3 += Number(rank <= 3);
      listing.top10 += Number(rank <= 10);
      listing.rankSum += rank;
      listings.set(placeId, listing);
    }
  }

  return [...listings.values()]
    .map((listing) => ({ ...listing, average: listing.rankSum / listing.found }))
    .sort((a, b) => b.top3 - a.top3 || b.top10 - a.top10 || b.found - a.found || a.average - b.average || a.placeId.localeCompare(b.placeId));
}

export function ranksForPlace(points, placeId) {
  return points.map((point) => {
    if (point.status === 'error') return point;
    const index = point.placeIds?.indexOf(placeId) ?? -1;
    return pointResult(point, index === -1 ? null : index + 1);
  });
}

export function comparablePoints(previous, current) {
  const previousById = new Map(previous.map((point) => [point.id, point]));
  return current.flatMap((point) => {
    const before = previousById.get(point.id);
    if (!before || before.status === 'error' || point.status === 'error') return [];
    return [{ before, after: point }];
  });
}

export function addDemoListings(points, keyword, depth, ownId) {
  return points.map((point) => {
    const offset = (point.id * 3 + keyword.length) % (depth + 4);
    const placeIds = Array.from({ length: depth }, (_, index) => `demo-${(offset + index) % (depth + 4) + 1}`);
    if (point.rank !== null) placeIds[point.rank - 1] = ownId;
    return { ...point, placeIds };
  });
}

export function scanSignature(mode, placeId, points) {
  return JSON.stringify([mode === 'demo' ? 'demo' : 'google', placeId, points.map(({ id, lat, lng }) => [id, lat, lng])]);
}
