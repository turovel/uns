import { nameClassKey } from './name-classes.mjs';

export function ownershipLabel(person) {
  const disclosure = person.role_evidence?.find(item => item.kind === 'ownership_disclosure' &&
    ['confirmed', 'quoted'].includes(item.status));
  const main = person.role_evidence?.find(item => ['owner', 'ownership_disclosure'].includes(item.kind));
  if (main?.identity === 'name_only') return 'кандидат: источник совпал с карточкой только по названию' +
    (main.kind === 'ownership_disclosure' ? ', доля ≥ ' + main.minimum_voting_interest_pct + '%' : '');
  if (disclosure) return 'заявлена доля ≥ ' + disclosure.minimum_voting_interest_pct + '%' +
    (disclosure.status === 'quoted' ? ', по цитате модели' : '');
  return { reported: 'указан владельцем', quoted: 'владелец по цитате модели, страница не перепроверена',
    candidate: 'кандидат', historical: 'бывшее упоминание' }[person.owner_evidence_status] ?? 'владелец';
}

const ownerRank = { confirmed: 5, reported: 4, quoted: 3, candidate: 2 };

// Заглушка модели вместо имени («Unknown / not publicly disclosed», «NOT IDENTIFIED — owner…»): это не человек.
export const placeholderName = name => /^\s*(?:unknown|not identified|not publicly|undisclosed|n\/a)\b/i.test(String(name ?? ''));

// Все текущие владельцы с источником, от самых надёжных к кандидатам. Никого не прячем: уровень доверия виден в подписи.
export function ownerList(research) {
  return (research?.people ?? []).filter(person => ownerRank[person.owner_evidence_status] && !placeholderName(person.full_name))
    .sort((a, b) => ownerRank[b.owner_evidence_status] - ownerRank[a.owner_evidence_status]);
}

export const ownerWords = /\b(?:owner|co-owner|founder|proprietor|president|ceo|qualifying individual|voting stock)\b/i;

// Поиск назвал человека владельцем, но ни один источник не привязан к карточке (другое название, другой город).
// Не прячем: показываем отдельной строкой, чтобы проверить вручную.
export function unlinkedOwners(research) {
  return (research?.people ?? []).filter(person => !ownerRank[person.owner_evidence_status] && !placeholderName(person.full_name) &&
    person.owner_evidence_status !== 'historical' && ownerWords.test([person.exact_roles, person.ownership_status].flat().join(' ')) &&
    // «unverified»/«unknown» — непроверенный владелец, его показываем; отбрасываем только явное «не владелец».
    !/not[_ ]+(?:an?[_ ]+|the[_ ]+)?owner|no[_ ]+ownership|non[_-]?owner|excluded|different[_ ]+company|unrelated/i.test(String(person.ownership_status ?? '')));
}

const nameTag = { russian: 'русскоязычное имя', ambiguous: 'возможно русскоязычное имя' };
const personKey = name => {
  const words = nameClassKey(name).split(' ').filter(word => !['jr', 'sr', 'ii', 'iii'].includes(word));
  // Имя + фамилия по первой букве имени: Mathew/Matthew Ruffer и Robert W./Robert William Burkett — один человек.
  return words.length > 1 ? words[0][0] + ' ' + words.at(-1) : words[0] ?? '';
};

// Кого ChatGPT отнёс к другой компании (поле not_owners). Не проверено программой, но такие люди не идут ни в «Владелец»,
// ни в «Первичную оценку»: остаются только на листах «Анализ» и «Основания» с пометкой. Подтверждённый страницей владелец не исключается.
export function chatgptNotOwners(entry) {
  const answer = entry.chatgpt;
  if (!answer?.not_owners?.length) return [];
  const verified = new Set((answer.owners ?? []).filter(item => item.verified).map(item => personKey(item.name)));
  return answer.not_owners.filter(item => item.name && !verified.has(personKey(item.name)));
}
export const isChatgptNotOwner = (entry, name) => chatgptNotOwners(entry).some(item => personKey(item.name) === personKey(name));
const notOwnersTail = entry => {
  const items = chatgptNotOwners(entry);
  return items.length ? ' По ChatGPT (не проверено), не владельцы этой компании: ' + items.map(item => item.name +
    (item.reason ? ' — ' + item.reason.replace(/\.$/, '') : '')).join('; ') + '.' : '';
};

