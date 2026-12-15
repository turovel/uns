import { buildGrid, makeDemoResults, mapViewUrl, MAX_KEYWORD_LENGTH, MAX_POINTS, parsePlaceId, SEARCH_DEPTH } from '/rank-grid.mjs';
import { scanWithBrowser } from './browser-scan.mjs';
import { BIAS_RADIUS_METERS, checkGrid, createGoogleMap, createGoogleSearch, loadGoogleMaps } from './google-maps.mjs';
import { addDemoListings, MAX_KEYWORDS, ranksForPlace, readKeywords, scanSignature, SOURCE_NAMES, summarize } from './scan-analysis.mjs';
import { listingLabel, renderInsights, renderPointListings } from './scan-insights.mjs';
import { createSchematicMap } from './schematic-map.mjs';

const byId = (id) => document.getElementById(id);
const scanForm = byId('scan-form');
const schematicElement = byId('map');
const googleElement = byId('google-map');
const drawButton = byId('draw-zone');
const fitZoneButton = byId('fit-zone');
const editPointsButton = byId('edit-points');
const keywordInput = byId('keyword');
const targetInput = byId('target');
const spacingInput = byId('spacing');
const connectButton = byId('connect-google');
const searchForm = byId('place-search-form');
const searchInput = byId('place-search-input');
const searchResults = byId('place-search-results');
const searchButton = searchForm.querySelector('button');
const businessDialog = byId('business-dialog');
const businessQuery = byId('business-query');
const businessResults = byId('business-results');
const presetButtons = [...document.querySelectorAll('[data-keyword]')];
const runButtons = [...document.querySelectorAll('.run-scan')];
const cancelButtons = [...document.querySelectorAll('.cancel-scan')];
const browserProgress = byId('browser-progress');
const modeInputs = [...scanForm.querySelectorAll('[name="mode"]')];
const presetNameInput = byId('preset-name');
const presetSelect = byId('saved-preset');
const savePresetButton = byId('save-preset');
const applyPresetButton = byId('apply-preset');
const deletePresetButton = byId('delete-preset');

const demoTarget = 'Demo HVAC Austin';
const demoPlaceId = 'demo-own';
const demoCenter = { lat: 30.2672, lng: -97.7431 };
const demoBounds = { south: 30.261, west: -97.7502, north: 30.2734, east: -97.736 };
const presetsKey = 'local-rank-grid.settings.v1';
const maxSavedPresets = 20;
const percentFormat = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 0 });
const pluralRules = new Intl.PluralRules('ru-RU');
const state = {
  bounds: demoBounds,
  grid: [],
  excluded: new Set(),
  editingPoints: false,
  batch: null,
  history: [],
  selectedQuery: 0,
  competitorId: '',
  previousId: '',
  insightView: 'queries',
  names: new Map(),
  loadingNames: false,
  namesStatus: '',
  depth: SEARCH_DEPTH,
  mode: 'demo',
  initialized: false,
  browserAvailable: false,
  browserParallelism: 1,
  browserController: null,
  googleKey: null,
  googleMap: null,
  googleSearch: null,
  connectionError: '',
  connecting: false,
  targetId: '',
  targetLabel: '',
  drawing: false,
  firstCorner: null,
  scanning: false,
  searchBusy: false,
};

const isLive = () => state.mode === 'live';
const isBrowser = () => state.mode === 'browser';
const hasRealTarget = () => state.mode !== 'demo';
const usingGoogleMap = () => hasRealTarget() && Boolean(state.googleMap) && !state.connectionError;
const canLookUpPlaces = () => usingGoogleMap() && Boolean(state.googleSearch);
const activeMap = () => usingGoogleMap() ? state.googleMap : schematicMap;
const activeMapElement = () => usingGoogleMap() ? googleElement : schematicElement;
const selectedPoints = () => state.grid.filter(({ id }) => !state.excluded.has(id));
const activeScan = () => state.batch?.scans[state.selectedQuery];

function viewedPoints() {
  const scan = activeScan();
  if (!scan) return [];
  return state.competitorId ? ranksForPlace(scan.points, state.competitorId) : scan.points;
}

function pointsText(count) {
  const noun = { one: 'точка', few: 'точки', many: 'точек', other: 'точки' }[pluralRules.select(count)];
  return `${count} ${noun}`;
}

function requestText(count) {
  const noun = { one: 'запрос', few: 'запроса', many: 'запросов', other: 'запроса' }[pluralRules.select(count)];
  return `${count} ${noun}`;
}

function syncPresets() {
  const keywords = readKeywords(keywordInput.value).map((keyword) => keyword.toLowerCase());
  for (const button of presetButtons) {
    button.setAttribute('aria-pressed', String(keywords.includes(button.dataset.keyword.toLowerCase())));
  }
}

function keywordIssue(keywords) {
  if (!keywords.length) return 'Введите хотя бы один поисковый запрос.';
  if (keywords.length > MAX_KEYWORDS) return `За один запуск можно проверить до ${MAX_KEYWORDS} поисковых фраз.`;
  if (keywords.some((keyword) => keyword.length > MAX_KEYWORD_LENGTH)) return `Одна фраза может содержать до ${MAX_KEYWORD_LENGTH} символов.`;
  return '';
}

