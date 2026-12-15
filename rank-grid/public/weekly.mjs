import { mapViewUrl, parsePlaceId } from '/rank-grid.mjs';
import { createGoogleMap, loadGoogleMaps } from './google-maps.mjs';
import { createSchematicMap } from './schematic-map.mjs';

const byId = (id) => document.getElementById(id);
const query = byId('weekly-query');
const input = byId('weekly-target');
const runButton = byId('weekly-run');
const cancelButton = byId('weekly-cancel');
const lookupStatus = byId('weekly-lookup-status');
const progress = byId('weekly-progress');
const refresh = byId('weekly-refresh');
const pointPanel = byId('weekly-point');
const pointStatus = byId('weekly-point-status');
const pointComparison = byId('weekly-point-comparison');
const listings = byId('weekly-results');
const schematicElement = byId('weekly-schematic');
const googleElement = byId('weekly-google-map');
const formatDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const initialParams = new URLSearchParams(location.search);

let area;
let bounds;
let targetIds = [];
let comparisonCards = [];
let ranks = [];
let selectedPoint;
let focusedMarker;
let requestSerial = 0;
let polling = false;
let pendingAction = false;
let browserResult;
let markers;
let markerMap;

const mapSettings = {
  center: { lat: 40.753, lng: -73.984 },
  fitPadding: 32,
  onClick() {}, onMove() {}, onViewportChange() {}, onZoom: updateMarkerSize,
};
const schematic = createSchematicMap(schematicElement, mapSettings);
let map = schematic;
let mapElement = schematicElement;

function updateMarkerSize() {
  if (!area) return;
  const metersPerPixel = 156543.03392 * Math.cos(mapSettings.center.lat * Math.PI / 180) / 2 ** map.getZoom();
  const size = Math.max(3, Math.floor(Math.min(34, area.spacing / metersPerPixel * 0.8)));
  mapElement.style.setProperty('--weekly-marker-size', `${size}px`);
  mapElement.classList.toggle('weekly-small-markers', size < 19);
}

function pointAppearance(rank, error) {
  if (rank === undefined) return ['preview', '', 'Точка сетки'];
  if (error) return ['failed', '!', 'Позиция не подтверждена'];
  if (rank === null) return ['weekly-unchecked', '', 'Ещё нет замера'];
  if (rank === 0) return ['absent', '–', `Вне топ-${visibleDepth()}`];
  const label = comparisonCards.length ? 'Лучшая позиция' : 'Позиция';
  return [rank <= 3 ? 'top3' : rank <= 10 ? 'top10' : 'top20', String(rank), `${label} ${rank}`];
}

function visibleDepth() {
  return browserResult?.depth ?? area.depth;
}

function renderRanks() {
  const depth = visibleDepth();
  const browserRows = currentScan()?.rows ?? [];
  byId('weekly-depth-label').textContent = `11–${depth}`;
  byId('weekly-absent-label').textContent = `Вне топ-${depth}`;
  markers ??= area.points.map((point) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.dataset.weeklyPoint = point.id;
    element.addEventListener('click', () => {
      focusedMarker = point.id;
      void showPoint(point, true);
    });
    return { point, element, coordinates: `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}` };
  });
  for (const [index, marker] of markers.entries()) {
    const rank = ranks[index];
    const error = rank === null && typeof browserRows[index] === 'string';
    const { element, coordinates } = marker;
    if (marker.rank === rank && marker.depth === depth && marker.error === error && element.title) continue;
    marker.rank = rank;
    marker.depth = depth;
    marker.error = error;
    const [color, text, label] = pointAppearance(rank, error);
    element.className = `rank-marker compact ${color}`;
    element.title = `${label} · ${coordinates}`;
    element.setAttribute('aria-label', element.title);
    element.textContent = text;
  }
  if (markerMap !== map) {
    const activeId = document.activeElement?.dataset.weeklyPoint;
    markerMap?.setEntries([]);
    map.setEntries(markers);
    markerMap = map;
    markers.find(({ point }) => String(point.id) === activeId)?.element.focus({ preventScroll: true });
    updateMarkerSize();
  }

  const checked = ranks.filter(Number.isInteger).length;
  const found = ranks.filter((rank) => rank > 0);
  const firstThreshold = comparisonCards.length ? 5 : 1;
  const thirdThreshold = comparisonCards.length ? 10 : 3;
  byId('weekly-found-label').textContent = `${comparisonCards.length ? 'Хотя бы одна' : 'Найдена'} в топ-${depth}`;
  byId('weekly-found').textContent = checked ? `${found.length} / ${checked}` : '—';
  byId('weekly-top1').textContent = checked ? found.filter((rank) => rank <= firstThreshold).length : '—';
  byId('weekly-top3').textContent = checked ? found.filter((rank) => rank <= thirdThreshold).length : '—';
  byId('weekly-best').textContent = found.length ? Math.min(...found) : '—';
}

