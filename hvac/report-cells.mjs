import { nameClassKey } from './name-classes.mjs';
import { chatgptRussianSources, companyNames, companyNamesCount, companyRussianFor } from './company-russian.mjs';
import { chatgptNotOwners, isChatgptNotOwner, ownerCandidates, finalOwnerNames, ownerSentences, ownersDetail, hostOf } from './report-owners.mjs';

export const contactRole = { owner: 'владелец', decision_maker: 'руководитель', company: 'общий' };
export const text = value => String(value ?? '—').replace(/[\r\n]+/g, ' ').replace(/[<>]/g, '').replace(/\|/g, '\\|');
export const contact = research => research?.contacts?.find(item => item.contact_id === research.preferred_phone?.contact_id);
// Колонки по именам техников: отзывов с именем, число имён, доля явно русских (и вместе с двусмысленными).
export function nameColumns(metric) {
  if (!metric) return { reviews: '—', count: '—', share: '—' };
  const share = !metric.named_records_count ? '—' : !metric.name_classes_complete ? 'не классифицировано' :
    metric.russian_names_count + ' (' + metric.russian_names_pct + '%), с двусмысл. ' + metric.russian_or_ambiguous_names_pct + '%';
  return { reviews: String(metric.reviews_with_technician_names ?? '—'), count: String(metric.named_records_count ?? '—'), share };
}

const classTitle = { russian: 'явно русские', ambiguous: 'двусмысленные', other: 'прочие' };

export function nameLine(research) {
  const metric = research.name_metrics[0];
  if (!metric.named_records_count) return 'в выборке не названы.';
  const groups = ['russian', 'ambiguous', 'other'].map(type => [type, research.technician_name_records
    .filter(record => record.name_class === type).map(record => text(record.normalized_name))]).filter(([, names]) => names.length);
  const unclassified = metric.unclassified_names_count ? ', не классифицировано ' + metric.unclassified_names_count : '';
  return metric.named_records_count + ' в ' + metric.reviews_with_technician_names + ' отзывах' +
    (metric.name_classes_complete ? ', явно русских ' + metric.russian_names_pct + '%' : '') + unclassified +
    (groups.length ? '. ' + groups.map(([type, names]) => classTitle[type] + ': ' + names.join(', ')).join('; ') : '') + '.';
}

export function workforce(research) {
  const size = research?.scale?.current_team_size;
  const minimum = research?.scale?.recent_same_job_minimum ?? research?.scale?.observed_same_job_minimum;
  if (!size) return minimum != null ? 'штат неизвестен, на одном заказе ≥' + minimum : 'штат неизвестен';
  const range = size.min === size.max ? size.min : size.min + '–' + size.max;
  const scope = size.scope === 'technicians' ? 'техников' : 'всего сотрудников';
  return range + ' ' + scope + (size.kind === 'estimated' ? ' (оценка)' : size.kind === 'self_reported' ? ' (со слов компании)' : '');
}

// Итоговая таблица для заказчика: ровно эти колонки, остальное — во внутренних разделах.
export const finalColumns = ['Имя', 'Категория', 'Команда', 'Отзывы', 'Техников за год', '% предполагаемых русскоязычных техников', 'Владелец',
  'Первичная оценка (1–5)', 'Jev по всем отзывам (1–5)', 'Анализ'];