function updateMode() {
  const real = hasRealTarget();
  const browser = isBrowser();
  byId('header-mode').dataset.mode = state.mode;
  byId('header-mode').textContent = real ? SOURCE_NAMES[state.mode] : 'Демо-режим';
  byId('scan-mode-legend').hidden = state.browserAvailable;
  byId('scan-mode-options').hidden = state.browserAvailable;
  byId('browser-mode-option').hidden = !state.browserAvailable;
  byId('company-actions').hidden = !canLookUpPlaces();
  byId('method-note').hidden = !isLive();
  byId('browser-method-note').hidden = !browser;
  byId('target-label').textContent = real ? 'Place ID или ссылка на карточку' : 'Демо-компания';
  byId('target-help').textContent = real
    ? 'Подойдёт полная ссылка Google Maps с Place ID.'
    : 'Условная карточка для примера.';
  const selected = byId('selected-business');
  selected.textContent = state.targetLabel;
  selected.hidden = !real || !state.targetLabel;
  targetInput.placeholder = real ? 'Например, ChIJ…' : demoTarget;
  searchInput.placeholder = canLookUpPlaces() ? 'Город, адрес или координаты' : 'Координаты';

  const help = byId('mode-help');
  help.dataset.status = state.connectionError && !browser ? 'error' : 'normal';
  help.textContent = browser ? `Chrome проверяет топ-${state.depth} параллельно. Для зоны можно ввести координаты.`
    : state.connectionError || (isLive()
    ? `До ${state.depth} результатов Google Places на точку.`
    : 'Позиции в демо вымышлены.');
  connectButton.textContent = browser ? 'Показать Google Maps' : state.connectionError ? 'Обновить страницу'
    : state.googleKey ? 'Открыть Google Maps' : 'Подключить Google API';
  connectButton.hidden = usingGoogleMap() || (browser && Boolean(state.connectionError));
}

function zoneCenter({ south, north, west, east }) {
  return { lat: (south + north) / 2, lng: (west + east) / 2 };
}

function overlapsViewport(zone, view) {
  const overlapsLatitude = zone.south <= view.north && zone.north >= view.south;
  const overlapsLongitude = view.west <= view.east
    ? zone.west <= view.east && zone.east >= view.west
    : zone.east >= view.west || zone.west <= view.east;
  return overlapsLatitude && overlapsLongitude;
}

function updateInstructions() {
  let message = 'Укажите нужный участок карты.';
  if (state.drawing) {
    message = state.firstCorner ? 'Выберите противоположный угол.' : 'Выберите первый угол на карте.';
  } else if (state.editingPoints) {
    message = 'Нажимайте на точки, чтобы исключать их из замера или возвращать обратно.';
  } else if (state.bounds) {
    const view = usingGoogleMap() ? state.googleMap.getBounds() : null;
    const center = coordinates(zoneCenter(state.bounds));
    if (view && !overlapsViewport(state.bounds, view)) {
      message = `Зона проверки вне видимой карты. Её центр ${center}.`;
    } else {
      message = state.batch ? 'Нажмите на точку, чтобы увидеть результат.' : `Центр зоны проверки ${center}.`;
    }
  }
  const instruction = byId('map-instruction');
  if (instruction.textContent !== message) instruction.textContent = message;
}

function pointAppearance(point) {
  if (point.status === 'ranked') {
    const color = point.rank <= 3 ? 'top3' : point.rank <= 10 ? 'top10' : 'top20';
    return { color, content: String(point.rank), label: `Позиция ${point.rank}` };
  }
  if (point.status === 'not_found') {
    return { color: 'absent', content: '—', label: `Вне топ-${state.depth}` };
  }
  if (point.status === 'error') {
    return { color: 'failed', content: '!', label: 'Ошибка проверки' };
  }
  return { color: 'preview', content: '', label: 'Точка сетки' };
}

const coordinates = ({ lat, lng }) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

function showPoint(point, label) {
  byId('point-title').textContent = label;
  byId('point-coordinates').textContent = coordinates(point);
  const note = byId('point-note');
  const scan = activeScan();
  const source = state.mode === 'demo' ? 'Вымышленные данные' : SOURCE_NAMES[state.mode];
  note.textContent = point.message || `${source} · ${scan.keyword}`;
  note.hidden = false;
  const mapsLink = byId('point-maps-link');
  mapsLink.hidden = !hasRealTarget();
  if (hasRealTarget()) mapsLink.href = mapViewUrl(point);
  const listings = byId('point-results');
  renderPointListings(listings, state.batch, state.names, point);
  byId('point-source').hidden = !isLive() || listings.hidden;
  byId('point-detail').hidden = false;
}

function renderMarkers() {
  const map = activeMap();
  if (!map) return;
  if (!state.bounds || state.grid.length === 0) {
    map.setEntries([]);
    return;
  }
  const results = new Map(viewedPoints().map((point) => [point.id, point]));
  const latitude = (state.bounds.south + state.bounds.north) / 2;
  const metersPerPixel = 156543.03392 * Math.cos(latitude * Math.PI / 180) / 2 ** map.getZoom();
  const pointSize = Math.round(Math.max(19, Math.min(35, Number(spacingInput.value) / metersPerPixel * 0.82)));
  const entries = state.grid.map((point) => {
    const result = results.get(point.id);
    const excluded = state.excluded.has(point.id);
    const interactive = state.editingPoints || Boolean(result);
    const appearance = pointAppearance(state.editingPoints || !result ? point : result);
    const size = interactive ? pointSize : 10;
    const element = document.createElement(interactive ? 'button' : 'span');
    const color = excluded ? 'excluded' : appearance.color;
    element.className = `rank-marker ${color}${state.editingPoints ? ' editable' : ''}${size <= 25 ? ' compact' : ''}`;
    element.style.width = `${size}px`;
    element.style.height = `${size}px`;
    element.textContent = state.editingPoints ? (excluded ? '×' : '✓') : appearance.content;
    if (interactive) {
      element.type = 'button';
      const label = state.editingPoints ? `${excluded ? 'Вернуть' : 'Исключить'} точку ${point.id}` : appearance.label;
      element.title = `${label}, ${coordinates(point)}`;
      element.setAttribute('aria-label', element.title);
      element.dataset.pointId = point.id;
      if (state.editingPoints) {
        element.setAttribute('aria-pressed', String(!excluded));
        element.addEventListener('click', () => togglePoint(point.id));
      } else element.addEventListener('click', () => showPoint(result, label));
    } else {
      element.setAttribute('aria-hidden', 'true');
    }
    return { point, element };
  });
  map.setEntries(entries);
}

