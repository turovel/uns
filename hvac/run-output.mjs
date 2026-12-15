import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { bestOwnerPhone, phoneConfidence, writeXlsx } from './report-xlsx.mjs';
import { DEEPSEEK_MODEL } from './company-analysis.mjs';
import { SAMPLE_TARGET, SELECTION, withPlaceRating } from './research-evidence.mjs';
import { TECH_SCAN_BATCH } from './technician-scan.mjs';
import { nameClassKey } from './name-classes.mjs';
import { companyNames, companyNamesCount } from './company-russian.mjs';
import { writeAtomic, writeJson } from './json-files.mjs';
import { analysisEdited, contactRole, text, contact, nameColumns, nameLine, workforce, finalColumns, primaryScore, finalRow } from './report-cells.mjs';
import { money, costSummary, costLines } from './report-costs.mjs';
import { ownershipLabel, ownerList, unlinkedOwners, chatgptNotOwners, ownerCandidates, finalOwnerNames } from './report-owners.mjs';

const languageStatus = { confirmed: 'подтверждено', conflicting: 'противоречия', indirect_only: 'косвенные признаки', unknown: 'не установлено' };
const statusNames = { pending: 'ожидает', partial: 'частично', complete: 'готово', error: 'ошибка', skipped: 'пропущено' };
const ownerPhoneText = item => item ? item.normalized_value + (item.extension ? ' доб. ' + item.extension : '') +
  (item.confidence === 'company' ? ' (общий)' : ' (' + (item.person_name ?? '?') + ', доверие ' + phoneConfidence[item.confidence] + ')') : '—';

