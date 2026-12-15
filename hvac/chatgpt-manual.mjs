// Ручной поиск через ChatGPT: программа готовит запрос по каждой компании, человек сам вставляет его в ChatGPT
// в браузере и кладёт ответ в файл. Программа разбирает ответ и сама открывает ссылки из него, чтобы проверить:
// ChatGPT иногда выдумывает, поэтому в колонку «Владелец» попадает только то, что подтвердила страница.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchPublicPage, hostName, pageLines } from './owner-source-verification.mjs';
import { finalOwnerNames } from './report-owners.mjs';
import { prettyPhone, primaryScore, russianYearPct } from './report-cells.mjs';
import { nameClassKey } from './name-classes.mjs';

export const CHATGPT_VERSION = 1;
export const CHATGPT_FOLDER = 'chatgpt';

// Сайты с защитой от ботов или входом: их не открываем, пометка «проверить вручную».
const closedHost = /(?:^|\.)(?:bbb\.org|cslb\.ca\.gov|google\.[a-z.]+|linkedin\.com|facebook\.com|instagram\.com|yelp\.com|nextdoor\.com|x\.com|twitter\.com)$/i;
const genericWords = new Set(['the', 'and', 'of', 'inc', 'llc', 'co', 'corp', 'company', 'heating', 'air', 'conditioning', 'hvac', 'plumbing',
  'mechanical', 'service', 'services', 'repair', 'refrigeration', 'appliance', 'cooling', 'sheet', 'metal', 'sheetmetal', 'duct', 'cleaning',
  'cleaners', 'energy', 'home', 'solutions', 'systems', 'contractors', 'contractor', 'san', 'francisco', 'bay', 'area']);
