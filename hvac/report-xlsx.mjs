// Отчёт прогона в Excel: на каждом листе автофильтр, закреплённая шапка, ссылки кликабельны.
import ExcelJS from 'exceljs';
import { finalColumns, finalRow, groundsRow, russianYearPct, russianYearShare, teamParts, workforce } from './report-cells.mjs';
import { ownerList, ownershipLabel, unlinkedOwners } from './report-owners.mjs';
import { phaseNames } from './report-costs.mjs';
import { recordClass } from './name-classes.mjs';

const language = { confirmed: 'подтверждено', conflicting: 'противоречия', indirect_only: 'косвенные признаки', unknown: 'не установлено' };
const selection = { pass: 'по фильтрам', fail: 'вне фильтра', review: 'проверить' };
const ownerStatus = { confirmed: 'подтверждён', reported: 'по справочнику', quoted: 'по цитате модели', candidate: 'кандидат',
  historical: 'бывший', decision_maker: 'руководитель', not_linked: 'не в списке владельцев' };
export const phoneConfidence = { high: 'высокое', medium: 'среднее', people_search: 'сайт поиска людей, проверь', low: 'низкое',
  company: 'общий номер компании' };
const verification = { page_verified: 'найден программой на странице', model_quote: 'цитата модели, страница не перепроверена',
  model_only: 'только ответ модели' };
const collection = { pending: 'ожидает', partial: 'частично', complete: 'готово', error: 'ошибка', skipped: 'пропущено' };

const pretty = value => {
  const digits = String(value ?? '').replace(/\D/g, '').slice(-10);
  return digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : (value ?? '');
};
const link = (text, url) => url && /^https?:\/\//.test(url) ? { text: String(text || url), hyperlink: url } : (text ?? '');

// Лучший номер владельца для сводной строки: не общий номер компании, самое высокое доверие.
export function bestOwnerPhone(research) {
  return (research?.owner_phones ?? []).find(item => item.confidence !== 'company') ?? null;
}

function sheet(book, name, columns, rows) {
  const ws = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map(([header, key, width]) => ({ header, key, width: width ?? 16 }));
  for (const row of rows) ws.addRow(row);
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).alignment = { vertical: 'middle', wrapText: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  ws.eachRow((row, number) => {
    if (number === 1) return;
    row.alignment = { vertical: 'top', wrapText: true };
    row.eachCell(cell => { if (cell.value?.hyperlink) cell.font = { color: { argb: 'FF0563C1' }, underline: true }; });
  });
  return ws;
}

