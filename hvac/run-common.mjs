import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { writeJson } from './json-files.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const analysisFormat = 2;
export const safePlaceId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,250}$/.test(id);
export const errorText = error => {
  const code = error?.cause?.code;
  return String(error?.message ?? error).slice(0, 500) + (typeof code === 'string' ? ' (' + code + ')' : '');
};
export async function pool(items, concurrency, work, shouldStop) {
  let next = 0;
  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length && !shouldStop()) await work(items[next++]);
  }));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export function pathsFor(folder, placeId) {
  const directory = join(folder, 'companies', placeId);
  return {
    reviews: join(directory, 'reviews.json'), analysis: join(directory, 'analysis.json'), errors: join(directory, 'errors.json'),
    web: join(directory, 'web-evidence.json'), companyWeb: join(directory, 'company-web.json'), modelResult: join(directory, 'model-result.json'),
    owners: join(directory, 'owner-evidence.json'), quickOwner: join(directory, 'owner-quick.json'), technicians: join(directory, 'technicians.json'),
    placeDetails: join(directory, 'place-details.json'), chatgpt: join(directory, 'chatgpt.json'),
    historicalBatch: (version, index) => join(directory, 'history', version + '-' + index + '.json'),
  };
}

export async function saveErrors(entry) {
  await writeJson(entry.paths.errors, {
    reviews_error: entry.reviews_error ?? null, analysis_error: entry.analysis_error ?? null,
  });
}

export async function readUsage(path) {
  try {
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    return lines.flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function requestWithRetry(requestModel, args, allowed) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestModel(args);
    } catch (error) {
      const network = error.name === 'TimeoutError' || (error instanceof TypeError && error.message === 'fetch failed');
      const busy = (error.status === 429 && (error.retryAfter ?? 2) <= 10) || [502, 503, 504].includes(error.status);
      if (attempt >= 2 || !(network || busy) || !allowed()) throw error;
      await wait((error.retryAfter ?? (2 * (attempt + 1))) * 1_000, undefined, { signal: args.signal });
      if (!allowed()) throw error;
    }
  }
}

// Общий учёт расходов OpenRouter и EXPLABS: все этапы пишут в один usage и один файл, поэтому параллельные этапы
// (быстрая проверка и поиск владельцев идут одновременно со сбором отзывов) видят траты друг друга.
const usageWrites = new Map();
export const spentOf = usage => usage.reduce((sum, item) => sum + (Number.isFinite(item.cost) ? item.cost : 0), 0);
export const overBudget = (usage, budget) => budget != null && spentOf(usage) >= budget;
export function recordUsage(usage, usagePath, item, fields) {
  const logged = { ...item, ...fields, checked_at: new Date().toISOString(), cost: item.cost ?? null };
  usage.push(logged);
  const write = (usageWrites.get(usagePath) ?? Promise.resolve()).then(() => appendFile(usagePath, JSON.stringify(logged) + '\n'));
  usageWrites.set(usagePath, write.catch(() => {}));
  return write;
}
export const usageSaved = usagePath => usageWrites.get(usagePath) ?? Promise.resolve();

// Самый дешёвый запрос, ради которого стоит начинать: с веб-поиском ~$0.007 (быстрая проверка, поиск телефона),
// без него ~$0.0005 (медиана извлечения техников). Замеры по openrouter-usage.jsonl прогонов 2026-12.
export const minRequestCost = webSearches => webSearches ? 0.007 : 0.0005;
// Запас на карточку, которая уже в работе: 90-й перцентиль фактической стоимости карточки на этапе в этом прогоне.
// Пока карточек с тратами меньше 5 — замер по прогонам 2026-12: поиск владельца $0.14, анализ $0.05 (p90).
export const CARD_RESERVE = {
  owner: { phases: ['ownership', 'owner_phone', 'owner_phone_plan'], fallback: 0.14 },
  analysis: { phases: ['analysis', 'web', 'company_web', 'history'], fallback: 0.05 },
};
export function cardReserve(usage, { phases, fallback }) {
  const byCard = new Map();
  for (const item of usage) {
    if (!item.place_id || !phases.includes(item.phase) || !Number.isFinite(item.cost)) continue;
    byCard.set(item.place_id, (byCard.get(item.place_id) ?? 0) + item.cost);
  }
  if (byCard.size < 5) return fallback;
  const costs = [...byCard.values()].sort((a, b) => a - b);
  return costs[Math.floor(0.9 * (costs.length - 1))];
}
