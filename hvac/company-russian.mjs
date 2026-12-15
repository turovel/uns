import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { nameClassKey } from './name-classes.mjs';
import { OWNER_RUSSIAN_WORKERS, parseOwnerRussian } from './owner-russian.mjs';
import { isChatgptNotOwner, ownerCandidates } from './report-owners.mjs';

// «Первичная оценка» (1–5): насколько вероятно, что компания русскоязычная, по всем именам, которые о ней известны:
// владельцы и руководство, все люди из поиска владельца, все сотрудники из отзывов (техники, офис, роль неясна).
// Текст отзывов не передаётся: тест на 66 карточках SF показал, что он почти ничего не добавляет к именам.
// Один запрос к Jev на компанию; кэш по place_id и отпечатку списка имён: новые имена → оценка заново.
export const COMPANY_RUSSIAN_VERSION = 'jev-company-v1';

export const companyRussianInstructions = 'Judging only by the names of the people connected to this company, how likely is it that ' +
  'the company is run or staffed by Russian-speaking people (from the former Soviet Union or Russian-speaking families)?';

// Уровни 0..4 → оценка 1..5.
export const companyRussianCriteria = [
  'No sign: neither owners nor staff have names typical for the former USSR, and nothing mentions Russian or Ukrainian language.',
  'Only weak hints: names common both in the former USSR and elsewhere (Alex, Max, Serge, Ramir, a single first name Ivan), or Armenian, Georgian or Jewish surnames, which in the US usually come from outside the USSR.',
  'One person (owner or staff) with a full name or nickname clearly typical for Russia, Ukraine, Belarus, Azerbaijan or Central Asia; or several Armenian or Georgian owners.',
  'The owner has a full name clearly typical for Russia, Ukraine, Belarus, Azerbaijan or Central Asia; or several different staff members have clearly post-Soviet names or nicknames (Stas, Maks, Dima, Sasha, Vlad).',
  'Russian language is mentioned explicitly; or the owner has a clearly post-Soviet full name AND staff have clearly post-Soviet names or nicknames; or several owners/managers have clearly post-Soviet full names.',
];

const roleText = { field: 'technician', office: 'office staff', unclear: 'role unclear' };

// Все имена компании без ограничений по числу. owners — колонка «Владелец», others — остальные люди из поиска владельца,
// staff — сотрудники из отзывов за год (с ролью и числом отзывов), older — имена только из более старых отзывов.
export function companyNames(entry) {
  const research = entry.research;
  const seen = new Set();
  const add = name => { const key = nameClassKey(name); if (!key || seen.has(key)) return false; seen.add(key); return true; };
  const owners = ownerCandidates(entry).filter(person => add(person.name)).map(person => ({ name: person.name, confirmed: person.confirmed }));
  // Люди, про которых поиск сам написал, что они из другой компании, к этой не относятся и Jev не передаются.
  const unrelated = person => new RegExp('not[_ ]+(?:an?[_ ]+|the[_ ]+)?owner|not[_ ]+(?:attributed|related|affiliated|connected|linked)|' +
    'different[_ ]+(?:company|business|entity|corporation)|unrelated|excluded|name-only', 'i')
    .test([person.ownership_status, person.exact_roles].flat().filter(Boolean).join(' '));
  const shortRole = role => String(role ?? '').split(/[(—;]/)[0].trim().slice(0, 40) || null;
  const others = (research?.people ?? []).filter(person => person.full_name && !unrelated(person) && !isChatgptNotOwner(entry, person.full_name) &&
    add(person.full_name))
    .map(person => ({ name: person.full_name, role: shortRole([person.exact_roles].flat()[0]) }));
  const staffSeen = new Set();
  const staff = (research?.technician_scan?.people ?? []).filter(person => person.normalized_name && !staffSeen.has(nameClassKey(person.normalized_name)) &&
    staffSeen.add(nameClassKey(person.normalized_name))).map(person => ({ name: person.normalized_name,
    spellings: (person.observed_spellings ?? []).filter(item => nameClassKey(item) !== nameClassKey(person.normalized_name)),
    role: person.role, mentions: person.mentions_count ?? person.review_ids?.length ?? null }));
  const older = (research?.technician_name_records ?? []).filter(record => record.normalized_name && !staffSeen.has(nameClassKey(record.normalized_name)) &&
    staffSeen.add(nameClassKey(record.normalized_name))).map(record => ({ name: record.normalized_name, mentions: record.review_mentions_count ?? null }));
  return { owners, others, staff, older };
}

export const companyNamesCount = names => names.owners.length + names.others.length + names.staff.length + names.older.length;

// Сайты, где по ответу ChatGPT указан русский язык компании (ссылки программа не подтвердила).
const hostOf = value => { try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return ''; } };
export const chatgptRussianSources = entry => [...new Set((entry.chatgpt?.russian ?? []).filter(item => item.evidence)
  .map(item => hostOf(item.source_url) || 'source without link'))];

