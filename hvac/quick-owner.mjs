// Быстрая проверка владельца до тяжёлого поиска: один веб-поиск профиля компании на BBB,
// из выдачи берутся люди из руководства. Сайт BBB напрямую не открываем: он закрыт проверкой Cloudflare,
// обходить её нельзя, поэтому работаем только через поисковую выдачу и то, что отдаёт web_fetch шлюза.
export const QUICK_OWNER_VERSION = 'bbb-quick-v2';

export const quickOwnerPrompt = `Быстрая проверка руководства компании перед полным поиском владельца. Дана карточка компании из Google Maps.

Сделай веб-поиск профиля компании на BBB (bbb.org) так, чтобы выдача показала блок руководства:
"<название>" <город> BBB "Business Management" owner. Выдача поиска содержит фрагменты страниц — ищи в них
строки Business Management, Principal Contacts, Customer Contacts, Managers, Owner. Если в выдаче есть страница bbb.org,
можешь открыть её через web_fetch. Если страница закрыта проверкой от ботов, не обходи её и работай по фрагментам выдачи.

Выпиши людей, которых BBB называет руководством компании: должности Owner, Co-Owner, President, CEO, COO, Manager, Principal и подобные.
Если в той же выдаче другой справочник (Diamond Certified, Yelp, Angi, реестр штата и т. п.) называет владельца или руководителя
этой же компании, выпиши и его, указав справочник в source.

Правила:
- Только люди из найденных источников, без догадок. Нет людей — пустой список.
- match: "same" — профиль BBB совпадает с карточкой по названию и адресу, городу или телефону; "probable" — совпадает только название;
  "none" — профиль не найден.
- match относится к профилю BBB; совпадением считается и другой офис той же компании, если совпадает сайт или телефон.
- Для каждого человека: name (как в источнике, без Mr./Ms./Mrs.), title (должность как в источнике), source (BBB или название справочника),
  source_url, excerpt (цитата до 200 символов).
- Телефоны и email не нужны.

Ответ: JSON {"bbb_url": string|null, "match": "same|probable|none", "people": [{"name","title","source","source_url","excerpt"}], "notes": "кратко по-русски"}.`;

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const honorific = /^(?:mr|mrs|ms|miss|dr)\.?\s+/i;
// Отделы и роли вместо людей («Customer Support», «Office Manager») в список не попадают.
const notPerson = /\b(?:customer|support|service|services|team|office|department|staff|sales|billing|dispatch|reception|management|manager|owner|contact)\b/i;

export function normalizeQuickOwner(data) {
  const match = ['same', 'probable', 'none'].includes(data?.match) ? data.match : 'none';
  const seen = new Set();
  const people = (Array.isArray(data?.people) ? data.people : []).map(person => ({
    name: clean(person?.name).replace(honorific, ''),
    title: clean(person?.title).slice(0, 80) || null,
    source: clean(person?.source).slice(0, 40) || 'BBB',
    source_url: clean(person?.source_url) || null,
    excerpt: clean(person?.excerpt).slice(0, 200) || null,
  })).filter(person => {
    const key = person.name.toLowerCase();
    if (!/\p{L}/u.test(person.name) || notPerson.test(person.name) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Люди из других справочников остаются и без профиля BBB; без профиля отбрасываются только «люди BBB».
  return { bbb_url: clean(data?.bbb_url) || null, match, people: match === 'none' ? people.filter(person => !/bbb/i.test(person.source)) : people, notes: clean(data?.notes).slice(0, 400) || null };
}

export async function quickOwnerCheck({ place, request, searches = 1, checkedAt = new Date().toISOString() }) {
  const result = await request({
    prompt: quickOwnerPrompt, phase: 'owner_quick', webSearches: searches, maxOutput: 3_000,
    data: { name: place.name, address: place.address ?? null, phone: place.phone ?? place.national_phone ?? null, website: place.website ?? null },
  });
  return { version: QUICK_OWNER_VERSION, searches, checked_at: checkedAt, ...normalizeQuickOwner(result?.data),
    evidence: result?.evidence ?? [], log: result?.log ?? [] };
}