function currentScan() {
  return browserResult?.keyword === query.value ? browserResult : null;
}

function renderControls() {
  const scan = currentScan();
  refresh.disabled = !scan || scan.running || pendingAction;
  refresh.textContent = scan?.running ? 'Идёт замер' : scan?.complete ? `Обновить топ-${visibleDepth()}` : scan?.startedAt ? 'Продолжить замер' : 'Запустить замер';
  cancelButton.hidden = !scan?.running;
  cancelButton.disabled = pendingAction;
  byId('weekly-map-title').textContent = comparisonCards.length ? 'Лучшие позиции группы в Google Maps' : `Топ-${visibleDepth()} в Google Maps`;
  byId('weekly-map-info').textContent = `${area.points.length} точек с шагом ${area.spacing} м · замер в браузере`;
}

function browserRank(index, id) {
  const scan = currentScan();
  const order = scan?.orders[index];
  if (Array.isArray(order)) return order.indexOf(id) + 1;
  const position = scan?.placeIds.indexOf(id);
  const row = scan?.rows[index];
  return Array.isArray(row) && position >= 0 ? row[position] : null;
}

function bestMeasuredRank(positions) {
  const ranks = positions.filter((rank) => rank > 0);
  const best = ranks.length ? Math.min(...ranks) : 0;
  return positions.includes(null) && best !== 1 ? null : best;
}

function renderBrowserResults() {
  const scan = currentScan();
  ranks = area.points.map((_, index) => !targetIds.length ? null
    : bestMeasuredRank(targetIds.map((id) => browserRank(index, id))));
  const checked = ranks.filter(Number.isInteger).length;
  progress.max = scan?.allTotal ?? area.points.length * area.keywords.length;
  progress.value = scan?.allDone ?? 0;
  progress.hidden = !scan?.running;
  lookupStatus.dataset.status = scan?.problem ? 'error' : 'normal';
  const messages = [`Позиции подтверждены в ${checked} из ${area.points.length} точек.`];
  if (scan?.snapshotAt) messages.push(`Снимок от ${formatDate.format(scan.snapshotAt)}.`);
  if (scan?.running) messages.push(`Готово ${scan.allDone} из ${scan.allTotal} замеров · до ${scan.parallelism} точек параллельно.`);
  else if (scan?.paused) messages.push('Замер приостановлен.');
  if (scan?.problem) messages.push(scan.problem);
  if (scan?.snapshotAt && !scan.orders.some(Array.isArray) && targetIds.some((id) => !scan.placeIds.includes(id))) {
    messages.push(`Позиции этой карточки будут доступны после обновления топ-${visibleDepth()}.`);
  }
  const message = messages.join(' ');
  if (lookupStatus.textContent !== message) lookupStatus.textContent = message;
  const next = byId('weekly-next');
  next.hidden = !scan?.nextAt;
  next.textContent = scan?.nextAt ? `Следующее обновление ${formatDate.format(scan.nextAt)}.` : '';
  renderControls();
  renderRanks();
}

async function loadBrowserResults(action = '') {
  const keyword = query.value;
  const serial = ++requestSerial;
  const params = new URLSearchParams({ keyword });
  const response = await fetch(`/api/browser-grid${action ? `/${action}` : ''}?${params}`, action ? { method: 'POST' } : undefined);
  const result = await response.json();
  if (serial !== requestSerial || query.value !== keyword) return;
  if (!response.ok) throw new Error(result.error || 'Браузерная карта недоступна.');
  const index = selectedPoint ? area.points.indexOf(selectedPoint) : -1;
  const changedPoint = index >= 0 && (browserResult?.keyword !== keyword ||
    JSON.stringify([browserResult.rows[index], browserResult.orders[index]]) !== JSON.stringify([result.rows[index], result.orders[index]]));
  browserResult = { ...result, keyword };
  renderBrowserResults();
  if (changedPoint) showPoint(selectedPoint);
}