function renderSummary() {
  const scan = activeScan();
  byId('metric-points').textContent = selectedPoints().length || '—';
  byId('legend-depth').textContent = `11–${state.depth}`;
  byId('legend-absent').textContent = `Вне топ-${state.depth}`;
  const { completed, found, top1, top3, top10, best } = summarize(viewedPoints());
  const percent = (count) => completed ? percentFormat.format(count / completed) : '';
  byId('metric-top3').textContent = completed ? top3 : '—';
  byId('metric-top3-pct').textContent = percent(top3);
  byId('metric-top10').textContent = completed ? top10 : '—';
  byId('metric-top10-pct').textContent = percent(top10);
  byId('metric-best').textContent = best ?? '—';

  const mapLabel = byId('map-label');
  const coverage = byId('coverage');
  coverage.hidden = !scan;
  if (state.scanning) {
    mapLabel.textContent = 'Идёт проверка…';
  } else if (scan) {
    const errors = scan.points.length - completed;
    const absent = completed - found;
    const label = state.competitorId ? listingLabel(state.batch, state.names, state.competitorId) : null;
    mapLabel.textContent = [scan.keyword, label ?? SOURCE_NAMES[state.mode]].join(' · ');
    const counts = [`Проверено ${completed} из ${scan.total ?? scan.points.length}`];
    if (completed) counts.push(`На 1-м месте ${top1} из ${completed}`);
    if (absent) counts.push(`Вне топ-${state.depth} — ${absent}`);
    if (errors) counts.push(`Ошибок — ${errors}`);
    coverage.textContent = counts.join(' · ');
    coverage.dataset.status = errors ? 'error' : 'normal';
  } else {
    mapLabel.textContent = state.grid.length ? 'Ожидание проверки' : 'Зона не готова';
  }
}

function updateControls() {
  const busy = state.scanning || state.connecting;
  const keywords = readKeywords(keywordInput.value);
  const pointCount = selectedPoints().length;
  const issue = keywordIssue(keywords);
  const keywordHelp = byId('keyword-help');
  keywordHelp.dataset.status = issue ? 'error' : 'normal';
  const planned = keywords.length * pointCount;
  const requests = isBrowser() ? ` Браузерных замеров — ${planned}.`
    : isLive() ? ` Для Google — ${requestText(planned)}.` : '';
  keywordHelp.textContent = issue || `По одной фразе в строке, до ${MAX_KEYWORDS}.${requests}`;
  for (const element of [...presetButtons, keywordInput, targetInput, spacingInput, drawButton, connectButton, byId('find-business')]) {
    element.disabled = busy;
  }
  for (const radio of modeInputs) {
    radio.checked = radio.value === state.mode;
    radio.disabled = !state.initialized || busy || (state.browserAvailable && radio.value !== 'browser') ||
      (radio.value === 'live' && (!state.googleKey || Boolean(state.connectionError))) ||
      (radio.value === 'browser' && !state.browserAvailable);
  }
  for (const button of runButtons) {
    button.disabled = !state.initialized || busy || state.drawing || !pointCount || Boolean(issue);
    button.textContent = state.scanning ? 'Идёт проверка…' : 'Проверить позиции';
  }
  for (const button of cancelButtons) {
    button.hidden = !state.browserController;
    button.disabled = Boolean(state.browserController?.signal.aborted);
  }
  browserProgress.hidden = !state.browserController;
  fitZoneButton.hidden = !state.bounds || state.drawing;
  fitZoneButton.disabled = state.connecting;
  editPointsButton.hidden = !state.grid.length || state.drawing;
  editPointsButton.disabled = busy;
  editPointsButton.textContent = state.editingPoints ? 'Готово' : 'Точки';
  editPointsButton.setAttribute('aria-pressed', String(state.editingPoints));
  presetNameInput.disabled = busy;
  presetSelect.disabled = busy;
  savePresetButton.disabled = busy || state.drawing || !pointCount || Boolean(issue);
  applyPresetButton.disabled = busy || state.drawing;
  deletePresetButton.disabled = busy;
  searchButton.disabled = busy || state.searchBusy;
  searchInput.disabled = busy;
}

function setScanStatus(message, status = 'normal') {
  const note = byId('scan-status');
  note.hidden = !message;
  note.textContent = message;
  note.dataset.status = status;
}

function invalidateScan() {
  state.batch = null;
  state.competitorId = '';
  state.selectedQuery = 0;
  state.previousId = '';
  state.names = new Map();
  state.loadingNames = false;
  state.namesStatus = '';
  byId('point-detail').hidden = true;
  setScanStatus('');
  renderResults();
}

function renderResults() {
  updateInstructions();
  renderMarkers();
  renderSummary();
  renderAnalysis();
}