// Текст для Jev; null — имён нет, оценивать нечего.
export function companyRussianState(entry) {
  const names = companyNames(entry);
  if (!companyNamesCount(names)) return null;
  const lines = ['Home-services company (HVAC, appliance repair) in the USA: ' + (entry.place?.name ?? 'unknown') + '.'];
  if (names.owners.length) lines.push('Owners and management: ' + names.owners.map(person => person.name +
    (person.confirmed ? ' (confirmed)' : ' (unconfirmed)')).join('; ') + '.');
  if (names.others.length) lines.push('Other people found while searching for the owner: ' + names.others.map(person => person.name +
    (person.role ? ' (' + person.role + ')' : '')).join('; ') + '.');
  if (names.staff.length) lines.push('Staff named in customer reviews of the last year (name — role — reviews): ' + names.staff.map(person =>
    person.name + (person.spellings.length ? ' [also ' + person.spellings.join(', ') + ']' : '') + ' — ' + (roleText[person.role] ?? 'role unclear') +
    ' — ' + (person.mentions ?? '?')).join('; ') + '.');
  if (names.older.length) lines.push('Staff named only in older reviews: ' + names.older.map(person => person.name +
    (person.mentions ? ' (' + person.mentions + ')' : '')).join('; ') + '.');
  const sources = chatgptRussianSources(entry);
  if (sources.length) lines.push('Web research (ChatGPT, not verified): Russian language is listed for this company by ' + sources.length +
    ' source(s): ' + sources.join(', ') + '.');
  return lines.join('\n');
}

export const companyRussianQuestions = () => ({ ru: { type: 'score', instructions: companyRussianInstructions, criteria: companyRussianCriteria } });
const digestOf = state => createHash('sha256').update(COMPANY_RUSSIAN_VERSION + '\n' + state).digest('hex').slice(0, 16);

// Оценка из кэша, только если список имён с тех пор не менялся.
export function companyRussianFor(scores, entry) {
  const item = scores?.[entry.place?.place_id];
  const state = item && companyRussianState(entry);
  return state && item.digest === digestOf(state) ? item : null;
}

export async function loadCompanyRussian(path) {
  if (!path) return {};
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    return Object.fromEntries(Object.entries(data?.places && typeof data.places === 'object' ? data.places : {})
      .filter(([, item]) => item?.version === COMPANY_RUSSIAN_VERSION));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function saveCompanyRussian(path, places) {
  const temp = path + '.tmp';
  await writeFile(temp, JSON.stringify({ version: COMPANY_RUSSIAN_VERSION, places }, null, 2) + '\n');
  await rename(temp, path);
}

// request({state, questions}) возвращает сырой ответ /systemone. Ограничений по числу компаний нет.
export async function scoreCompanyRussian({ entries, cachePath, request, signal, checkedAt = new Date().toISOString() }) {
  const places = await loadCompanyRussian(cachePath);
  const missing = [];
  for (const entry of entries) {
    const state = companyRussianState(entry);
    if (state && !companyRussianFor(places, entry)) missing.push({ entry, state });
  }
  const failed = [];
  let next = 0;
  const worker = async () => {
    while (next < missing.length && !signal?.aborted) {
      const { entry, state } = missing[next++];
      try {
        const parsed = parseOwnerRussian(await request({ state, questions: companyRussianQuestions(), placeId: entry.place.place_id }));
        if (parsed) places[entry.place.place_id] = { company: entry.place.name ?? null, ...parsed, digest: digestOf(state),
          names: companyNamesCount(companyNames(entry)), version: COMPANY_RUSSIAN_VERSION, checked_at: checkedAt };
        else failed.push({ name: entry.place.name, error: 'ответ без оценки' });
      } catch (error) {
        if (signal?.aborted) return;
        failed.push({ name: entry.place.name, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OWNER_RUSSIAN_WORKERS, missing.length) }, worker));
  if (cachePath && missing.length) await saveCompanyRussian(cachePath, places);
  return { places, asked: missing.length, failed };
}