function showBrowserError(error) {
  lookupStatus.dataset.status = 'error';
  lookupStatus.textContent = error.message;
}

function businessLink(id, label = id) {
  const url = new URL('https://www.google.com/maps/search/');
  url.search = new URLSearchParams({ api: '1', query: 'business', query_place_id: id });
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = label;
  return link;
}

function renderPointComparison(rankOf) {
  pointComparison.hidden = !comparisonCards.length || !rankOf;
  if (pointComparison.hidden) return;
  const depth = visibleDepth();
  const cards = comparisonCards.map(({ id, label }, index) => ({ id, label, rank: rankOf(id, index) }));
  const best = bestMeasuredRank(cards.map(({ rank }) => rank));
  const winner = best > 0 ? cards.find(({ rank }) => rank === best) : undefined;
  byId('weekly-point-winner').textContent = winner ? `Лучшее место — ${best}. ${winner.label}`
    : best === null ? 'Часть позиций не удалось подтвердить.' : `Ни одна карточка группы не попала в топ-${depth}.`;
  byId('weekly-point-cards').replaceChildren(...cards.map(({ id, label, rank }) => {
    const item = document.createElement('li');
    item.dataset.winner = String(Boolean(rank) && rank === best);
    const position = document.createElement('span');
    position.className = 'weekly-card-rank';
    position.textContent = rank === null ? 'Не подтверждено' : rank ? `Место ${rank}` : `Вне топ-${depth}`;
    item.append(businessLink(id, label), position);
    return item;
  }));
}

function showPoint(point, focus = false) {
  selectedPoint = point;
  byId('weekly-point-title').textContent = area.areas.find(({ id }) => id === point.area).name;
  byId('weekly-point-coordinates').textContent = `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`;
  byId('weekly-point-map').href = mapViewUrl(point, 'en');
  pointPanel.hidden = false;
  if (focus) byId('weekly-close-point').focus();

  const scan = currentScan();
  const index = area.points.indexOf(point);
  const row = scan?.rows[index];
  const order = scan?.orders[index];
  const hasResults = Array.isArray(row);
  listings.hidden = !order?.length;
  listings.replaceChildren(...(order ?? []).map((id, rank) => {
    const item = document.createElement('li');
    item.dataset.own = String(targetIds.includes(id));
    const ordinal = document.createElement('span');
    ordinal.className = 'listing-rank';
    ordinal.textContent = `${rank + 1}.`;
    item.append(ordinal, businessLink(id));
    return item;
  }));

  if (!hasResults) {
    pointComparison.hidden = true;
    pointStatus.textContent = row || 'Эта точка ещё не проверена в браузере.';
    return;
  }
  const rank = browserRank(index, targetIds[0]);
  const caption = rank === null ? 'Позиция не подтверждена' : rank ? `Место ${rank}` : `Вне топ-${visibleDepth()}`;
  pointStatus.textContent = comparisonCards.length ? `${query.value} · Google Maps в браузере · топ-${visibleDepth()}.` : `${query.value} · ${caption}.`;
  renderPointComparison((id) => browserRank(index, id));
}

async function poll() {
  if (polling || pendingAction) return;
  polling = true;
  try {
    await loadBrowserResults();
  } catch (error) {
    showBrowserError(error);
  } finally {
    polling = false;
  }
}

async function showGoogleMap(config) {
  if (!config.googleMapsKey) return;
  let rejected = false;
  const maps = await loadGoogleMaps(config.googleMapsKey, () => {
    rejected = true;
    googleElement.hidden = true;
    schematicElement.hidden = false;
    map = schematic;
    mapElement = schematicElement;
    map.fit(bounds);
    renderRanks();
  });
  if (rejected) return;
  googleElement.hidden = false;
  const google = await createGoogleMap(maps, googleElement, mapSettings);
  if (rejected) return;
  schematicElement.hidden = true;
  map = google;
  mapElement = googleElement;
  map.fit(bounds);
  renderRanks();
}