function updateGridMeta() {
  const meta = byId('grid-meta');
  const count = selectedPoints().length;
  meta.dataset.status = count ? 'normal' : 'error';
  meta.textContent = state.excluded.size
    ? `Включено ${count} из ${state.grid.length}.`
    : `${pointsText(count)} в зоне. Лимит ${MAX_POINTS}.`;
}

function updateGrid({ keepExclusions = false } = {}) {
  state.grid = [];
  if (!keepExclusions) state.excluded.clear();
  activeMap().setZone(state.bounds);
  const meta = byId('grid-meta');
  meta.dataset.status = 'normal';
  if (!state.bounds) {
    meta.textContent = 'Выберите зону на карте.';
  } else {
    try {
      if (!spacingInput.validity.valid) throw new Error('Укажите шаг сетки в метрах.');
      state.grid = buildGrid({ bounds: state.bounds, spacing: Number(spacingInput.value) });
      const availableIds = new Set(state.grid.map(({ id }) => id));
      state.excluded = new Set([...state.excluded].filter((id) => availableIds.has(id)));
      updateGridMeta();
    } catch (error) {
      meta.textContent = error.message;
      meta.dataset.status = 'error';
    }
  }
  if (!state.grid.length) state.editingPoints = false;
  invalidateScan();
  updateControls();
}

function setEditingPoints(editing) {
  state.editingPoints = editing;
  byId('point-detail').hidden = true;
  updateInstructions();
  updateControls();
  renderMarkers();
}

function togglePoint(id) {
  if (!state.editingPoints || state.scanning) return;
  const shouldFocus = document.activeElement?.dataset.pointId === String(id);
  if (state.excluded.has(id)) state.excluded.delete(id);
  else state.excluded.add(id);
  updateGridMeta();
  invalidateScan();
  updateControls();
  if (shouldFocus) activeMapElement().querySelector(`[data-point-id="${id}"]`)?.focus({ preventScroll: true });
}

function setDrawing(drawing) {
  if (drawing && state.editingPoints) setEditingPoints(false);
  state.drawing = drawing;
  state.firstCorner = null;
  activeMap().setDraft(null);
  activeMap().setDrawing(drawing);
  activeMapElement().classList.toggle('is-drawing', drawing);
  drawButton.setAttribute('aria-pressed', String(drawing));
  drawButton.textContent = drawing ? 'Отмена' : 'Выбрать зону';
  if (drawing) {
    byId('point-detail').hidden = true;
    activeMapElement().focus({ preventScroll: true });
  }
  updateInstructions();
  updateControls();
}

function boundsFromCorners(first, second) {
  return {
    south: Math.min(first.lat, second.lat), north: Math.max(first.lat, second.lat),
    west: Math.min(first.lng, second.lng), east: Math.max(first.lng, second.lng),
  };
}

function chooseCorner(point) {
  searchResults.hidden = true;
  if (!state.drawing) return;
  if (!state.firstCorner) {
    state.firstCorner = point;
    updateInstructions();
    return;
  }
  const first = state.firstCorner;
  if (Math.abs(first.lng - point.lng) > 180) {
    byId('map-instruction').textContent = 'Выберите зону по одну сторону линии перемены дат.';
    return;
  }
  if (Math.abs(first.lat - point.lat) < 0.000001 || Math.abs(first.lng - point.lng) < 0.000001) {
    byId('map-instruction').textContent = 'Выберите угол по диагонали от первого.';
    return;
  }
  state.bounds = boundsFromCorners(first, point);
  setDrawing(false);
  updateGrid();
}

const mapEvents = {
  center: demoCenter,
  onClick: chooseCorner,
  onMove: (point) => {
    if (state.firstCorner) activeMap().setDraft(boundsFromCorners(state.firstCorner, point));
  },
  onZoom: renderMarkers,
  onViewportChange: updateInstructions,
};
const schematicMap = createSchematicMap(schematicElement, mapEvents);

for (const element of [schematicElement, googleElement]) {
  element.addEventListener('keydown', (event) => {
    if (!state.drawing || event.target !== element) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      if (event.key === 'Enter') chooseCorner(activeMap().getCenter());
      else {
        setDrawing(false);
        drawButton.focus();
      }
    }
  });
}
drawButton.addEventListener('click', () => setDrawing(!state.drawing));
fitZoneButton.addEventListener('click', () => { if (state.bounds) activeMap().fit(state.bounds); });
editPointsButton.addEventListener('click', () => setEditingPoints(!state.editingPoints));
byId('close-point').addEventListener('click', () => { byId('point-detail').hidden = true; });

function showMapSurface() {
  const google = usingGoogleMap();
  schematicElement.hidden = google;
  googleElement.hidden = !google;
}

function refreshMapSurface() {
  showMapSurface();
  const map = activeMap();
  map.setZone(state.bounds);
  if (state.bounds) map.fit(state.bounds);
  updateMode();
  renderResults();
}

function switchMode(mode) {
  if (state.browserAvailable) mode = 'browser';
  if (state.mode === mode) return;
  setDrawing(false);
  if (state.editingPoints) setEditingPoints(false);
  state.mode = mode;
  showMapSurface();
  searchInput.value = '';
  searchResults.replaceChildren();
  searchResults.hidden = true;
  targetInput.setCustomValidity('');
  targetInput.value = hasRealTarget() ? state.targetId : demoTarget;
  updateMode();
  updateGrid({ keepExclusions: true });
  if (state.bounds) activeMap().fit(state.bounds);
}

function connectionFailed(message) {
  state.connectionError = message;
  if (isBrowser()) refreshMapSurface();
  else switchMode('demo');
  updateMode();
  updateControls();
  setScanStatus(message, 'error');
}

