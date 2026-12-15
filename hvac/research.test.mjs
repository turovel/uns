import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { browserVerdict, discoverAreaPlaces, placeFromBrowser, screenDiscovery } from './maps-area-reviews.mjs';
import { costLines, costSummary } from './report-costs.mjs';
import { parseReviewBatch, reconcileReviewRecord } from './export-maps-reviews.mjs';
import { analyzeCompany, deepSeekRequest, hasResearchFields, rebuildCompanyResearch } from './company-analysis.mjs';
import { markNoReviews, throttleSignal } from './run-browser.mjs';
import { runResearch } from './run.mjs';
import { supportedPeople } from './ownership.mjs';
import { createCodexRequest, selectCodexEntries } from './codex-request.mjs';
import { makeReviewSample } from './research-evidence.mjs';
import { parseOwnerRussian, scoreOwnerRussian } from './owner-russian.mjs';
import { companyNames, companyRussianFor, companyRussianState, scoreCompanyRussian } from './company-russian.mjs';
import { analysisCell, withoutOwnerRepeat } from './report-cells.mjs';
import { droppedLimits, selectionLimits } from './run-output.mjs';
import { ownerCandidates } from './report-owners.mjs';
import { chatgptConclusion, finalColumns, finalRow, finalTeam, groundsRow, withoutOwnerContradiction, withoutSourceNotes, licenseSentence, phoneSentence, prettyPhone, russianYearShare, teamParts } from './report-cells.mjs';
import { ownerCell } from './report-owners.mjs';
import { chatgptPriority, checkChatgptAnswer, parseChatgptAnswer, writeChatgptPrompts } from './chatgpt-manual.mjs';
import { normalizeQuickOwner } from './quick-owner.mjs';
import { verifyOwnerSources } from './owner-source-verification.mjs';
import { FIELD_SERVICE, resolveTerritory, territoryFilters } from './territory.mjs';

const prompt = name => readFile(new URL('./prompts/' + name, import.meta.url), 'utf8');
const area = { name: 'Oakland', city: 'Oakland, CA', categories: ['HVAC contractor'], keywords: ['AC repair'],
  bounds: { south: 37.78, north: 37.85, west: -122.3, east: -122.2 } };
const settings = { places: [], minReviews: 0, minTechnicians: 4, webSearches: 1, placeWorkers: 2, refineDepth: 0, maxPlaces: null };
const place = { place_id: 'test-hvac', name: 'East Bay Heating Test', address: '122 Main Road, Oakland, CA',
  maps_url: 'https://www.google.com/maps?cid=22', rating: 4.8, google_review_count: 7, phone: '(510) 555-0110',
  website: 'https://eastbayheating.example' };
const proofUrl = 'https://eastbayheating.example/team';
const proofText = 'East Bay Heating Test, 122 Main Road, Oakland. Jane Doe is the owner. Jane Doe work phone (510) 555-0111.';

test('Codex отбирает ровно 4 по всем отзывам и сортирует по счётчику Google', () => {
  const entries = [100, 8, 3, 5, 6, 90].map((n, i) => ({ place: { place_id: String(i), google_review_count: n },
    regex_jev: { score: 4 } }));
  entries[2].reviews = { google_review_count: 7, review_count: 2 };
  const scores = { places: [5, 4, 4, 4, 4].map(score => ({ score })) };
  const result = selectCodexEntries(entries, scores, { jevScore: 4, topReviews: 3 });
  assert.deepEqual(result.entries.map(e => e.place.place_id), ['1', '2', '4']);
  assert.match(result.description, /отсеяно 2.*отсеяно 1/);
});

test('Короткая цитата CSLB даёт уровень цитаты при совпадении имени и доли, полный текст имеет приоритет', () => {
  const person = { full_name: 'Jane Peterson', exact_roles: ['Co-owner (at least 10% voting stock), qualifying individual'] };
  const quote = 'JANE PETERSON certified that he/she owns 10 percent or more';
  const source = { source_id: 'license', url: 'https://www.cslb.ca.gov/license', quoted_excerpts: [quote] };
  const status = (patch, who = person) => supportedPeople([who], [{ ...source, ...patch }], '2026-12-14')[0].owner_evidence_status;
  assert.equal(status({}), 'quoted');
  assert.equal(status({ quoted_excerpts: [quote.replace('10', '20')] }), 'unknown');
  assert.equal(status({}, { ...person, full_name: 'John Peterson' }), 'unknown');
  assert.equal(status({ url: 'https://example.org/cslb.ca.gov' }), 'unknown');
  assert.equal(status({ excerpts: ['The qualifying individual ' + quote + ' of the voting stock.'] }), 'confirmed');
});