const normalized = value => String(value ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\d]+/gu, ' ').trim();
const digitsOf = value => String(value ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

export const answerDigest = textValue => createHash('sha256').update(String(textValue)).digest('hex').slice(0, 16);

const fileSafe = value => String(value ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'company';

// Кого проверять в первую очередь. Главное — признаки русскоязычной компании: «Первичная оценка» Jev (1–5 → 0–4),
// а без неё — владелец по имени (DeepSeek) и техники из отзывов за год, каждый признак 0–2, они складываются.
// Любой уровень признаков выше любых пробелов в данных. Сильный признак по технику — не меньше
// CHATGPT_STRONG_PCT% и не меньше CHATGPT_STRONG_NAMES русскоязычных имён (один техник из одного — слабый признак).
// Внутри одного уровня выше те, где меньше известно: нет владельца, владелец по слабым источникам, нет телефона владельца.
export const CHATGPT_STRONG_PCT = 30;
export const CHATGPT_STRONG_NAMES = 2;
export function chatgptPriority(entry, nameClasses = null) {
  const owners = finalOwnerNames(entry);
  const strong = (entry.research?.people ?? []).some(person => ['confirmed', 'reported'].includes(person.owner_evidence_status));
  const primary = primaryScore(entry);
  const classes = owners.map(name => nameClasses?.[nameClassKey(name)]?.class);
  const metric = entry.research?.name_metrics?.[0];
  const pct = russianYearPct(metric) ?? 0;
  const russianNames = Math.round(pct / 100 * (metric?.year_technicians_count ?? 0));
  const ownerLevel = classes.includes('russian') ? 2 : classes.includes('ambiguous') ? 1 : 0;
  const teamLevel = pct >= CHATGPT_STRONG_PCT && russianNames >= CHATGPT_STRONG_NAMES ? 2 : pct > 0 ? 1 : 0;
  const russian = primary != null ? primary - 1 : ownerLevel + teamLevel;
  const reasons = [];
  if (primary != null) reasons.push('первичная оценка ' + primary + ' из 5');
  else if (ownerLevel) reasons.push(ownerLevel === 2 ? 'русскоязычный владелец по имени' : 'возможно русскоязычный владелец по имени');
  if (teamLevel) reasons.push('русскоязычные техники ' + pct + '% (' + russianNames + ' из ' + metric.year_technicians_count + ')');
  let gaps = 0;
  const ownerPhone = (entry.research?.contacts ?? []).some(contact => contact.type === 'phone' && contact.role === 'owner');
  if (!owners.length) { gaps = 3; reasons.push('владелец не найден'); }
  else if (!strong) { gaps = 2; reasons.push('владелец только по слабым источникам'); }
  if (owners.length && !ownerPhone) { gaps += 1; reasons.push('нет телефона владельца'); }
  return { score: russian * 10 + gaps, pct, reasons };
}

export function chatgptPrompt(entry) {
  const { place } = entry;
  const phone = entry.place_details?.phone ?? place.phone;
  const website = entry.place_details?.website ?? place.website;
  const owners = finalOwnerNames(entry);
  return [
    'Найди в интернете сведения о компании из США (отопление, кондиционеры, вентиляция). Ищи в открытых источниках: сайт компании,',
    'реестр лицензий CSLB, реестр компаний штата (Secretary of State, OpenCorporates), BBB, Yelp, LinkedIn, Facebook, статьи, интервью, пресс-релизы.',
    '',
    'Компания: ' + (place.name ?? place.place_id),
    'Адрес: ' + (place.address ?? 'не указан'),
    ...(phone ? ['Телефон из Google: ' + prettyPhone(phone)] : []),
    ...(website ? ['Сайт: ' + website] : []),
    ...(place.maps_url ? ['Google Maps: ' + place.maps_url] : []),
    ...(owners.length ? ['Мы уже нашли (проверь, подтверди или опровергни): ' + owners.join(', ')] : []),
    '',
    'Что найти:',
    '1. Владельцы и совладельцы: имя и фамилия полностью, роль (owner, president, CEO, RMO и т. п.). Отдельно — кто руководит сейчас.',
    '2. Телефоны: прямые номера владельцев или руководства, если они где-то опубликованы, и основной номер компании.',
    '3. Номер лицензии CSLB.',
    '4. Сколько в компании техников или сотрудников.',
    '5. Есть ли признаки, что владелец или техники русскоязычные (выходцы из бывшего СССР): обслуживание на русском, имена,',
    '   отзывы на русском, русскоязычные сайты и соцсети.',
    '6. Если кто-то из тех, кого мы уже нашли, на самом деле владелец другой компании или вообще не владелец — укажи его в not_owners',
    '   с причиной (например, «владелец одноимённой компании в другом городе»).',
    '',
    'Правила: у каждого факта должна быть ссылка на страницу, где он написан, и короткая дословная цитата с этой страницы.',
    'Не угадывай: если не нашёл — так и напиши. Не путай с компаниями с похожим названием в других городах.',
    '',
    'В самом конце ответа дай блок JSON строго в таком виде (пустые списки, если ничего не нашёл):',
    '```json',
    '{"owners": [{"name": "", "role": "", "source_url": "", "quote": ""}],',
    ' "phones": [{"number": "", "whose": "", "source_url": "", "quote": ""}],',
    ' "licenses": [{"number": "", "source_url": "", "quote": ""}],',
    ' "team": {"value": "", "source_url": "", "quote": ""},',
    ' "russian": [{"evidence": "", "source_url": "", "quote": ""}],',
    ' "not_owners": [{"name": "", "reason": "", "source_url": "", "quote": ""}],',
    ' "notes": ""}',
    '```',
  ].join('\n') + '\n';
}

// Готовит папку chatgpt/: запрос и пустой файл ответа на каждую компанию, порядок работы и соответствие файлов карточкам.
// Уже вставленные ответы не трогает.
export async function writeChatgptPrompts(folder, entries, nameClasses = null, companyRussian = null) {
  const directory = join(folder, CHATGPT_FOLDER);
  await mkdir(directory, { recursive: true });
  const indexPath = join(directory, 'index.json');
  const previous = JSON.parse(await readFile(indexPath, 'utf8').catch(() => '{"companies":[]}'));
  const known = new Map(previous.companies.map(item => [item.place_id, item]));
  for (const entry of entries) if (companyRussian && !entry.company_russian_scores) entry.company_russian_scores = companyRussian;
  const ranked = entries.map(entry => ({ entry, ...chatgptPriority(entry, nameClasses) }))
    .sort((a, b) => b.score - a.score || b.pct - a.pct || (b.entry.place.google_review_count ?? 0) - (a.entry.place.google_review_count ?? 0));
  const width = String(ranked.length).length;
  // Номер в имени файла — место в очереди. Файлы без ответа перенумеровываются под новый порядок,
  // файлы с уже вставленным ответом сохраняют старое имя, чтобы ответ не потерялся.
  const answered = new Set();
  for (const old of known.values()) {
    const text = await readFile(join(directory, old.base + ' - ответ.txt'), 'utf8').catch(() => '');
    if (text.trim()) answered.add(old.base);
  }
  const plan = ranked.map(({ entry, score, reasons }, index) => {
    const old = known.get(entry.place.place_id);
    let base = old && answered.has(old.base) ? old.base : String(index + 1).padStart(width, '0') + ' ' + fileSafe(entry.place.name ?? entry.place.place_id);
    if (base !== old?.base && answered.has(base)) base += ' (2)';
    return { entry, score, reasons, base, old };
  });
  for (const { base, old } of plan) if (old && old.base !== base) {
    await rm(join(directory, old.base + ' - запрос.txt'), { force: true });
    await rm(join(directory, old.base + ' - ответ.txt'), { force: true });
  }
  const companies = [];
  for (const { entry, score, reasons, base } of plan) {
    await writeFile(join(directory, base + ' - запрос.txt'), chatgptPrompt(entry), 'utf8');
    const answer = join(directory, base + ' - ответ.txt');
    await writeFile(answer, '', { encoding: 'utf8', flag: 'a' });
    companies.push({ base, place_id: entry.place.place_id, name: entry.place.name, score, reasons });
  }
  await writeFile(indexPath, JSON.stringify({ version: CHATGPT_VERSION, companies }, null, 2), 'utf8');
  const order = [
    'Ручной поиск через ChatGPT',
    '',
    '1. Открой «NN Компания - запрос.txt», скопируй весь текст и вставь в ChatGPT (лучше с включённым поиском или Deep Research).',
    '2. Ответ ChatGPT целиком (кнопкой «Копировать») вставь в «NN Компания - ответ.txt» рядом и сохрани.',
    '3. Когда наберётся сколько-то ответов, запусти:',
    '   npm run hvac -- --resume "' + folder + '" --chatgpt-import',
    '   Программа разберёт ответы, сама откроет ссылки из них, проверит и пересоберёт отчёт. Пустые файлы ответа пропускаются.',
    '',
    'С кого начать (сверху самые полезные):',
    ...companies.map(item => item.base + (item.reasons.length ? ' — ' + item.reasons.join(', ') : '')),
  ];
  await writeFile(join(directory, 'ПОРЯДОК.txt'), order.join('\r\n') + '\r\n', 'utf8');
  return { directory, count: companies.length };
}

// Достаёт JSON из ответа: блок ```json, иначе последний сбалансированный объект с ключом owners.
export function parseChatgptAnswer(textValue) {
  const source = String(textValue ?? '').replace(/^﻿/, '');
  const blocks = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1]);
  const candidates = [...blocks.reverse()];
  const brace = source.search(/\{\s*"owners"/);
  if (brace >= 0) candidates.push(source.slice(brace, source.lastIndexOf('}') + 1));
  for (const candidate of candidates) {
    for (const attempt of [candidate, candidate.replace(/,\s*([}\]])/g, '$1').replace(/[“”]/g, '"')]) {
      try {
        const data = JSON.parse(attempt.trim());
        if (data && typeof data === 'object' && !Array.isArray(data)) return { data };
      } catch {}
    }
  }
  return { error: 'в ответе нет блока JSON в заданном виде' };
}