async function openGoogleMode(destination = 'live') {
  if (state.connectionError || state.connecting || state.scanning || !state.googleKey) return;
  if (state.googleMap && state.googleSearch) {
    switchMode(destination);
    return;
  }
  if (state.drawing) setDrawing(false);
  state.connecting = true;
  updateControls();
  setScanStatus('Загружается Google Maps…');

  try {
    const mapsApi = await loadGoogleMaps(state.googleKey, connectionFailed);
    const googleSearch = await createGoogleSearch(mapsApi);
    if (state.connectionError) return;
    const googleMap = await createGoogleMap(mapsApi, googleElement, mapEvents);
    if (state.connectionError) return;
    state.googleSearch = googleSearch;
    state.googleMap = googleMap;
    if (state.mode === destination) {
      refreshMapSurface();
      setScanStatus('');
    } else switchMode(destination);
  } catch (error) {
    connectionFailed(error.message || 'Не удалось подключить Google Maps.');
  } finally {
    state.connecting = false;
    updateControls();
  }
}

const connectDialog = byId('connect-dialog');
const browserKey = byId('browser-key');
byId('key-origin').textContent = `${window.location.origin}/*`;
connectButton.addEventListener('click', () => {
  if (state.connectionError) window.location.reload();
  else if (state.googleKey) void openGoogleMode(isBrowser() ? 'browser' : 'live');
  else connectDialog.showModal();
});
byId('connect-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const key = browserKey.value.trim();
  if (!/^[\w-]{20,160}$/.test(key)) {
    browserKey.setCustomValidity('Введите браузерный API-ключ Google Cloud.');
    browserKey.reportValidity();
    return;
  }
  state.googleKey = key;
  connectDialog.close();
  void openGoogleMode(isBrowser() ? 'browser' : 'live');
});
browserKey.addEventListener('input', () => browserKey.setCustomValidity(''));
connectDialog.addEventListener('close', () => {
  browserKey.value = '';
  browserKey.setCustomValidity('');
});
byId('cancel-connect').addEventListener('click', () => connectDialog.close());
for (const radio of modeInputs) {
  radio.addEventListener('change', () => {
    if (radio.value === 'live') void openGoogleMode();
    else switchMode(radio.value);
  });
}

function readCoordinates(value) {
  const match = value.match(/^\s*([+-]?\d+(?:\.\d+)?)\s*(?:[,;]\s*|\s+)([+-]?\d+(?:\.\d+)?)\s*$/u);
  return match ? { lat: Number(match[1]), lng: Number(match[2]) } : null;
}

function showMessage(container, message) {
  const paragraph = document.createElement('p');
  paragraph.textContent = message;
  container.replaceChildren(paragraph);
  container.hidden = false;
}

function showOptions(container, options, onChoose, source) {
  const list = document.createElement('ul');
  for (const option of options) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = option.label;
    if (option.address) {
      const address = document.createElement('span');
      address.className = 'option-address';
      address.textContent = option.address;
      button.append(address);
    }
    button.addEventListener('click', () => onChoose(option));
    item.append(button);
    for (const attribution of option.attributions ?? []) {
      if (!attribution.provider) continue;
      const provider = document.createElement('span');
      provider.className = 'option-attribution';
      if (/^https?:\/\//i.test(attribution.providerURI ?? '')) {
        const link = document.createElement('a');
        link.href = attribution.providerURI;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = attribution.provider;
        provider.append(link);
      } else {
        provider.textContent = attribution.provider;
      }
      item.append(provider);
    }
    list.append(item);
  }
  container.replaceChildren(list);
  if (source) {
    const caption = document.createElement('p');
    caption.className = 'google-attribution';
    caption.translate = false;
    caption.textContent = 'Google Maps';
    container.append(caption);
  }
  container.hidden = false;
}

function chooseLocation({ label, lat, lng }) {
  if (state.scanning || state.connecting) return;
  if (Math.abs(lat) > 80 || Math.abs(lng) > 180) {
    showMessage(searchResults, 'Допустимая широта от −80 до 80 и долгота от −180 до 180.');
    return;
  }
  searchInput.value = label;
  searchResults.replaceChildren();
  searchResults.hidden = true;
  state.bounds = null;
  updateGrid();
  activeMap().setView({ lat, lng }, 15);
  setDrawing(true);
}

searchForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.searchBusy || state.scanning || state.connecting) return;
  const value = searchInput.value.trim();
  if (!value) return;
  const point = readCoordinates(value);
  if (point) {
    chooseLocation({ label: `${point.lat}, ${point.lng}`, ...point });
    return;
  }
  if (!canLookUpPlaces()) {
    showMessage(searchResults, 'Введите координаты, например 30.2672, -97.7431, или подключите карту Google для поиска по адресу.');
    return;
  }

  state.searchBusy = true;
  updateControls();
  showMessage(searchResults, 'Поиск места…');
  try {
    const results = await state.googleSearch.geocode(value);
    if (searchInput.value.trim() !== value || !canLookUpPlaces()) return;
    if (results.length) showOptions(searchResults, results, chooseLocation);
    else showMessage(searchResults, 'Место не найдено. Уточните адрес или введите координаты.');
  } catch {
    if (searchInput.value.trim() === value && canLookUpPlaces()) {
      showMessage(searchResults, 'Google не вернул адрес. Проверьте, включён ли Geocoding API, или укажите координаты.');
    }
  } finally {
    state.searchBusy = false;
    updateControls();
  }
});
searchInput.addEventListener('input', () => { searchResults.hidden = true; });
searchForm.parentElement.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') searchResults.hidden = true;
});
document.addEventListener('pointerdown', (event) => {
  if (!searchForm.parentElement.contains(event.target)) searchResults.hidden = true;
});

