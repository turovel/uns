import { readFile, writeFile, rename } from 'node:fs/promises';
import { nameClassKey } from './name-classes.mjs';

// Оценка 1–5: насколько вероятно, что владелец русскоязычный, только по форме имени и фамилии.
// Спрашивается модель решений Jev (TypeSafe) через шлюз Experiential: она возвращает вероятность каждого уровня,
// а не текст, поэтому ответ не нужно разбирать и он не «плывёт» от запуска к запуску.
// Каждое написание спрашивается один раз, ответ лежит в общем кэше (по умолчанию hvac-runs/owner-russian.json).
export const OWNER_RUSSIAN_VERSION = 'jev-v1';
export const OWNER_RUSSIAN_MODEL = process.env.OWNER_RUSSIAN_MODEL || 'jev-latest';
export const OWNER_RUSSIAN_WORKERS = 6;

export const ownerRussianInstructions = 'Judging only by the form of this person\'s name, how likely is it that they grew up speaking Russian ' +
  '(raised in the former Soviet Union or in a Russian-speaking family)?';

// Уровни 0..4 → оценка 1..5. Модель видит каждый уровень отдельно, поэтому уровни описывают ситуации, а не степени.
export const ownerRussianCriteria = [
  'The name shows no sign of a Russian-speaking background: a typical English, Hispanic, Chinese, Vietnamese, Indian, Filipino, Arabic or other name from outside the former Soviet Union',
  'A common international given name or surname that post-Soviet immigrants also use, but nothing in the name points to the former Soviet Union',
  'A name form found both in the former Soviet Union and outside it: Armenian -yan/-ian, Georgian -shvili/-dze, Jewish, Polish or Ukrainian surnames of families in America for generations',
  'A clearly Russian, Ukrainian, Belarusian or other post-Soviet surname with an Americanized given name, or only one part of the name is post-Soviet',
  'Both given name and surname look post-Soviet, often in Russian transliteration: Dmitriy Ivanov, Sergey Kuznetsov, Oleksandr Bondarenko, Azer or Samir with -ov/-ev/-iyev/-yev surname',
];

export const ownerRussianState = name => 'Business owner name: ' + name + '. Company: home services (HVAC, appliance repair) in the USA.';
export const ownerRussianQuestions = () => ({ ru: { type: 'score', instructions: ownerRussianInstructions, criteria: ownerRussianCriteria } });

// 5 — почти наверняка, 4 — скорее да, 3 — возможно, 1–2 — нет.
export const ownerRussianVerdict = score => score == null ? null : score >= 4 ? 'да' : score === 3 ? 'возможно' : 'нет';

export function parseOwnerRussian(response) {
  const answer = response?.answers?.ru;
  const raw = Number(answer?.score);
  if (answer?.type !== 'score' || !Number.isFinite(raw) || raw < 0 || raw > ownerRussianCriteria.length - 1) return null;
  return { score: Math.round(raw) + 1, raw_score: raw, confidence: Number.isFinite(Number(answer.confidence)) ? Number(answer.confidence) : null,
    probabilities: answer.probabilities ?? null, model: response.model ?? null };
}

export async function loadOwnerRussian(path) {
  if (!path) return {};
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    return Object.fromEntries(Object.entries(data?.names && typeof data.names === 'object' ? data.names : {})
      .filter(([, item]) => item?.version === OWNER_RUSSIAN_VERSION));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function saveOwnerRussian(path, names) {
  const temp = path + '.tmp';
  await writeFile(temp, JSON.stringify({ version: OWNER_RUSSIAN_VERSION, names }, null, 2) + '\n');
  await rename(temp, path);
}

// spellings: Map(ключ → написание). request({state, questions}) возвращает сырой ответ /systemone.
// Ограничений по числу имён нет; параллельно не больше OWNER_RUSSIAN_WORKERS запросов.
export async function scoreOwnerRussian({ spellings, cachePath, request, signal, checkedAt = new Date().toISOString() }) {
  const names = await loadOwnerRussian(cachePath);
  const missing = [...spellings].filter(([key]) => key && !names[key]);
  const failed = [];
  let next = 0;
  const worker = async () => {
    while (next < missing.length && !signal?.aborted) {
      const [key, spelling] = missing[next++];
      try {
        const parsed = parseOwnerRussian(await request({ state: ownerRussianState(spelling), questions: ownerRussianQuestions() }));
        if (parsed) names[key] = { name: spelling, ...parsed, version: OWNER_RUSSIAN_VERSION, checked_at: checkedAt };
        else failed.push({ name: spelling, error: 'ответ без оценки' });
      } catch (error) {
        if (signal?.aborted) return;
        failed.push({ name: spelling, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OWNER_RUSSIAN_WORKERS, missing.length) }, worker));
  if (cachePath && missing.length) await saveOwnerRussian(cachePath, names);
  return { names, asked: missing.length, failed };
}

export const ownerRussianFor = (scores, name) => scores?.[nameClassKey(name)] ?? null;