// Номера лицензий, которые быстрая проверка нашла в реестре или справочниках.
export function licenseSentence(entry) {
  const numbers = new Set();
  for (const person of entry.quick_owner?.people ?? []) {
    for (const match of String(person.source ?? '').matchAll(/лицензи\S*\s+(?:CA\s+)?#?\s*(\d{4,})/gi)) numbers.add(match[1]);
  }
  for (const item of entry.chatgpt?.licenses ?? []) if (item.verified && item.number) numbers.add(String(item.number).replace(/^#/, ''));
  if (!numbers.size) return '';
  return (numbers.size > 1 ? 'Лицензии CSLB: ' : 'Лицензия CSLB ') + [...numbers].map(number => '#' + number).join(', ') + '.';
}

const phoneDigits = value => String(value ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
export const prettyPhone = value => {
  const digits = phoneDigits(value);
  return digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : String(value ?? '');
};
function contactSource(item, research) {
  const ids = item.source_ids ?? [];
  if (ids.some(id => /google/i.test(id))) return 'Google';
  const source = (research?.sources ?? []).find(row => ids.includes(row.source_id));
  if (source?.company_official) return 'сайт компании';
  return hostOf(source?.url) || null;
}

// Телефоны для «Анализа»: сначала номер из карточки Google, потом другие полные номера из анализа,
// номера владельца с высоким или средним доверием и номера из ответа ChatGPT, подтверждённые страницей.
export function phoneSentence(entry, { sources = true } = {}) {
  const { place, research } = entry;
  const view = research ?? entry.owner_view;
  const seen = new Set();
  const items = [];
  const add = (value, label) => {
    const digits = phoneDigits(value);
    if (digits.length !== 10 || seen.has(digits)) return;
    seen.add(digits);
    items.push(prettyPhone(digits) + (label ? ' (' + label + ')' : ''));
  };
  const withSource = (who, source) => (sources ? [who, source] : [who]).filter(Boolean).join(', ') || null;
  add(entry.place_details?.phone ?? place.phone, withSource(null, 'Google'));
  if (entry.owners?.codex) {
    for (const item of view?.owner_phones ?? []) {
      if (item.confidence === 'company') add(item.normalized_value, withSource(
        item.verification === 'page_verified' ? 'общий' : 'общий, по данным Codex', hostOf(item.source_url)));
    }
  }
  const people = new Map((research?.people ?? []).map(person => [person.person_id, person.full_name]));
  for (const item of (research?.contacts ?? []).filter(row => row.type === 'phone')) {
    const who = item.role === 'company' ? null : (people.get(item.person_id) ?? contactRole[item.role] ?? null);
    add(item.normalized_value ?? item.raw_value, withSource(who, contactSource(item, research)));
  }
  for (const item of (view?.owner_phones ?? []).filter(row => ['high', 'medium'].includes(row.confidence))) {
    add(item.normalized_value, withSource(item.person_name ?? 'владелец', hostOf(item.source_url)));
  }
  for (const item of (entry.chatgpt?.phones ?? []).filter(row => row.verified)) {
    add(item.number, withSource(item.whose, 'ChatGPT, ' + (hostOf(item.source_url) || 'источник')));
  }
  const gone = entry.place_details?.status === 'not_found' ? 'Карточки больше нет в Google' +
    (sources ? ' (проверено ' + String(entry.place_details.checked_at).slice(0, 10) + ').' : '.') : '';
  if (!items.length) return ('Телефон не найден. ' + gone).trim();
  if (gone) return gone + ' Телефон: ' + items[0] + (items.length > 1 ? '; ещё ' + items.slice(1).join('; ') : '') + '.';
  return 'Телефон: ' + items[0] + (items.length > 1 ? '; ещё ' + items.slice(1).join('; ') : '') + '.';
}

// Вывод для «Анализа»: подтверждённое ChatGPT уже попало во владельцев и телефоны, здесь — только что осталось проверить руками.
export function chatgptConclusion(entry) {
  const answer = entry.chatgpt;
  if (!answer || answer.parse_error) return answer?.parse_error ? 'Ответ ChatGPT не разобран.' : '';
  // Не страница с опровержением, а закрытая или не открывшаяся ссылка — это проверяет человек.
  const unchecked = item => !item.verified && ['closed', 'unavailable'].includes(item.check);
  // Человек, уже подтверждённый другой ссылкой из того же ответа, повторно не считается.
  const confirmed = new Set((answer.owners ?? []).filter(item => item.verified).map(item => nameClassKey(item.name)));
  const owners = new Set((answer.owners ?? []).filter(item => unchecked(item) && !confirmed.has(nameClassKey(item.name)))
    .map(item => nameClassKey(item.name)));
  // Номера, уже названные в «Телефоне», повторно не выводятся.
  const known = new Set((phoneSentence(entry, { sources: false }).match(/\(\d{3}\) \d{3}-\d{4}/g) ?? []).map(phoneDigits));
  const phones = (answer.phones ?? []).filter(item => unchecked(item) && !known.has(phoneDigits(item.number)));
  const russian = (answer.russian ?? []).filter(unchecked);
  // Телефон, который ChatGPT приписал человеку из колонки «Владелец», — главное для звонка: выводится номером.
  const ownerOf = item => ownerCandidates(entry).find(person => {
    const surname = nameClassKey(person.name).split(' ').at(-1);
    return surname?.length >= 3 && nameClassKey(item.whose ?? '').split(' ').includes(surname);
  });
  const ownerPhones = phones.filter(ownerOf);
  const otherPhones = phones.filter(item => !ownerOf(item));
  const shown = new Set(ownerCandidates(entry).map(person => nameClassKey(person.name)));
  const otherOwners = (answer.owners ?? []).filter(item => owners.has(nameClassKey(item.name)) && !shown.has(nameClassKey(item.name)) &&
    !isChatgptNotOwner(entry, item.name));
  const lower = text => String(text ?? '').trim().replace(/\.$/, '').replace(/^[А-ЯЁ](?=[а-яё\s])/, letter => letter.toLowerCase());
  const notOwners = chatgptNotOwners(entry);
  const parts = [];
  if (ownerPhones.length) parts.push('По ChatGPT, телефоны владельцев: ' + ownerPhones.map(item =>
    ownerOf(item).name + ' ' + prettyPhone(item.number)).join('; ') + '.');
  if (russian.length) parts.push('По ChatGPT, русский язык указан: ' + russian.map(item => lower(item.evidence)).join('; ') + '.');
  if (otherPhones.length) parts.push('Ещё номера по ChatGPT: ' + otherPhones.map(item => prettyPhone(item.number) +
    (item.whose ? ' — ' + lower(item.whose) : '')).join('; ') + '.');
  if (otherOwners.length) parts.push('По ChatGPT, владельцем может быть ' + otherOwners.map(item => item.name +
    (item.role ? ' (' + lower(item.role) + ')' : '')).join(', ') + '.');
  if (answer.team?.value && unchecked(answer.team)) parts.push('По ChatGPT, команда: ' + lower(answer.team.value) + '.');
  if (notOwners.length) parts.push('По ChatGPT, к этой компании не относятся: ' + notOwners.map(item => item.name +
    (item.reason ? ' — ' + lower(item.reason) : '')).join('; ') + '.');
  if (!parts.length && answer.notes) parts.push('Заметка ChatGPT: ' + String(answer.notes).trim().replace(/\.?$/, '.'));
  return parts.join(' ');
}

// Итог ручного поиска в ChatGPT для листа «Основания». Неподтверждённое тоже показываем, но с пометкой: ChatGPT иногда выдумывает.
export function chatgptSentence(entry) {
  const answer = entry.chatgpt;
  if (!answer) return '';
  if (answer.parse_error) return 'Ответ ChatGPT не разобран: ' + answer.parse_error + '.';
  const mark = item => item.verified ? 'подтверждено ' + (hostOf(item.source_url) || 'страницей') :
    item.check === 'closed' ? 'страницу ' + (hostOf(item.source_url) || '') + ' программа не открывает, проверить вручную' :
    item.check === 'unavailable' ? 'ссылка не открылась' : item.check === 'not_on_page' ? 'на странице по ссылке этого нет' : 'без ссылки';
  const parts = [];
  if (answer.owners?.length) parts.push('владельцы ' + answer.owners.map(item => item.name + (item.role ? ' (' + item.role + ')' : '') +
    ' — ' + mark(item)).join('; '));
  if (answer.team?.value) parts.push('команда ' + answer.team.value + ' — ' + mark(answer.team));
  if (answer.russian?.length) parts.push('русский язык: ' + answer.russian.map(item => item.evidence + ' — ' + mark(item)).join('; '));
  const unverifiedPhones = (answer.phones ?? []).filter(item => !item.verified);
  if (unverifiedPhones.length) parts.push('телефоны без подтверждения: ' + unverifiedPhones.map(item =>
    prettyPhone(item.number) + (item.whose ? ' (' + item.whose + ')' : '') + ' — ' + mark(item)).join('; '));
  // Заметка ChatGPT бывает важнее найденного: например, что найденный владелец относится к другой компании.
  if (answer.notes) parts.push('заметка ChatGPT: ' + answer.notes.replace(/\.$/, ''));
  return parts.length ? 'По ChatGPT (поиск вручную): ' + parts.join('; ') + '.' : 'ChatGPT ничего не нашёл.';
}

// % для итоговой таблицы — одно число, чтобы колонку можно было сортировать. Расшифровка — в russianYearShare.
export function russianYearPct(metric) {
  if (!metric?.year_technicians_count || metric.year_unclassified_names_count === metric.year_technicians_count) return null;
  const total = metric.year_technicians_count;
  const russian = metric.year_russian_names_count ?? 0;
  const ambiguous = metric.year_ambiguous_names_count ?? 0;
  return Math.round((russian && ambiguous ? russian + ambiguous : russian) / total * 100);
}

export function russianYearShare(metric) {
  if (!metric || metric.year_technicians_count == null) return '—';
  const total = metric.year_technicians_count;
  if (!total) return '— (техников за год нет)';
  if (metric.year_unclassified_names_count === total) return '— (имена не классифицированы)';
  const russian = metric.year_russian_names_count ?? 0;
  const ambiguous = metric.year_ambiguous_names_count ?? 0;
  const pending = metric.year_unclassified_names_count ? ', не классифицировано ' + metric.year_unclassified_names_count : '';
  // Есть хоть одно точно русскоязычное имя — спорные (Alex, Serge) тоже считаются русскоязычными.
  // Нет ни одного — спорные в процент не идут, только упоминаются.
  if (russian && ambiguous) return Math.round((russian + ambiguous) / total * 100) + '% (' + russian + ' точно + ' + ambiguous + ' спорных из ' + total + pending + ')';
  const note = ambiguous ? ', спорных ' + ambiguous + ' не считаем: нет ни одного точного' : '';
  return metric.year_russian_names_pct + '% (' + russian + ' из ' + total + note + pending + ')';
}

const proposedKind = { self_reported: 'со слов компании или справочника', documented: 'по документу', estimated: 'оценка по отзывам и сайту' };

// Команда для итоговой таблицы — всегда число: проверенный штат, иначе оценка модели, иначе предложение модели,
// иначе минимум по отзывам (техники за год или бригада на одном заказе, не меньше 1). Все, кроме первого, — примерные.
// value — только число или диапазон для итоговой таблицы, basis — откуда оно (идёт на лист «Техники»).
export function teamParts(research) {
  if (!research) return { value: '—', basis: '' };
  const scale = research.scale ?? {};
  const proposed = scale.proposed_team_size;
  const estimate = research.team_estimate;
  const size = scale.current_team_size;
  if (size) return { value: String(size.min === size.max ? size.min : size.min + '–' + size.max),
    basis: (size.scope === 'technicians' ? 'техников' : 'всего сотрудников') +
      (size.kind === 'estimated' ? ', оценка' : size.kind === 'self_reported' ? ', со слов компании' : '') };
  if (estimate) return { value: String(estimate.max > estimate.min ? estimate.min + '–' + estimate.max : estimate.min),
    basis: estimate.basis ?? 'оценка' };
  if (!proposed) {
    const minimum = Math.max(1, scale.recently_named_technicians ?? 0, scale.recent_same_job_minimum ?? 0, scale.observed_same_job_minimum ?? 0);
    return { value: '≥' + minimum, basis: 'минимум по отзывам' };
  }
  const range = Number.isInteger(proposed.max) && proposed.max > proposed.min ? proposed.min + '–' + proposed.max :
    Number.isInteger(proposed.max) ? proposed.min : '≥' + proposed.min;
  return { value: String(range), basis: (proposed.scope === 'technicians' ? 'техников' : 'сотрудников') + ', ' +
    (proposedKind[proposed.kind] ?? 'оценка') + ', не перепроверено' };
}

export function finalTeam(research) {
  const { value, basis } = teamParts(research);
  return basis ? value + ' (' + basis + ')' : value;
}

// Начало колонки «Анализ»: где находится компания, по адресу из карточки Google.
// Без улицы (компания скрыла адрес и работает по району) — так и пишем, адрес не выдумываем.
export function locationSentence(place) {
  const name = place.name ?? place.place_id;
  const address = String(place.address ?? '').trim().replace(/\.$/, '');
  if (!address) return name + ': адрес в карточке Google не указан.';
  if (address.split(',').length < 3) return name + ' работает в районе ' + address + ', точный адрес в карточке Google скрыт.';
  return name + ' располагается по адресу ' + address + '.';
}

// «Анализ»: где компания и как с ней связаться, затем анализ модели, затем подробности о владельцах и лицензии.
// Анализ модели пишется до быстрых проверок и ChatGPT. Если владелец всё же назван, фраза «владелец не найден»
// без имён заменяется пояснением, чтобы «Анализ» не противоречил колонке «Владелец». Фразы с именами и подробностями остаются.
const ownerMissing = /владел[^.;:]*не (?:найден|установлен|назван|раскрыт|виден|видны|подтвержд|identified)|подтверждённого владельца нет/i;
// Убирается только часть предложения про владельца (до «;» или «, но»): «Владелец не назван; год основания 2019…» → «Год основания 2019…».
export function withoutOwnerContradiction(text, hasOwner) {
  if (!text || !hasOwner) return text;
  const contradicts = part => ownerMissing.test(part) &&
    !/\b[A-Z][a-z]+/.test(part.replace(/\b(?:CSLB|BBB|CA|SOS|DataSF|LinkedIn|Yelp|Google|About|Team)\b/g, ''));
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [text];
  return sentences.map(sentence => {
    if (!contradicts(sentence)) return sentence;
    const [, body, end] = sentence.match(/^([\s\S]*?)([.!?]*)$/);
    const parts = body.split(/(;|,\s+но\s)/);
    const kept = [];
    for (let i = 0; i < parts.length; i += 2) if (!contradicts(parts[i])) kept.push(parts[i].trim());
    if (!kept.length) return '';
    const rest = kept.join('; ');
    return ' ' + rest[0].toUpperCase() + rest.slice(1) + end;
  }).join('').replace(/\s{2,}/g, ' ').trim();
}

// Скобки, где модель только перечисляет источники («(сайт, BBB, CSLB)», «(по отзывам Yelp)») или называет служебные поля
// («(technicians_last_year.field = 0)»), — основания, а не вывод: в «Анализе» их нет, полный текст на листе «Основания».
// Скобка с чем-то ещё остаётся («(12 отзывов, около 9 лет)», «(President в одном справочнике)»), из неё убирается только имя поля
// («(4 отзыва из 5 за год в technicians_last_year)» → «(4 отзыва из 5 за год)»). Источником считается скобка, где каждое слово — источник.
const sourceWord = /^(?:сайт\S*|BBB|CSLB|Yelp|LinkedIn|Facebook|BuildZoom|SF|Chamber|of|Commerce|Diamond|Certified|Datanyze|DataSF|SOS|Google|Maps|профил\S*|справочник\S*|каталог\S*|реестр\S*|отзыв\S*|данным|согласно|по|из|на|в|и|[\w.-]+\.(?:com|org|net|gov))$/i;
const fieldName = /technicians_last_year|team_estimate|current_team_size|recent_same_job_minimum/;
const fieldValue = /^\s*(?:[\w.]+\s*(?:[:=]\s*[\d.]+)?\s*[,;:]?\s*)+$/;
const fieldMention = /\s+(?:(?:в|из|по)\s+)?[\w.]*(?:technicians_last_year|team_estimate|current_team_size|recent_same_job_minimum)[\w.]*(?:\s*[:=]\s*[\d.]+)?/g;
const sourceNote = inner => (fieldName.test(inner) && fieldValue.test(inner)) ||
  inner.split(/[,;]/).every(item => item.trim() && item.trim().split(/\s+/).every(word => sourceWord.test(word)));
export const withoutSourceNotes = value => value && String(value).replace(/\s*\(([^()]*)\)/g, (paren, inner) =>
  sourceNote(inner) ? '' : paren.replace(fieldMention, '')).replace(/\s+([.,;:)])/g, '$1');

// Анализ DeepSeek написан до ChatGPT. Если ChatGPT нашёл указание на русский язык, фраза «признаков русского нет» убирается,
// вывод ChatGPT идёт в конце «Анализа». Полный текст DeepSeek — на листе «Основания».
const russianMissing = /(?:признак|свидетельств|указани)[^.;]*русск[^.;]*\s(?:нет|не найден\S*|не обнаружен\S*|не выявлен\S*)(?![а-яё])/i;
export function withoutRussianContradiction(text, entry) {
  if (!text || !entry.chatgpt?.russian?.length) return text;
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [text];
  return sentences.filter(sentence => !russianMissing.test(sentence)).join('').replace(/\s{2,}/g, ' ').trim();
}

// Фраза анализа, которая только называет тех же владельцев («Владельцы — Ron Borisov и Ivan Tabak.»), повторяет начало «Анализа» и убирается.
// Фраза с чем-то ещё («…; Rose Ong указана ассистентом») остаётся.
export function withoutOwnerRepeat(text, names) {
  if (!text || !names.length) return text;
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [text];
  const repeat = clause => {
    if (!/владел|основател/i.test(clause)) return false;
    let rest = clause;
    for (const name of names) rest = rest.split(name).join('');
    return !/[A-Z][a-z]/.test(rest) && !rest.replace(/владел\S*|основател\S*|компани\S*|\sи\s|—|-|[\s.,:]/gi, ' ').trim();
  };
  return sentences.map(sentence => {
    const [, body, end] = sentence.match(/^([\s\S]*?)([.!?]*)$/);
    const kept = body.split(';').filter(clause => !repeat(clause));
    if (kept.length === body.split(';').length) return sentence;
    if (!kept.length) return '';
    const text = kept.join(';').trim();
    return ' ' + text[0].toUpperCase() + text.slice(1) + end;
  }).join('').replace(/\s{2,}/g, ' ').trim();
}

// Текст DeepSeek для «Анализа» после четырёх правок выше. Сколько карточек правлено, пишется в ограничения отчёта.
const cleanAnalysis = (entry, people = ownerCandidates(entry)) => withoutRussianContradiction(withoutOwnerRepeat(withoutSourceNotes(
  withoutOwnerContradiction(entry.research.team_analysis ?? null, people.length > 0)), people.map(person => person.name)), entry);
export const analysisEdited = entry => Boolean(entry.research?.team_analysis) && cleanAnalysis(entry) !== entry.research.team_analysis.trim();

// «Анализ» идёт от надёжного к менее надёжному, без пометок о доверии: карточка Google, телефоны и лицензия, подтверждённые владельцы;
// затем выводы DeepSeek по отзывам и сайту; затем неподтверждённые владельцы; в конце — то, что нашёл только ChatGPT, со словами «по ChatGPT».
export function analysisCell(entry, nameClasses = null) {
  const { research, place } = entry;
  const people = ownerCandidates(entry);
  const owners = ownerSentences(entry);
  const analysis = research ? cleanAnalysis(entry, people) : 'Анализ не выполнен.';
  // Владельца нет: если анализ уже говорит «владелец не найден», своё «не установлен» не повторяем.
  const noOwner = !people.length && !ownerMissing.test(analysis ?? '') ? 'Владелец не установлен.' : '';
  return [locationSentence(place), phoneSentence(entry, { sources: false }), licenseSentence(entry), owners.confirmed, analysis,
    owners.unconfirmed, noOwner, chatgptConclusion(entry)].filter(Boolean).join(' ');
}

// Строка листа «Основания»: откуда взяты выводы «Анализа».
// «Первичная оценка» (1–5): оценка Jev компании по всем её именам; writeReport кладёт кэш в entry.company_russian_scores.
// Если у пайплайна имён нет, берётся оценка Jev по именам, которые скрипт нашёл в тексте отзывов за год без ИИ (файл regex-jev.json
// в папке прогона, кладёт writeReport в entry.regex_jev). В ячейке и в ограничениях это помечено отдельно.
const regexJev = entry => companyNamesCount(companyNames(entry)) ? null : entry.regex_jev ?? null;
export const primaryScore = entry => companyRussianFor(entry.company_russian_scores, entry)?.score ?? regexJev(entry)?.score ?? null;

// Что видел Jev для «Первичной оценки»: оценка с уверенностью и все переданные имена.
export function primaryDetail(entry) {
  const names = companyNames(entry);
  const regex = regexJev(entry);
  if (regex) return regex.score + ' из 5 (уверенность ' + (regex.confidence ?? '?') + '). Имена нашёл скрипт по тексту отзывов за год, без ИИ: ' +
    'роли неизвестны, варианты одного имени не склеены, возможны слова-мусор. Jev видел (имя ×отзывов): ' + (regex.names ?? []).join(', ') + '.';
  if (!companyNamesCount(names)) return 'Имён нет, оценивать нечего.';
  const jev = companyRussianFor(entry.company_russian_scores, entry);
  const groups = [
    ['владельцы', names.owners.map(person => person.name)],
    ['ещё из поиска владельца', names.others.map(person => person.name + (person.role ? ' (' + person.role + ')' : ''))],
    ['сотрудники за год', names.staff.map(person => person.name + ' (' + ({ field: 'выезд', office: 'офис' }[person.role] ?? 'роль неясна') +
      (person.mentions ? ', ' + person.mentions : '') + ')')],
    ['только в старых отзывах', names.older.map(person => person.name)],
    ['по ChatGPT (не проверено) русский язык указан на', chatgptRussianSources(entry)],
  ].filter(([, list]) => list.length);
  return (jev ? jev.score + ' из 5 (уверенность ' + (jev.confidence ?? '?') + '). ' : 'Не оценено. ') +
    'Jev видел: ' + groups.map(([label, list]) => label + ': ' + list.join(', ')).join('; ') + '.';
}

export function groundsRow(entry, nameClasses = null) {
  const owners = ownersDetail(entry, nameClasses);
  return { company: entry.place.name ?? entry.place.place_id, owners, primary: primaryDetail(entry), phones: phoneSentence(entry), chatgpt: chatgptSentence(entry),
    analysis: entry.research?.team_analysis ?? 'Анализ не выполнен.' };
}

// Значения итоговой таблицы. «%» — число (null, если техников за год нет), «Владелец» — только имена через запятую.
export function finalRow(entry, nameClasses = null) {
  const { research, place, reviews } = entry;
  return [
    place.name ?? place.place_id,
    place.category ?? '—',
    teamParts(research).value,
    reviews?.google_review_count ?? place.google_review_count ?? '—',
    research?.scale?.recently_named_technicians ?? '—',
    research ? russianYearPct(research.name_metrics?.[0]) : null,
    finalOwnerNames(entry).join(', ') || '—',
    primaryScore(entry),
    entry.raw_jev?.score ?? null,
    analysisCell(entry, nameClasses),
  ];
}