byId('find-business').addEventListener('click', () => { if (canLookUpPlaces()) businessDialog.showModal(); });
byId('close-business').addEventListener('click', () => businessDialog.close());
businessDialog.addEventListener('close', () => {
  businessResults.replaceChildren();
  businessResults.hidden = true;
});
byId('business-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = businessQuery.value.trim();
  const submit = byId('search-business');
  if (!query || submit.disabled) return;
  submit.disabled = true;
  showMessage(businessResults, 'Ищем карточку…');
  try {
    const results = await state.googleSearch.findBusinesses(query, activeMap().getCenter());
    if (!businessDialog.open) return;
    if (results.length) {
      showOptions(businessResults, results, ({ id, label }) => {
        targetInput.value = id;
        targetInput.setCustomValidity('');
        state.targetId = id;
        state.targetLabel = label;
        businessDialog.close();
        updateMode();
        invalidateScan();
      }, true);
    } else showMessage(businessResults, 'Карточки не найдены. Проверьте название и город.');
  } catch {
    if (businessDialog.open) showMessage(businessResults, 'Google Places не вернул карточки. Проверьте доступ к Places API (New) или введите Place ID.');
  } finally {
    submit.disabled = false;
  }
});

function renderAnalysis() {
  renderInsights({
    batch: state.batch, scan: activeScan(), selected: state.selectedQuery, competitorId: state.competitorId,
    history: state.history, previousId: state.previousId, view: state.insightView,
    names: state.names, loadingNames: state.loadingNames, namesStatus: state.namesStatus,
  }, insightActions);
}

const insightActions = {
  selectQuery(index) {
    if (!state.batch?.scans[index]) return;
    state.selectedQuery = index;
    state.competitorId = '';
    state.previousId = '';
    byId('point-detail').hidden = true;
    renderResults();
  },

  viewCompetitor(placeId) {
    state.competitorId = placeId;
    byId('point-detail').hidden = true;
    renderResults();
  },

  selectEarlier(id) {
    state.previousId = id;
    renderAnalysis();
    byId('earlier-scan')?.focus();
  },

  async loadNames(placeIds) {
    if (!isLive() || state.loadingNames || !placeIds.length) return;
    const batch = state.batch;
    state.loadingNames = true;
    state.namesStatus = '';
    renderAnalysis();
    const responses = await Promise.allSettled(placeIds.map((id) => state.googleSearch.describePlace(id)));
    if (state.batch !== batch) return;

    let failed = 0;
    for (const [index, response] of responses.entries()) {
      if (response.status === 'fulfilled') state.names.set(placeIds[index], response.value);
      else failed++;
    }
    state.loadingNames = false;
    state.namesStatus = failed ? `Не удалось получить ${failed} из ${placeIds.length} карточек.` : '';
    byId('point-detail').hidden = true;
    renderResults();
  },
};

for (const tab of document.querySelectorAll('[data-insight]')) {
  tab.addEventListener('click', () => {
    state.insightView = tab.dataset.insight;
    if (state.insightView !== 'competitors') state.competitorId = '';
    byId('point-detail').hidden = true;
    renderResults();
  });
}