// Люди для колонки «Владелец»: владельцы из поиска (все, без обрезки), затем руководство из быстрой проверки BBB.
// Совпавший с владельцем человек из BBB не дублируется: его должность в BBB дописывается к подписи владельца.
export function ownerCandidates(entry) {
  const view = entry.research ?? entry.owner_view;
  const people = ownerList(view).map(person => {
    const label = ownershipLabel(person);
    return { name: person.full_name, labels: person.owner_evidence_status === 'confirmed' && person.ownership_evidence_type === 'owner' ? [] : [label],
      confirmed: person.owner_evidence_status === 'confirmed' && !label.startsWith('кандидат') };
  });
  if (!people.length) people.push(...unlinkedOwners(view).map(person => ({ name: person.full_name, labels: ['не привязан'], confirmed: false })));
  const quick = entry.quick_owner;
  // Владельцы из ответа ChatGPT, которых подтвердила открытая программой страница.
  for (const person of (entry.chatgpt?.owners ?? []).filter(item => item.verified)) {
    const label = 'ChatGPT' + (person.role ? ': ' + person.role : '') + (hostOf(person.source_url) ? ', ' + hostOf(person.source_url) : '');
    const same = people.find(item => personKey(item.name) === personKey(person.name));
    if (same) { same.labels.push(label); same.confirmed = true; }
    else people.push({ name: person.name, labels: [label], confirmed: true });
  }
  for (const person of quick?.people ?? []) {
    const fromBbb = /bbb/i.test(person.source ?? 'BBB');
    // «CSLB (лицензия CA #629538, через tradesp» → «CSLB»: номер лицензии выносится отдельной фразой в «Анализ».
    const label = (String(person.source ?? 'BBB').split('(')[0].trim() || 'BBB') + (person.title ? ': ' + person.title : '') +
      (fromBbb && quick.match === 'probable' ? ', профиль совпал только по названию' : '');
    const same = people.find(item => personKey(item.name) === personKey(person.name));
    const confirmed = quick.match === 'confirmed';
    if (same) { if (!same.labels.includes(label)) same.labels.push(label); same.confirmed ||= confirmed; }
    else people.push({ name: person.name, labels: [label], confirmed });
  }
  return people.filter(person => person.name && !isChatgptNotOwner(entry, person.name));
}

export function ownerCell(entry, nameClasses = null) {
  return ownerCandidates(entry).map(person => {
    const tag = nameTag[nameClasses?.[nameClassKey(person.name)]?.class];
    const labels = [...person.labels, ...(tag ? [tag] : [])];
    return person.name + (labels.length ? ' (' + labels.join('; ') + ')' : '');
  }).join(', ') || '—';
}

// Колонка «Владелец» в итоговой таблице: только имена, подробности — в «Анализе».
export function finalOwnerNames(entry) {
  return ownerCandidates(entry).map(person => person.name);
}

// Владельцы для «Анализа» без пометок о доверии: подтверждённые идут в начало («Владелец — X.»),
// неподтверждённые — после выводов по отзывам («Возможно, владелец — Y.»). Основания — на листе «Основания».
const listNames = names => names.length > 1 ? names.slice(0, -1).join(', ') + ' и ' + names.at(-1) : names[0];
export function ownerSentences(entry) {
  const people = ownerCandidates(entry);
  const confirmed = people.filter(person => person.confirmed).map(person => person.name);
  const unconfirmed = people.filter(person => !person.confirmed).map(person => person.name);
  return {
    confirmed: confirmed.length ? (confirmed.length > 1 ? 'Владельцы — ' : 'Владелец — ') + listNames(confirmed) + '.' : '',
    unconfirmed: unconfirmed.length ? 'Возможно, ' + (confirmed.length ? 'также ' : '') + (unconfirmed.length > 1 ? 'владельцы — ' : 'владелец — ') +
      listNames(unconfirmed) + '.' : '',
  };
}

// Основания по владельцам для листа «Основания»: роль, источник, уровень доверия и класс имени из общей классификации.
export function ownersDetail(entry, nameClasses = null) {
  const people = ownerCandidates(entry);
  if (!people.length) return 'Владелец не установлен.' + notOwnersTail(entry);
  const parts = people.map(person => {
    const tag = nameTag[nameClasses?.[nameClassKey(person.name)]?.class];
    const labels = [...person.labels, ...(tag ? [tag] : [])];
    return person.name + (labels.length ? ' (' + labels.join('; ') + ')' : '');
  });
  return (people.length > 1 ? 'Владельцы и руководство: ' : 'Владелец: ') + parts.join(', ') + '.' + notOwnersTail(entry);
}

export const hostOf = value => { try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return ''; } };
