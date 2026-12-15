// Проверка прогона по эталонным карточкам и по потерям владельцев.
// node hvac/golden-check.mjs "hvac-runs/<прогон>"
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ownerPhones } from './research-evidence.mjs';
import { readJson } from './json-files.mjs';
import { unlinkedOwners } from './report-owners.mjs';

const ownerWords = /\b(?:owner|co-owner|founder|proprietor|president|ceo|qualifying individual|voting stock)\b/i;
const rank = { confirmed: 'подтверждён', reported: 'по справочнику', quoted: 'по цитате модели', candidate: 'кандидат' };
const confidence = { high: 'высокое', medium: 'среднее', people_search: 'сайт поиска людей', low: 'низкое', company: 'общий номер компании' };

export async function checkRun(folder, cases) {
  const report = await readJson(join(folder, 'report.json'));
  const byId = new Map(report.companies.map(company => [company.company_id, company]));
  const results = [];
  for (const item of cases) {
    const company = byId.get(item.place_id);
    if (!company) continue;
    if (item.owner) {
      const person = (company.people ?? []).find(row => row.full_name?.toLowerCase().includes(item.owner.toLowerCase()) &&
        rank[row.owner_evidence_status]);
      results.push({ name: item.name, check: 'владелец ' + item.owner, ok: Boolean(person),
        detail: person ? rank[person.owner_evidence_status] : 'нет в отчёте' });
    }
    if (item.owner_phone) {
      // Без полного анализа (прогон только владельцев) номера считаем прямо из сохранённого поиска владельцев.
      let phones = company.owner_phones;
      if (!phones) {
        const owners = await readJson(join(folder, 'companies', item.place_id, 'owner-evidence.json'), null);
        phones = ownerPhones(owners?.data?.contacts, (owners?.data?.people ?? []).filter(person => person?.full_name),
          company.place ?? {}, owners?.evidence).phones;
      }
      const hit = (phones ?? []).find(row => row.normalized_value?.endsWith(item.owner_phone) && row.confidence !== 'company');
      results.push({ name: item.name, check: 'телефон владельца ' + item.owner_phone, ok: Boolean(hit),
        detail: hit ? 'найден, доверие ' + confidence[hit.confidence] + ', ' + (hit.source_url ?? '') :
          'не найден; найдено: ' + ((phones ?? []).map(row => row.normalized_value + ' ' + row.confidence).join(', ') || 'ничего') });
    }
    if (item.min_review_share) {
      const got = company.collection?.reviews_status === 'complete' ? (company.reviews?.length ?? 0) : 0;
      const archive = await readJson(join(folder, 'companies', item.place_id, 'reviews.json'), null);
      const collected = archive?.review_count ?? got;
      const total = archive?.google_review_count ?? company.place?.google_review_count ?? 0;
      results.push({ name: item.name, check: 'собрано отзывов ≥ ' + Math.round(item.min_review_share * 100) + '%',
        ok: total > 0 && collected / total >= item.min_review_share, detail: collected + ' из ' + total });
    }
  }
  // Потери: поиск владельцев нашёл человека с ролью владельца, а в отчёт он не попал.
  const lost = [];
  for (const company of report.companies) {
    const owners = await readJson(join(folder, 'companies', company.company_id, 'owner-evidence.json'), null);
    const named = (owners?.data?.people ?? []).filter(person => person?.full_name &&
      ownerWords.test([person.exact_roles, person.ownership_status].flat().join(' ')) &&
      !/not|no |unknown|unverified|excluded|different company/i.test(String(person.ownership_status ?? '')));
    const shown = (company.people ?? []).filter(person => rank[person.owner_evidence_status]);
    if (named.length && !shown.length && !unlinkedOwners(company).length) lost.push(company.company_name + ' — ' + named.map(person => person.full_name).join(', '));
  }
  return { results, lost, costs: report.run.costs, counts: report.run.counts };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const folder = process.argv[2];
  if (!folder) throw new Error('Укажите папку прогона.');
  const { cases } = await readJson(new URL('golden-cases.json', import.meta.url));
  const { results, lost, costs, counts } = await checkRun(folder, cases);
  for (const row of results) console.log((row.ok ? 'OK   ' : 'FAIL ') + row.name + ' · ' + row.check + ' · ' + row.detail);
  if (!results.length) console.log('Эталонных карточек в этом прогоне нет.');
  console.log('\nВладелец назван у ' + counts.owners_named + ' из ' + counts.selected + ', подтверждён у ' + counts.owners_found + '.');
  console.log('Владелец не привязан к карточке (показан отдельной строкой): ' + (counts.owners_unlinked ?? 0));
  console.log('Поиск нашёл владельца, а в отчёт он не попал совсем: ' + lost.length);
  for (const line of lost) console.log('  - ' + line);
  if (costs) console.log('\nРасходы: $' + costs.total_usd.toFixed(2) + ' (OpenRouter $' + costs.openrouter_usd.toFixed(2) +
    ', Places $' + costs.google_places.list_price_usd.toFixed(2) + '), на карточку $' + costs.per_company_usd.toFixed(3));
  process.exitCode = results.some(row => !row.ok) ? 1 : 0;
}