export async function writeXlsx(path, report, entries, usage = [], nameClasses = null) {
  const book = new ExcelJS.Workbook();
  book.created = new Date(report.run.checked_at);
  const spent = new Map();
  for (const item of usage) if (item.place_id && Number.isFinite(item.cost)) spent.set(item.place_id, (spent.get(item.place_id) ?? 0) + item.cost);

  // Первый лист — итоговая таблица; остальные листы для внутренней проверки.
  const widths = [32, 22, 12, 10, 10, 14, 28, 14, 14, 90];
  const summary = sheet(book, 'Итог', finalColumns.map((header, index) => [header, 'c' + index, widths[index]]),
    entries.map(entry => Object.fromEntries(finalRow(entry, nameClasses).map((value, index) => ['c' + index,
      // «%» — настоящее число в формате процента, «Команда» из одного числа — тоже число: так работают сортировка и фильтр.
      index === 5 ? (value === null ? null : value / 100) : index === 2 && /^\d+$/.test(value) ? Number(value) : value]))));
  summary.getColumn(6).numFmt = '0%';
  summary.getColumn(7).eachCell((cell, row) => { if (row > 1) cell.font = { bold: true }; });

  // Основания выводов «Анализа»: источники владельцев и телефонов, оценка Jev, ответ ChatGPT, полный текст модели.
  sheet(book, 'Основания', [['Компания', 'company', 32], ['Владельцы: откуда и насколько надёжно', 'owners', 60],
    ['Первичная оценка: что видел Jev', 'primary', 60], ['Телефоны: откуда', 'phones', 45],
    ['ChatGPT', 'chatgpt', 45], ['Анализ модели полностью', 'analysis', 90]], entries.map(entry => groundsRow(entry, nameClasses)));

  // Расшифровка «Команды» и «%», чтобы в итоговой таблице остались только числа.
  sheet(book, 'Техники', [['Компания', 'company', 32], ['Команда', 'team', 10], ['Откуда оценка команды', 'team_basis', 40],
    ['Техников за год', 'recent', 10], ['% русскоязычных', 'pct', 11], ['Как посчитан %', 'pct_detail', 36],
    ['Выезжали за год (упоминаний)', 'field', 50], ['Явно русские', 'ru', 24], ['Спорные', 'amb', 24]],
  entries.map(({ research, place }) => {
    const team = teamParts(research);
    const metric = research?.name_metrics?.[0];
    const field = (research?.technician_scan?.people ?? []).filter(person => person.role === 'field');
    const ofClass = type => field.filter(person => recordClass(person, nameClasses)?.class === type).map(person => person.normalized_name).join(', ');
    const pct = research ? russianYearPct(metric) : null;
    return { company: link(place.name ?? place.place_id, place.maps_url), team: /^\d+$/.test(team.value) ? Number(team.value) : team.value,
      team_basis: team.basis, recent: research?.scale?.recently_named_technicians ?? null, pct: pct === null ? null : pct / 100,
      pct_detail: research ? russianYearShare(metric) : '', field: field.map(person => person.normalized_name + ' (' + person.mentions_count + ')').join(', '),
      ru: ofClass('russian'), amb: ofClass('ambiguous') };
  })).getColumn(5).numFmt = '0%';
  sheet(book, 'Компании', [
    ['Компания', 'name', 32], ['Адрес', 'address', 30], ['Категория', 'category', 18], ['Рейтинг', 'rating', 9],
    ['Отзывов в карточке', 'total', 11], ['Отзывов собрано', 'collected', 11], ['Команда', 'team', 26],
    ['Техников за год', 'recent', 10], ['Русский: итог', 'ru', 16], ['Русский: компания', 'ru_company', 16],
    ['Русский: техники', 'ru_tech', 16], ['Русский: владелец', 'ru_owner', 16], ['Отзывов с именем техника', 'named_reviews', 11], ['Имён техников', 'names', 9],
    ['Явно русских имён', 'ru_names', 9], ['Явно русских, %', 'ru_names_pct', 10], ['С двусмысленными, %', 'ru_amb_pct', 11],
    ['Явно русские имена', 'ru_list', 24], ['Двусмысленные имена', 'amb_list', 24],
    ['Владелец', 'owner', 28], ['Статус владельца', 'owner_status', 26], ['Телефон владельца', 'owner_phone', 17],
    ['Доверие к телефону', 'phone_confidence', 13], ['Как проверен телефон', 'phone_check', 22], ['Источник телефона', 'phone_source', 28],
    ['Общий телефон', 'main_phone', 17], ['Email', 'email', 26], ['Сайт', 'website', 26], ['Отбор', 'selection', 12],
    ['Сбор отзывов', 'reviews_status', 11], ['Анализ', 'analysis_status', 11], ['OpenRouter, $', 'cost', 10],
  ], entries.map(entry => {
    const { research, place, reviews } = entry;
    const view = research ?? entry.owner_view;
    const owners = ownerList(view);
    const unlinked = owners.length ? [] : unlinkedOwners(view);
    const best = bestOwnerPhone(view);
    const email = research?.contacts?.find(item => item.contact_id === research.preferred_email?.contact_id);
    const metric = research?.name_metrics?.[0];
    const signals = research?.language_signals;
    return {
      name: link(place.name ?? place.place_id, place.maps_url), address: place.address ?? '', category: place.category ?? '',
      rating: place.rating ?? entry.place_details?.rating ?? null, total: reviews?.google_review_count ?? place.google_review_count ?? null,
      collected: reviews?.review_count ?? null, team: research ? workforce(research) : '',
      recent: research?.scale?.recently_named_technicians ?? null,
      ru: language[signals?.overall] ?? '', ru_company: language[signals?.company_service] ?? '',
      ru_tech: language[signals?.technicians] ?? '', ru_owner: language[signals?.owner] ?? '',
      named_reviews: metric?.reviews_with_technician_names ?? null, names: metric?.named_records_count ?? null,
      ru_names: metric?.name_classes_complete ? metric.russian_names_count : null,
      ru_names_pct: metric?.name_classes_complete ? metric.russian_names_pct : null,
      ru_amb_pct: metric?.name_classes_complete ? metric.russian_or_ambiguous_names_pct : null,
      ru_list: (research?.technician_name_records ?? []).filter(record => record.name_class === 'russian').map(record => record.normalized_name).join(', '),
      amb_list: (research?.technician_name_records ?? []).filter(record => record.name_class === 'ambiguous').map(record => record.normalized_name).join(', '),
      owner: [...owners, ...unlinked].map(person => person.full_name).join(', '),
      owner_status: owners.length ? owners.map(ownershipLabel).join('; ') : unlinked.length ? 'не привязан к карточке' : '',
      owner_phone: best ? pretty(best.normalized_value) + (best.extension ? ' доб. ' + best.extension : '') : '',
      phone_confidence: best ? phoneConfidence[best.confidence] : '', phone_check: best ? verification[best.verification] : '',
      phone_source: best ? link(best.source_url, best.source_url) : '',
      main_phone: pretty(entry.place_details?.phone ?? place.phone), email: email?.normalized_value ?? '', website: link(place.website, place.website),
      selection: selection[research?.filter_results?.combined_selection] ?? '',
      reviews_status: collection[entry.reviews_status] ?? entry.reviews_status ?? '',
      analysis_status: collection[entry.analysis_status] ?? entry.analysis_status ?? '',
      cost: spent.has(place.place_id) ? Math.round(spent.get(place.place_id) * 1000) / 1000 : null,
    };
  }));

  const peopleRows = [];
  const phoneRows = [];
  for (const { research: analyzed, owner_view: ownerView, place } of entries) {
    const research = analyzed ?? ownerView;
    if (!research) continue;
    const company = link(place.name ?? place.place_id, place.maps_url);
    for (const person of ownerList(research)) {
      const evidence = person.role_evidence?.find(item => ['owner', 'ownership_disclosure'].includes(item.kind));
      const source = research.sources.find(item => item.source_id === evidence?.source_id);
      peopleRows.push({ company, name: person.full_name, roles: [person.exact_roles].flat().filter(Boolean).join(', '),
        status: ownerStatus[person.owner_evidence_status] ?? person.owner_evidence_status, label: ownershipLabel(person),
        excerpt: evidence?.excerpt ?? '', source: source?.url ? link(source.url, source.url) : '' });
    }
    for (const person of unlinkedOwners(research)) peopleRows.push({ company, name: person.full_name,
      roles: [person.exact_roles].flat().filter(Boolean).join(', '), status: 'не привязан к карточке',
      label: 'источник называет компанию иначе или другой город', excerpt: person.role_excerpt ?? '', source: '' });
    for (const item of research.owner_phones ?? []) phoneRows.push({ company, name: item.person_name ?? '',
      status: ownerStatus[item.owner_status] ?? item.owner_status, phone: pretty(item.normalized_value) + (item.extension ? ' доб. ' + item.extension : ''),
      confidence: phoneConfidence[item.confidence], check: verification[item.verification], near: item.name_on_page ? 'да' : 'нет',
      agree: item.sources_agreeing, main: item.same_as_main ? 'да' : 'нет', self: item.self_published ? 'да' : 'нет', type: item.source_type ?? '', source: link(item.source_url, item.source_url),
      excerpt: item.excerpt ?? '' });
  }
  sheet(book, 'Владельцы', [['Компания', 'company', 30], ['Имя', 'name', 24], ['Роли', 'roles', 24], ['Статус', 'status', 16],
    ['Подробно', 'label', 34], ['Цитата', 'excerpt', 50], ['Источник', 'source', 36]], peopleRows);
  sheet(book, 'Телефоны владельцев', [['Компания', 'company', 30], ['Имя', 'name', 22], ['Статус человека', 'status', 16],
    ['Телефон', 'phone', 17], ['Доверие', 'confidence', 12], ['Как проверен', 'check', 24], ['Имя рядом с номером', 'near', 10],
    ['Сайтов с этим номером', 'agree', 10], ['Совпадает с общим', 'main', 10], ['Сам указал «мой номер»', 'self', 10], ['Тип источника', 'type', 16], ['Источник', 'source', 36], ['Цитата', 'excerpt', 50]], phoneRows);

  const costs = report.run.costs;
  const costRows = Object.entries(costs?.openrouter_by_phase ?? {}).map(([phase, row]) => ({ item: 'OpenRouter · ' + (phaseNames[phase] ?? phase),
    requests: row.requests, searches: row.web_searches, usd: row.cost_usd }));
  if (costs) costRows.push({ item: 'Google Places', requests: costs.google_places.requests, searches: null, usd: costs.google_places.list_price_usd },
    { item: 'Итого', requests: null, searches: null, usd: costs.total_usd }, { item: 'На карточку', requests: null, searches: null, usd: costs.per_company_usd });
  sheet(book, 'Расходы', [['Статья', 'item', 36], ['Запросов', 'requests', 10], ['Веб-поисков', 'searches', 12], ['Сумма, $', 'usd', 10]], costRows);
  sheet(book, 'Ограничения', [['Ограничение прогона', 'text', 120]], report.run.limitations.map(text => ({ text })));
  await book.xlsx.writeFile(path);
}