function confirmRealScan(keywords) {
  const dialog = byId('scan-dialog');
  const center = coordinates(zoneCenter(state.bounds));
  const count = selectedPoints().length;
  const label = keywords.length === 1 ? `Запрос «${keywords[0]}»` : `Фразы (${keywords.length}) «${keywords.join('», «')}»`;
  const planned = count * keywords.length;
  const work = isBrowser() ? `Браузерных замеров — ${planned}.` : `Всего ${requestText(planned)} к Google.`;
  byId('scan-title').textContent = isBrowser() ? 'Запустить браузерный замер Google Maps?' : 'Запустить запросы к Google Places?';
  byId('scan-description').textContent = `${label}. ${pointsText(count)} по каждой фразе. ${work} Центр зоны ${center}.`;
  dialog.returnValue = 'cancel';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

function setBatch(points, placeId, scans, record) {
  const real = hasRealTarget();
  const label = real ? state.targetLabel || 'Ваша карточка' : targetInput.value.trim();
  const batch = {
    id: crypto.randomUUID(), mode: state.mode, completedAt: Date.now(), placeId, label, scans,
    signature: scanSignature(state.mode, real ? placeId : label, points),
  };
  state.batch = batch;
  if (record && scans.some((scan) => scan.points.some((point) => point.status !== 'error'))) {
    state.history = [batch, ...state.history].slice(0, 12);
  }
}

async function runPlacesScan(points, keywords, placeId, record) {
  setScanStatus('Google Places проверяет точки…');
  const jobs = keywords.flatMap((keyword) => points.map((point) => ({ ...point, keyword })));
  const search = state.googleSearch.searchAtPoint;
  const found = await checkGrid(jobs, (point, options) => search(point, { ...options, keyword: point.keyword }), { placeId, depth: state.depth }, (done, count) => {
    if (isLive() && (done % 5 === 0 || done === count)) setScanStatus(`Проверяется сетка · ${done} из ${count}`);
  });
  if (!isLive()) return;
  const scans = keywords.map((keyword, index) => ({ keyword, points: found.slice(index * points.length, (index + 1) * points.length) }));
  setBatch(points, placeId, scans, record);
  const successful = found.some((point) => point.status !== 'error');
  setScanStatus(successful ? 'Проверка завершена.' : 'Google Places не проверил точки. Проверьте доступ и квоту.', successful ? 'normal' : 'error');
}

async function runBrowserScan(points, keywords, placeId, signal) {
  setScanStatus(`Chrome открывает точки · до ${state.browserParallelism} одновременно.`);
  const { scans, error, cancelled } = await scanWithBrowser(points, keywords, placeId, signal, (done, total) => {
    browserProgress.value = done;
    setScanStatus(`Браузерный замер · ${done} из ${total}`);
  }, state.browserParallelism);
  const results = scans.flatMap((scan) => scan.points);
  if (results.length) setBatch(points, placeId, scans, true);
  const failures = results.filter(({ status }) => status === 'error');
  if (cancelled) {
    setScanStatus(`Замер остановлен. Получено ${results.length} из ${points.length * keywords.length}.`);
  } else if (error || failures.length === results.length) {
    setScanStatus(error || failures[0]?.message || 'Chrome не смог проверить точки.', 'error');
  } else if (failures.length) {
    setScanStatus(`Браузерный замер завершён. Ошибок — ${failures.length}.`, 'error');
  } else {
    setScanStatus('Браузерный замер завершён.');
  }
}

async function runScan(keywords, placeId, record = true) {
  if (state.editingPoints) setEditingPoints(false);
  invalidateScan();
  const points = selectedPoints();
  if (!hasRealTarget()) {
    const scans = keywords.map((keyword) => ({
      keyword, points: addDemoListings(makeDemoResults(points, keyword, state.depth), keyword, state.depth, demoPlaceId),
    }));
    setBatch(points, demoPlaceId, scans, record);
    setScanStatus('Демо завершено.');
    renderResults();
    return;
  }

  const controller = isBrowser() ? new AbortController() : null;
  state.browserController = controller;
  browserProgress.max = points.length * keywords.length;
  browserProgress.value = 0;
  state.scanning = true;
  updateControls();
  renderSummary();
  try {
    if (controller) await runBrowserScan(points, keywords, placeId, controller.signal);
    else await runPlacesScan(points, keywords, placeId, record);
  } finally {
    state.browserController = null;
    state.scanning = false;
    updateControls();
    renderResults();
  }
}

for (const button of cancelButtons) {
  button.addEventListener('click', () => {
    if (!state.browserController) return;
    state.browserController.abort();
    setScanStatus('Останавливаю браузерный замер…');
    updateControls();
  });
}
window.addEventListener('pagehide', () => state.browserController?.abort());

scanForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.scanning || state.connecting || state.drawing || !selectedPoints().length || byId('scan-dialog').open) return;
  const keywords = readKeywords(keywordInput.value);
  const issue = keywordIssue(keywords);
  if (issue) {
    keywordInput.setCustomValidity(issue);
    keywordInput.reportValidity();
    return;
  }

  let placeId;
  if (hasRealTarget()) {
    placeId = parsePlaceId(targetInput.value);
    if (!placeId) {
      targetInput.setCustomValidity('Введите Place ID или вставьте полную ссылку Google Maps с ID.');
      targetInput.reportValidity();
      return;
    }
    const mode = state.mode;
    if (!(await confirmRealScan(keywords)) || state.mode !== mode) return;
  }
  await runScan(keywords, placeId);
});

for (const button of presetButtons) {
  button.addEventListener('click', () => {
    const keyword = button.dataset.keyword;
    const keywords = readKeywords(keywordInput.value);
    const index = keywords.findIndex((value) => value.toLowerCase() === keyword.toLowerCase());
    if (index >= 0) keywords.splice(index, 1);
    else keywords.push(keyword);
    keywordInput.value = keywords.join('\n');
    keywordInput.dispatchEvent(new Event('input'));
  });
}
keywordInput.addEventListener('input', () => {
  keywordInput.setCustomValidity('');
  syncPresets();
  invalidateScan();
  updateControls();
});
targetInput.addEventListener('input', () => {
  targetInput.setCustomValidity('');
  if (hasRealTarget()) {
    state.targetId = targetInput.value;
    state.targetLabel = '';
    updateMode();
  }
  invalidateScan();
});
spacingInput.addEventListener('input', () => updateGrid());

function readSavedPresets() {
  try {
    const records = JSON.parse(localStorage.getItem(presetsKey) ?? '[]');
    if (Array.isArray(records)) {
      return records.filter((record) => typeof record?.id === 'string' && typeof record.name === 'string').slice(0, maxSavedPresets);
    }
  } catch {
    // The rest of the app still works when storage is unavailable or invalid.
  }
  return [];
}

function setPresetStatus(message, status = 'normal') {
  const note = byId('preset-status');
  note.hidden = !message;
  note.textContent = message;
  note.dataset.status = status;
}

function renderSavedPresets(records = readSavedPresets(), selectedId = presetSelect.value) {
  const options = records.map(({ id, name }) => new Option(name, id));
  presetSelect.replaceChildren(...options);
  if (records.some(({ id }) => id === selectedId)) presetSelect.value = selectedId;
  byId('preset-list').hidden = !options.length;
}

function storePresets(records, selectedId) {
  try {
    localStorage.setItem(presetsKey, JSON.stringify(records));
  } catch {
    setPresetStatus('Браузер не смог сохранить изменения шаблонов.', 'error');
    return false;
  }
  renderSavedPresets(records, selectedId);
  return true;
}