test('Codex получает те же промпты, данные и этапы, что DeepSeek, без обращения к API', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-codex-test-'));
  try {
    const expected = new Map();
    const settingsWithSite = { ...settings, companySearches: 2 };
    const source = { url: proofUrl, title: 'Team', evidence_excerpt: proofText };
    function answer(phase, data) {
      switch (phase) {
        case 'owner_quick': return { match: 'same', people: [] };
        case 'ownership': return { people: [{ full_name: 'Jane Doe', exact_roles: ['Owner'], current_role_status: 'current' }],
          contacts: [], sources: [source], research_log: [] };
        case 'owner_phone_plan': return { queries: ['Jane Doe East Bay Heating'] };
        case 'owner_phone': return { contacts: [{ type: 'phone', raw_value: '(510) 555-0111', person_name: 'Jane Doe',
          source_url: proofUrl, evidence_excerpt: proofText, is_main_company_number: false }], sources: [source] };
        case 'web': case 'company_web': return { sources: [source] };
        case 'technicians': return { people: [{ name: 'Stas', role: 'field', review_id: 'r1', excerpt: 'Stas repaired the furnace' }] };
        case 'names': return { names: data.names.map(name => ({ name, class: 'russian' })) };
        case 'analysis': return { ...modelResponse(), team_analysis: 'В отзывах назван выездной мастер.' };
        default: throw new Error('Неожиданный этап ' + phase);
      }
    }
    const options = { folder, manifest: { area, settings: settingsWithSite, created_at: '2026-12-04' },
      basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
      signal: new AbortController().signal, log() {}, cachedOnly: true, analysisWorkers: 1,
      openRouterKey: 'dummy-key', checkCredits: async () => 1,
      nameCachePath: join(folder, 'names.json'), companyRussianPath: join(folder, 'scores.json'),
      verifyOwners: (owners, card) => verifyOwnerSources(owners, card, { fetchPage: async () => proofText }),
      requestModel: async ({ prompt, data, phase = 'ownership', seedQueries, webSearches, ownerSearch }) => {
        expected.set(phase, { prompt, data: JSON.parse(JSON.stringify(seedQueries?.length ? { ...data, planned_queries: seedQueries } : data)),
          web: Boolean(webSearches || ownerSearch) });
        return { data: answer(phase, data), evidence: [{ url: proofUrl, title: 'Team', content: proofText, full_page: false }],
          log: [{ note: [proofUrl] }] };
      },
    };
    const discovery = JSON.stringify({ places: [{ ...place, review_export: cached }], place_count: 1, dropped_places: [] });
    await writeFile(join(folder, 'discovery.json'), discovery);
    const baseline = await runResearch(options);
    assert.equal(baseline.run.stage, 'complete', baseline.run.limitations.join('\n'));
    const dir = await mkdtemp(join(folder, 'via-cli-'));
    await writeFile(join(dir, 'discovery.json'), discovery);
    await writeFile(join(dir, 'raw-jev.json'), JSON.stringify({ places: { [place.place_id]: { score: 4 } } }));
    const calls = new Map();
    const viaCli = { ...options, folder: dir, nameCachePath: join(dir, 'names.json'), ownerProvider: 'codex',
      jevScore: 4, topReviews: 3, experientialKey: 'unused', requestModel: () => assert.fail('API'),
      checkCredits: () => assert.fail('Баланс API'),
      executeCodex: async (input, { phase, web }) => {
        const data = JSON.parse(input.split('\n').at(-1));
        calls.set(phase, { input, data, web });
        return { answer: answer(phase, data), searches: web ? [{ action: { type: 'search', queries: [place.name] },
          results: [{ url: proofUrl, title: 'Team', snippet: proofText }] }] : [] };
      } };
    const only = await runResearch({ ...viaCli, ownersOnly: true });
    assert.equal(only.run.codex_run.completed, 1, only.run.limitations.join('\n'));
    assert.equal(only.run.counts.owners_found, 1);
    assert.equal(only.run.counts.analyzed, 0);
    assert.deepEqual([...calls.keys()], ['owner_quick', 'ownership', 'owner_phone_plan', 'owner_phone']);
    const full = await runResearch(viaCli);
    assert.equal(full.run.stage, 'complete', full.run.limitations.join('\n'));
    assert.deepEqual([...calls.keys()].sort(), [...expected.keys()].sort());
    assert.ok(calls.has('technicians') && calls.has('analysis') && calls.has('names'));
    for (const [phase, { input, data, web }] of calls) {
      const original = expected.get(phase);
      assert.ok(input.startsWith(original.prompt + '\n\n'), phase);
      assert.equal(web, original.web, phase);
      if (phase === 'analysis') data.checked_at = original.data.checked_at;
      assert.deepEqual(data, original.data, phase);
    }
    assert.equal(full.run.openrouter.requests, 0);
    assert.equal(full.companies[0].model, 'gpt-6.3-astra');
    assert.equal(full.companies[0].team_analysis, baseline.companies[0].team_analysis);
    assert.deepEqual(full.companies[0].name_metrics, baseline.companies[0].name_metrics);
    assert.deepEqual(full.companies[0].owner_phones, baseline.companies[0].owner_phones);
    assert.equal((await runResearch(viaCli)).run.codex_run.requests, 0);
    const rebuilt = await runResearch({ ...viaCli, ownerProvider: undefined, rebuildReport: true });
    assert.deepEqual(rebuilt.run.counts, full.run.counts);
    assert.equal(rebuilt.companies[0].model, 'gpt-6.3-astra');
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('Codex не принимает цитату из ответа за загруженную страницу и не пропускает отсутствие поиска', async () => {
  const request = createCodexRequest({ execute: async () => ({ answer: { sources: [{ url: proofUrl, evidence_excerpt: proofText }] },
    searches: [{ action: { type: 'open_page', url: proofUrl }, results: [{ url: proofUrl, snippet: 'Total lines: 28' }] }] }) });
  const result = await request({ prompt: 'owner', data: place, ownerSearch: true });
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(result.log[0].note, [proofUrl]);
  const noSearch = createCodexRequest({ execute: async () => ({ answer: {} }) });
  await assert.rejects(noSearch({ prompt: 'web', data: place, webSearches: 1 }), /веб-поиск/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(noSearch({ signal: controller.signal }), { name: 'AbortError' });
});

const cached = {
  complete: true, sort: 'newest', collected_on: '2026-12-04', review_count: 7, reviews: [
    { review_id: '0', review_age: 'a week ago', rating: 5, review_text: 'Stas repaired the furnace and Maks installed a new thermostat.' },
    { review_id: '1', review_age: 'a month ago', rating: 5, review_text: 'Dmitry diagnosed the heat pump and fixed it.' },
    { review_id: '2', review_age: '2 months ago', rating: 5, review_text: 'Four technicians came together to install the new system.' },
    { review_id: '3', review_age: '3 months ago', rating: 5, review_text: 'The technician spoke to us in Russian about the repair.' },
    { review_id: '4', review_age: '4 months ago', rating: 3, review_text: 'I wrote this review in Russian. We live in Russian Hill.' },
    { review_id: '5', review_age: '4 months ago', rating: 5, review_text: 'Great service.',
      owner_response_text: 'Спасибо за ваш отзыв.', owner_response_translated: true },
    { review_id: '6', review_age: 'a year ago', rating: 4, review_text: null },
  ],
};

function modelResponse() {
  const technique = (name, id, excerpt) => ({ normalized_name: name, observed_spellings: [name],
    role_status: 'confirmed_technician', identity_status: 'name_only', evidence: [{ review_id: id, excerpt }] });
  const language = (id, excerpt, subject = 'technician') => ({
    review_id: id, subject_type: subject, status: 'supported', language: 'ru', evidence_type: 'reviewer_reported', excerpt,
  });
  const output = {
    technician_name_records: [
      technique('Stas', 'r1', 'Stas repaired the furnace'),
      technique('Maks', 'r1', 'Maks installed a new thermostat'),
      technique('Dmitry', 'r2', 'Dmitry diagnosed the heat pump'),
      technique('Dmitry', 'r2', 'Dmitry diagnosed the heat pump'),
      technique('Alex', 'r2', 'Alex is the owner'),
    ],
    scale: { crew_evidence: [{ review_id: 'r3', excerpt: 'Four technicians came together to install the new system.',
      count: 4, event_timing: 'near_review' }], current_team_size: null },
    language_evidence: [
      language('r4', 'The technician spoke to us in Russian about the repair.'),
      language('r5', 'I wrote this review in Russian.', 'owner'),
      { ...language('r6', 'Спасибо за ваш отзыв.', 'owner'), channel: 'owner_response' },
    ],
    language_indirect: [{ kind: 'name_form', subject_type: 'owner', subject_id: 'invented-role', observed_value: 'Dmitry',
      strength: 'weak', review_id: 'r2', excerpt: 'Dmitry diagnosed the heat pump' }],
    review_quality: [], legal_entities: [], related_companies: [], research_log: [],
    sources: [{ source_id: 'site', url: proofUrl, evidence_excerpt: 'Jane Doe is the owner.' },
      { source_id: 'invented', url: 'https://other.example/owner', evidence_excerpt: 'Different person is the sole owner.' }],
    people: [{ person_id: 'jane', full_name: 'Jane Doe', current_role_status: 'current', ownership_status: 'supported',
      role_excerpt: 'Jane Doe is the owner.', source_ids: ['site'] }],
    contacts: [{ type: 'phone', raw_value: '(510) 555-0111', role: 'owner', person_id: 'jane',
      excerpt: 'Jane Doe work phone (510) 555-0111.', public_business_contact: true, source_ids: ['site'] }],
    sales_summary: 'Деловые сведения по компании.', sales_angles: [], limitations: [], conflicts: [], missing_fields: [],
  };
  return output;
}

function placesResponse(places, nextPageToken) {
  return new Response(JSON.stringify({ places, nextPageToken }), { status: 200 });
}

const googlePlace = {
  id: place.place_id, displayName: { text: place.name }, formattedAddress: place.address,
  googleMapsUri: place.maps_url, primaryTypeDisplayName: { text: 'HVAC contractor' }, nationalPhoneNumber: place.phone,
  websiteUri: place.website,
  businessStatus: 'OPERATIONAL', rating: 4.8, userRatingCount: 7, location: { latitude: 37.8, longitude: -122.25 },
};

test('Bay Area filters all nine counties and rejects nearby cities outside the area', async () => {
  const { area: bay, boundary } = await resolveTerritory('Bay Area');
  const { locate } = territoryFilters(bay, boundary);
  assert.equal(boundary.features.length, 9);
  assert.equal(locate({ location: { latitude: 37.334, longitude: -121.89 } }), 'Santa Clara County');
  assert.equal(locate({ location: { latitude: 38.58, longitude: -121.49 } }), false);
  assert.equal(locate({ pureServiceAreaBusiness: true }), 'service_area_unverified');
});

test('без белого списка категорий берутся сантехники и подрядчики, отсеиваются только магазины', async () => {
  const at = (id, label, primaryType) => ({ ...googlePlace, id, displayName: { text: id }, googleMapsTypeLabel: { text: label }, primaryType });
  const fetchPage = async () => placesResponse([at('plumber', 'Plumber', 'plumber'), at('gc', 'General contractor', 'general_contractor'),
    at('store', 'Air conditioning store', 'home_goods_store'), at('supply', 'Heating equipment supplier', 'supplier'),
    at('bridge', 'Bridge', 'bridge'), at('ev', 'Electric vehicle charging station', 'electric_vehicle_charging_station')]);
  const found = await discoverAreaPlaces({ area: { ...area, categories: [] }, key: 'dummy-key', rich: true, fetchPage });
  assert.deepEqual(found.places.map(item => item.place_id).sort(), ['gc', 'plumber']);
  assert.deepEqual(found.rejected_by_category, { 'Air conditioning store': 1, 'Heating equipment supplier': 1, Bridge: 1,
    'Electric vehicle charging station': 1 });
});

test('явный список категорий важнее фильтра магазинов и показывает категории без карточек', async () => {
  const at = (id, label, primaryType) => ({ ...googlePlace, id, displayName: { text: id }, googleMapsTypeLabel: { text: label }, primaryType });
  const fetchPage = async () => placesResponse([at('door', 'Garage door supplier', 'supplier'), at('plumber', 'Plumber', 'plumber'),
    at('store', 'Air conditioning store', 'home_goods_store')]);
  const categories = ['Garage door supplier', 'Plumber', 'Ventilation contractor'];
  const found = await discoverAreaPlaces({ area: { ...area, categories }, key: 'dummy-key', rich: true, fetchPage });
  assert.deepEqual(found.places.map(item => item.place_id).sort(), ['door', 'plumber']);
  assert.deepEqual(found.rejected_by_category, { 'Air conditioning store': 1 });
  assert.deepEqual(found.category_matches, { 'Garage door supplier': 1, Plumber: 1, 'Ventilation contractor': 0 });
});

test('поиск по ID бесплатен, адрес и типы — из Essentials, отсеянные записаны с причиной', async () => {
  const masks = [];
  const details = {
    ChIJpipe000000: { formattedAddress: '1 A St, Oakland, CA', postalAddress: { locality: 'Oakland' }, location: { latitude: 37.8, longitude: -122.25 }, types: ['plumber', 'service'] },
    ChIJberk000000: { formattedAddress: '1 B St, Berkeley, CA', postalAddress: { locality: 'Berkeley' }, location: { latitude: 37.87, longitude: -122.27 }, types: ['service'] },
    ChIJfood000000: { formattedAddress: '1 C St, Oakland, CA', postalAddress: { locality: 'Oakland' }, location: { latitude: 37.8, longitude: -122.25 }, types: ['restaurant', 'food'] },
    ChIJbare000000: { formattedAddress: '1 D St, Oakland, CA', postalAddress: { locality: 'Oakland' }, location: { latitude: 37.8, longitude: -122.25 } },
  };
  const fetchPage = async (url, options) => {
    masks.push(options.headers['x-goog-fieldmask']);
    if (url.endsWith(':searchText')) return placesResponse(['ChIJpipe000000', 'ChIJberk000000', 'ChIJfood000000', 'ChIJbare000000', 'ChIJgone000000'].map(id => ({ id })));
    const id = decodeURIComponent(url.split('/').pop());
    return details[id] ? new Response(JSON.stringify(details[id]), { status: 200 }) : new Response('{}', { status: 404 });
  };
  const cached = new Map();
  const checkpointDetails = async (id, request) => cached.get(id) ?? cached.set(id, await request()).get(id);
  const found = await discoverAreaPlaces({ area: { ...area, locality: 'Oakland', categories: ['Plumber'] }, key: 'dummy-key',
    rich: true, fetchPage, sku: 'ids_only', checkpointDetails });
  assert.equal(masks[0], 'nextPageToken,places.id');
  assert.ok(masks.slice(1).every(mask => mask === 'id,formattedAddress,postalAddress,location,types'));
  assert.deepEqual(found.places.map(item => item.place_id).sort(), ['ChIJbare000000', 'ChIJpipe000000']);
  assert.ok(found.places.every(item => item.category_pending && item.name === null));
  assert.deepEqual(Object.fromEntries(found.dropped_places.map(item => [item.place_id, item.reason])),
    { ChIJberk000000: 'outside_locality', ChIJfood000000: 'non_service_type', ChIJgone000000: 'not_found' });
  assert.equal(found.essentials_requests, 5);
  assert.equal(found.places_sku, 'ids_only');
  const limits = droppedLimits(found, { ...area, locality: 'Oakland' });
  assert.match(limits[0], /отсеял 3 .*в адресе не Oakland — 1, Place ID больше нет в Google — 1, по типам Google не услуга/);
  const costs = costSummary([], found, 2);
  assert.equal(costs.google_places.search_usd, 0);
  assert.equal(costs.google_places.essentials.requests, 5);
  assert.equal(costs.total_usd, 5 * 5 / 1000);
  assert.ok(costLines(costs).some(line => line.includes('Essentials') && line.includes('| 5 |')));
});

test('Chrome отсеивает чужую категорию и закрытые, отсеянное попадает в ограничения', () => {
  const zone = { ...area, categories: ['Plumber', 'Locksmith'] };
  const card = { place_id: 'x', category_pending: true, place_types: ['service'] };
  assert.equal(browserVerdict(zone, card, { name: 'A', category: 'Plumber' }), null);
  assert.equal(browserVerdict(zone, card, { name: 'B', category: 'Roofing contractor' }), 'category');
  assert.equal(browserVerdict(zone, card, { name: 'C', category: 'Plumber', permanently_closed: true }), 'closed_permanently');
  assert.deepEqual(placeFromBrowser(zone, card, { name: 'A', category: 'Plumber' }),
    { name: 'A', category: 'Plumber', categories: ['Plumber', 'service'], matched_categories: ['plumber'] });
  const entry = (id, business, skipped) => ({ place: { place_id: id, category_pending: true, ...(business && placeFromBrowser(zone, card, business)) },
    reviews: business && { business, ...(skipped && { skipped }), complete: true, reviews: [] } });
  const discovery = { area: zone, category_pending: true, rejected_by_category: {}, dropped_places: [], places: [] };
  const result = screenDiscovery(discovery, [entry('p', { name: 'A', category: 'Plumber' }),
    entry('r', { name: 'B', category: 'Roofing contractor' }, 'category'), entry('c', { name: 'C', category: 'Plumber' }, 'closed_permanently'),
    entry('n', null)]);
  assert.deepEqual(result.kept.map(item => item.place.place_id), ['p', 'n']);
  assert.deepEqual(result.discovery.rejected_by_category, { 'Roofing contractor': 1 });
  assert.deepEqual(result.discovery.dropped_places.map(item => [item.place_id, item.reason]), [['c', 'closed_permanently']]);
  assert.deepEqual(result.discovery.category_matches, { Plumber: 1, Locksmith: 0 });
  assert.equal(result.discovery.category_unchecked, 1);
});

test('широкий список выездных услуг без повторов и без объектных подрядчиков', () => {
  for (const list of [FIELD_SERVICE.categories, FIELD_SERVICE.keywords]) assert.equal(new Set(list).size, list.length);
  for (const project of ['General contractor', 'Construction company', 'Mechanical contractor', 'Ventilation contractor']) {
    assert.ok(!FIELD_SERVICE.categories.includes(project), project);
  }
  assert.ok(FIELD_SERVICE.categories.includes('Garage door supplier'));
});

test('поиск не теряет карточки молча: закрытые, вне охвата, без координат и с другим городом записаны с причиной', async () => {
  const at = (id, extra) => ({ ...googlePlace, id, displayName: { text: id }, formattedAddress: id + ', Oakland, CA', ...extra });
  const fetchPage = async () => placesResponse([at('ok'), at('closed', { businessStatus: 'CLOSED_PERMANENTLY' }),
    at('far', { location: { latitude: 10, longitude: 10 } }), at('nowhere', { location: undefined }),
    at('berkeley', { formattedAddress: '1 Main St, Berkeley, CA' })]);
  const { locate } = territoryFilters({ ...area, bounds: { south: 37.7, west: -122.4, north: 37.9, east: -122.1 } }, null);
  const found = await discoverAreaPlaces({ area: { ...area, locality: 'Oakland' }, key: 'dummy-key', rich: true, fetchPage, locate });
  assert.deepEqual(found.places.map(item => item.place_id), ['ok']);
  assert.deepEqual(Object.fromEntries(found.dropped_places.map(item => [item.place_id, item.reason])),
    { berkeley: 'outside_locality', closed: 'closed_permanently', far: 'outside_territory', nowhere: 'no_location' });
  assert.equal(found.outside_locality_unidentified, 0);
  const limits = droppedLimits(found, { ...area, locality: 'Oakland' });
  assert.match(limits[0], /отсеял 4 .*закрыты навсегда — 1, точка на карте вне границы охвата — 1, у карточки нет координат — 1, в адресе не Oakland — 1/);
});

test('a saturated Places result is split and checkpointed without duplicating companies', async () => {
  let requests = 0;
  const checkpoint = new Map();
  const fetchPage = async (url, options) => {
    requests++;
    const body = JSON.parse(options.body);
    const parent = body.locationRestriction.rectangle.high.latitude - body.locationRestriction.rectangle.low.latitude > 0.06;
    if (!parent) return placesResponse([googlePlace]);
    const current = Number(body.pageToken || 0);
    return placesResponse(Array.from({ length: 20 }, () => googlePlace), current < 2 ? String(current + 1) : null);
  };
  const checkpointTile = async (task, search) => {
    if (!checkpoint.has(task.tile)) checkpoint.set(task.tile, await search());
    return checkpoint.get(task.tile);
  };
  const options = { area, key: 'dummy-key', rich: true, refineDepth: 1, fetchPage, checkpointTile };
  const discovered = await discoverAreaPlaces(options);
  assert.equal(discovered.place_count, 1);
  assert.equal(discovered.queries[0].split_into, 4);
  assert.equal(requests, 7);
  await discoverAreaPlaces(options);
  assert.equal(requests, 7);
});

test('DeepSeek evidence keeps owner, contact, name metrics and indirect language independent', async () => {
  const nameClasses = Object.fromEntries(['Stas', 'Maks', 'Dmitry'].map(name =>
    [name.toLowerCase(), { name, class: 'russian', reason: 'test', version: 'names-v2' }]));
  const output = await analyzeCompany({
    place, reviewExport: cached, settings, nameClasses,
    basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
    request: async ({ webSearches, data }) => {
      if (webSearches) return { evidence: [{ url: proofUrl, content: proofText }], log: [{ query_or_source: place.name }] };
      assert.equal(data.recent_text_sample.length, 6);
      assert.equal(data.other_review_records.length, 1);
      return { data: modelResponse() };
    },
  });
  assert.deepEqual(output.technician_name_records.map(item => item.normalized_name), ['Stas', 'Maks', 'Dmitry']);
  // В текущем промпте словаря нет: без классификации имён совпадение неизвестно, а не 0%.
  assert.equal(output.name_metrics[0].dictionary_available, false);
  assert.equal(output.name_metrics[0].name_match_pct, null);
  // Старые прогоны хранят промпт со словарём и пересобираются по нему.
  const oldPrompt = 'следующий стартовый словарь v1\nСтанислав: Stas, Stanislav\nСопоставляй целое выделенное имя';
  const old = rebuildCompanyResearch({ data: modelResponse(), place, reviewExport: cached, basePrompt: oldPrompt, settings });
  assert.equal(old.name_metrics[0].name_match_pct, 33.3);
  assert.equal(output.language_signals.technicians, 'confirmed');
  assert.equal(output.language_signals.owner, 'unknown');
  assert.equal(output.language_signals.company_service, 'unknown');
  assert.deepEqual(output.language_indirect.filter(item => item.subject_type === 'technician').map(item => item.observed_value),
    ['Stas', 'Maks', 'Dmitry']);
  assert.equal(output.language_indirect.find(item => item.subject_id === 'invented-role').subject_type, 'unknown');
  assert.equal(output.language_evidence.length, 1);
  assert.equal(output.scale.current_team_size, null);
  assert.equal(output.scale.recent_same_job_minimum, 4);
  assert.equal(output.scale.recently_named_technicians, 3);
  assert.equal(output.contacts.find(item => item.contact_id === output.preferred_phone.contact_id).role, 'owner');
  assert.equal(output.sources.find(item => item.source_id === 'invented').retrieved, false);
});

test('one pipeline run collects reviews and a restart reuses the unchanged results', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-research-test-'));
  try {
    let remoteCalls = 0;
    const options = {
      folder, manifest: { area, settings, created_at: '2026-12-04' }, signal: new AbortController().signal,
      basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
      log() {}, googleKey: 'dummy-google', openRouterKey: 'dummy-router', reviewWorkers: 2, analysisWorkers: 2,
      fetchPage: async () => { remoteCalls++; return placesResponse([googlePlace]); },
      startBrowser: async () => ({ close: async () => {} }),
      loadReview: async () => { remoteCalls++; return cached; },
      checkCredits: async () => 1, nameCachePath: join(folder, 'name-classes.json'),
      requestModel: async ({ webSearches, ownerSearch, onUsage, phase, data: input }) => {
        remoteCalls++;
        await onUsage({ cost: webSearches || ownerSearch ? 0.005 : 0.001 });
        if (phase === 'names') return { data: { names: input.names.map(name => ({ name, class: 'russian', reason: 'тест' })) } };
        if (phase === 'owner_quick') return { data: { match: 'same', people: [{ name: 'Ron Borisov', title: 'COO' }] } };
        if (phase === 'technicians') {
          assert.equal(input.reviews.length, 6);
          return { data: { people: [{ name: 'Stas', review_id: 'r1', excerpt: 'Stas repaired the furnace', role: 'field' },
            { name: 'Maks', review_id: 'r1', excerpt: 'Maks installed a new thermostat', role: 'field' }] } };
        }
        if (ownerSearch) return { data: { people: [] }, evidence: [{ url: proofUrl, content: proofText }] };
        if (webSearches) return { data: {}, evidence: [{ url: proofUrl, content: proofText }] };
        const { review_quality, ...data } = modelResponse();
        return { data };
      },
    };
    const completed = await runResearch(options);
    assert.equal(completed.run.stage, 'complete');
    assert.equal(completed.run.counts.review_records, 7);
    assert.equal(completed.run.counts.analyzed, 1);
    assert.equal(completed.run.openrouter.requests, 6);
    assert.match(await readFile(join(folder, 'report.md'), 'utf8'), /Владелец — Jane Doe\. Возможно, также владелец — Ron Borisov\. \|/);
    assert.equal(completed.companies[0].review_quality[0].rating_distribution[5], 5);
    assert.equal(remoteCalls, 8);
    // «Техников за год» берётся из отдельного шага: Stas и Maks, а не три имени основного анализа.
    assert.equal(completed.companies[0].scale.recently_named_technicians, 2);
    assert.equal(completed.companies[0].name_metrics[0].year_source, 'technician_scan');
    const metric = completed.companies[0].name_metrics[0];
    assert.equal(metric.name_classes_complete, true);
    assert.equal(metric.russian_names_count, metric.named_records_count);
    const resumed = await runResearch(options);
    assert.equal(resumed.run.stage, 'complete');
    assert.equal(remoteCalls, 8);
    const rebuilt = await runResearch({ ...options, rebuildReport: true,
      requestModel: async () => { throw new Error('Unnecessary model request'); } });
    assert.equal(rebuilt.run.counts.owners_found, 1);
    assert.equal(rebuilt.companies[0].name_metrics[0].name_classes_complete, true);
    assert.equal(rebuilt.companies[0].scale.recently_named_technicians, 2);
    assert.equal(remoteCalls, 8);
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('a stopped large review export is saved and can be resumed on just that card', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-review-checkpoint-'));
  try {
    const stop = new AbortController();
    const exportOf = (count, complete) => ({
      complete, google_review_count: 1210, review_count: count, text_review_count: count, sort: 'newest',
      incomplete_reason: complete ? null : 'collection_in_progress',
      reviews: Array.from({ length: count }, (_, index) => ({ review_id: 'r' + index, rating: 5, review_text: 'Test review' })),
    });
    const large = { ...googlePlace, userRatingCount: 1210 };
    const other = { ...googlePlace, id: 'other-place' };
    const options = {
      folder, manifest: { area, settings, created_at: '2026-12-04' }, signal: stop.signal,
      basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
      collectOnly: true, resumePlaces: [large.id], googleKey: 'dummy-google', reviewWorkers: 2, log() {},
      startBrowser: async () => ({ close: async () => {} }),
      fetchPage: async () => placesResponse([large, other]),
    };
    const stopped = await runResearch({
      ...options,
      loadReview: async (browser, url, { place, onCheckpoint }) => {
        assert.equal(place.place_id, large.id);
        await onCheckpoint(exportOf(1000, false));
        stop.abort(new Error('Stopped during collection'));
        throw stop.signal.reason;
      },
    });
    assert.equal(stopped.run.stage, 'paused');
    assert.equal(stopped.run.counts.review_records, 1000);
    assert.equal(stopped.run.counts.reviews_partial, 1);
    assert.equal(stopped.companies.find(company => company.company_id === other.id).collection.reviews_status, 'pending');

    const resumed = await runResearch({
      ...options, signal: new AbortController().signal,
      fetchPage() { throw new Error('Unnecessary Places request'); },
      loadReview: async (browser, url, { place, previous }) => {
        assert.equal(place.place_id, large.id);
        assert.equal(previous.review_count, 1000);
        return exportOf(1210, true);
      },
    });
    assert.equal(resumed.run.counts.review_records, 1210);
    assert.equal(resumed.run.counts.reviews_complete, 1);
    assert.equal(resumed.run.openrouter.requests, 0);
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('если Google не отдаёт отзывы у двух карточек подряд, сбор ждёт и потом повторяет их', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-throttle-'));
  try {
    const ids = ['p1', 'p2', 'p3', 'p4'];
    const places = ids.map(id => ({ ...googlePlace, id, displayName: { text: 'Card ' + id }, userRatingCount: 5 }));
    const calls = [];
    const sleeps = [];
    const reviews = count => Array.from({ length: count }, (_, index) => ({ review_id: 'r' + index, rating: 5, review_text: 'Good' }));
    const report = await runResearch({
      folder, manifest: { area, settings, created_at: '2026-12-09' }, signal: new AbortController().signal,
      basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
      collectOnly: true, googleKey: 'dummy-google', reviewWorkers: 1, log() {},
      fetchPage: async () => placesResponse(places), startBrowser: async () => ({ close: async () => {} }),
      throttleWaits: [1000, 2000], sleep: async ms => { sleeps.push(ms); },
      loadReview: async (browser, url, { place }) => {
        calls.push(place.place_id);
        if (calls.length <= 2) return { complete: false, incomplete_reason: 'reviews_tab_unavailable', google_review_count: 5,
          browsed_review_count: 0, review_count: 0, text_review_count: 0, reviews: [] };
        return { complete: true, incomplete_reason: null, google_review_count: 5, browsed_review_count: 5,
          review_count: 5, text_review_count: 5, sort: 'newest', reviews: reviews(5) };
      },
    });
    assert.deepEqual(sleeps, [1000]);
    assert.equal(calls.length, 6);
    assert.deepEqual(calls.slice(4).sort(), calls.slice(0, 2).sort());
    assert.equal(report.run.counts.reviews_complete, 4);
    assert.match(await readFile(join(folder, 'report.md'), 'utf8'), /Google притормаживал выдачу отзывов: пауз 1/);
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('признак паузы Google: карточка без отзывов и закрытая одиночная выгрузка различаются', () => {
  const place = { google_review_count: 40 };
  assert.equal(throttleSignal({ incomplete_reason: 'reviews_tab_unavailable', browsed_review_count: 0 }, place), 'soft');
  assert.equal(throttleSignal({ incomplete_reason: 'review_list_stopped_early', browsed_review_count: 3 }, place), 'ok');
  assert.equal(throttleSignal({ incomplete_reason: 'reviews_tab_unavailable', browsed_review_count: 0 }, { google_review_count: 0 }), null);
  assert.equal(throttleSignal({ incomplete_reason: 'google_access_limited', browsed_review_count: 0 }, place), 'hard');
});

test('a saved matching review can repair a clipped text and does not replace changed content', () => {
  const excerpt = 'They installed the new heat pump on Thursday';
  const current = { review_id: 'known', review_text: excerpt + '…', review_text_incomplete: true };
  const prior = { review_id: 'known', review_text: excerpt + ' and helped me with the new controls.' };
  const combined = reconcileReviewRecord(current, prior);
  assert.equal(combined.review_text, prior.review_text);
  assert.equal(combined.review_text_incomplete, false);
  assert.deepEqual(reconcileReviewRecord(current, { ...prior, review_text: 'They came back on a different day.' }), current);
  assert.deepEqual(reconcileReviewRecord(current, { ...prior, review_id: 'another' }), current);
});

test('large analysis sends every saved review between the main sample and the historical requests', async () => {
  const reviewText = 'A technician came to fix the air conditioner. '.repeat(7);
  const all = Array.from({ length: 1210 }, (_, index) => ({
    review_id: 'google-' + index, rating: 5, review_age: 'a week ago', review_text: reviewText + index,
  }));
  const seen = new Set();
  let historyRequests = 0;
  const result = await analyzeCompany({
    place, reviewExport: { ...cached, review_count: 1210, reviews: all },
    settings: { ...settings, webSearches: 0 },
    basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
    request: async ({ data }) => {
      if (data.historical_review_records) {
        historyRequests++;
        for (const review of data.historical_review_records) seen.add(review.external_id);
        return { data: { observations: [] } };
      }
      // Все 1210 отзывов свежие: выборка за год упирается в явный потолок 300.
      assert.equal(data.recent_text_sample.length, 300);
      assert.equal(data.other_review_records.length, 0);
      for (const review of data.recent_text_sample) seen.add(review.external_id);
      return { data: modelResponse() };
    },
  });
  assert.equal(seen.size, 1210);
  assert.ok(historyRequests > 1);
  assert.equal(result.review_samples[0].analysis_input_count, 1210);
  assert.equal(result.review_samples[0].target_count, 300);
  assert.ok(result.limitations.some(item => item.includes('300 новейших из 1210')));
});

test('final team column always shows a number: model estimate, otherwise the minimum seen in reviews', () => {
  const estimated = rebuildCompanyResearch({ data: { ...modelResponse(), team_estimate: { min: 3, max: 5, basis: '4 техника в отзывах за год' } },
    place, reviewExport: cached, basePrompt: '', settings });
  assert.deepEqual(estimated.team_estimate, { min: 3, max: 5, basis: '4 техника в отзывах за год' });
  assert.equal(finalTeam(estimated), '3–5 (4 техника в отзывах за год)');
  const broken = rebuildCompanyResearch({ data: { ...modelResponse(), team_estimate: { min: null, max: null } },
    place, reviewExport: cached, basePrompt: '', settings });
  assert.equal(broken.team_estimate, null);
  assert.match(finalTeam(broken), /^(?:≥\d+ \(минимум по отзывам\)|\d+(?:–\d+)? \D)/);
});

test('review sample covers every text review from the last year, not only the newest 100', () => {
  const reviews = [
    ...Array.from({ length: 140 }, (_, index) => ({ review_id: 'y' + index, review_age: '3 months ago', review_text: 'Fresh ' + index })),
    ...Array.from({ length: 60 }, (_, index) => ({ review_id: 'o' + index, review_age: '3 years ago', review_text: 'Old ' + index })),
  ];
  const sample = makeReviewSample({ reviews, complete: true, collected_on: '2026-12-07' });
  assert.equal(sample.chosen.length, 140);
  assert.ok(sample.chosen.every(record => record.review_text.startsWith('Fresh')));
  const small = makeReviewSample({ reviews: reviews.slice(130), complete: true, collected_on: '2026-12-07' });
  assert.equal(small.chosen.length, 70);
});

test('an unreadable successful OpenRouter response can be retried', async () => {
  await assert.rejects(deepSeekRequest({
    key: 'dummy-key', prompt: 'Return JSON', data: {},
    fetchImpl: async () => new Response('{"incomplete":', { status: 200 }),
  }), { status: 502 });
});

test('ownership search sends both tools without a client-side search or output limit', async () => {
  const result = await deepSeekRequest({
    key: 'dummy-key', ownerSearch: true, prompt: 'Find the owner', data: place,
    fetchImpl: async (url, request) => {
      assert.match(url, /\/responses$/);
      const body = JSON.parse(request.body);
      assert.equal(body.max_tool_calls, undefined);
      assert.equal(body.max_output_tokens, undefined);
      assert.deepEqual(body.tools.map(tool => tool.type), ['openrouter:web_search', 'openrouter:web_fetch']);
      for (const { parameters } of body.tools) {
        assert.equal(parameters.max_uses, undefined);
        assert.equal(parameters.max_total_results, undefined);
      }
      return Response.json({ status: 'completed', output: [{ type: 'message',
        content: [{ type: 'output_text', text: '{"people":[],"sources":[]}' }] }] });
    },
  });
  assert.deepEqual(result.data.people, []);
});

test('cached evidence recovers an abbreviated owner, a reported owner and a CSLB shareholder', async () => {
  const data = modelResponse();
  data.people[0] = { person_id: 'jane', full_name: 'Jane Elizabeth Doe', exact_roles: ['Owner'],
    current_role_status: 'current_as_of_2026-10', role_excerpt: 'A combined quote not present on any one page.' };
  data.people.push(
    { person_id: 'past', full_name: 'Jeff Robinson', exact_roles: ['Owner'], current_role_status: 'current_claimed' },
    { person_id: 'assistant', full_name: 'Dana Taylor', exact_roles: ['Assistant'] },
  );
  const partner = 'https://publisher.example/client-story';
  const registry = 'https://www.cslb.ca.gov/123456';
  data.sources.push({ source_id: 'old', url: 'https://eastbayheating.example/history', document_date: '2016-12-19' });
  const result = rebuildCompanyResearch({
    data, place, reviewExport: cached, basePrompt: await prompt('company-research.base.md'), settings, checkedAt: '2026-12-05',
    web: { evidence: [
      { url: proofUrl, content: proofText + '\nJane Doe, President\nMs. Dana Taylor, Assistant' },
      { url: 'https://eastbayheating.example/history', content: 'Jeff Robinson, owner and founder of East Bay Heating Test.' },
    ] },
    owners: {
      data: { people: [
        { full_name: 'Frank Smith', exact_roles: ['Owner'], current_role_status: 'unverified' },
        { full_name: 'Jane Doe', exact_roles: ['Owner'], current_role_status: 'current' },
      ],
        sources: [{ url: partner, source_type: 'published_testimonial', document_date: '2026-07' }] },
      evidence: [
        { url: partner, content: 'Frank Smith, Owner, East Bay Heating Test · Oakland · July 2026' },
        { url: registry, content: 'East Bay Heating Test. 122 Main Road, Oakland, CA. The qualifying individual ROBERT WILLIAM MILLER certified that he/she owns 10 percent or more of the voting stock/membership interest.' },
      ],
    },
  });
  const people = Object.fromEntries(result.people.map(person => [person.full_name, person]));
  assert.equal(people['Jane Elizabeth Doe'].owner_evidence_status, 'confirmed');
  assert.equal(people['Jane Doe'], undefined);
  assert.equal(people['Dana Taylor'].decision_maker_supported, false);
  assert.equal(people['Jeff Robinson'].owner_evidence_status, 'historical');
  assert.equal(people['Jeff Robinson'].owner_supported, false);
  assert.equal(people['Frank Smith'].owner_evidence_status, 'reported');
  assert.equal(people['Robert William Miller'].role_evidence[0].minimum_voting_interest_pct, 10);
  assert.equal(people['Robert William Miller'].decision_maker_supported, false);
});

test('public ownership evidence can be recovered when the model does not attach citations', async () => {
  const foundUrl = 'https://publication.example.com/client-story';
  const unvisitedUrl = 'https://another.example.com/owner';
  const result = await verifyOwnerSources({
    data: { people: [{ full_name: 'Frank Smith' }], sources: [
      { url: foundUrl, source_type: 'published_testimonial' },
      { url: unvisitedUrl, source_type: 'published_testimonial' },
    ] }, evidence: [], log: [{ note: [foundUrl] }],
  }, place, {
    fetchPage: async url => {
      assert.equal(url, foundUrl);
      return '<h1>East Bay Heating Test &amp; Oakland</h1><p>Frank Smith, Owner</p>';
    },
  });
  assert.equal(result.public_verification_done, true);
  assert.equal(result.evidence.length, 1);
  assert.match(result.evidence[0].content, /Frank Smith, Owner/);
});

test('owner phones are graded by page proof, people-search numbers get their own level', async () => {
  const { ownerPhones } = await import('./research-evidence.mjs');
  const people = [{ person_id: 'p1', full_name: 'Ivan Petrov', owner_evidence_status: 'confirmed', exact_roles: ['owner'] }];
  const citations = [{ url: 'https://eastbayheating.example/about', content: 'Meet the owner\nIvan Petrov, owner\nCell: (510) 555-0199' }];
  const { phones } = ownerPhones([
    { person_name: 'Ivan Petrov', type: 'phone', raw_value: '510.555.0199', source_url: 'https://eastbayheating.example/about' },
    { person_name: 'Ivan Petrov', type: 'phone', raw_value: '(510) 555-0177', source_url: 'https://www.whitepages.com/name/Ivan-Petrov' },
    { person_name: 'Ivan Petrov', type: 'phone', raw_value: '(510) 555-0188', source_url: 'https://yelp.com/biz/x', evidence_excerpt: 'Call Ivan 510-555-0188' },
    { person_name: 'Ivan Petrov', type: 'phone', raw_value: '(510) 555-0110', source_url: 'https://eastbayheating.example' },
  ], people, place, citations);
  assert.equal(phones.length, 4);
  assert.deepEqual(phones.map(item => [item.normalized_value, item.confidence, item.verification]), [
    ['+15105550199', 'high', 'page_verified'], ['+15105550177', 'people_search', 'model_only'],
    ['+15105550188', 'low', 'model_quote'], ['+15105550110', 'company', 'model_only']]);
  assert.equal(phones[0].name_on_page, true);
});

test('Codex сохраняет опубликованный мобильный, неподтверждённый номер из справочника и общую линию раздельно', async () => {
  const { ownerPhones } = await import('./research-evidence.mjs');
  const name = 'Jane Peterson';
  const row = (raw_value, source_type, source_url) => ({ type: 'phone', raw_value, source_type, source_url, person_name: name,
    evidence_excerpt: name + ' ' + raw_value, is_main_company_number: raw_value === place.phone });
  const result = { data: { contacts: [
    row('510-555-0199', 'company_site', 'https://example.org/team'),
    row('510-555-0177', 'people_search', 'https://directory.example.org/person'),
    row(place.phone, 'company_site', 'https://example.org/team'),
  ] }, log: [{ note: ['https://example.org/team', 'https://directory.example.org/person'] }] };
  const fetched = [];
  const verified = await verifyOwnerSources(result, place, { fetchPage: async url => {
    fetched.push(url);
    return 'Jane Peterson, owner. Call me at 510-555-0199';
  } });
  assert.deepEqual(fetched, ['https://example.org/team']);
  const { phones } = ownerPhones(result.data.contacts, [{ full_name: name, owner_evidence_status: 'confirmed' }], place, verified.evidence);
  assert.deepEqual(phones.map(p => [p.normalized_value, p.confidence]), [
    ['+15105550199', 'high'], ['+15105550177', 'people_search'], ['+15105550110', 'company'],
  ]);
});

test('owner phone written in Cyrillic by the owner is matched and counted as self-published', async () => {
  const { ownerPhones, nameSkeleton } = await import('./research-evidence.mjs');
  assert.equal(nameSkeleton('Kositsyn'), nameSkeleton('Косицин'));
  assert.equal(nameSkeleton('Kuznetsov'), nameSkeleton('Кузнецов'));
  assert.notEqual(nameSkeleton('Petrov'), nameSkeleton('Popov'));
  const people = [{ person_id: 'p1', full_name: 'Ivan Kuznetsov', owner_evidence_status: 'candidate', exact_roles: ['owner'] }];
  const url = 'https://jobs-review.example/company/gold-hvac';
  const citations = [{ url, content: 'Ответ работодателя\nМеня зовут Кузнецов Иван, я руководитель Gold HVAC, мой номер +1 (212) 555-0142. Все пруфы сохранены.' }];
  const { phones } = ownerPhones([{ person_name: 'Кузнецов Иван', type: 'phone', raw_value: '+1 (212) 555-0142', source_url: url,
    source_type: 'employer_review' }], people, place, citations);
  assert.deepEqual(phones.map(item => [item.person_name, item.confidence, item.verification, item.self_published]),
    [['Ivan Kuznetsov', 'high', 'page_verified', true]]);
});

test('owner phone search runs as a second step and keeps the owner results', async () => {
  const { searchCompanyOwners } = await import('./company-analysis.mjs');
  const calls = [];
  const result = await searchCompanyOwners({ place, research: null, request: async args => {
    calls.push(args.phase ?? 'ownership');
    if (args.phase === 'owner_phone_plan') return { data: { brands: ['Petrov Cooling LLC'],
      people: [{ full_name: 'Ivan Petrov', variants: ['Иван Петров'] }], phrases: { employee_reviews: 'отзывы сотрудников', phone: 'телефон' } } };
    if (args.phase !== 'owner_phone') return { data: { people: [{ full_name: 'Ivan Petrov', current_role_status: 'current' }],
      contacts: [], sources: [{ url: 'https://a.example' }] }, evidence: [{ url: 'https://a.example', content: 'Ivan Petrov, owner' }], log: [] };
    assert.deepEqual(args.data.people.map(person => person.full_name), ['Ivan Petrov']);
    // Программа сама добавляет запросы по каждому бренду и написанию имени, даже на родном языке.
    for (const query of ['Petrov Cooling отзывы сотрудников', 'Petrov Cooling trademark', '"Иван Петров" телефон', '"Ivan Petrov" phone']) {
      assert.ok(args.seedQueries.includes(query), query);
    }
    return { data: { contacts: [{ person_name: 'Ivan Petrov', type: 'phone', raw_value: '510-555-0101', source_url: 'https://b.example' }],
      sources: [{ url: 'https://b.example' }] }, evidence: [{ url: 'https://b.example', content: 'Ivan Petrov 510-555-0101' }], log: [] };
  } });
  assert.deepEqual(calls, ['ownership', 'owner_phone_plan', 'owner_phone']);
  assert.equal(result.data.people.length, 1);
  assert.equal(result.data.contacts.length, 1);
  assert.equal(result.evidence.length, 2);
  assert.equal(result.phone_search.status, 'found');
});

test('page scan finds a number next to the surname in any spelling and skips company numbers', async () => {
  const { phoneMentions, surnameKeys } = await import('./phone-scan.mjs');
  const keys = surnameKeys([{ full_name: 'Ivan Kuznetsov' }, { full_name: 'Alex K.' }]);
  assert.deepEqual(keys.map(item => item.key), [ (await import('./research-evidence.mjs')).nameSkeleton('Kuznetsov') ]);
  const lines = ['Отзыв сотрудника', 'Ответ: я Кузнецов Иван, руководитель, мой номер +1 (212) 555-0142.', 'Офис: (212) 555-0100',
    'Отзыв 2', 'Отзыв 3', 'Отзыв 4', 'Звоните Петрову: 212-555-0199'];
  const found = phoneMentions(lines, 'https://example.org/r', keys, ['2125550100']);
  assert.deepEqual(found.map(item => [item.number, item.self_published]), [['2125550142', true]]);
});

test('a phone number is never cut out of a longer digit run such as a Russian INN', async () => {
  const { usPhone } = await import('./research-evidence.mjs');
  assert.equal('ИНН 123456789012'.match(usPhone), null);
  assert.equal('+1 (212) 555-0184'.match(usPhone)?.[0], '+1 (212) 555-0184');
  assert.equal('12125550184'.match(usPhone)?.[0], '12125550184');
});

test('the gateway agent never runs more tool calls than its limit, even when a turn asks for many at once', async () => {
  const { experientialAgent } = await import('./llm-gateway.mjs');
  const original = globalThis.fetch;
  let searches = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/responses')) {
      searches++;
      return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"results":[]}' }] }] }));
    }
    const message = body.tools ? { role: 'assistant', content: null, tool_calls: Array.from({ length: 10 }, (_, index) => ({
      id: 'c' + index, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'q' + index }) } })) }
      : { role: 'assistant', content: '{"people":[]}' };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }));
  };
  try {
    const result = await experientialAgent({ key: 'xpl_test', model: 'm', prompt: 'p', data: {}, maxToolCalls: 4 });
    assert.equal(searches, 4);
    assert.deepEqual(result.data, { people: [] });
  } finally {
    globalThis.fetch = original;
  }
});