function markdown(report, entries, nameClasses) {
  const { run } = report;
  const lines = [
    '# HVAC · ' + text(run.area.name), '',
    'Найдено **' + run.counts.found + '** карточек · выгружено полностью **' + run.counts.reviews_complete +
      '** · проанализировано **' + run.counts.analyzed + '** из **' + run.counts.selected + '**.',
    'Владелец назван у **' + run.counts.owners_named + '** карточек, из них подтверждён реестром, сайтом или справочником у **' +
      run.counts.owners_found + '** · поиск владельца проведён по **' + run.counts.owners_checked + '**.' +
      ' Телефон владельца найден у **' + (run.counts.owner_phones ?? 0) + '**, из них с высоким или средним доверием у **' +
      (run.counts.owner_phones_reliable ?? 0) + '**.' +
      (run.counts.owners_unlinked ? ' Ещё у **' + run.counts.owners_unlinked + '** поиск назвал владельца, но не смог привязать источник к карточке: они помечены «не привязан».' : ''),
    '', 'Всего потрачено **$' + run.costs.total_usd.toFixed(2) + '**: OpenRouter $' + run.costs.openrouter_usd.toFixed(2) +
      ', Google Places $' + run.costs.google_places.list_price_usd.toFixed(2) + '. Подробно в разделе «Расходы».', '',
    ...run.limitations.map(item => '- ' + text(item)), '',
    ...costLines(run.costs),
    '## Итоговая таблица', '',
    '| ' + finalColumns.join(' | ') + ' |',
    '| --- | --- | --- | ---: | ---: | --- | --- | ---: | ---: | --- |',
    ...entries.map(entry => '| ' + finalRow(entry, nameClasses).map((value, index) =>
      index === 5 ? (value === null ? '—' : value + '%') :
      index === 6 ? (finalOwnerNames(entry).map(name => '**' + text(name) + '**').join(', ') || '—') :
      index === 7 || index === 8 ? (value ?? '—') : text(value)).join(' | ') + ' |'),
    '', '## Внутренняя сводка', '',
    '| Компания | Рейтинг | Отзывы собраны / в карточке | Отзывов с именем | Имён | Русские имена | Команда | Русский | Владелец | Телефон владельца | Рабочий телефон | Отбор |',
    '| --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    const { research, place, reviews } = entry;
    const phone = contact(research);
    const company = text(place.name ?? place.place_id);
    const value = place.maps_url?.startsWith('https://') ? '[' + company.replace(/[\[\]]/g, '') + '](' + place.maps_url.replaceAll(')', '%29') + ')' : company;
    const reviewCounts = (reviews?.review_count ?? '—') + ' / ' + (reviews?.google_review_count ?? place.google_review_count ?? '—');
    const number = phone ? phone.normalized_value + (phone.extension ? ' доб. ' + phone.extension : '') + ' (' + contactRole[phone.role] + ')' : (entry.place_details?.phone ?? place.phone ?? '—');
    const language = research ? languageStatus[research.language_signals.overall] : statusNames[entry.analysis_status];
    const view = research ?? entry.owner_view;
    const owners = ownerList(view).map(person =>
      text(person.full_name) + (person.owner_evidence_status === 'confirmed' && person.ownership_evidence_type === 'owner'
        ? '' : ' (' + ownershipLabel(person) + ')')).join(', ') ||
      unlinkedOwners(view).map(person => text(person.full_name) + ' (не привязан)').join(', ') || '—';
    const names = nameColumns(research?.name_metrics?.[0]);
    lines.push('| ' + [value, text(place.rating ?? entry.place_details?.rating), reviewCounts, names.reviews, names.count, names.share, research ? workforce(research) : '—',
      language, owners, text(ownerPhoneText(bestOwnerPhone(view))), text(number), selectionNames[research?.filter_results?.combined_selection] ?? '—'].join(' | ') + ' |');
  }
  for (const { owner_view: view, place } of entries.filter(entry => !entry.research && entry.owner_view)) {
    lines.push('', '## ' + text(place.name ?? place.place_id), '', '- Анализ отзывов не выполнен, ниже только поиск владельцев.',
      '- Владелец · ' + (ownerList(view).map(person => text(person.full_name) + ' (' + ownershipLabel(person) + ')').join(', ') || 'не установлен') + '.',
      ...unlinkedOwners(view).map(person => '- Не привязан к карточке · ' + text(person.full_name) + '. Проверить вручную.'),
      ...(view.owner_phones ?? []).map(item => (item.confidence === 'company' ? '- Телефон компании · ' : '- Телефон владельца · ') + text(ownerPhoneText(item)) +
        (item.excerpt ? ', «' + text(item.excerpt) + '»' : '') + (item.source_url ? ' [источник](' + item.source_url.replaceAll(')', '%29') + ')' : '') + '.'), '');
  }
  for (const { research, place } of entries.filter(entry => entry.research)) {
    const phone = contact(research);
    const metric = research.name_metrics[0];
    const contacts = research.contacts.map(item => text(item.normalized_value) + ' (' + contactRole[item.role] + ')');
    const owners = ownerList(research);
    lines.push('', '## ' + text(place.name ?? place.place_id), '',
      ...(research.team_analysis ? ['- Анализ компании · ' + text(research.team_analysis)] : []),
      ...(research.sales_summary ? ['- Для разговора · ' + text(research.sales_summary)] : []),
      '- Команда · ' + workforce(research) + '. Именных записей в выборке ' + metric.named_records_count +
        ', за год упомянуто техников ' + (research.scale.recently_named_technicians ?? '—') + '.',
      '- Имена техников · ' + nameLine(research),
      ...(research.technician_scan ? ['- Названы в отзывах за год · ' + (['field', 'office', 'unclear'].map(role => {
        const people = research.technician_scan.people.filter(person => person.role === role);
        return people.length ? { field: 'выезжали', office: 'офис', unclear: 'роль неясна' }[role] + ': ' +
          people.map(person => text(person.normalized_name) + ' (' + person.mentions_count + ')').join(', ') : null;
      }).filter(Boolean).join('; ') || 'никого') + '.'] : []),
      '- Русский · компания ' + languageStatus[research.language_signals.company_service] + ', техники ' +
        languageStatus[research.language_signals.technicians] + ', владелец ' + languageStatus[research.language_signals.owner] + '.',
      '- Владелец · ' + (owners.map(person => {
        const evidence = person.role_evidence?.find(item => ['owner', 'ownership_disclosure'].includes(item.kind));
        const source = research.sources.find(item => item.source_id === evidence?.source_id);
        const link = source?.url ? ' [источник](' + source.url.replaceAll(')', '%29') + ')' : '';
        return text(person.full_name) + ' (' + ownershipLabel(person) + ')' + link;
      }).join(', ') || 'не установлен') + '.',
      ...unlinkedOwners(research).map(person => '- Не привязан к карточке · ' + text(person.full_name) + ' (' +
        text([person.exact_roles].flat().filter(Boolean).join(', ') || 'владелец') +
        '). Источник называет компанию иначе или указывает другой город, проверить вручную.'),
      ...(research.owner_phones ?? []).map(item => (item.confidence === 'company' ? '- Телефон компании · ' : '- Телефон владельца · ') + text(ownerPhoneText(item)) +
        (item.excerpt ? ', «' + text(item.excerpt) + '»' : '') + (item.source_url ? ' [источник](' + item.source_url.replaceAll(')', '%29') + ')' : '') + '.'),
      '- Предпочтительный телефон · ' + (phone ? text(phone.normalized_value) + ' (' + contactRole[phone.role] + ')' : 'не установлен') + '.',
      '- Деловые контакты · ' + (contacts.join(', ') || 'не найдены') + '.', '');
    for (const person of research.people ?? []) {
      const current = person.role_evidence?.find(item => item.kind === 'decision_maker' && ['confirmed', 'reported'].includes(item.status));
      const proof = current ?? person.role_evidence?.find(item => item.status === 'historical');
      if (!proof) continue;
      const source = research.sources.find(item => item.source_id === proof.source_id);
      lines.push('- ' + text(person.full_name) + ' · ' + (current ? 'руководящая роль' : 'историческое упоминание') +
        ', «' + text(proof.excerpt) + '».' + (source?.url ? ' [Источник](' + source.url.replaceAll(')', '%29') + ')' : ''));
    }
    for (const row of research.language_indirect) lines.push('- Косвенный признак · ' + text(row.observed_value) + ' — ' + text(row.reason));
    for (const row of research.language_evidence) lines.push('- Прямое свидетельство · «' + text(row.excerpt) + '».');
    const quality = research.review_quality[0];
    for (const [label, themes] of [['Хвалят', quality.recurring_praise], ['Жалуются', quality.recurring_complaints],
      ['Коммуникация', quality.communication_issues]]) {
      for (const theme of themes) {
        const title = theme.theme ?? theme.label ?? theme.topic;
        if (title) lines.push('- ' + label + ' · ' + text(title) + ' (' + theme.review_count + ').');
      }
    }
    const linked = research.sources.filter(source => source.retrieved && source.url);
    for (const source of linked) lines.push('- Источник · [' + text(source.title ?? source.source_id).replace(/[\[\]]/g, '') +
      '](' + source.url.replaceAll(')', '%29') + ')');
    lines.push('', '[Карточка JSON](companies/' + place.place_id + '/analysis.json) · [Архив отзывов](companies/' +
      place.place_id + '/reviews.json)');
  }
  return lines.join('\n') + '\n';
}

