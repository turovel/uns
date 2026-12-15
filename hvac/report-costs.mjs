import { PLACE_DETAILS_PRICING } from './place-details.mjs';

export const money = usage => usage.reduce((sum, item) => sum + (Number.isFinite(item.cost) ? item.cost : 0), 0);

// Прайс Google: https://developers.google.com/maps/billing-and-pricing/pricing
// Прогоны до 2026-12-10 запрашивали в поиске rating, websiteUri и nationalPhoneNumber, и каждая страница выдачи
// тарифицировалась как Text Search Enterprise; в discovery.json таких прогонов нет places_sku. run5 (2026-12-10) — поля Pro.
// С 2026-12-10 поиск просит только Place ID (IDs Only, бесплатно), а адрес и типы каждой карточки — Place Details Essentials.
// Бесплатный месячный лимит считается на весь аккаунт, здесь его не вычитаем.
export const PLACES_PRICING_BY_SKU = {
  enterprise: { sku: 'Places API Text Search Enterprise', usd_per_1000: 35, free_per_month: 1000,
    checked_on: '2026-12-07', source: 'https://developers.google.com/maps/billing-and-pricing/pricing' },
  pro: { sku: 'Places API Text Search Pro', usd_per_1000: 32, free_per_month: 5000,
    checked_on: '2026-12-10', source: 'https://developers.google.com/maps/billing-and-pricing/pricing' },
  ids_only: { sku: 'Places API Text Search Essentials (IDs Only)', usd_per_1000: 0, free_per_month: null,
    checked_on: '2026-12-10', source: 'https://developers.google.com/maps/billing-and-pricing/pricing' },
};
export const ESSENTIALS_PRICING = { sku: 'Places API Place Details Essentials', usd_per_1000: 5, free_per_month: 10000,
  checked_on: '2026-12-10', source: 'https://developers.google.com/maps/billing-and-pricing/pricing' };
export const placesPricing = discovery => PLACES_PRICING_BY_SKU[discovery?.places_sku] ?? PLACES_PRICING_BY_SKU.enterprise;
export const phaseNames = { names: 'Классификация имён', ownership: 'Поиск владельцев', owner_phone: 'Поиск телефона владельца', owner_phone_plan: 'План поиска телефона', web: 'Веб-поиск о компании', history: 'Старые отзывы',
  analysis: 'Основной анализ', technicians: 'Извлечение техников за год', owner_quick: 'Быстрая проверка владельца (веб-поиск профиля BBB)',
  company_web: 'Сведения о компании', owner_russian: 'Русскоязычность владельца (Jev)', other: 'Без отметки этапа' };

function usagePhase(item) {
  if (item.phase) return item.phase;
  return item.server_tool_use_details?.web_search_requests ? 'web' : 'other';
}

export function costSummary(usage, discovery, places, detailRequests = 0) {
  const phases = {};
  for (const item of usage) {
    const phase = usagePhase(item);
    const row = phases[phase] ??= { requests: 0, cost_usd: 0, web_searches: 0, input_tokens: 0, output_tokens: 0 };
    row.requests++;
    row.cost_usd += Number.isFinite(item.cost) ? item.cost : 0;
    row.web_searches += item.server_tool_use_details?.web_search_requests ?? 0;
    row.input_tokens += item.input_tokens ?? item.prompt_tokens ?? 0;
    row.output_tokens += item.output_tokens ?? item.completion_tokens ?? 0;
  }
  const pages = discovery?.queries?.reduce((sum, query) => sum + (query.pages ?? 0), 0) ?? 0;
  const pricing = placesPricing(discovery);
  const searchCost = pages * pricing.usd_per_1000 / 1000;
  const essentialsRequests = discovery?.essentials_requests ?? 0;
  const essentialsCost = essentialsRequests * ESSENTIALS_PRICING.usd_per_1000 / 1000;
  const placesCost = searchCost + essentialsCost;
  const openrouter = money(usage);
  const detailsCost = detailRequests * PLACE_DETAILS_PRICING.usd_per_1000 / 1000;
  const companies = places || 1;
  return {
    openrouter_usd: openrouter, openrouter_by_phase: phases,
    google_places: { requests: pages, list_price_usd: placesCost, search_usd: searchCost, ...pricing,
      ...(essentialsRequests && { essentials: { requests: essentialsRequests, list_price_usd: essentialsCost, ...ESSENTIALS_PRICING } }) },
    google_place_details: { requests: detailRequests, list_price_usd: detailsCost, ...PLACE_DETAILS_PRICING },
    total_usd: openrouter + placesCost + detailsCost, per_company_usd: (openrouter + placesCost + detailsCost) / companies,
    not_included: ['Chrome и локальный компьютер', 'бесплатный месячный лимит Google, если он ещё не израсходован'],
  };
}

export function costLines(costs) {
  const usd = value => '$' + value.toFixed(value < 1 ? 4 : 2);
  const lines = ['## Расходы', '', '| Статья | Запросов | Веб-поисков | Сумма |', '| --- | ---: | ---: | ---: |'];
  for (const [phase, row] of Object.entries(costs.openrouter_by_phase).sort((a, b) => b[1].cost_usd - a[1].cost_usd)) {
    lines.push('| OpenRouter · ' + (phaseNames[phase] ?? phase) + ' | ' + row.requests + ' | ' + row.web_searches + ' | ' + usd(row.cost_usd) + ' |');
  }
  const essentials = costs.google_places.essentials;
  lines.push('| Google Places · поиск карточек | ' + costs.google_places.requests + ' | — | ' +
    usd(costs.google_places.search_usd ?? costs.google_places.list_price_usd) + ' |');
  if (essentials) lines.push('| Google Places · адрес и типы карточек (Essentials) | ' + essentials.requests + ' | — | ' + usd(essentials.list_price_usd) + ' |');
  if (costs.google_place_details?.requests) lines.push('| Google Places · телефон и сайт карточек | ' + costs.google_place_details.requests +
    ' | — | ' + usd(costs.google_place_details.list_price_usd) + ' |');
  lines.push(
    '| **Итого** | | | **' + usd(costs.total_usd) + '** |', '',
    'На одну карточку · ' + usd(costs.per_company_usd) + '. Google Places посчитан по прайсу ' + costs.google_places.sku + ' ($' +
      costs.google_places.usd_per_1000 + ' за 1000, проверено ' + costs.google_places.checked_on + ').' +
      (costs.google_places.free_per_month ? ' Если месячные ' + costs.google_places.free_per_month +
        ' бесплатных запросов ещё не израсходованы, Google за них не берёт.' : ' Поиск только по Place ID Google не тарифицирует.') +
      (essentials ? ' Essentials — по прайсу ' + essentials.sku + ' ($' + essentials.usd_per_1000 + ' за 1000, ' +
        essentials.free_per_month + ' в месяц бесплатно).' : ''), '');
  return lines;
}
