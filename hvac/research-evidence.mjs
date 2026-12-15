import { reviewAgeDays } from './workforce-research.mjs';
import { personById, roleBearingCitation, supportedPeople } from './ownership.mjs';
import { hostName, peopleSearchHost } from './owner-source-verification.mjs';
import { recordClass } from './name-classes.mjs';

export const SAMPLE_TARGET = 100;
// Пороги отбора из prompt.base.md: рейтинг строго выше, именных записей не меньше. Отчёт и ограничения берут их отсюда.
export const SELECTION = { rating_gt: 4, min_named_records: 5 };
// Потолок выборки за год: больше отзывов не помещается в один запрос модели. Срабатывание пишется в ограничения отчёта.
export const SAMPLE_YEAR_CAP = 300;
export const rows = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
const clean = value => typeof value === 'string' ? value.normalize('NFKC').replaceAll(/[’‘]/g, "'").replace(/\s+/g, ' ').trim() : '';
const normalize = value => clean(value).toLocaleLowerCase('en');
export const nameKey = value => normalize(value).replace(/[^\p{L}\p{M}]+/gu, ' ').trim();
const labelKey = value => normalize(value).replace(/[^\p{L}\p{M}\d]+/gu, ' ').trim();
const unique = values => [...new Set(values.filter(Boolean))];
export const has = (text, excerpt) => normalize(excerpt).length > 2 && normalize(text).includes(normalize(excerpt));
const russianText = /[а-яё]{2,}/i;
const languageContext = /\b(?:in russian|russian[- ]speaking|speaks? russian|russian (?:language|support|speaker|available)|(?:languages?|fluent)[\s:,\p{L}]{0,40}\brussian)\b|говор\p{L}* по-русски|(?:на|по) русск\p{L}*|русский язык/iu;
const wrongContext = /\brussian hill\b|(?:do(?:es)? not|doesn’t|doesn't|doesnt|cannot|can't|didn't|did not|no one)\s+(?:understand|speak|offer|provide)\b/i;
const technicalRoles = new Set(['confirmed_technician', 'possible_technician']);
const directTypes = new Set(['self_declared', 'observed', 'reviewer_reported', 'company_claim']);
const directSubjects = new Set(['owner', 'technician', 'company_service', 'unknown']);
const ownerRole = /\b(?:owner|co-owner|sole proprietor|owns|owned by)\b|владелец|владеет/i;
const businessPhone = /\b(?:owner|direct|office|business|company|work|sales|contact|service|mobile|phone|call|tel)\b/i;
const crewRoles = /\b(?:tech\w*|installer\w*|crew|workers?|forem[ae]n|engineer\w*|mechanic\w*)\b|техник|мастер|бригад/i;
const numberWords = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');
const nameForms = 'maks stas sasha kolya dima misha pasha vova volodya slava zhenya serge stass yura yuriy alyosha lyosha kostya dmitrii aleksei ilya aleksandr oleksandr oleksii maksim maxim oleg stanislav'.split(' ');

export function dictionaryFrom(prompt) {
  const section = prompt.split(/следующий стартовый словарь v1/i)[1]?.split(/Сопоставляй целое выделенное имя/i)[0] ?? '';
  return Object.fromEntries([...section.matchAll(/^([А-ЯЁ][а-яё]+): ([^\r\n]+)/gm)]
    .map(([, canonical, spellings]) => [canonical, [canonical, ...spellings.split(',').map(word => word.trim())]]));
}

export function observedAge(record, asOf) {
  const timestamp = Date.parse(record?.published_at ?? '');
  if (Number.isFinite(asOf) && Number.isFinite(timestamp)) return (asOf - timestamp) / 86400000;
  return reviewAgeDays(record?.review_age?.replace(/^(?:edited|изменено)[\s:·]+/i, ''));
}

export function makeReviewSample(reviewExport) {
  const seen = new Set();
  const records = [];
  for (const [index, raw] of (reviewExport?.reviews ?? []).entries()) {
    const external = raw.review_id ?? null;
    if (external && seen.has(external)) continue;
    if (external) seen.add(external);
    records.push({
      review_id: 'r' + (index + 1), external_id: external, rating: raw.rating ?? null,
      published_at: raw.published_at ?? null, review_age: raw.review_age ?? null,
      review_text: raw.review_text?.trim() || null, owner_response: raw.owner_response_text?.trim() || null,
      owner_response_translated: Boolean(raw.owner_response_translated),
      ...(raw.review_text_incomplete && { review_text_incomplete: true }),
      ...(raw.owner_response_incomplete && { owner_response_incomplete: true }),
    });
  }
  const texts = records.filter(record => record.review_text);
  const asOf = Date.parse(reviewExport?.collected_on ?? '');
  const dated = texts.map(record => ({ record, age: observedAge(record, asOf) }));
  const canOrderByAge = reviewExport?.sort !== 'newest' && dated.length > 1 && dated.every(row => Number.isFinite(row.age));
  if (canOrderByAge) dated.sort((first, second) => first.age - second.age);
  // Выборка — 100 самых новых текстовых отзывов, но не меньше всех текстовых отзывов за последний год.
  const yearCount = dated.filter(row => Number.isFinite(row.age) && row.age <= 365).length;
  const take = Math.min(SAMPLE_YEAR_CAP, Math.max(SAMPLE_TARGET, canOrderByAge || reviewExport?.sort === 'newest' ? yearCount : 0));
  const chosen = dated.slice(0, take).map(row => row.record);
  const selectedIds = new Set(chosen.map(record => record.review_id));
  const other = records.filter(record => !selectedIds.has(record.review_id));
  const selection = reviewExport?.sort === 'newest' ? 'newest_text_reviews' :
    canOrderByAge ? 'newest_by_displayed_age' : 'available_order_text_reviews';
  const cutoffTie = canOrderByAge && dated.length > take && dated[take - 1].age === dated[take].age;
  const completeSample = reviewExport?.complete && (selection === 'newest_text_reviews' || texts.length <= take ||
    (canOrderByAge && !cutoffTie));
  return { records, chosen, other, selectedIds, selection, cutoffTie, target: take, yearCount,
    completeness: completeSample ? 'complete' : reviewExport ? 'partial' : 'unavailable' };
}

function urlKey(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (key.startsWith('utm_')) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function hostOf(value) {
  try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return null; }
}

function companyMatches(source, excerpts, place) {
  const domain = hostOf(place.website);
  if (domain && hostOf(source.url) === domain) return true;
  const phoneDigits = phone(place.phone)?.value?.slice(-10);
  const street = labelKey(place.address?.split(',')[0]).split(' ').slice(0, 3).join(' ');
  const company = nameKey(place.name);
  const locality = clean(place.address).split(',')[1]?.trim();
  return excerpts.some(excerpt => {
    if (phoneDigits && clean(excerpt).replace(/\D/g, '').includes(phoneDigits)) return true;
    if (/^\d+\s+\S+/.test(street) && isNamedIn(excerpt, street)) return true;
    return company.length >= 10 && isNamedIn(excerpt, place.name) && (!locality || isNamedIn(excerpt, locality));
  });
}

// Слова, по которым одну компанию не отличить от другой.
const genericWords = new Set('and the of co company inc llc corp corporation ltd services service repair repairs hvac heating air conditioning cooling ac plumbing refrigeration refrigerator appliance appliances sheet metal mechanical engineering contractors contractor home systems solutions san francisco bay area ca'.split(' '));

// Источник назван так же, как карточка (все значимые слова названия есть в тексте, заголовке или адресе страницы),
// но ни телефон, ни адрес, ни город не совпали. Владелец из такого источника — только кандидат.
function nameOnlyMatch(source, excerpts, place) {
  const words = labelKey(place.name).split(' ').filter(word => word.length > 1);
  if (!words.some(word => !genericWords.has(word)) || words.filter(word => !/^(?:and|the|of|co|inc|llc)$/.test(word)).length < 2) return false;
  let slug = '';
  try { slug = decodeURIComponent(new URL(source.url).pathname).replace(/[-_/.]+/g, ' '); } catch {}
  const haystack = ' ' + labelKey([source.title, slug, ...excerpts].filter(Boolean).join(' ')) + ' ';
  return words.filter(word => !/^(?:and|the|of)$/.test(word)).every(word => haystack.includes(' ' + word + ' '));
}

export function verifiedWebSources(proposed, citations, place, reportedWebsite) {
  const byUrl = new Map();
  for (const citation of citations) {
    const key = urlKey(citation.url);
    if (key) byUrl.set(key, [...(byUrl.get(key) ?? []), citation]);
  }
  const supplemental = [];
  const proposedUrls = new Set(rows(proposed).map(s => urlKey(s.url)).filter(Boolean));
  for (const [url, copies] of byUrl) {
    const citation = copies.find(item => roleBearingCitation(item));
    if (!citation || proposedUrls.has(url)) continue;
    supplemental.push({ source_id: 'role-citation-' + (supplemental.length + 1), url,
      title: citation.title ?? null, source_type: citation.source_type ?? 'web_retrieval', document_date: citation.document_date ?? null });
  }
  const ids = new Set();
  const matchedSources = rows(proposed).concat(supplemental).flatMap(source => {
    const matched = byUrl.get(urlKey(source.url)) ?? [];
    if (typeof source.source_id !== 'string' || source.source_id === 'google-maps' || ids.has(source.source_id)) return [];
    if (!urlKey(source.url)) return [];
    ids.add(source.source_id);
    const found = matched.find(item => has(item.content, source.evidence_excerpt));
    const level = matched.some(item => item.full_page) ? 'full_page' : (matched.length ? 'search_excerpt' : 'unverified');
    const excerpts = matched.map(item => item.content).filter(Boolean);
    const dated = matched.find(item => item.document_date);
    // Цитата модели со страницы, которую программа не смогла перескачать или получила урезанной.
    // Её не выбрасываем: она идёт отдельным уровнем доверия «по цитате модели».
    const quote = !found && clean(source.evidence_excerpt).length > 20 ? clean(source.evidence_excerpt) : null;
    const identity = companyMatches(source, excerpts, place) ||
      Boolean(quote && (companyMatches(source, [quote], place) || nameKey(place.name).length >= 6 && isNamedIn(quote, place.name)));
    const weak = !identity && nameOnlyMatch(source, [...excerpts, quote].filter(Boolean), place);
    return [{ ...source, url: urlKey(source.url), access_level: matched.length ? level : (quote ? 'model_quote' : level),
      source_type: matched.find(item => item.source_type)?.source_type ?? source.source_type,
      document_date: dated?.document_date ?? source.document_date ?? null,
      evidence_excerpt: found ? clean(source.evidence_excerpt) : null,
      evidence_verified: Boolean(found), retrieved: matched.length > 0, company_identity_matched: identity,
      company_identity: identity ? 'matched' : weak ? 'name_only' : null, excerpts,
      quoted_excerpts: quote ? [quote] : [],
    }];
  });
  const reportedHost = hostOf(reportedWebsite);
  const domain = hostOf(place.website) ?? (reportedHost && matchedSources.some(source =>
    hostOf(source.url) === reportedHost && source.company_identity_matched) ? reportedHost : null);
  return matchedSources.map(source => ({
    ...source, company_official: Boolean(domain && hostOf(source.url) === domain && source.company_identity_matched),
  }));
}

function matchingProof(item, reviewById, sourceById) {
  const quote = clean(item.excerpt);
  const ids = strings(item.source_ids).filter(id => sourceById.get(id)?.retrieved);
  const review = reviewById.get(item.review_id);
  const original = item.channel === 'owner_response' ? review?.owner_response : review?.review_text;
  if (review && has(original, quote)) return { excerpt: quote, review_ids: [review.review_id], source_ids: ['google-maps'] };
  const sources = ids.filter(id => sourceById.get(id).excerpts.some(text => has(text, quote)));
  if (sources.length) return { excerpt: quote, review_ids: [], source_ids: sources };
  return null;
}

export function isNamedIn(text, name) {
  const named = labelKey(name);
  return Boolean(named) && (' ' + labelKey(text) + ' ').includes(' ' + named + ' ');
}

function technicianRecords(output, chosenById, dictionary, nameClasses) {
  const byName = new Map();
  for (const record of rows(output.technician_name_records)) {
    if (!technicalRoles.has(record.role_status)) continue;
    const proofs = rows(record.evidence).map(evidence => matchingProof(evidence, chosenById, new Map())).filter(Boolean);
    const spellings = unique([...strings(record.observed_spellings), record.normalized_name])
      .filter(name => proofs.some(proof => isNamedIn(proof.excerpt, name)));
    if (!spellings.length) continue;
    const name = spellings.find(spelling => nameKey(spelling) === nameKey(record.normalized_name)) ?? spellings[0];
    const key = nameKey(name);
    if (!key) continue;
    const recognized = Object.entries(dictionary).find(([, forms]) => spellings.some(spelling =>
      forms.some(form => nameKey(spelling) === nameKey(form))));
    const previous = byName.get(key);
    const cites = [...(previous?.evidence ?? []), ...proofs];
    const reviewIds = unique(cites.flatMap(proof => proof.review_ids));
    byName.set(key, {
      ...record, name_record_id: previous?.name_record_id ?? 'tech-' + (byName.size + 1), sample_id: 'google-recent',
      normalized_name: name, observed_spellings: unique([...(previous?.observed_spellings ?? []), ...spellings]),
      review_ids: reviewIds, review_mentions_count: reviewIds.length, evidence: cites,
      role_status: previous?.role_status === 'confirmed_technician' ? previous.role_status : record.role_status,
      dictionary_match: Boolean(recognized || previous?.dictionary_match),
      matched_dictionary_entry: recognized?.[0] ?? previous?.matched_dictionary_entry ?? null,
    });
  }
  return [...byName.values()].map(record => {
    const found = recordClass(record, nameClasses);
    return { ...record, name_class: found?.class ?? null, name_class_reason: found?.reason ?? null };
  });
}

function languageData(output, reviewById, sourceById, technicians, people) {
  const confirmed = rows(output.language_evidence).flatMap((item, index) => {
    if (item.language !== 'ru' || !directSubjects.has(item.subject_type) || !directTypes.has(item.evidence_type) ||
        !['supported', 'conflicting'].includes(item.status)) return [];
    const proof = matchingProof(item, reviewById, sourceById);
    if (!proof) return [];
    const review = reviewById.get(item.review_id);
    const reply = item.channel === 'owner_response' && proof.review_ids.length &&
      !review?.owner_response_translated && russianText.test(proof.excerpt);
    const person = personById(people, item.subject_id);
    const matchOwner = (person?.owner_supported && isNamedIn(proof.excerpt, person.full_name)) ||
      (proof.review_ids.length && ownerRole.test(proof.excerpt));
    const subject = reply ? 'company_service' : item.subject_type === 'owner' && !matchOwner ? 'unknown' : item.subject_type;
    if (item.channel === 'owner_response' && review?.owner_response_translated) return [];
    if (!reply && (!languageContext.test(proof.excerpt) || (wrongContext.test(proof.excerpt) && item.status !== 'conflicting') ||
        (proof.review_ids.length && /^(?:i|we) (?:wrote|posted|published) (?:this|the|my|our) review\b/i.test(proof.excerpt)))) return [];
    return [{ ...item, ...proof, subject_type: subject, evidence_id: item.evidence_id ?? 'ru-direct-' + (index + 1) }];
  });
  const indirect = rows(output.language_indirect).flatMap(item => {
    if (!['name_form', 'russian_professional_context', 'russian_service_material'].includes(item.kind) ||
        !directSubjects.has(item.subject_type) || !['weak', 'moderate'].includes(item.strength)) return [];
    const proof = matchingProof(item, reviewById, sourceById);
    if (!proof || (item.kind === 'name_form' && (!isNamedIn(proof.excerpt, item.observed_value) ||
        ['alex', 'max', 'nick', 'sam'].includes(nameKey(item.observed_value))))) return [];
    if (item.kind !== 'name_form' && (!proof.source_ids.some(id => id !== 'google-maps') || !russianText.test(proof.excerpt))) return [];
    const person = personById(people, item.subject_id) ?? people.find(record => isNamedIn(proof.excerpt, record.full_name));
    const subject = item.subject_type === 'owner' && !person?.owner_supported
      ? (person?.decision_maker_supported ? 'decision_maker' : 'unknown') : item.subject_type;
    return [{ ...item, ...proof, subject_type: subject, strength: item.kind === 'name_form' ? 'weak' : item.strength }];
  });
  for (const technician of technicians) {
    // С классификацией имён косвенный признак дают только имена класса «явно русское»; без неё работает старый список форм.
    const candidate = technician.name_class !== null && technician.name_class !== undefined
      ? (technician.name_class === 'russian' ? technician.normalized_name : null)
      : technician.observed_spellings.find(spelling => nameForms.includes(nameKey(spelling))) ??
        (technician.dictionary_match ? technician.observed_spellings[0] : null);
    if (!candidate || indirect.some(record => record.subject_type === 'technician' && nameKey(record.observed_value) === nameKey(candidate))) continue;
    const proof = technician.evidence.find(item => isNamedIn(item.excerpt, candidate));
    if (proof) indirect.push({
      ...proof, kind: 'name_form', subject_type: 'technician', subject_id: technician.name_record_id,
      strength: 'weak', observed_value: candidate,
      reason: technician.name_class === 'russian' && technician.name_class_reason ? technician.name_class_reason
        : 'Написание или сокращение имени встречается в русскоязычной среде.',
      alternative: 'Форма имени также встречается у людей из других языковых сред.',
    });
  }
  const statusOf = predicate => {
    const relevant = confirmed.filter(predicate);
    if (relevant.some(row => row.status === 'conflicting')) return 'conflicting';
    if (relevant.some(row => row.status === 'supported')) return 'confirmed';
    return indirect.some(predicate) ? 'indirect_only' : 'unknown';
  };
  return { confirmed, indirect: indirect.map((item, index) => ({ ...item, evidence_id: 'ru-indirect-' + (index + 1) })),
    summary: { overall: statusOf(item => item.subject_type !== 'unknown'), owner: statusOf(item => item.subject_type === 'owner'),
      decision_maker: statusOf(item => item.subject_type === 'decision_maker'),
      technicians: statusOf(item => item.subject_type === 'technician'), company_service: statusOf(item => item.subject_type === 'company_service') } };
}

function phone(value) {
  const match = clean(value).match(/^(?:\+?1[\s.-]*)?\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})(?:\s*(?:ext\.?|x|#)\s*(\d{1,8}))?$/i);
  return match ? { value: '+1' + match[1] + match[2] + match[3], extension: match[4] ?? null } : null;
}

function contactsFor(output, place, sourceById, people) {
  const mainPhone = phone(place.phone);
  const contacts = rows(output.contacts).flatMap(item => {
    if (!item.public_business_contact || !['phone', 'email', 'official_form'].includes(item.type)) return [];
    const parsedPhone = phone(item.raw_value);
    let proof = matchingProof(item, new Map(), sourceById);
    if (!proof && parsedPhone && item.type === 'phone' && item.role === 'company') {
      for (const id of strings(item.source_ids)) {
        const source = sourceById.get(id);
        if (!source?.company_official) continue;
        const line = source.excerpts.flatMap(excerpt => excerpt.split(/\r?\n/)).find(value =>
          /(?:tel:|call|office|phone|\bSF\b|San Francisco|Peninsula)/i.test(value) &&
          value.replace(/\D/g, '').includes(parsedPhone.value.slice(-10)));
        if (line) {
          proof = { excerpt: clean(line), source_ids: [id], review_ids: [] };
          break;
        }
      }
    }
    if (!proof) return [];
    const official = proof.source_ids.some(id => sourceById.get(id)?.company_official);
    if (item.type === 'phone' && (!parsedPhone || !(businessPhone.test(proof.excerpt) || official && item.role === 'company') ||
        !proof.excerpt.replace(/\D/g, '').includes(parsedPhone.value.slice(-10)))) return [];
    if (item.type === 'email' && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.raw_value) || !has(proof.excerpt, item.raw_value))) return [];
    if (item.type === 'official_form' && (!urlKey(item.raw_value) || !proof.source_ids.some(id =>
        urlKey(sourceById.get(id).url) === urlKey(item.raw_value)))) return [];
    const person = personById(people, item.person_id);
    const shared = parsedPhone && mainPhone?.value === parsedPhone.value && mainPhone.extension === parsedPhone.extension;
    const direct = person?.decision_maker_supported && isNamedIn(proof.excerpt, person.full_name) && !shared;
    const role = direct ? (person.owner_supported ? 'owner' : 'decision_maker') : 'company';
    if (item.role !== 'company' && !direct && !shared) return [];
    return [{ ...item, ...proof, role, person_id: direct ? item.person_id : null,
      normalized_value: parsedPhone?.value ?? clean(item.raw_value), extension: parsedPhone?.extension ?? null,
      suitable_for_sales: true, attribution_confidence: direct ? 'medium' : 'high', status: 'public_business' }];
  });
  if (mainPhone && !contacts.some(item => item.normalized_value === mainPhone.value && item.extension === mainPhone.extension)) {
    contacts.push({ type: 'phone', raw_value: place.phone, normalized_value: mainPhone.value, extension: mainPhone.extension,
      role: 'company', person_id: null, source_ids: ['google-maps'], source_field_label: 'nationalPhoneNumber',
      attribution_confidence: 'high', suitable_for_sales: true, status: 'public_business' });
  }
  const priority = item => item.role === 'owner' ? 0 : item.role === 'decision_maker' ? 1 :
    item.source_ids.some(id => sourceById.get(id)?.company_official && /\/contact\b/i.test(sourceById.get(id).url)) ? 2 : 3;
  contacts.sort((a, b) => priority(a) - priority(b));
  return contacts.map((contact, index) => ({ ...contact, contact_id: 'contact-' + (index + 1),
    location_id: 'google-location' }));
}