const dropReason = {
  closed_permanently: () => 'закрыты навсегда',
  outside_territory: () => 'точка на карте вне границы охвата',
  no_location: () => 'у карточки нет координат',
  outside_locality: area => 'в адресе не ' + area.locality,
  not_found: () => 'Place ID больше нет в Google',
  non_service_type: () => 'по типам Google не услуга и не ремесло (рестораны, аптеки, учебные заведения и т. п.; типы — в dropped_places)',
};
// Колонка «Отбор»: пороги из prompt.base.md. Никого из отчёта не убирает, только ставит метку.
const selectionNames = { pass: 'по фильтрам', fail: 'вне фильтра', review: 'проверить' };
export function selectionLimits(entries, settings) {
  const counts = {};
  for (const entry of entries) {
    const key = entry.research?.filter_results?.combined_selection ?? 'none';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const rules = ['рейтинг Google выше ' + SELECTION.rating_gt.toFixed(1), 'именных записей в выборке не меньше ' + SELECTION.min_named_records + ' (меньше — «проверить»)',
    ...(settings.minReviews ? ['отзывов в карточке не меньше ' + settings.minReviews] : []),
    ...(settings.minTechnicians ? ['техников не меньше ' + settings.minTechnicians] : [])];
  const parts = [...Object.entries(selectionNames).map(([key, label]) => counts[key] ? label + ' ' + counts[key] : null),
    counts.none ? 'без анализа ' + counts.none : null].filter(Boolean);
  const lines = ['Колонка «Отбор» — пороги из prompt.base.md: ' + rules.join('; ') + '. Из отчёта никто не убран, это только метка' +
    (parts.length ? ': ' + parts.join(', ') : '') + '.'];
  const seeds = entries.filter(entry => entry.owners?.phone_search?.seed_queries_dropped);
  if (seeds.length) lines.push('Поиск телефона владельца: заготовленных поисков больше предела PHONE_SEED_LIMIT (' +
    Math.max(...seeds.map(entry => entry.owners.phone_search.seed_queries)) + ') у ' + seeds.length + ' карточек, не выполнено ' +
    seeds.reduce((sum, entry) => sum + entry.owners.phone_search.seed_queries_dropped, 0) + ' поисков: ' +
    seeds.map(entry => (entry.place?.name ?? entry.place?.place_id) + ' ' + entry.owners.phone_search.seed_queries_dropped).join(', ') + '.');
  return lines;
}

// Карточки, которые поиск отсеял ещё до проверки категории. Список с Place ID — в discovery.json, поле dropped_places.
export function droppedLimits(discovery, area) {
  if (!discovery || !discovery.queries) return [];
  if (!discovery.dropped_places) return ['Сколько карточек поиск отсеял как закрытые или вне охвата, не записано: ' +
    'прогон собран до этой проверки, а сохранённых участков поиска для пересчёта нет.'];
  const counts = {};
  for (const item of discovery.dropped_places) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
  const parts = Object.entries(dropReason).filter(([reason]) => counts[reason]).map(([reason, label]) => label(area) + ' — ' + counts[reason]);
  const lines = [];
  if (parts.length) lines.push('Поиск отсеял ' + discovery.dropped_places.length + ' найденных карточек до проверки категории: ' +
    parts.join(', ') + '. Список — в discovery.json (dropped_places).');
  if (discovery.outside_locality_unidentified) lines.push('Ещё ' + discovery.outside_locality_unidentified +
    ' результатов выдачи отсеяны, потому что в адресе не ' + area.locality + '. Это число с повторами между поисками: ' +
    'в этом прогоне такие карточки сохранялись без Place ID, поэтому сколько среди них разных, неизвестно.');
  return lines;
}

export async function writeReport(folder, { manifest, discovery, entries, usage, stage, issues, dictionary, nameClasses = null,
  companyRussian = null, quickOwnerSearches = 1, codexRun }) {
  const { area, settings, created_at: startedAt } = manifest;
  // Оценки Jev по именам из текста отзывов (скрипт без ИИ), если такой файл лежит в папке прогона.
  const regexJev = await readFile(join(folder, 'regex-jev.json'), 'utf8').then(text => JSON.parse(text), error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  // Оценки Jev по полному тексту всех отзывов карточки (raw-jev.json), если такой файл лежит в папке прогона.
  const rawJev = await readFile(join(folder, 'raw-jev.json'), 'utf8').then(text => JSON.parse(text), error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  for (const entry of entries) {
    entry.company_russian_scores = companyRussian;
    entry.regex_jev = regexJev?.places?.[entry.place.place_id] ?? null;
    entry.raw_jev = rawJev?.places?.[entry.place.place_id] ?? null;
    entry.research = withPlaceRating(entry.research, entry.place_details?.rating, settings);
  }
  const limits = [
    'Покрытие ограничено выдачей Google Places по выбранным фразам и участкам.',
    ...(issues ?? []),
  ];
  const saturated = discovery?.queries?.filter(query => query.result_limit_reached && !query.split_into).length ?? 0;
  if (saturated) limits.push('В ' + saturated + ' поисках достигнут предел выдачи Google Places.');
  const rejected = Object.entries(discovery?.rejected_by_category ?? {});
  if (rejected.length) limits.push('По категории (' + (area.categories?.length ? 'оставлены только ' + area.categories.join(', ')
    : 'берутся только выездные мастера и подрядчики, магазины, поставщики и автосервисы — нет') + ') отсеяно ' +
    rejected.reduce((sum, [, count]) => sum + count, 0) + ' найденных карточек: ' +
    rejected.map(([label, count]) => label + ' ' + count).join(', ') + '.');
  const unmatched = Object.entries(discovery?.category_matches ?? {}).filter(([, count]) => !count).map(([category]) => category);
  if (unmatched.length) limits.push('Категории без единой найденной карточки (опечатка, такой категории нет в Google или в районе таких компаний нет): ' +
    unmatched.join(', ') + '.');
  limits.push(...droppedLimits(discovery, area));
  if (discovery?.category_unchecked) limits.push('Поиск шёл по Place ID: название и категорию Google читает Chrome на карточке. У ' +
    discovery.category_unchecked + ' карточек Chrome их ещё не прочитал — категория не проверена, в отчёте они без названия.');
  limits.push(...selectionLimits(entries, settings));
  if (codexRun) {
    if (codexRun.selection) limits.push(codexRun.selection);
    limits.push('Codex CLI (' + codexRun.model + ' / ' + codexRun.effort +
      '), запросов за запуск ' + codexRun.requests + ', действий веб-поиска ' + codexRun.web_actions +
      '. Запросы выполняются по одному. Расход лимита ChatGPT не входит в расходы API. ' +
      'Число веб-поисков передаётся модели как инструкция, CLI не гарантирует точный предел.');
  }
  const edited = entries.filter(analysisEdited).length;
  if (edited) limits.push('«Анализ»: у ' + edited + ' карточек из текста модели убраны фразы, которые противоречат владельцу или русскому языку, найденным позже, ' +
    'повторяют имена владельцев или только перечисляют источники. Полный текст модели — на листе «Основания».');
  if (settings.maxPlaces !== null) limits.push('В этот прогон отобрано максимум ' + settings.maxPlaces + ' карточек для отзывов и анализа.');
  const quickChecked = entries.filter(entry => entry.quick_owner);
  if (quickChecked.length) {
    const searches = [...new Set(quickChecked.map(entry => entry.quick_owner.searches))].join('/');
    limits.push('Быстрая проверка владельца (веб-поиск профиля BBB, сам сайт BBB не открываем): ' + searches + ' веб-поиск на карточку, проверено ' + quickChecked.length + ' из ' + entries.length +
      '. Сайт BBB закрыт проверкой от ботов, её не обходим: люди взяты из поисковой выдачи и того, что открылось. Профиль найден у ' +
      quickChecked.filter(entry => entry.quick_owner.match !== 'none').length + ', из них только по названию у ' +
      quickChecked.filter(entry => entry.quick_owner.match === 'probable').length + '; руководство названо у ' +
      quickChecked.filter(entry => entry.quick_owner.people.length).length + '.');
  } else if (!quickOwnerSearches) limits.push('Быстрая проверка владельца (веб-поиск профиля BBB) отключена.');
  if (nameClasses) {
    // Компания считается по лучшему классу среди её людей: «русскоязычное» важнее «возможно», двойного счёта нет.
    const best = entry => { const classes = ownerCandidates(entry).map(person => nameClasses[nameClassKey(person.name)]?.class);
      return classes.includes('russian') ? 'russian' : classes.includes('ambiguous') ? 'ambiguous' : null; };
    const tagged = type => entries.filter(entry => best(entry) === type).length;
    limits.push('Русскоязычность имён владельцев и руководства — оценка модели по форме имени и фамилии (бывший СССР: славянские, кавказские, ' +
      'среднеазиатские и другие имена), не подтверждение языка. Русскоязычное имя у владельца или руководства в ' + tagged('russian') +
      ' компаниях, возможно русскоязычное ещё в ' + tagged('ambiguous') + '.');
  }
  const named = entries.filter(entry => companyNamesCount(companyNames(entry)));
  const primary = named.map(primaryScore);
  limits.push('«Первичная оценка (1–5)» — оценка модели Jev (TypeSafe), насколько компания русскоязычная, по всем известным ей именам: владельцы ' +
    'и руководство, остальные люди из поиска владельца (кроме тех, кого поиск отнёс к другой компании), все сотрудники из отзывов за год ' +
    '(выезд, офис, роль неясна) с числом упоминаний и имена только из более старых отзывов. Текст отзывов не передаётся. Это не подтверждение языка: ' +
    '5 — назван русский язык или и владелец, и сотрудники с постсоветскими именами; 4 — постсоветское полное имя владельца или несколько сотрудников ' +
    'с постсоветскими именами; 3 — один такой человек; 2 — только слабые признаки (Alex, Max, армянские и грузинские фамилии); 1 — признаков нет. ' +
    'Имена есть у ' + named.length + ' из ' + entries.length + ' компаний: 4–5 у ' + primary.filter(score => score >= 4).length + ', 3 у ' +
    primary.filter(score => score === 3).length + ', 1–2 у ' + primary.filter(score => score != null && score <= 2).length + '.' +
    (primary.includes(null) ? ' Не оценено компаний: ' + primary.filter(score => score == null).length +
      ' (оценка запускается флагом --owner-russian, нужен EXPLABS_API_KEY; при новых именах оценивается заново).' : ''));
  const regexUsed = entries.filter(entry => entry.regex_jev && !companyNamesCount(companyNames(entry)));
  if (regexUsed.length) {
    const scores = regexUsed.map(entry => entry.regex_jev.score);
    limits.push('«Первичная оценка» у ' + regexUsed.length + ' компаний без имён из пайплайна поставлена по именам, которые скрипт нашёл ' +
      'регулярными выражениями в тексте отзывов за год (без ИИ, без ответов владельца и без поиска владельца; файл regex-jev.json): ' +
      'роли неизвестны, варианты одного имени не склеены, среди имён бывают обычные слова. 4–5 у ' + scores.filter(score => score >= 4).length +
      ', 3 у ' + scores.filter(score => score === 3).length + ', 1–2 у ' + scores.filter(score => score <= 2).length + '. Компании без отзывов за год ' +
      'и без найденных имён так не оценены. Расход Jev на эти оценки $' + (regexJev.usage ?? []).reduce((sum, row) => sum + (Number(row.cost) || 0), 0)
      .toFixed(4) + ' в «Расходы» прогона не входит.');
  }
  const rawUsed = entries.filter(entry => entry.raw_jev);
  if (rawJev) {
    const scores = rawUsed.map(entry => entry.raw_jev.score);
    limits.push('«Jev по всем отзывам» — оценка Jev по полному тексту всех отзывов карточки (файл raw-jev.json), отдельно от «Первичной оценки»: ' +
      'оценено ' + rawUsed.length + ' из ' + entries.length + ' компаний; 4–5 у ' + scores.filter(score => score >= 4).length + ', 3 у ' +
      scores.filter(score => score === 3).length + ', 1–2 у ' + scores.filter(score => score <= 2).length + '. Без оценки — ' +
      (entries.length - rawUsed.length) + ' компаний (нет отзывов с текстом). Это признаки русскоязычного персонала в отзывах, не подтверждённый владелец. ' +
      'Расход Jev на эти оценки $' + (rawJev.usage ?? []).reduce((sum, row) => sum + (Number(row.cost) || 0), 0).toFixed(4) + ' в «Расходы» прогона не входит.');
  }
  const scans = entries.map(entry => entry.research?.technician_scan).filter(Boolean);
  const analyzedCount = entries.filter(entry => entry.research).length;
  const roleCount = role => scans.reduce((sum, scan) => sum + scan.people.filter(person => person.role === role).length, 0);
  limits.push('«Техников за год» считает отдельный шаг: модель читает только отзывы за последние 365 дней пачками по ' + TECH_SCAN_BATCH +
    ' и выписывает каждого названного работника с цитатой; программа проверяет цитату по тексту отзыва. Шаг выполнен у ' + scans.length +
    ' из ' + analyzedCount + ' проанализированных карточек, прочитано отзывов за год ' + scans.reduce((sum, scan) => sum + scan.year_reviews, 0) +
    '. Выезжали на объект (в счёт) ' + roleCount('field') + ' человек, только офис ' + roleCount('office') + ', роль неясна ' + roleCount('unclear') +
    ' — последние две группы в «Техников за год» не идут. Отброшено упоминаний с цитатой, которой нет в отзыве: ' +
    scans.reduce((sum, scan) => sum + (scan.rejected_mentions ?? 0), 0) + '. Разные написания (Max, Maks) считаются разными людьми.' +
    (analyzedCount > scans.length ? ' У остальных ' + (analyzedCount - scans.length) + ' карточек число взято из основного анализа.' : ''));
  const yearMetrics = entries.map(entry => entry.research?.name_metrics?.[0]).filter(metric => metric?.year_technicians_count);
  const widened = yearMetrics.filter(metric => metric.year_russian_names_count && metric.year_ambiguous_names_count).length;
  const skipped = yearMetrics.filter(metric => !metric.year_russian_names_count && metric.year_ambiguous_names_count).length;
  limits.push('«% предполагаемых русскоязычных техников»: если в компании есть хотя бы одно точно русскоязычное имя, спорные имена (Alex, Serge, Max и т. п.) ' +
    'тоже считаются русскоязычными — так посчитано в ' + widened + ' компаниях. Без точного имени спорные в процент не идут — таких компаний ' + skipped + '.');
  const withPhone = entries.filter(entry => entry.place_details?.phone ?? entry.place.phone).length;
  limits.push('Телефон Google в «Анализе» есть у ' + withPhone + ' из ' + entries.length + ' карточек' +
    (entries.some(entry => entry.place_details) ? ' (взят запросом Place Details; карточки больше нет в Google у ' +
      entries.filter(entry => entry.place_details?.status === 'not_found').length + ')' : ' (Place Details не запрашивался: --place-contacts)') +
    '. Остальные телефоны — с сайта компании и из найденных источников, откуда каждый — на листе «Основания».');
  const gpt = entries.filter(entry => entry.chatgpt);
  if (gpt.length) {
    const owners = gpt.flatMap(entry => entry.chatgpt.owners ?? []);
    limits.push('Ручной поиск ChatGPT: ответов ' + gpt.length + ' из ' + entries.length + ', не разобрано ' + gpt.filter(entry => entry.chatgpt.parse_error).length +
      '. Названо владельцев ' + owners.length + ', подтверждено страницей ' + owners.filter(person => person.verified).length +
      ' — только они попадают в «Владелец». Неподтверждённое идёт в конце «Анализа» со словами «по ChatGPT»; BBB, CSLB, LinkedIn, Facebook, Yelp программа не открывает (защита от ботов или вход).' +
      ' Отнесены ChatGPT к другой компании и убраны из «Владелец» и из «Первичной оценки» (не проверено): ' +
      gpt.reduce((sum, entry) => sum + chatgptNotOwners(entry).length, 0) + ' чел. Указание на русский язык от ChatGPT (не проверено) — у ' +
      gpt.filter(entry => entry.chatgpt.russian?.length).length + ' компаний: передаётся Jev в «Первичную оценку» и заменяет в «Анализе» фразу DeepSeek «признаков русского нет».');
  }
  const analysisModels = [...new Set(entries.map(e => e.research?.model).filter(Boolean))];
  const report = {
    schema_version: '1.1',
    run: {
      area, stage, started_at: startedAt, checked_at: new Date().toISOString(),
      ...(codexRun && { codex_run: codexRun }),
      model: analysisModels.length > 1 ? 'mixed' : analysisModels[0] ?? codexRun?.model ?? DEEPSEEK_MODEL,
      analysis_models: analysisModels, name_dictionary_version: 'starter-v1', name_dictionary_used: dictionary,
      parameters: { ...settings, review_target: SAMPLE_TARGET, review_selection: 'newest_text_reviews', ...SELECTION,
        min_total_reviews: settings.minReviews },
      counts: { found: discovery?.place_count ?? 0, selected: entries.length,
        owners_checked: entries.filter(entry => entry.owners).length,
        owners_found: entries.filter(entry => ownerList(entry.research ?? entry.owner_view).some(person => person.owner_supported)).length,
        owners_named: entries.filter(entry => ownerList(entry.research ?? entry.owner_view).length).length,
        owner_phones: entries.filter(entry => bestOwnerPhone(entry.research ?? entry.owner_view)).length,
        owner_phones_reliable: entries.filter(entry => ['high', 'medium'].includes(bestOwnerPhone(entry.research ?? entry.owner_view)?.confidence)).length,
        owners_unlinked: entries.filter(entry => !ownerList(entry.research ?? entry.owner_view).length && unlinkedOwners(entry.research ?? entry.owner_view).length).length,
        reviews_complete: entries.filter(entry => entry.reviews?.complete).length,
        reviews_partial: entries.filter(entry => entry.reviews && !entry.reviews.complete).length,
        review_records: entries.reduce((sum, entry) => sum + (entry.reviews?.review_count ?? 0), 0),
        analyzed: entries.filter(entry => entry.research).length,
        analyzed_complete_for_scope: entries.filter(entry => entry.research?.research_status === 'complete_for_scope').length },
      openrouter: { cost_usd: money(usage), requests: usage.length, with_unknown_cost: usage.filter(item => !Number.isFinite(item.cost)).length },
      costs: costSummary(usage, discovery, entries.length, entries.reduce((sum, entry) => sum + (entry.place_details?.requests ?? 0), 0)),
      google_places: { recorded_pages: discovery?.queries?.reduce((sum, query) => sum + (query.pages ?? 0), 0) ?? 0, saturated_queries: saturated },
      collection_method: manifest.imported ? 'imported_google_maps_browser_export' : 'google_places_and_chrome',
      limitations: [...new Set(limits)],
    },
    companies: entries.map(entry => ({
      ...(entry.research ?? entry.owner_view),
      ...(entry.owners?.codex && { codex: entry.owners.codex }),
      company_id: entry.place.place_id, company_name: entry.place.name ?? entry.research?.company_name ?? null, place: entry.place,
      collection: { reviews_status: entry.reviews_status, analysis_status: entry.analysis_status,
        reviews_error: entry.reviews_error ?? null, analysis_error: entry.analysis_error ?? null,
        reviews_file: entry.reviews ? 'companies/' + entry.place.place_id + '/reviews.json' : null,
        analysis_file: entry.research ? 'companies/' + entry.place.place_id + '/analysis.json' : null },
    })),
  };
  // Excel пишется первым: его ошибка должна попасть в ограничения report.json и report.md.
  try {
    await writeXlsx(join(folder, 'report.tmp.xlsx'), report, entries, usage, nameClasses);
    await rename(join(folder, 'report.tmp.xlsx'), join(folder, 'report.xlsx')).catch(async () => {
      // Если report.xlsx открыт в Excel, Windows не даст его заменить: кладём рядом файл с временем.
      const spare = 'report-' + new Date().toISOString().slice(0, 19).replace(/\D/g, '') + '.xlsx';
      await rename(join(folder, 'report.tmp.xlsx'), join(folder, spare));
      report.run.limitations.push('report.xlsx занят (открыт в Excel?): новый Excel-отчёт записан в ' + spare + '.');
    });
  } catch (error) {
    report.run.limitations.push('Excel-отчёт не записан: ' + error.message);
  }
  await Promise.all([writeJson(join(folder, 'report.json'), report), writeAtomic(join(folder, 'report.md'), markdown(report, entries, nameClasses))]);
  return report;
}