const cleanUrl = value => {
  try {
    const url = new URL(String(value ?? '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
};
const list = value => (Array.isArray(value) ? value : value ? [value] : []).filter(item => item && typeof item === 'object');
const str = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function companyMarkers(entry) {
  const words = normalized(entry.place.name).split(' ');
  const word = words.find(item => item.length >= 3 && !genericWords.has(item)) ?? words[0] ?? '';
  const street = normalized(String(entry.place.address ?? '').split(',')[0]);
  const phone = digitsOf(entry.place_details?.phone ?? entry.place.phone);
  return { word, street: street.length >= 6 ? street : '', phone: phone.length === 10 ? phone : '' };
}

// Страница про нашу компанию: есть характерное слово из названия, улица или телефон из карточки.
function aboutCompany(page, markers) {
  return Boolean((markers.word && (' ' + page.text + ' ').includes(' ' + markers.word + ' ')) ||
    (markers.street && page.text.includes(markers.street)) || (markers.phone && page.digits.includes(markers.phone)));
}

function nameOnPage(page, name) {
  const words = normalized(name).split(' ').filter(word => word.length > 1);
  if (words.length < 2) return false;
  return page.text.includes(words.join(' ')) || page.text.includes(words[0] + ' ' + words.at(-1)) ||
    (page.text.includes(words.at(-1)) && page.text.includes(words[0]));
}

function quoteOnPage(page, quote) {
  const words = normalized(quote).split(' ').filter(Boolean).slice(0, 8);
  return words.length >= 3 && page.text.includes(words.join(' '));
}

// Разбор и проверка ответа одной компании. fetchPage подменяется в тестах.
export async function checkChatgptAnswer(entry, answerText, { fetchPage = fetchPublicPage, signal } = {}) {
  const parsed = parseChatgptAnswer(answerText);
  const base = { version: CHATGPT_VERSION, answer_digest: answerDigest(answerText), imported_at: new Date().toISOString() };
  if (parsed.error) return { ...base, parse_error: parsed.error };
  const data = parsed.data;
  const pages = new Map();
  const open = async value => {
    const url = cleanUrl(value);
    if (!url) return { check: 'no_url' };
    if (closedHost.test(hostName(url))) return { check: 'closed', url };
    if (!pages.has(url)) pages.set(url, fetchPage(url, signal).then(html => {
      if (!html) return null;
      const lines = pageLines(html).join('\n');
      return { text: ' ' + normalized(lines) + ' ', digits: lines.replace(/\D/g, '') };
    }).catch(() => null));
    const page = await pages.get(url);
    return page ? { check: 'opened', url, page } : { check: 'unavailable', url };
  };
  const markers = companyMarkers(entry);
  const verify = async (item, test) => {
    const result = await open(item.source_url);
    const verified = result.check === 'opened' && aboutCompany(result.page, markers) && test(result.page);
    return { verified, check: verified ? 'confirmed' : result.check === 'opened' ? 'not_on_page' : result.check, source_url: result.url ?? null };
  };
  const owners = [];
  for (const item of list(data.owners).filter(row => str(row.name))) {
    owners.push({ name: str(item.name), role: str(item.role) || null, quote: str(item.quote) || null,
      ...await verify(item, page => nameOnPage(page, item.name)) });
  }
  const phones = [];
  for (const item of list(data.phones).filter(row => digitsOf(row.number).length === 10)) {
    phones.push({ number: digitsOf(item.number), whose: str(item.whose) || null, quote: str(item.quote) || null,
      ...await verify(item, page => page.digits.includes(digitsOf(item.number))) });
  }
  const licenses = [];
  for (const item of list(data.licenses).filter(row => /\d{4,}/.test(String(row.number ?? '')))) {
    const number = String(item.number).match(/\d{4,}/)[0];
    licenses.push({ number, quote: str(item.quote) || null, ...await verify(item, page => page.digits.includes(number)) });
  }
  const teamItem = list(data.team)[0];
  const team = teamItem && str(teamItem.value) ? { value: str(teamItem.value), quote: str(teamItem.quote) || null,
    ...await verify(teamItem, page => quoteOnPage(page, teamItem.quote)) } : null;
  const russian = [];
  for (const item of list(data.russian).filter(row => str(row.evidence))) {
    russian.push({ evidence: str(item.evidence), quote: str(item.quote) || null, ...await verify(item, page => quoteOnPage(page, item.quote)) });
  }
  // Кого ChatGPT отнёс к другой компании. Опровержение по ссылке программа не проверяет: в отчёте это «по ChatGPT, не проверено».
  const notOwners = list(data.not_owners).filter(row => str(row.name)).map(item => ({ name: str(item.name), reason: str(item.reason) || null,
    quote: str(item.quote) || null, source_url: cleanUrl(item.source_url), verified: false, check: 'not_checked' }));
  return { ...base, owners, phones, licenses, team, russian, not_owners: notOwners, notes: str(data.notes) || null };
}

// Разбирает все непустые ответы, проверяет ссылки и кладёт результат в companies/<id>/chatgpt.json.
// Неизменённые ответы повторно не проверяются.
export async function importChatgptAnswers(folder, entries, { fetchPage = fetchPublicPage, signal, log = console.log } = {}) {
  const directory = join(folder, CHATGPT_FOLDER);
  const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8').catch(() => 'null'));
  if (!index) throw new Error('Сначала подготовьте запросы: --chatgpt-prompts.');
  const byId = new Map(entries.map(entry => [entry.place.place_id, entry]));
  const stats = { answered: 0, checked: 0, unchanged: 0, parse_errors: 0 };
  const work = index.companies.map(item => async () => {
    const entry = byId.get(item.place_id);
    if (!entry || signal?.aborted) return;
    const answer = await readFile(join(directory, item.base + ' - ответ.txt'), 'utf8').catch(() => '');
    if (!answer.trim()) return;
    stats.answered++;
    const path = join(folder, 'companies', item.place_id, 'chatgpt.json');
    const cached = JSON.parse(await readFile(path, 'utf8').catch(() => 'null'));
    if (cached?.version === CHATGPT_VERSION && cached.answer_digest === answerDigest(answer)) {
      stats.unchanged++;
      entry.chatgpt = cached;
      return;
    }
    const result = await checkChatgptAnswer(entry, answer, { fetchPage, signal });
    if (result.parse_error) stats.parse_errors++;
    else stats.checked++;
    await writeFile(path, JSON.stringify(result, null, 2), 'utf8');
    entry.chatgpt = result;
    log('ChatGPT · ' + item.base + ': ' + (result.parse_error ? 'не разобран, ' + result.parse_error :
      'владельцев ' + result.owners.length + ', подтверждено ' + result.owners.filter(row => row.verified).length));
  });
  for (let start = 0; start < work.length; start += 4) await Promise.all(work.slice(start, start + 4).map(run => run()));
  return stats;
}