byId('weekly-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (comparisonCards.length) return;
  const id = parsePlaceId(input.value);
  if (!id) {
    input.setCustomValidity('Введите Place ID или полную ссылку с Place ID.');
    input.reportValidity();
    return;
  }
  targetIds = [id];
  renderBrowserResults();
  if (selectedPoint) showPoint(selectedPoint);
});
input.addEventListener('input', () => input.setCustomValidity(''));
query.addEventListener('change', () => {
  renderBrowserResults();
  if (selectedPoint) showPoint(selectedPoint);
  void loadBrowserResults().catch(showBrowserError);
});

async function gridAction(action) {
  if (pendingAction) return;
  pendingAction = true;
  renderControls();
  try {
    await loadBrowserResults(action);
  } catch (error) {
    showBrowserError(error);
  } finally {
    pendingAction = false;
    renderControls();
  }
}

refresh.addEventListener('click', () => { void gridAction('start'); });
cancelButton.addEventListener('click', () => { void gridAction('stop'); });
byId('weekly-fit').addEventListener('click', () => map.fit(bounds));
byId('weekly-close-point').addEventListener('click', () => {
  selectedPoint = null;
  pointPanel.hidden = true;
  mapElement.querySelector(`[data-weekly-point="${focusedMarker}"]`)?.focus();
});

function configureComparison(cards) {
  if (!Array.isArray(cards) || cards.length < 2) return;
  const showGroup = initialParams.get('group') === '1';
  const modeLink = byId('weekly-comparison-link');
  function updateLink() {
    const params = new URLSearchParams({ keyword: query.value });
    if (!showGroup) params.set('group', '1');
    modeLink.href = `/?${params}`;
  }
  modeLink.textContent = showGroup ? 'Одна карточка' : 'Карта карточек';
  modeLink.hidden = false;
  updateLink();
  query.addEventListener('change', updateLink);
  if (!showGroup) return;

  comparisonCards = cards;
  targetIds = cards.map(({ id }) => id);
  byId('weekly-search-title').textContent = 'Сравнить карточки';
  byId('weekly-single-card').hidden = true;
  input.disabled = true;
  runButton.hidden = true;
  const list = byId('weekly-card-group');
  list.replaceChildren(...cards.map(({ id, label }) => {
    const item = document.createElement('li');
    item.append(businessLink(id, label));
    return item;
  }));
  list.hidden = false;
  byId('weekly-first-label').textContent = 'В топ-5';
  byId('weekly-third-label').textContent = 'В топ-10';
}

async function init() {
  const configRequest = fetch('/api/config').then((response) => response.ok ? response.json() : {}).catch(() => ({}));
  const [coverage, config] = await Promise.all([fetch('/api/weekly/area'), configRequest]);
  if (!coverage.ok) throw new Error('Геосетка недоступна. Запустите локальное приложение.');
  area = await coverage.json();
  query.replaceChildren(...area.keywords.map((keyword) => new Option(keyword, keyword)));
  if (area.keywords.includes(initialParams.get('keyword'))) query.value = initialParams.get('keyword');
  input.value = parsePlaceId(initialParams.get('placeId') ?? config.weeklyPlaceId ?? '');
  targetIds = input.value ? [input.value] : [];
  configureComparison(config.weeklyComparisonCards);
  const latitudes = area.points.map(({ lat }) => lat);
  const longitudes = area.points.map(({ lng }) => lng);
  bounds = { south: Math.min(...latitudes), north: Math.max(...latitudes), west: Math.min(...longitudes), east: Math.max(...longitudes) };
  map.fit(bounds);
  query.disabled = false;
  runButton.disabled = false;
  renderBrowserResults();
  byId('weekly-fit').disabled = false;
  void poll();
  setInterval(poll, 5000);
  showGoogleMap(config).catch(() => {
    googleElement.hidden = true;
  });
}

init().catch((error) => {
  showBrowserError(error);
  byId('weekly-map-info').textContent = 'Недельная зона доступна в локальном приложении.';
});