export const usPhone = /(?<!\d)(?:\+?1[\s.-]*)?\(?([2-9]\d{2})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})(?!\d)(?:\s*(?:ext\.?|x|#)\s*(\d{1,8}))?/i;
const ownerRank = { confirmed: 5, reported: 4, quoted: 3, candidate: 2, historical: 1 };
const cyrillic = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'i', є: 'e', ґ: 'g' };

// Скелет слова для сравнения написаний: «Kositsyn», «Kositsin» и «Косицин» дают одно и то же.
export function nameSkeleton(word) {
  return [...String(word ?? '').toLowerCase()].map(char => cyrillic[char] ?? char).join('').replace(/[^a-z]/g, '')
    .replace(/shch|sch/g, 'S').replace(/sh/g, 'S').replace(/ch/g, 'C').replace(/kh/g, 'h').replace(/zh/g, 'Z')
    .replace(/tz|ts|cz|c/g, 'c').replace(/x/g, 'ks').replace(/w/g, 'v').replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
}
const skeletons = text => new Set(String(text ?? '').split(/[^\p{L}]+/u).map(nameSkeleton).filter(item => item.length >= 2));
// Имя и фамилия человека встречаются в тексте в любом написании (латиница, кириллица, варианты транслитерации).
function sameName(text, fullName) {
  const words = String(fullName ?? '').split(/[^\p{L}]+/u).filter(Boolean);
  if (words.length < 2) return false;
  const first = nameSkeleton(words[0]);
  const last = nameSkeleton(words.at(-1));
  const found = skeletons(text);
  return last.length >= 3 && found.has(last) && found.has(first);
}
function surnameIn(text, fullName) {
  const last = nameSkeleton(String(fullName ?? '').split(/[^\p{L}]+/u).filter(Boolean).at(-1));
  return last.length >= 3 && skeletons(text).has(last);
}
export const selfPublished = /\b(?:my (?:cell|phone|number|direct)|call me|text me|reach me)\b|мой (?:номер|телефон)|звоните мне|пишите мне/i;

// Прямые телефоны владельца и руководителя из поиска владельцев.
// Номер показываем с уровнем доверия: нашла ли программа его на странице сама, стоит ли рядом имя, сколько сайтов согласны.
// Номер с сайта поиска людей идёт отдельным уровнем: его не перепроверяем и берём только сам номер, без адресов.
const numbersIn = text => [...String(text ?? '').matchAll(new RegExp(usPhone.source, 'gi'))].map(match => match[1] + match[2] + match[3]);

export function ownerPhones(contacts, people, place, citations) {
  const mainPhone = phone(place.phone);
  const pages = rows(citations).map(citation => ({ url: urlKey(citation.url), host: hostName(citation.url),
    lines: String(citation.content ?? '').split(/\r?\n|(?<=[.!?])\s+/).map(clean).filter(Boolean) }));
  const byNumber = new Map();
  for (const item of rows(contacts)) {
    if (item.type && item.type !== 'phone') continue;
    const match = clean(item.raw_value).match(usPhone);
    if (!match) continue;
    const value = '+1' + match[1] + match[2] + match[3];
    const digits = value.slice(2);
    const host = hostName(item.source_url);
    const peopleSearch = peopleSearchHost.test(host) || item.source_type === 'people_search';
    const name = clean(item.person_name ?? item.full_name);
    const person = people.find(record => nameKey(record.full_name) && nameKey(record.full_name) === nameKey(name)) ??
      people.find(record => name && isNamedIn(name, record.full_name)) ??
      // «John Coyne» и «John Anthony Coyne», «Oleg Kositsyn» и «Олег Косицин» — один человек: совпали имя и фамилия.
      people.find(record => name && sameName(name, record.full_name)) ?? null;
    // Факс не телефон. Строка компании без человека — общий номер, не прямой номер владельца.
    const fax = new RegExp(String.raw`(?:\bfax\b|\bf\b)[\s.:#-]*\(?` + match[1] + String.raw`\)?[\s.-]*` + match[2], 'i');
    if (/\bfax\b/i.test(name + ' ' + (item.role ?? '')) || fax.test(clean(item.evidence_excerpt))) continue;
    const companyLine = !person && (!name ||
      /\b(?:company|office|general|main|dispatch|line|inc|llc|corp)\b/i.test(name) || isNamedIn(name, place.name ?? ''));
    const fullName = person?.full_name ?? (name && !companyLine ? name : null);
    const nameIn = text => Boolean(fullName && (surnameIn(text, fullName) || surnameIn(text, name)));
    const nearName = (lines, index) => lines.slice(Math.max(0, index - 1), index + 2).some(nameIn);
    let verified = null;
    for (const page of pages) {
      if (peopleSearchHost.test(page.host)) continue;
      const index = page.lines.findIndex(line => numbersIn(line).includes(digits));
      if (index < 0) continue;
      const near = page.lines.slice(Math.max(0, index - 1), index + 2).join(' ');
      const found = { url: page.url, host: page.host, excerpt: page.lines[index].slice(0, 300), name_on_page: nearName(page.lines, index),
        self_published: selfPublished.test(near) };
      if (!verified || (found.name_on_page && !verified.name_on_page)) verified = found;
    }
    const quote = clean(item.evidence_excerpt);
    const quoteHasNumber = numbersIn(quote).includes(digits);
    // Номер из скана страниц обязан стоять в цитате как телефон, а не как кусок ИНН или другого длинного числа.
    if (item.source_type === 'page_scan' && !quoteHasNumber) continue;
    const key = value + '|' + (fullName ?? '');
    const previous = byNumber.get(key);
    const hosts = unique([...(previous?.hosts ?? []), host, verified?.host]);
    const best = previous?.verification === 'page_verified' ? previous : null;
    byNumber.set(key, {
      type: 'phone', person_name: fullName, person_id: person?.person_id ?? null,
      owner_status: person?.owner_evidence_status ?? (person?.decision_maker_supported ? 'decision_maker' : 'not_linked'),
      roles: person ? strings(person.exact_roles) : strings([item.role]),
      raw_value: clean(item.raw_value), normalized_value: value, extension: match[4] ?? null,
      same_as_main: Boolean(mainPhone && mainPhone.value === value), company_line: companyLine || Boolean(previous?.company_line),
      model_marked_main: item.is_main_company_number === true,
      verification: best ? best.verification : verified ? 'page_verified' : quoteHasNumber ? 'model_quote' : 'model_only',
      name_on_page: Boolean(best?.name_on_page || verified?.name_on_page || (quoteHasNumber && nameIn(quote))),
      self_published: Boolean(best?.self_published || verified?.self_published),
      people_search: peopleSearch && !verified && !best && (previous?.people_search ?? true),
      source_url: best?.source_url ?? verified?.url ?? urlKey(item.source_url) ?? null,
      source_type: (verified || best ? null : item.source_type) ?? previous?.source_type ?? item.source_type ?? null,
      excerpt: best?.excerpt ?? verified?.excerpt ?? (quoteHasNumber ? quote.slice(0, 300) : null),
      hosts,
    });
  }
  const phones = [...byNumber.values()].map(({ hosts, ...item }) => {
    const agreeing = hosts.length;
    const strong = item.verification === 'page_verified' && item.name_on_page;
    const confidence = item.same_as_main || item.company_line || item.model_marked_main ? 'company' :
      strong && (ownerRank[item.owner_status] >= 3 || item.self_published) ? 'high' :
      strong || (item.verification === 'page_verified' && agreeing > 1) ? 'medium' : item.people_search ? 'people_search' : 'low';
    return { ...item, sources_agreeing: agreeing, confidence };
  });
  const order = { high: 0, medium: 1, people_search: 2, low: 3, company: 4 };
  phones.sort((a, b) => order[a.confidence] - order[b.confidence] ||
    (ownerRank[b.owner_status] ?? 0) - (ownerRank[a.owner_status] ?? 0));
  return { phones };
}

function teamScale(output, reviewById, sourceById, technicians, collectedOn) {
  const asOfTimestamp = Date.parse(collectedOn ?? '');
  const crews = rows(output.scale?.crew_evidence).flatMap(crew => {
    const proof = matchingProof(crew, reviewById, sourceById);
    if (!proof?.review_ids.length || !Number.isInteger(crew.count) || crew.count < 2 || crew.count > 200) return [];
    const words = normalize(proof.excerpt).split(/[^\p{L}\d]+/u);
    const countMentioned = words.includes(String(crew.count)) || words.includes(numberWords[crew.count]) ||
      (crew.count === 2 && words.includes('both'));
    const confirmedWorkers = unique(strings(crew.worker_names).filter(name => isNamedIn(proof.excerpt, name)).map(nameKey));
    if (!(countMentioned && crewRoles.test(proof.excerpt)) && confirmedWorkers.length !== crew.count) return [];
    const review = reviewById.get(crew.review_id);
    const ageDays = observedAge(review, asOfTimestamp);
    return [{ ...crew, ...proof, observed_review_age: review.review_age,
      recent_job: crew.event_timing === 'near_review' && ageDays !== null && ageDays <= 365 }];
  });
  const names = technicians.filter(record => record.role_status === 'confirmed_technician');
  const recentNamed = names.filter(technician => technician.review_ids.some(id => {
    const age = observedAge(reviewById.get(id), asOfTimestamp);
    return age !== null && age >= 0 && age <= 365;
  })).length;
  const largest = list => list.length ? Math.max(...list.map(row => row.count)) : null;
  const recent = largest(crews.filter(crew => crew.recent_job));
  const proposed = output.scale?.current_team_size;
  let current = null;
  if (proposed && ['self_reported', 'documented', 'estimated'].includes(proposed.kind) &&
      ['technicians', 'all_staff'].includes(proposed.scope) && Number.isInteger(proposed.min) &&
      Number.isInteger(proposed.max) && proposed.min > 0 && proposed.max >= Math.max(proposed.min, recent ?? 0) && clean(proposed.basis)) {
    const sourceIds = strings(proposed.source_ids).filter(id => sourceById.get(id)?.evidence_verified);
    const ids = unique(crews.filter(crew => crew.recent_job && strings(proposed.review_ids).includes(crew.review_id)).map(crew => crew.review_id));
    const asOf = /^\d{4}(?:-\d{2}){0,2}$/.test(proposed.as_of ?? '') ? proposed.as_of : null;
    const recentSource = asOf && collectedOn && Number.isFinite(Date.parse(asOf)) &&
      (Date.parse(collectedOn) - Date.parse(asOf)) / 86400000 >= 0 &&
      (Date.parse(collectedOn) - Date.parse(asOf)) / 86400000 <= 730;
    if ((proposed.kind === 'estimated' && ids.length + (recentSource ? sourceIds.length : 0) >= 2) ||
        (proposed.kind !== 'estimated' && recentSource && sourceIds.length)) {
      current = { ...proposed, as_of: asOf ?? collectedOn, source_ids: sourceIds, review_ids: ids };
    }
  }
  return { ...output.scale, named_technicians: technicians.length,
    verified_distinct_people_count: names.filter(record => record.identity_status === 'identified').length,
    recently_named_technicians: recentNamed, recent_name_window_days: 365,
    observed_same_job_minimum: largest(crews), recent_same_job_minimum: recent, crew_evidence: crews, current_team_size: current,
    // Предложение модели без проверки цитат: только для колонки «Команда» с пометкой «не перепроверено».
    proposed_team_size: !current && proposed && Number.isInteger(proposed.min) && proposed.min > 0 ? proposed : null,
    team_size_source_type: current?.kind ?? null, team_size_as_of: current?.as_of ?? null, team_size_source_ids: current?.source_ids ?? [],
    verified_location_count: 1 };
}

// Примерная оценка команды для итоговой таблицы: всегда число, но только целые и разумные значения.
function teamEstimate(value) {
  const min = Number(value?.min);
  const max = value?.max == null ? min : Number(value.max);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > 500) return null;
  return { min, max, basis: clean(value.basis) || null };
}