test('an empty answer cut by length (reasoning loop) is retried a fixed number of times', async () => {
  const { experientialChat, CHAT_EMPTY_RETRIES } = await import('./llm-gateway.mjs');
  const original = globalThis.fetch;
  let calls = 0;
  const rows = [];
  globalThis.fetch = async () => {
    calls++;
    const message = calls < 2 ? { role: 'assistant', content: '' } : { role: 'assistant', content: '{"ok":true}' };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: calls < 2 ? 'length' : 'stop' }] }));
  };
  try {
    const response = await experientialChat({ key: 'xpl_test', model: 'm', prompt: 'p', data: {}, maxOutput: 10, onUsage: row => rows.push(row) });
    assert.equal(calls, 2);
    assert.equal(response.choices[0].message.content, '{"ok":true}');
    assert.equal(rows[1].retry, 1);
    calls = -100;
    await experientialChat({ key: 'xpl_test', model: 'm', prompt: 'p', data: {}, maxOutput: 10 });
    assert.equal(calls, -100 + CHAT_EMPTY_RETRIES + 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('names are classified once: cached spellings are not asked again, unanswered ones are reported', async () => {
  const { classifyNames, recordClass } = await import('./name-classes.mjs');
  const folder = await mkdtemp(join(tmpdir(), 'hvac-names-test-'));
  try {
    const cachePath = join(folder, 'name-classes.json');
    const asked = [];
    const request = async ({ data }) => {
      asked.push(...data.names);
      return { data: { names: data.names.filter(name => name !== 'Zzz').map(name => ({ name, class: name === 'Stas' ? 'russian' : 'other', reason: 'r' })) } };
    };
    const first = await classifyNames({ spellings: new Map([['stas', 'Stas'], ['john', 'John'], ['zzz', 'Zzz']]), cachePath, request });
    assert.deepEqual(first.unanswered, ['Zzz']);
    await classifyNames({ spellings: new Map([['stas', 'Stas'], ['kevin', 'Kevin']]), cachePath, request });
    assert.deepEqual(asked, ['Stas', 'John', 'Zzz', 'Kevin']);
    const saved = JSON.parse(await readFile(cachePath, 'utf8')).names;
    assert.equal(recordClass({ normalized_name: 'S.', observed_spellings: ['John', 'Stas'] }, saved).class, 'russian');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('битый JSON модели не считается готовым анализом и не попадает в кэш', () => {
  const broken = { technician_name_records: [], language_evidence: [], language_indirect: [], people: [], legal_entities: [],
    scale: {}, review_quality: [], '  ': '', '  }: ': '  }' };
  assert.equal(hasResearchFields(broken), false);
  const full = Object.fromEntries(['technician_name_records', 'language_evidence', 'language_indirect', 'people', 'contacts',
    'legal_entities', 'related_companies', 'review_quality', 'sources', 'research_log', 'sales_angles', 'limitations'].map(key => [key, []]));
  assert.equal(hasResearchFields(full), true);
});

test('быстрая проверка BBB: руководство попадает в колонку «Владелец» с меткой имени, совпавший владелец не дублируется', () => {
  const quick = normalizeQuickOwner({ match: 'same', bbb_url: 'https://www.bbb.org/x', people: [
    { name: 'Mr. Ron Borisov', title: 'COO' }, { name: 'Ivan Tabak', title: 'Owner' }, { name: 'Ivan Tabak', title: 'Owner' }, { name: '' },
    { name: 'Customer Support', title: 'Manager' }, { name: 'Steve Contactor', title: 'Owner' }] });
  assert.deepEqual(quick.people.map(person => person.name), ['Ron Borisov', 'Ivan Tabak', 'Steve Contactor']);
  quick.people.pop();
  const research = { people: [{ full_name: 'Ivan Tabak', owner_evidence_status: 'confirmed', ownership_evidence_type: 'owner' }] };
  const classes = { 'ron borisov': { class: 'russian' }, 'ivan tabak': { class: 'ambiguous' } };
  assert.equal(ownerCell({ research, quick_owner: quick }, classes),
    'Ivan Tabak (BBB: Owner; возможно русскоязычное имя), Ron Borisov (BBB: COO; русскоязычное имя)');
  assert.equal(normalizeQuickOwner({ match: 'none', people: [{ name: 'Someone' }] }).people.length, 0);
  assert.equal(ownerCell({ research: { people: [] }, quick_owner: null }, classes), '—');
});

test('% русскоязычных техников: при хотя бы одном точном имени спорные тоже считаются, без точного — нет', () => {
  const metric = (russian, ambiguous, total = 10) => ({ year_technicians_count: total, year_russian_names_count: russian,
    year_ambiguous_names_count: ambiguous, year_russian_names_pct: Math.round(russian / total * 100) });
  assert.equal(russianYearShare(metric(1, 2)), '30% (1 точно + 2 спорных из 10)');
  assert.equal(russianYearShare(metric(0, 2)), '0% (0 из 10, спорных 2 не считаем: нет ни одного точного)');
  assert.equal(russianYearShare(metric(1, 0)), '10% (1 из 10)');
  assert.equal(russianYearShare({ year_technicians_count: 0 }), '— (техников за год нет)');
});

test('извлечение техников: цитата проверяется по отзыву, написания сводятся, field важнее office', async () => {
  const { verifyMentions, mergeMentions, yearReviews } = await import('./technician-scan.mjs');
  const batch = [{ review_id: 'r1', review_text: 'Steve came out and fixed the AC. Thanks to Anna at the office!' },
    { review_id: 'r2', review_text: 'Anna scheduled us fast.', owner_response: 'Thank you, steve will be glad.' }];
  const { accepted, rejected } = verifyMentions([
    { name: 'Steve', review_id: 'r1', excerpt: 'Steve came out and fixed the AC', role: 'field' },
    { name: 'Anna', review_id: 'r2', excerpt: 'Anna scheduled us fast', role: 'office' },
    { name: 'Anna', review_id: 'r1', excerpt: 'Anna came to install', role: 'field' },
    { name: 'steve', review_id: 'r2', excerpt: 'steve will be glad', role: 'unclear', channel: 'owner_response' },
    { name: 'Boris', review_id: 'r9', excerpt: 'Boris fixed it', role: 'field' },
  ], batch);
  assert.equal(rejected, 2);
  const people = mergeMentions(accepted);
  assert.deepEqual(people.map(person => [person.normalized_name, person.role, person.mentions_count]), [['Steve', 'field', 2], ['Anna', 'office', 1]]);
  const year = yearReviews({ collected_on: '2026-12-04', reviews: [{ review_age: 'a month ago', review_text: 'x' },
    { review_age: '2 years ago', review_text: 'y' }, { review_age: 'a week ago', review_text: null }] });
  assert.equal(year.length, 1);
});

test('колонка «Анализ» начинается с адреса компании из карточки Google', () => {
  const analysisOf = place => finalRow({ place, research: { team_analysis: 'Дальше анализ.', scale: {} }, reviews: null }).at(-1)
    .replace(' Телефон не найден.', '').replace(' Владелец не установлен.', '');
  assert.equal(analysisOf({ name: 'Acme Air', address: '78 Dorman Ave, San Francisco, CA 94124' }),
    'Acme Air располагается по адресу 78 Dorman Ave, San Francisco, CA 94124. Дальше анализ.');
  assert.equal(analysisOf({ name: 'Acme Air', address: 'San Francisco, CA 94129' }),
    'Acme Air работает в районе San Francisco, CA 94129, точный адрес в карточке Google скрыт. Дальше анализ.');
  assert.equal(analysisOf({ name: 'Acme Air' }), 'Acme Air: адрес в карточке Google не указан. Дальше анализ.');
  assert.equal(finalRow({ place: { name: 'Acme Air', address: '1 Main St, Oakland, CA' }, research: null, reviews: null }).at(-1),
    'Acme Air располагается по адресу 1 Main St, Oakland, CA. Телефон не найден. Анализ не выполнен. Владелец не установлен.');
});

test('итоговая строка: в «Владелец» только имена, % — число, команда — только число или диапазон', () => {
  const entry = {
    place: { name: 'Acme Air', address: '1 Main St, Oakland, CA' }, place_details: { phone: '+1 415-555-0148' }, reviews: { google_review_count: 40 },
    research: { team_analysis: 'Анализ.', scale: { current_team_size: { min: 6, max: 8, scope: 'technicians', kind: 'estimated' }, recently_named_technicians: 5 },
      name_metrics: [{ year_technicians_count: 5, year_russian_names_count: 1, year_ambiguous_names_count: 1 }],
      people: [{ person_id: 'p1', full_name: 'Ivan Petrov', owner_evidence_status: 'confirmed', ownership_evidence_type: 'owner' }],
      contacts: [{ type: 'phone', normalized_value: '+14155550101', role: 'owner', person_id: 'p1', source_ids: ['s_site'] },
        { type: 'phone', normalized_value: '+14155550148', role: 'company', source_ids: ['s_google_maps'] }],
      sources: [{ source_id: 's_site', url: 'https://acmeair.com/about', company_official: true }] },
    quick_owner: { match: 'confirmed', people: [{ name: 'Ivan Petrov', title: 'Owner', source: 'CSLB (лицензия CA #629538, через tradesp' }] },
  };
  const row = finalRow(entry, { 'ivan petrov': { class: 'russian' } });
  assert.deepEqual(row.slice(0, 8), ['Acme Air', '—', '6–8', 40, 5, 40, 'Ivan Petrov', null]);
  // В «Анализе» только выводы, основания — на листе «Основания».
  assert.match(row.at(-1), /Телефон: \(415\) 555-0148; ещё \(415\) 555-0101 \(Ivan Petrov\)\./);
  // От надёжного к менее надёжному: телефоны и лицензия, затем подтверждённый владелец, затем анализ модели.
  assert.match(row.at(-1), /\(Ivan Petrov\)\. Лицензия CSLB #629538\. Владелец — Ivan Petrov\. Анализ\.$/);
  const grounds = groundsRow(entry, { 'ivan petrov': { class: 'russian' } });
  assert.match(grounds.phones, /Телефон: \(415\) 555-0148 \(Google\); ещё \(415\) 555-0101 \(Ivan Petrov, сайт компании\)\./);
  assert.match(grounds.owners, /Ivan Petrov \(.*CSLB: Owner.*русскоязычное имя\)/);
  assert.equal(withoutSourceNotes('Владельцы — Ron Borisov и Ivan Tabak (Diamond Certified, SF Chamber). Команда 3–5 (по отзывам Yelp).'),
    'Владельцы — Ron Borisov и Ivan Tabak. Команда 3–5.');
  assert.equal(withoutSourceNotes('Команда 3–5 (Max и Alex).'), 'Команда 3–5 (Max и Alex).');
  // Скобка с фактами остаётся, даже если в ней упомянут источник или отзыв; служебное поле из неё убирается.
  for (const kept of ['Да (12 отзывов, около 9 лет).', 'Да (1 отзыв).', 'Да (President в одном справочнике).',
    'Да (owner на сайте, President в BBB).', 'Да (BBB и Diamond Certified, 2026).']) assert.equal(withoutSourceNotes(kept), kept);
  assert.equal(withoutSourceNotes('Есть (4 отзыва из 5 за год в technicians_last_year) факт.'), 'Есть (4 отзыва из 5 за год) факт.');
  assert.equal(withoutSourceNotes('Ноль (technicians_last_year: field=0, office=0, unclear=0).'), 'Ноль.');
  assert.equal(withoutOwnerContradiction('Владелец не найден. Команда 3.', true), 'Команда 3.');
  assert.equal(withoutOwnerContradiction('Владелец не найден, но в BBB указан Ivan Petrov.', true), 'Владелец не найден, но в BBB указан Ivan Petrov.');
  assert.equal(withoutOwnerContradiction('Владелец не найден.', false), 'Владелец не найден.');
  // Соседние факты в том же предложении не теряются.
  assert.equal(withoutOwnerContradiction('Владелец не назван; год основания 2019 указан в каталоге.', true), 'Год основания 2019 указан в каталоге.');
  assert.equal(withoutOwnerContradiction('Бригада из 1–3 техников, но владелец по документам не установлен.', true), 'Бригада из 1–3 техников.');
  assert.equal(prettyPhone('+14155550148'), '(415) 555-0148');
  assert.equal(phoneSentence({ place: {}, research: null }), 'Телефон не найден.');
  assert.equal(licenseSentence({ quick_owner: { people: [] } }), '');
  assert.deepEqual(teamParts({ scale: { recently_named_technicians: 3 } }), { value: '≥3', basis: 'минимум по отзывам' });
  assert.equal(finalRow({ place: { name: 'X' }, research: null, reviews: null })[5], null);
});

test('отчёт ничего не обрезает: все телефоны и все владельцы, «Отбор» с порогами и счётом в ограничениях', () => {
  const phones = ['4155550101', '4155550102', '4155550103', '4155550104', '4155550105', '4155550106'];
  const people = ['Ivan A', 'Ivan B', 'Ivan C', 'Ivan D', 'Ivan E'].map((name, index) => ({ person_id: 'p' + index, full_name: name,
    owner_evidence_status: 'reported', ownership_evidence_type: 'owner' }));
  const entry = { place: { name: 'X', phone: '+14155550100' }, reviews: null,
    research: { people, scale: {}, contacts: phones.map(value => ({ type: 'phone', role: 'company', normalized_value: value })),
      filter_results: { combined_selection: 'review' } } };
  const sentence = phoneSentence(entry);
  for (const value of ['0100', ...phones.map(value => value.slice(-4))]) assert.match(sentence, new RegExp('555-' + value));
  assert.deepEqual(ownerCandidates(entry).map(person => person.name), people.map(person => person.full_name));
  people.push({ person_id: 'u', full_name: 'Unknown / not publicly disclosed', owner_evidence_status: 'reported' });
  assert.equal(ownerCandidates(entry).length, 5, 'заглушка вместо имени — не владелец');
  const lines = selectionLimits([entry, { place: { name: 'Y' }, research: null },
    { place: { name: 'Z' }, research: { filter_results: { combined_selection: 'pass' } },
      owners: { phone_search: { seed_queries: 40, seed_queries_dropped: 17 } } }], { minReviews: null, minTechnicians: 5 });
  assert.match(lines[0], /выше 4\.0; именных .*не меньше 5.*техников не меньше 5\. Из отчёта никто не убран, это только метка: по фильтрам 1, проверить 1, без анализа 1\./);
  assert.match(lines[1], /PHONE_SEED_LIMIT \(40\) у 1 карточек, не выполнено 17 поисков: Z 17\./);
});

test('ответ ChatGPT: JSON достаётся из текста, владелец подтверждается только открытой страницей про компанию', async () => {
  const answer = 'Нашёл вот что.\n```json\n{"owners": [{"name": "Ivan Petrov", "role": "Owner", "source_url": "https://acmeair.com/about?utm_source=chatgpt.com", "quote": "Ivan Petrov, owner"},' +
    ' {"name": "Boris Fake", "role": "CEO", "source_url": "https://acmeair.com/about", "quote": ""},' +
    ' {"name": "Anna Linked", "role": "President", "source_url": "https://www.linkedin.com/in/anna", "quote": ""}],' +
    ' "phones": [{"number": "(415) 555-0101", "whose": "Ivan Petrov", "source_url": "https://acmeair.com/about", "quote": ""}],' +
    ' "licenses": [{"number": "#629538", "source_url": "https://other.com/x", "quote": ""}], "team": {"value": "", "source_url": "", "quote": ""},' +
    ' "russian": [], "notes": "",}\n```';
  assert.ok(parseChatgptAnswer(answer).data);
  assert.ok(parseChatgptAnswer('ничего не нашёл').error);
  const opened = [];
  const fetchPage = async url => { opened.push(url); return url.includes('acmeair.com') ?
    '<html><body><p>Acme Air Heating — family owned. Ivan Petrov, owner. Call (415) 555-0101.</p></body></html>' :
    '<html><body><p>Some other company. License 629538.</p></body></html>'; };
  const result = await checkChatgptAnswer({ place: { name: 'Acme Air Heating', address: '1 Main St, Oakland, CA' } }, answer, { fetchPage });
  assert.deepEqual(result.owners.map(item => [item.name, item.verified, item.check]),
    [['Ivan Petrov', true, 'confirmed'], ['Boris Fake', false, 'not_on_page'], ['Anna Linked', false, 'closed']]);
  assert.equal(result.phones[0].verified, true);
  assert.equal(result.licenses[0].verified, false, 'страница не про эту компанию');
  assert.equal(result.team, null);
  assert.ok(!opened.some(url => url.includes('linkedin')));
  assert.equal(opened.filter(url => url.includes('acmeair.com/about')).length, 1, 'одна страница открывается один раз, utm убран');
  const row = finalRow({ place: { name: 'Acme Air Heating' }, research: null, reviews: null, chatgpt: result });
  assert.equal(row[6], 'Ivan Petrov');
  assert.match(row.at(-1), /Телефон: \(415\) 555-0101 \(Ivan Petrov\)\./);
  assert.match(row.at(-1), /Владелец — Ivan Petrov\. Анализ не выполнен\. По ChatGPT, владельцем может быть Anna Linked \(President\)\.$/);
  assert.doesNotMatch(row.at(-1), /проверить вручную|не проверено|Источники — на листе/);
  const grounds = groundsRow({ place: { name: 'Acme Air Heating' }, research: null, reviews: null, chatgpt: result });
  assert.match(grounds.phones, /\(415\) 555-0101 \(Ivan Petrov, ChatGPT, acmeair\.com\)/);
  assert.match(grounds.chatgpt, /Boris Fake \(CEO\) — на странице по ссылке этого нет/);
});

test('Jev: разбор оценки 1–5; в «Анализе» владельцы без оценки по имени и без противоречия', async () => {
  const answer = score => ({ model: 'jev-1', answers: { ru: { type: 'score', score, confidence: 0.9, probabilities: { 4: 0.95 } } } });
  assert.deepEqual(parseOwnerRussian(answer(3.89)), { score: 5, raw_score: 3.89, confidence: 0.9, probabilities: { 4: 0.95 }, model: 'jev-1' });
  assert.equal(parseOwnerRussian(answer(0.08)).score, 1);
  assert.equal(parseOwnerRussian({ answers: {} }), null);
  assert.equal(parseOwnerRussian(answer(7)), null);
  const asked = [];
  const result = await scoreOwnerRussian({ spellings: new Map([['samir lutvaliyev', 'Samir Lutvaliyev'], ['john smith', 'John Smith'], ['x', 'X']]),
    cachePath: null, request: async ({ state, questions }) => {
      asked.push(state);
      assert.equal(questions.ru.type, 'score');
      assert.equal(questions.ru.criteria.length, 5);
      if (state.includes('X.')) throw new Error('502');
      return answer(state.includes('Samir') ? 3.89 : 0.1);
    } });
  assert.equal(asked.length, 3);
  assert.equal(result.names['samir lutvaliyev'].score, 5);
  assert.equal(result.names['john smith'].score, 1);
  assert.deepEqual(result.failed.map(item => item.name), ['X']);
  const entry = { place: { name: 'Reliable', address: '1 Main St, San Francisco, CA' }, reviews: null,
    research: { team_analysis: 'Команда 1–2. Владелец или основатель не найден; совпадения относятся к другим компаниям. Конец.', scale: {} },
    quick_owner: { match: 'confirmed', people: [{ name: 'Samir Lutvaliyev', title: 'Owner', source: 'BBB' }, { name: 'John Smith', source: 'BBB' }] } };
  const row = finalRow(entry);
  assert.equal(row[6], 'Samir Lutvaliyev, John Smith');
  assert.equal(finalColumns.length, 10);
  assert.ok(!finalColumns.includes('Владелец русскоязычный (1–5)'));
  assert.match(row.at(-1), /Телефон не найден\. Владельцы — Samir Lutvaliyev и John Smith\. Команда 1–2\./);
  assert.doesNotMatch(row.at(-1), /основатель не найден/);
  assert.match(groundsRow(entry).owners, /Samir Lutvaliyev \(BBB: Owner\)/);
  assert.doesNotMatch(groundsRow(entry).owners, /Jev/);
  // Фраза с именем остаётся, без владельца текст не трогается.
  assert.equal(withoutOwnerContradiction('Владелец не установлен; профиль Anton Badmaev не подтверждён.', true), 'Владелец не установлен; профиль Anton Badmaev не подтверждён.');
  assert.equal(withoutOwnerContradiction('Владелец не установлен.', false), 'Владелец не установлен.');
});

test('очередь ChatGPT: русскоязычные компании выше компаний без владельца, файлы без ответа перенумеровываются', async () => {
  const next = { place: { place_id: 'next', name: 'Next HVAC', google_review_count: 393 },
    research: { people: [{ person_id: 'p1', full_name: 'Aleksandr Shishov', owner_evidence_status: 'confirmed', ownership_evidence_type: 'owner' }],
      name_metrics: [{ year_technicians_count: 9, year_russian_names_count: 3, year_ambiguous_names_count: 2 }] } };
  const empty = { place: { place_id: 'empty', name: 'Duct Cleaners', google_review_count: 5 }, research: { people: [] } };
  const smith = { place: { place_id: 'smith', name: 'Smith Air', google_review_count: 50 },
    quick_owner: { match: 'name_only', people: [{ name: 'John Smith', title: 'Owner', source: 'BBB' }] }, research: { people: [] } };
  next.company_russian_scores = (await scoreCompanyRussian({ entries: [next], cachePath: null,
    request: async () => ({ answers: { ru: { type: 'score', score: 4, confidence: 0.9 } } }) })).places;
  const first = chatgptPriority(next);
  assert.equal(first.score, 41, 'первичная 5 → уровень 4, без телефона владельца +1');
  assert.ok(first.score > chatgptPriority(empty).score, 'русскоязычная компания с найденным владельцем выше компании без владельца');
  assert.match(first.reasons.join(', '), /первичная оценка 5 из 5, русскоязычные техники 56% \(5 из 9\), нет телефона владельца/);
  assert.equal(chatgptPriority(smith).score, 3, 'владелец по слабому источнику и без телефона');
  const folder = await mkdtemp(join(tmpdir(), 'hvac-chatgpt-'));
  await writeChatgptPrompts(folder, [empty, smith, next]);
  const order = await readFile(join(folder, 'chatgpt', 'ПОРЯДОК.txt'), 'utf8');
  assert.match(order, /1 Next HVAC — первичная оценка 5 из 5/);
  // Порядок поменялся: пустой файл ответа переименован, заполненный ответ остаётся под старым именем.
  await writeFile(join(folder, 'chatgpt', '3 Duct Cleaners - ответ.txt'), 'ответ', 'utf8');
  next.company_russian_scores = {}; next.research.name_metrics = [];
  await writeChatgptPrompts(folder, [empty, smith, next]);
  const files = (await readdir(join(folder, 'chatgpt'))).sort();
  assert.ok(files.includes('3 Duct Cleaners - ответ.txt'));
  assert.ok(files.includes('3 Next HVAC - запрос.txt') && !files.includes('1 Next HVAC - запрос.txt'));
  await rm(folder, { recursive: true, force: true });
});

test('вывод по ChatGPT: признак русского языка назван отдельно, подтверждённый человек и телефон Google не считаются', () => {
  const chatgpt = {
    owners: [{ name: 'Aleksandr Shishov', verified: true, check: 'confirmed' }, { name: 'Aleksandr Shishov', verified: false, check: 'closed' },
      { name: 'Rose Ong', verified: false, check: 'closed' }],
    phones: [{ number: '(628) 555-0133', verified: false, check: 'unavailable' }, { number: '(415) 555-0198', verified: false, check: 'closed' }],
    russian: [{ evidence: 'Languages spoken: Russian', verified: false, check: 'unavailable' }],
    team: { value: '2', verified: false, check: 'closed' } };
  assert.equal(chatgptConclusion({ place: { phone: '+16285550133' }, chatgpt }),
    'По ChatGPT, русский язык указан: Languages spoken: Russian. Ещё номера по ChatGPT: (415) 555-0198. ' +
    'По ChatGPT, владельцем может быть Rose Ong. По ChatGPT, команда: 2.');
  assert.equal(chatgptConclusion({ place: {}, chatgpt: { owners: [], phones: [], russian: [], team: null } }), '');
  // Заметка без находок не теряется: текст заметки виден и в «Анализе», и в «Основаниях».
  const noted = { place: {}, research: null, reviews: null, chatgpt: { owners: [], phones: [], russian: [], team: null, notes: 'Samir относится к другой компании.' } };
  assert.equal(chatgptConclusion(noted), 'Заметка ChatGPT: Samir относится к другой компании.');
  assert.equal(groundsRow({ ...noted, place: { name: 'R' } }).chatgpt, 'По ChatGPT (поиск вручную): заметка ChatGPT: Samir относится к другой компании.');
});

test('первичная оценка: Jev видит всех людей компании, оценка сбрасывается при новых именах', async () => {
  const entry = { place: { place_id: 'p1', name: 'Next HVAC' }, reviews: null,
    research: { scale: {}, team_analysis: 'Команда.',
      people: [{ full_name: 'Aleksandr Shishov', owner_evidence_status: 'confirmed', ownership_evidence_type: 'owner', exact_roles: ['owner'] },
        { full_name: 'Stanislav Dzyvichkevych', owner_evidence_status: 'unknown', exact_roles: ['technician (per BBB)'] },
        { full_name: 'Bob Other', owner_evidence_status: 'unknown', exact_roles: ['NOT owner of Next HVAC'] }],
      technician_scan: { people: [{ normalized_name: 'Maks', observed_spellings: ['Maks', 'Max'], role: 'field', mentions_count: 4 },
        { normalized_name: 'Rose', role: 'office', mentions_count: 2 }] },
      technician_name_records: [{ normalized_name: 'Maks' }, { normalized_name: 'Dima', review_mentions_count: 1 }] } };
  const names = companyNames(entry);
  assert.deepEqual(names.owners.map(person => person.name), ['Aleksandr Shishov']);
  assert.deepEqual(names.others, [{ name: 'Stanislav Dzyvichkevych', role: 'technician' }]);
  assert.deepEqual(names.staff.map(person => [person.name, person.role, person.mentions, person.spellings]), [['Maks', 'field', 4, ['Max']], ['Rose', 'office', 2, []]]);
  assert.deepEqual(names.older.map(person => person.name), ['Dima']);
  const state = companyRussianState(entry);
  assert.match(state, /Owners and management: Aleksandr Shishov \(confirmed\)/);
  assert.match(state, /Maks \[also Max\] — technician — 4; Rose — office staff — 2/);
  assert.doesNotMatch(state, /Bob Other/);
  assert.equal(companyRussianState({ place: { place_id: 'p2' }, research: null }), null);
  const asked = [];
  const result = await scoreCompanyRussian({ entries: [entry, { place: { place_id: 'p2' }, research: null }], cachePath: null,
    request: async ({ state: text, questions }) => { asked.push(text); assert.equal(questions.ru.criteria.length, 5);
      return { answers: { ru: { type: 'score', score: 3.8, confidence: 0.8 } } }; } });
  assert.equal(asked.length, 1);
  entry.company_russian_scores = result.places;
  const row = finalRow(entry);
  assert.equal(finalColumns[7], 'Первичная оценка (1–5)');
  assert.equal(row[7], 5);
  assert.match(groundsRow(entry).primary, /^5 из 5 \(уверенность 0\.8\)\. Jev видел: владельцы: Aleksandr Shishov; .*сотрудники за год: Maks \(выезд, 4\), Rose \(офис, 2\)/);
  // Новое имя — старая оценка больше не подходит.
  entry.research.technician_scan.people.push({ normalized_name: 'Stas', role: 'field', mentions_count: 1 });
  assert.equal(companyRussianFor(result.places, entry), null);
  assert.equal(finalRow(entry)[7], null);
});

test('ChatGPT без подтверждения: «не владелец» уходит из владельцев и Jev, русский язык снимает «признаков нет», телефоны владельцев видны', () => {
  const entry = { place: { place_id: 'g', name: 'Galaxy', address: '1 Main St, San Francisco, CA 94109', phone: '+14155550123' }, reviews: null,
    research: { team_analysis: 'Команда большая. Признаков русскоязычной команды нет: славянские фамилии не доказывают язык. Конец.', scale: {},
      people: [{ person_id: 'p1', full_name: 'Ron Borisov', owner_evidence_status: 'confirmed', ownership_evidence_type: 'owner' },
        { person_id: 'p2', full_name: 'Samir Lutvaliyev', owner_evidence_status: 'reported', ownership_evidence_type: 'owner' }] },
    chatgpt: { owners: [], licenses: [], team: null,
      phones: [{ number: '4155550173', whose: 'Номер для связи с Ron Borisov', verified: false, check: 'unavailable' },
        { number: '9255550178', whose: 'Рабочий номер компании в CSLB', verified: false, check: 'closed' }],
      russian: [{ evidence: 'The Switch Is On указывает русский язык', source_url: 'https://www.switchison.org/contractors/1449', verified: false, check: 'unavailable' }],
      not_owners: [{ name: 'Samir Lutvaliyev', reason: 'владелец Altai Mechanical, связь не подтверждена', verified: false, check: 'not_checked' }] } };
  assert.deepEqual(ownerCandidates(entry).map(person => person.name), ['Ron Borisov']);
  const names = companyNames(entry);
  assert.ok(![...names.owners, ...names.others].some(person => person.name === 'Samir Lutvaliyev'), 'Samir не передаётся Jev');
  assert.match(companyRussianState(entry), /Russian language is listed for this company by 1 source\(s\): switchison\.org/);
  const cell = analysisCell(entry);
  assert.doesNotMatch(cell, /Признаков русскоязычной команды нет/);
  assert.match(cell, /Команда большая\. Конец\./);
  assert.equal(cell, 'Galaxy располагается по адресу 1 Main St, San Francisco, CA 94109. Телефон: (415) 555-0123. Владелец — Ron Borisov. ' +
    'Команда большая. Конец. По ChatGPT, телефоны владельцев: Ron Borisov (415) 555-0173. ' +
    'По ChatGPT, русский язык указан: The Switch Is On указывает русский язык. ' +
    'Ещё номера по ChatGPT: (925) 555-0178 — рабочий номер компании в CSLB. ' +
    'По ChatGPT, к этой компании не относятся: Samir Lutvaliyev — владелец Altai Mechanical, связь не подтверждена.');
  assert.match(groundsRow(entry).owners, /не владельцы этой компании: Samir Lutvaliyev/);
  assert.match(groundsRow(entry).primary, /по ChatGPT \(не проверено\) русский язык указан на: switchison\.org/);
  // Без указания на русский язык фраза DeepSeek остаётся.
  entry.chatgpt.russian = [];
  assert.match(analysisCell(entry), /Признаков русскоязычной команды нет/);
});

test('Jev не видит людей, которых поиск сам отнёс к другой компании', () => {
  const entry = { place: { name: 'Friendly Hands Air Duct Cleaners', place_id: 'x' }, research: { people: [
    { full_name: 'Natalya Danelyan', ownership_status: 'unknown', exact_roles: ['Director of Friendly Hands, Inc. (Porter Ranch) — NOT attributed to the San Francisco business; name-only similarity'] },
    { full_name: 'Edwin Mergy', ownership_status: 'owner_of_different_entity_not_target', exact_roles: ['Owner'] },
    { full_name: 'Jay (surname unknown)', ownership_status: 'none_observed', exact_roles: ['technician (first name only; observed in customer reviews)'] },
  ] } };
  assert.deepEqual(companyNames(entry).others.map(person => person.name), ['Jay (surname unknown)']);
});

test('«Анализ»: фраза модели, которая только повторяет владельцев, убирается, остальное в ней остаётся', () => {
  const names = ['Aleksandr Shishov'];
  assert.equal(withoutOwnerRepeat('Команда 9. Владелец — Aleksandr Shishov; Rose Ong указана ассистентом. Конец.', names),
    'Команда 9. Rose Ong указана ассистентом. Конец.');
  assert.equal(withoutOwnerRepeat('Команда 9. Владельцы — Aleksandr Shishov. Конец.', names), 'Команда 9. Конец.');
  assert.equal(withoutOwnerRepeat('Владелец Aleksandr Shishov нанял John.', names), 'Владелец Aleksandr Shishov нанял John.');
});

test('отзывы из ответа Google: полный текст на языке автора, ответ владельца, точная дата, конец списка', () => {
  const review = (id, rating, text, response) => [[id, ['0x0:0x6ef6861d092039bb', null, 1793652572493890, 1793652572493890, null, null, 'a month ago'],
    [[rating], null, null, null, null, null, null, null, null, null, null, null, null, null, ['en'], text],
    response ? [null, 1794370737000000, null, '4 weeks ago', null, null, null, null, null, null, null, null, null, ['it'], response] : null]];
  const batch = (token, reviews) => JSON.stringify([['wrb.fr', 'qv9Egd', JSON.stringify([null, token, reviews]), null, null, null, 'generic']]);
  const long = 'Garry replaced the water heater. '.repeat(40).trim();
  const body = ")]}'\n\n120\n" + batch('next:10', [
    review('A', 5, [[long, null, [0, long.length]]], [['Grazie Mille!', null, [0, 13]], ['Thank you very much!', null, [0, 20]]]),
    review('B', 4, null, null),
    review('C', 9, [['bad rating']], null),
  ]) + '\n55\n[["di",42],["af.httprm",41,"1",3]]\n';
  const first = parseReviewBatch(body);
  assert.equal(first.batches, 1);
  assert.equal(first.end, false);
  assert.deepEqual(first.items.map(item => item.record.review_id), ['A', 'B']);
  assert.equal(first.items[0].place, 'cid:7995725647708174779');
  assert.deepEqual(first.items[0].record, {
    review_id: 'A', rating: 5, review_age: 'a month ago', published_at: '2026-11-02T20:49:32.493Z',
    review_text: long, review_text_incomplete: false,
    owner_response_text: 'Grazie Mille!', owner_response_incomplete: false, owner_response_translated: false,
  });
  assert.equal(first.items[1].record.review_text, null);
  assert.equal(first.items[1].record.owner_response_text, null);
  assert.equal(parseReviewBatch(")]}'\n" + batch(null, [review('D', 3, [['last']], null)])).end, true);
  assert.deepEqual(parseReviewBatch('<html>error</html>'), { items: [], batches: 0, end: false });
});

test('карточка, где Google отдал список до конца, не собирается повторно при обычном продолжении', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-list-ended-'));
  try {
    const places = ['p1', 'p2', 'p3'].map(id => ({ ...googlePlace, id, displayName: { text: 'Card ' + id }, userRatingCount: 5 }));
    const calls = [];
    const reviews = count => Array.from({ length: count }, (_, index) => ({ review_id: 'r' + index, rating: 5, review_text: 'Good' }));
    const run = () => runResearch({
      folder, manifest: { area, settings, created_at: '2026-12-09' }, signal: new AbortController().signal,
      basePrompt: '', pipelinePrompt: '', collectOnly: true, googleKey: 'dummy-google', reviewWorkers: 1, log() {},
      fetchPage: async () => placesResponse(places), startBrowser: async () => ({ close: async () => {} }), sleep: async () => {},
      loadReview: async (browser, url, { place }) => {
        calls.push(place.place_id);
        const reason = { p1: 'google_list_ended', p2: 'review_list_stopped_early', p3: 'collection_in_progress' }[place.place_id];
        return { complete: false, incomplete_reason: reason, google_review_count: 5, browsed_review_count: 4,
          review_count: 4, review_count_verified: place.place_id === 'p3', text_review_count: 4, sort: 'newest', reviews: reviews(4) };
      },
    });
    await run();
    assert.deepEqual(calls.sort(), ['p1', 'p2', 'p3']);
    calls.length = 0;
    await run();
    // Прерванный посреди сбора остаётся в очереди, даже если счётчик уже сверен.
    assert.deepEqual(calls.sort(), ['p2', 'p3']);
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('карточка без отзывов считается полной с нулём, только если оба источника не знают ни одного отзыва', () => {
  const missingTab = { complete: false, incomplete_reason: 'reviews_tab_unavailable', google_review_count: null,
    browsed_review_count: 0, review_count: 0, text_review_count: 0, reviews: [] };
  const empty = markNoReviews(missingTab, { google_review_count: null });
  assert.equal(empty.complete, true);
  assert.equal(empty.incomplete_reason, null);
  assert.equal(empty.google_review_count, 0);
  assert.equal(empty.no_reviews, true);
  assert.equal(throttleSignal(empty, { google_review_count: null }), null);
  // Places знает отзывы — вкладка пропала из-за Google, карточка остаётся частичной.
  assert.equal(markNoReviews(missingTab, { google_review_count: 5 }), missingTab);
  // Счётчик на странице есть — тоже не «нет отзывов».
  const counted = { ...missingTab, google_review_count: 3 };
  assert.equal(markNoReviews(counted, { google_review_count: null }), counted);
  const stopped = { ...missingTab, incomplete_reason: 'review_list_stopped_early' };
  assert.equal(markNoReviews(stopped, { google_review_count: null }), stopped);
});

test('оплаченный ответ модели без scale и language_evidence сохраняется, и пересборка его не теряет', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'hvac-research-test-'));
  try {
    let analysisCalls = 0;
    const options = {
      folder, manifest: { area, settings, created_at: '2026-12-04' }, signal: new AbortController().signal,
      basePrompt: await prompt('company-research.base.md'), pipelinePrompt: await prompt('company-research.pipeline.md'),
      log() {}, googleKey: 'dummy-google', openRouterKey: 'dummy-router', reviewWorkers: 2, analysisWorkers: 2,
      fetchPage: async () => placesResponse([googlePlace]),
      startBrowser: async () => ({ close: async () => {} }),
      loadReview: async () => cached,
      checkCredits: async () => 1, nameCachePath: join(folder, 'name-classes.json'),
      requestModel: async ({ webSearches, ownerSearch, onUsage, phase, data: input }) => {
        await onUsage({ cost: 0.001 });
        if (phase === 'names') return { data: { names: input.names.map(name => ({ name, class: 'russian', reason: 'тест' })) } };
        if (phase === 'owner_quick') return { data: { match: 'same', people: [] } };
        if (phase === 'technicians') return { data: { people: [] } };
        if (ownerSearch) return { data: { people: [] }, evidence: [] };
        if (webSearches) return { data: {}, evidence: [] };
        analysisCalls++;
        const { review_quality, scale, language_evidence, ...data } = modelResponse();
        return { data };
      },
    };
    const completed = await runResearch(options);
    assert.equal(completed.run.counts.analyzed, 1);
    assert.equal(analysisCalls, 1);
    const rebuilt = await runResearch({ ...options, rebuildReport: true,
      requestModel: async () => { throw new Error('Unnecessary model request'); } });
    assert.equal(rebuilt.run.counts.analyzed, 1);
    assert.ok(!rebuilt.run.limitations.some(line => line.includes('Нет подходящего сохранённого ответа')));
    assert.ok(rebuilt.companies[0].limitations.includes("Модель пропустила разделы: language_evidence."));
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});

test('бюджет общий для параллельных этапов, запас по фактическим тратам, остаток карточек в ограничениях', async () => {
  const { cardReserve, CARD_RESERVE, overBudget, recordUsage, usageSaved } = await import('./run-common.mjs');
  const { quickOwnerPhase } = await import('./run-owners.mjs');
  const folder = await mkdtemp(join(tmpdir(), 'hvac-ledger-test-'));
  try {
    const usagePath = join(folder, 'usage.jsonl');
    // Запас: пока карточек меньше 5 — замер по прошлым прогонам, потом 90-й перцентиль этого прогона.
    assert.equal(cardReserve([], CARD_RESERVE.owner), 0.14);
    const usage = [];
    for (const [index, cost] of [0.01, 0.02, 0.03, 0.04, 0.05, 0.3].entries()) {
      await recordUsage(usage, usagePath, { cost }, { place_id: 'p' + index, phase: 'ownership' });
    }
    assert.equal(cardReserve(usage, CARD_RESERVE.owner), 0.05);
    assert.equal((await readFile(usagePath, 'utf8')).trim().split('\n').length, 6);
    // Другой этап тратит параллельно: быстрая проверка видит эти траты и останавливается на пороге.
    const entries = ['a', 'b', 'c', 'd'].map(id => ({ place: { place_id: id, name: id }, paths: { quickOwner: join(folder, id + '.json') } }));
    const issues = [];
    await quickOwnerPhase(entries, { signal: new AbortController().signal, log() {}, issues, analysisWorkers: 1, openRouterKey: 'dummy',
      budget: 0.5, requestModel: async ({ onUsage }) => {
        await recordUsage(usage, usagePath, { cost: 0.05 }, { place_id: null, phase: 'ownership' });
        await onUsage({ cost: 0.007 });
        return { data: { match: 'none', people: [] } };
      } }, usage, usagePath);
    await usageSaved(usagePath);
    assert.ok(overBudget(usage, 0.5));
    assert.ok(issues.includes('Достигнут заданный порог расходов OpenRouter. Без быстрой проверки осталось карточек: 3.'), issues.join(' | '));
  } finally {
    if (dirname(folder) === resolve(tmpdir())) await rm(folder, { recursive: true, force: true });
  }
});
