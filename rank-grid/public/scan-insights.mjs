import { comparablePoints, findCompetitors, SOURCE_NAMES, summarize } from './scan-analysis.mjs';

const byId = (id) => document.getElementById(id);
const percentFormat = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 0 });
const rankFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const deltaFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const timeFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function node(tag, value = '', className = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== '') element.textContent = value;
  return element;
}

function button(text, onClick, className = 'text-button') {
  const element = node('button', text, className);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

const hint = (text) => node('p', text, 'hint insight-hint');
const rank = (value) => value === null ? '—' : rankFormat.format(value);
const percentage = (value, total) => total ? percentFormat.format(value / total) : '—';
const pointShare = (value, total) => total ? `${value} из ${total}` : '—';
const coordinates = ({ lat, lng }) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

function table(label, columns) {
  const container = node('div', '', 'table-scroll');
  const grid = node('table');
  grid.setAttribute('aria-label', label);
  const head = grid.createTHead().insertRow();
  for (const column of columns) {
    const title = node('th', column);
    title.scope = 'col';
    head.append(title);
  }
  container.append(grid);
  const body = grid.createTBody();

  return {
    container,
    addRow(values, current = false) {
      const row = body.insertRow();
      if (current) row.dataset.current = 'true';
      for (const [index, value] of values.entries()) {
        const cell = node(index ? 'td' : 'th');
        if (!index) cell.scope = 'row';
        cell.append(value instanceof Node ? value : String(value));
        row.append(cell);
      }
    },
  };
}

export function listingLabel(batch, names, placeId) {
  if (placeId === batch.placeId) return batch.label;
  if (batch.mode === 'demo') return `Демо-конкурент ${placeId.replace('demo-', '')}`;
  return names.get(placeId)?.label ?? `Карточка ${placeId.slice(-6)}`;
}

function placeLink(placeId, title) {
  const url = new URL('https://www.google.com/maps/search/');
  url.search = new URLSearchParams({ api: '1', query: title, query_place_id: placeId });
  const link = node('a', title);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function listing(batch, names, placeId) {
  const title = listingLabel(batch, names, placeId);
  if (batch.mode === 'demo') return node('span', title);
  const wrapper = node('div');
  const details = names.get(placeId);
  const link = placeLink(placeId, title);
  link.title = 'Открыть карточку в Google Maps';
  wrapper.append(link);
  if (details?.address) wrapper.append(node('span', details.address, 'listing-address'));
  for (const attribution of details?.attributions ?? []) {
    if (!attribution.provider) continue;
    const attributionElement = node('span', '', 'listing-address');
    if (/^https?:\/\//i.test(attribution.providerURI ?? '')) {
      const source = node('a', attribution.provider);
      source.href = attribution.providerURI;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      attributionElement.append(source);
    } else attributionElement.textContent = attribution.provider;
    wrapper.append(attributionElement);
  }
  return wrapper;
}

export function renderPointListings(list, batch, names, point) {
  const items = [];
  for (const [index, placeId] of (point.placeIds ?? []).entries()) {
    if (!placeId) continue;
    const item = node('li');
    if (placeId === batch.placeId) item.dataset.own = 'true';
    const position = node('span', index + 1, 'listing-rank');
    position.setAttribute('aria-label', `Позиция ${index + 1}`);
    item.append(position, listing(batch, names, placeId));
    items.push(item);
  }
  list.replaceChildren(...items);
  list.hidden = items.length === 0;
}

function queriesContent({ batch, selected }, actions) {
  const { container, addRow } = table('Сравнение поисковых фраз', ['Фраза', 'На 1-м месте', 'Топ-3', 'Топ-10', 'Ср. место', 'Проверено', 'Карта']);
  for (const [index, scan] of batch.scans.entries()) {
    const summary = summarize(scan.points);
    const active = selected === index;
    const action = button(active ? 'На карте' : 'Показать', () => actions.selectQuery(index));
    action.disabled = active;
    if (!active) action.setAttribute('aria-label', `Показать запрос ${scan.keyword}`);
    addRow([
      scan.keyword, pointShare(summary.top1, summary.completed), percentage(summary.top3, summary.completed), percentage(summary.top10, summary.completed),
      rank(summary.average), `${summary.completed} из ${scan.total ?? summary.total}`, action,
    ], active);
  }
  return [container, hint('Среднее место считается по точкам, где карточка попала в результаты. Ошибки запросов исключаются из долей.')];
}

function competitorsContent({ batch, scan, competitorId, names, loadingNames, namesStatus }, actions) {
  const competitors = findCompetitors(scan.points, batch.placeId).slice(0, 10);
  if (!competitors.length) return [hint('В этом замере нет других карточек для сравнения.')];
  const summary = summarize(scan.points);
  const toolbar = node('div', '', 'insight-actions');
  if (batch.mode === 'live') {
    const missing = competitors.filter(({ placeId }) => !names.has(placeId)).map(({ placeId }) => placeId);
    const load = button(loadingNames ? 'Загружаем названия…' : `Загрузить названия (${missing.length})`, () => actions.loadNames(missing), 'button secondary');
    load.disabled = loadingNames || !missing.length;
    toolbar.append(load, node('span', 'Название карточки — отдельный запрос Place Details Pro.', 'hint'));
  }
  if (competitorId) toolbar.append(button('Показать мою карточку', () => actions.viewCompetitor('')));

  const { container, addRow } = table('Конкуренты по данным замера', ['Карточка', 'На 1-м месте', 'Топ-3', 'Топ-10', 'Точек', 'Ср. место', 'Карта']);
  const own = node('span', batch.label);
  addRow([
    own, pointShare(summary.top1, summary.completed), percentage(summary.top3, summary.completed), percentage(summary.top10, summary.completed),
    summary.found, rank(summary.average), 'Ваша карточка',
  ], !competitorId);
  for (const entry of competitors) {
    const active = competitorId === entry.placeId;
    const action = button(active ? 'На карте' : 'Показать', () => actions.viewCompetitor(entry.placeId));
    action.setAttribute('aria-label', `Показать на сетке ${listingLabel(batch, names, entry.placeId)}`);
    action.disabled = active;
    addRow([
      listing(batch, names, entry.placeId), pointShare(entry.top1, summary.completed), percentage(entry.top3, summary.completed),
      percentage(entry.top10, summary.completed), entry.found, rank(entry.average), action,
    ], active);
  }
  const result = [hint(`Топ конкурентов по доле точек в топ-3 для «${scan.keyword}».`), toolbar, container];
  if (namesStatus) result.splice(2, 0, hint(namesStatus));
  return result;
}

function rankChange(before, after, differentSource) {
  if (before === after) return node('span', '—');
  if (before === null) return node('span', differentSource ? 'В топ-20' : 'Вошла в топ-20', differentSource ? '' : 'improved');
  if (after === null) return node('span', differentSource ? 'Вне топ-20' : 'Вышла из топ-20', differentSource ? '' : 'declined');
  return node('span', deltaFormat.format(before - after), differentSource ? '' : before > after ? 'improved' : 'declined');
}

function historyContent({ batch, scan, history, previousId }, actions) {
  const sameQuery = ({ keyword }) => keyword.toLowerCase() === scan.keyword.toLowerCase();
  const earlier = history.filter((record) => record.id !== batch.id && record.signature === batch.signature &&
    record.scans.some((entry) => sameQuery(entry) && entry.points.some(({ status }) => status !== 'error')));
  if (!earlier.length) return [hint(`Повторите замер «${scan.keyword}» для той же карточки и точек. Запуски доступны для сравнения до обновления или закрытия вкладки.`)];

  const before = earlier.find(({ id }) => id === previousId) ?? earlier[0];
  const matching = before.scans.find(sameQuery);
  const pairs = comparablePoints(matching.points, scan.points);
  const differentSource = before.mode !== batch.mode;
  const columnNames = differentSource ? [SOURCE_NAMES[before.mode], SOURCE_NAMES[batch.mode], 'Разница'] : ['Было', 'Стало', 'Изменение'];
  const toolbar = node('div', '', 'insight-actions');
  const label = node('label', 'Сравнить с запуском', 'hint');
  const select = node('select');
  select.id = 'earlier-scan';
  label.htmlFor = select.id;
  for (const item of earlier) {
    const option = node('option', `${SOURCE_NAMES[item.mode]} · ${timeFormat.format(item.completedAt)}`);
    option.value = item.id;
    option.selected = item.id === before.id;
    select.append(option);
  }
  select.addEventListener('change', () => actions.selectEarlier(select.value));
  toolbar.append(label, select, node('span', `${SOURCE_NAMES[batch.mode]} · ${timeFormat.format(batch.completedAt)}`, 'hint'));
  if (!pairs.length) return [toolbar, hint('В двух замерах нет точек с успешными ответами для сравнения.')];

  const previous = summarize(pairs.map(({ before }) => before));
  const current = summarize(pairs.map(({ after }) => after));
  const totals = table(differentSource ? 'Сравнение источников' : 'Изменение видимости между замерами', ['Показатель', ...columnNames]);
  for (const [key, title] of [['top1', 'Доля первых мест'], ['top3', 'Доля топ-3'], ['top10', 'Доля топ-10'], ['found', 'Доля в выдаче']]) {
    const delta = 100 * (current[key] - previous[key]) / pairs.length;
    totals.addRow([title, percentage(previous[key], pairs.length), percentage(current[key], pairs.length), `${deltaFormat.format(delta)} п.п.`]);
  }

  const changes = table(differentSource ? 'Позиции по двум источникам' : 'Изменение позиций в точках', ['Точка', ...columnNames]);
  const position = (value) => differentSource && value === null ? 'Вне топ-20' : rank(value);
  for (const { before: oldPoint, after: newPoint } of pairs) {
    changes.addRow([coordinates(newPoint), position(oldPoint.rank), position(newPoint.rank), rankChange(oldPoint.rank, newPoint.rank, differentSource)]);
  }
  const details = node('details', '', 'insight-details');
  details.append(node('summary', `Позиции по точкам (${pairs.length})`), changes.container);
  return [toolbar, totals.container, hint(`Сравниваются ${pairs.length} из ${scan.total ?? scan.points.length} точек с успешными ответами в обоих запусках.`), details];
}

export function renderInsights(context, actions) {
  const panel = byId('insights');
  panel.hidden = !context.batch;
  if (!context.batch) return;
  byId('insight-source').hidden = context.batch.mode === 'demo';
  panel.querySelector('[data-insight="competitors"]').hidden = context.batch.mode === 'browser' && !context.scan.points.some(({ placeIds }) => placeIds?.length);
  for (const tab of panel.querySelectorAll('[data-insight]')) tab.setAttribute('aria-pressed', String(tab.dataset.insight === context.view));
  const sections = { queries: queriesContent, competitors: competitorsContent, history: historyContent };
  byId('insight-content').replaceChildren(...sections[context.view](context, actions));
}