function filters(result, settings) {
  const location = result.locations[0];
  const metrics = result.name_metrics[0];
  const owner = result.language_signals.owner;
  const contact = result.contacts.find(item => item.role !== 'company') ??
    result.owner_phones.find(item => ['high', 'medium'].includes(item.confidence));
  const rule = (value, threshold, compare, reason) => ({
    value, threshold, reason, status: threshold === null ? 'not_requested' : value === null ? 'unknown' : compare(value, threshold) ? 'pass' : 'fail',
  });
  const gte = (value, threshold) => value >= threshold;
  const byModel = metrics.name_classes_complete;
  const matches = byModel ? metrics.russian_names_pct :
    metrics.named_records_count && metrics.dictionary_available ? 100 * metrics.matched_records_count / metrics.named_records_count : null;
  const scope = result.scale.current_team_size;
  const observed = result.scale.recent_same_job_minimum;
  const teamThreshold = settings.minTechnicians;
  const sizeCoversThreshold = scope?.scope === 'technicians' && (scope.min >= teamThreshold || scope.max < teamThreshold);
  const workforce = teamThreshold == null ? null : observed >= teamThreshold ? observed : sizeCoversThreshold ? scope.min : null;
  const all = {
    rating: rule(location.google_rating, SELECTION.rating_gt, (value, threshold) => value > threshold, 'Рейтинг Google Places'),
    total_reviews: rule(location.google_reviews_total, settings.minReviews, gte, 'Общее количество в карточке'),
    // Порог по доле русских имён убран из prompt.base.md: доля видна, но в отбор не входит.
    name_match: rule(metrics.small_sample ? null : matches, null, gte,
      byModel ? 'Доля имён, которые модель отнесла к явно русским' : metrics.dictionary_available ?
        'Точные совпадения со словарём starter-v1' : 'Классификация имён не завершена'),
    name_sample_size: rule(metrics.named_records_count || (metrics.sample_available ? 0 : null), SELECTION.min_named_records, gte, 'Именные записи в выборке'),
    review_sample_quality: { status: result.review_samples[0].completeness === 'complete' ? 'pass' : 'unknown',
      reason: result.review_samples[0].completeness },
    owner_russian_evidence: { status: owner === 'confirmed' ? 'pass' : 'unknown', reason: owner },
    direct_decision_maker_contact: { status: contact ? 'pass' : 'unknown', reason: contact?.role ?? (contact ? 'owner_phone_' + contact.confidence : 'unknown') },
    technicians: rule(workforce, settings.minTechnicians, gte, 'Актуальная оценка или наблюдавшаяся на заказе бригада'),
  };
  const required = ['rating', 'total_reviews', 'review_sample_quality', 'technicians'].map(key => all[key].status);
  const fewNames = all.name_sample_size.status !== 'pass';
  return { ...all, combined_selection: required.includes('fail') ? 'fail' : required.includes('unknown') || fewNames ? 'review' : 'pass' };
}