savePresetButton.addEventListener('click', () => {
  const name = presetNameInput.value.trim();
  if (!name) {
    setPresetStatus('Введите название шаблона.', 'error');
    presetNameInput.focus();
    return;
  }
  const savedPresets = readSavedPresets();
  if (savedPresets.length >= maxSavedPresets) {
    setPresetStatus(`Для нового шаблона удалите один из ${maxSavedPresets} сохранённых.`, 'error');
    return;
  }
  const target = targetInput.value.trim();
  const placeId = hasRealTarget() ? parsePlaceId(target) : '';
  if (hasRealTarget() && !placeId) {
    setPresetStatus('Укажите Place ID перед сохранением шаблона Google.', 'error');
    return;
  }
  const preset = {
    id: crypto.randomUUID(), name, mode: state.mode, bounds: state.bounds,
    spacing: Number(spacingInput.value), excluded: [...state.excluded], keywords: readKeywords(keywordInput.value),
    placeId, demoLabel: hasRealTarget() ? '' : target || demoTarget,
  };
  if (!storePresets([...savedPresets, preset], preset.id)) return;
  presetNameInput.value = '';
  setPresetStatus(`Шаблон «${name}» сохранён.`);
});

presetNameInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  savePresetButton.click();
});

applyPresetButton.addEventListener('click', () => {
  const preset = readSavedPresets().find(({ id }) => id === presetSelect.value);
  if (!preset) return;
  const savedMode = Object.hasOwn(SOURCE_NAMES, preset.mode) ? preset.mode : 'demo';
  const real = savedMode !== 'demo';
  const placeId = typeof preset.placeId === 'string' ? parsePlaceId(preset.placeId) : '';
  const keywords = Array.isArray(preset.keywords) ? readKeywords(preset.keywords.join('\n')) : [];
  try {
    if (!Number.isInteger(preset.spacing) || keywordIssue(keywords) || (real && !placeId)) throw new Error();
    const grid = buildGrid({ bounds: preset.bounds, spacing: preset.spacing });
    const excluded = Array.isArray(preset.excluded) ? preset.excluded : [];
    if (grid.every(({ id }) => excluded.includes(id))) throw new Error();
    state.bounds = preset.bounds;
    state.excluded = new Set(excluded);
  } catch {
    setPresetStatus('Шаблон не удалось прочитать. Проверьте его настройки.', 'error');
    return;
  }

  let mode = state.browserAvailable ? 'browser' : savedMode;
  if ((mode === 'live' && (!state.googleMap || state.connectionError)) || (mode === 'browser' && !state.browserAvailable)) mode = 'demo';
  if (real) {
    state.targetId = placeId;
    state.targetLabel = '';
  }
  spacingInput.value = preset.spacing;
  keywordInput.value = keywords.join('\n');
  keywordInput.setCustomValidity('');
  targetInput.setCustomValidity('');
  syncPresets();
  if (state.editingPoints) setEditingPoints(false);
  if (state.mode !== mode) switchMode(mode);
  else {
    updateGrid({ keepExclusions: true });
    activeMap().fit(state.bounds);
  }
  targetInput.value = hasRealTarget() ? (placeId || state.targetId) : (preset.demoLabel || demoTarget);
  updateMode();
  const next = state.browserAvailable || mode === savedMode ? '' : savedMode === 'browser'
    ? ' Браузерный режим доступен при локальном запуске.'
    : ' Откройте Google Maps для реального замера.';
  setPresetStatus(`Шаблон «${preset.name}» загружен.${next}`);
});

deletePresetButton.addEventListener('click', () => {
  const savedPresets = readSavedPresets();
  const preset = savedPresets.find(({ id }) => id === presetSelect.value);
  if (!preset || !storePresets(savedPresets.filter(({ id }) => id !== preset.id))) return;
  setPresetStatus(`Шаблон «${preset.name}» удалён.`);
  if (!presetSelect.options.length) presetNameInput.focus();
});

window.addEventListener('storage', ({ key }) => {
  if (key === presetsKey || key === null) renderSavedPresets();
});

renderSavedPresets();
const weeklyLink = byId('weekly-buffer-link');
weeklyLink.addEventListener('click', () => {
  const url = new URL(weeklyLink.href);
  const placeId = hasRealTarget() ? parsePlaceId(targetInput.value) : '';
  if (placeId) url.searchParams.set('placeId', placeId);
  else url.searchParams.delete('placeId');
  url.searchParams.set('keyword', readKeywords(keywordInput.value)[0] ?? '');
  weeklyLink.href = url;
});
byId('bias-radius').textContent = new Intl.NumberFormat('ru-RU', { style: 'unit', unit: 'kilometer' }).format(BIAS_RADIUS_METERS / 1000);
schematicMap.fit(demoBounds);
updateGrid();
updateMode();

fetch('/api/config').then(async (response) => {
  if (!response.ok) return;
  const config = await response.json();
  weeklyLink.hidden = config.weeklyBuffer !== true;
  if (!state.googleKey && typeof config.googleMapsKey === 'string') state.googleKey = config.googleMapsKey;
  state.browserAvailable = config.browserScan === true;
  if (state.browserAvailable) {
    state.depth = config.depth;
    state.browserParallelism = config.browserParallelism;
    const params = new URLSearchParams(location.search);
    state.targetId = parsePlaceId(params.get('placeId') ?? config.weeklyPlaceId ?? '');
    const keyword = params.get('keyword');
    if (keyword && !keywordIssue([keyword])) keywordInput.value = keyword;
    syncPresets();
    switchMode('browser');
  }
}).catch(() => {
  // The key entry and schematic remain available when config cannot load.
}).finally(() => {
  state.initialized = true;
  updateMode();
  updateControls();
  if (!state.browserAvailable) void runScan(readKeywords(keywordInput.value), demoPlaceId, false);
});