// Рейтинг из Place Details, если в карточке поиска его не было (импортированный список): отбор пересчитывается.
export function withPlaceRating(research, rating, settings) {
  const location = research?.locations?.[0];
  if (!location || location.google_rating != null || rating == null) return research;
  const updated = { ...research, locations: [{ ...location, google_rating: rating }, ...research.locations.slice(1)] };
  return { ...updated, filter_results: filters(updated, settings) };
}

export function assembleResearch({ output, place, reviewExport, sample, citations, dictionary, nameClasses, settings, checkedAt, technicianScan = null }) {
  const sources = verifiedWebSources(output.sources, citations, place, output.website);
  const sourceById = new Map(sources.filter(source => (source.retrieved || source.quoted_excerpts.length) && source.company_identity_matched).map(source => [source.source_id, source]));
  const reviewById = new Map(sample.records.map(record => [record.review_id, record]));
  const chosenById = new Map(sample.chosen.map(record => [record.review_id, record]));
  const technicians = technicianRecords(output, chosenById, dictionary, nameClasses);
  // Источники, совпавшие с карточкой только по названию, идут лишь в поиск владельца и дают уровень «кандидат».
  const nameOnly = sources.filter(source => (source.retrieved || source.quoted_excerpts.length) && source.company_identity === 'name_only');
  const people = supportedPeople(rows(output.people), [...sourceById.values(), ...nameOnly], checkedAt);
  const languages = languageData(output, reviewById, sourceById, technicians, people);
  const collectedOn = reviewExport?.collected_on ?? checkedAt.slice(0, 10);
  const scale = teamScale(output, reviewById, sourceById, technicians, collectedOn);
  const contacts = contactsFor(output, place, sourceById, people);
  const owned = ownerPhones(output.owner_contacts, people, place, citations);
  const preferred = type => {
    const item = contacts.find(item => item.type === type);
    return item ? { contact_id: item.contact_id, reason: item.role, attribution_confidence: item.attribution_confidence } : null;
  };
  const metrics = {
    sample_id: 'google-recent', named_records_count: technicians.length,
    matched_records_count: technicians.filter(record => record.dictionary_match).length,
    reviews_with_technician_names: unique(technicians.flatMap(record => record.review_ids)).length,
    small_sample: technicians.length < 5, sample_available: Boolean(reviewExport && sample.chosen.length),
    // Словарь есть только в старых промптах; без него совпадения не считаются, а не равны нулю.
    dictionary_available: Object.keys(dictionary ?? {}).length > 0,
  };
  metrics.name_match_pct = technicians.length && metrics.dictionary_available ? Math.round(1000 * metrics.matched_records_count / technicians.length) / 10 : null;
  const classCount = type => technicians.filter(record => record.name_class === type).length;
  Object.assign(metrics, {
    russian_names_count: classCount('russian'), ambiguous_names_count: classCount('ambiguous'), other_names_count: classCount('other'),
    unclassified_names_count: technicians.filter(record => !record.name_class).length,
    name_classes_complete: Boolean(nameClasses) && technicians.every(record => record.name_class),
  });
  const share = count => technicians.length ? Math.round(1000 * count / technicians.length) / 10 : null;
  metrics.russian_names_pct = share(metrics.russian_names_count);
  metrics.russian_or_ambiguous_names_pct = share(metrics.russian_names_count + metrics.ambiguous_names_count);
  // Те же техники, что в «Техников за год». Если есть отдельный шаг извлечения техников, берутся его люди с ролью field;
  // иначе — подтверждённые техники из основного анализа с отзывом не старше 365 дней.
  const scanned = technicianScan ? rows(technicianScan.people).map(person => {
    const found = recordClass(person, nameClasses);
    return { ...person, name_class: found?.class ?? null, name_class_reason: found?.reason ?? null };
  }) : null;
  const year = scanned ? scanned.filter(person => person.role === 'field') :
    technicians.filter(record => record.role_status === 'confirmed_technician' && record.review_ids.some(id => {
      const age = observedAge(reviewById.get(id), Date.parse(reviewExport?.collected_on ?? checkedAt.slice(0, 10)));
      return age !== null && age >= 0 && age <= 365;
    }));
  if (scanned) scale.recently_named_technicians = year.length;
  metrics.year_source = scanned ? 'technician_scan' : 'analysis';
  const yearCount = type => year.filter(record => record.name_class === type).length;
  const yearShare = count => year.length ? Math.round(1000 * count / year.length) / 10 : null;
  Object.assign(metrics, {
    year_technicians_count: year.length, year_russian_names_count: yearCount('russian'), year_ambiguous_names_count: yearCount('ambiguous'),
    year_unclassified_names_count: year.filter(record => !record.name_class).length,
    year_russian_names_pct: yearShare(yearCount('russian')),
    year_russian_or_ambiguous_names_pct: yearShare(yearCount('russian') + yearCount('ambiguous')),
  });
  metrics.named_review_coverage_pct = sample.chosen.length ?
    Math.round(1000 * metrics.reviews_with_technician_names / sample.chosen.length) / 10 : null;
  const distribution = Object.fromEntries([1, 2, 3, 4, 5].map(rating => [rating, sample.chosen.filter(item => item.rating === rating).length]));
  const themes = values => rows(values).map(theme => {
    const reviewIds = unique(strings(theme.review_ids).filter(id => sample.selectedIds.has(id)));
    return { ...theme, review_ids: reviewIds, review_count: reviewIds.length };
  }).filter(theme => theme.review_count > 0);
  const quality = rows(output.review_quality)[0] ?? {};
  const extraReviewIds = new Set([...languages.confirmed, ...languages.indirect, ...scale.crew_evidence].flatMap(item => item.review_ids));
  const citedRecords = sample.chosen.concat(sample.other.filter(record => extraReviewIds.has(record.review_id)));
  const limitations = unique([...strings(output.limitations), reviewExport?.incomplete_reason,
    !reviewExport && 'Отзывы недоступны на момент анализа.',
    !scale.current_team_size && 'Текущая численность не установлена.',
    sample.selection === 'newest_by_displayed_age' && 'Порядок выборки восстановлен по относительным датам Google.',
    sample.cutoffTie && 'На границе выборки несколько отзывов одной давности.',
    sample.yearCount > sample.target && 'В основную выборку взяты ' + sample.target + ' новейших из ' + sample.yearCount +
      ' текстовых отзывов за год (потолок выборки ' + SAMPLE_YEAR_CAP + '); остальные идут в историю.',
    sources.some(source => !source.retrieved) && 'Для части веб-источников не получено независимой цитаты инструмента.',
    sources.some(source => source.retrieved && !source.company_identity_matched) && 'Часть веб-источников требует проверки связи с этой карточкой.',
    !settings.webSearches && 'Веб-поиск выключен.']);
  const result = {
    company_id: place.place_id, input_ref: place.place_id, company_name: place.name ?? output.company_name ?? null,
    alternate_names: strings(output.alternate_names), website: place.website ?? output.website ?? null,
    city: output.city ?? null, state: output.state ?? null, services: strings(output.services),
    service_areas: strings(output.service_areas), primary_location_id: 'google-location',
    locations: [{ location_id: 'google-location', google_maps_url: place.maps_url, place_id: place.place_id,
      business_address: place.address, google_rating: place.rating ?? null, google_reviews_total: place.google_review_count ?? null,
      business_status: place.status ?? null, territory_match: place.territory_match ?? null,
      category: place.category, matched_categories: place.matched_categories ?? [], checked_at: checkedAt, source_ids: ['google-maps'] }],
    legal_entities: rows(output.legal_entities), people,
    review_samples: [{ sample_id: 'google-recent', location_id: 'google-location', platform: 'google_maps', target_count: sample.target ?? SAMPLE_TARGET,
      read_count: sample.chosen.length, archived_count: sample.records.length, analysis_input_count: sample.records.length,
      selection_method: sample.selection, date_from: sample.chosen.findLast(item => item.published_at)?.published_at ?? null,
      date_to: sample.chosen.find(item => item.published_at)?.published_at ?? null,
      oldest_observed_age: sample.chosen.at(-1)?.review_age ?? null, newest_observed_age: sample.chosen[0]?.review_age ?? null,
      completeness: sample.completeness, access_limitations: [reviewExport?.incomplete_reason].filter(Boolean),
      review_ids: sample.chosen.map(item => item.review_id) }],
    reviews: citedRecords.map(({ owner_response, ...review }) => ({
      ...review, location_id: 'google-location', sample_id: sample.selectedIds.has(review.review_id) ? 'google-recent' : null,
      platform: 'google_maps',
      id_origin: review.external_id ? 'google' : 'internal', date_precision: review.published_at ? 'as_supplied' : review.review_age ? 'relative' : 'unknown',
      url: null, evidence_excerpts: technicians.flatMap(technician => technician.evidence.filter(proof =>
        proof.review_ids.includes(review.review_id)).map(proof => proof.excerpt)), owner_response_excerpt: owner_response ?? null,
    })),
    technician_name_records: technicians, name_metrics: [metrics],
    language_evidence: languages.confirmed, language_indirect: languages.indirect, language_signals: languages.summary, scale,
    review_quality: [{ ...quality, sample_id: 'google-recent', rating_distribution: distribution,
      recurring_praise: themes(quality.recurring_praise), recurring_complaints: themes(quality.recurring_complaints),
      communication_issues: themes(quality.communication_issues) }],
    owner_phones: owned.phones,
    contacts, preferred_phone: preferred('phone'), preferred_email: preferred('email'), related_companies: rows(output.related_companies),
    sales_summary: clean(output.sales_summary) || null, team_analysis: clean(output.team_analysis) || null,
    team_estimate: teamEstimate(output.team_estimate), sales_angles: rows(output.sales_angles),
    technician_scan: scanned ? { version: technicianScan.version, year_reviews: technicianScan.year_reviews,
      batches: technicianScan.batches, mentions: technicianScan.mentions, rejected_mentions: technicianScan.rejected_mentions,
      people: scanned } : null,
    sources: [{ source_id: 'google-maps', url: place.maps_url, source_type: 'google_maps', accessed_at: checkedAt },
      ...sources.map(({ excerpts, quoted_excerpts, ...source }) => source)],
    research_log: rows(output.research_log), limitations, conflicts: strings(output.conflicts), missing_fields: strings(output.missing_fields),
    research_status: sample.completeness === 'complete' && settings.webSearches && citations.length ? 'complete_for_scope' : 'partial',
    updated_at: checkedAt,
  };
  return { ...result, filter_results: filters(result, settings) };
}
