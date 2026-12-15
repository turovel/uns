import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ownerOnlyView } from './company-analysis.mjs';
import { territoryFilters } from './territory.mjs';
import { discoverAreaPlaces, placeFromBrowser, screenDiscovery } from './maps-area-reviews.mjs';
import { loadNameClasses } from './name-classes.mjs';
import { QUICK_OWNER_VERSION, normalizeQuickOwner } from './quick-owner.mjs';
import { dictionaryFrom } from './research-evidence.mjs';
import { TECH_SCAN_VERSION } from './technician-scan.mjs';
import { readJson, writeJson } from './json-files.mjs';
import { writeReport } from './run-output.mjs';
import { PLACE_DETAILS_VERSION, fetchPlaceDetails } from './place-details.mjs';
import { CHATGPT_VERSION, importChatgptAnswers, writeChatgptPrompts } from './chatgpt-manual.mjs';
import { loadCompanyRussian } from './company-russian.mjs';
import { technicianPhase, rebuildCachedReports, analysisPhase, namePhase } from './run-analysis.mjs';
import { browserPhase } from './run-browser.mjs';
import { digest, analysisFormat, safePlaceId, errorText, pathsFor, readUsage } from './run-common.mjs';
import { quickOwnerPhase, ownerPhase, ownerRussianPhase } from './run-owners.mjs';
import { createCodexRequest, model, effort, selectCodexEntries } from './codex-request.mjs';

const matchesPlace = (place, requested) => !requested.size ||
  [place.place_id, place.name].some(value => requested.has(value?.toLowerCase()));
async function loadEntries(folder, discovery, settings, promptVersion, area) {
  const askedFor = new Set(settings.places.map(place => place.toLowerCase()));
  const selected = discovery.places.filter(place => matchesPlace(place, askedFor));
  const usePlaces = settings.maxPlaces === null ? selected : selected.slice(0, settings.maxPlaces);
  return Promise.all(usePlaces.map(async place => {
    if (!safePlaceId(place.place_id)) throw new Error('В источнике недопустимый Place ID.');
    const paths = pathsFor(folder, place.place_id);
    const [cachedReview, cachedResearch, errors, owners, quickOwner, techScan, placeDetails, chatgpt] = await Promise.all([
      readJson(paths.reviews, null), readJson(paths.analysis, null), readJson(paths.errors, {}), readJson(paths.owners, null),
      readJson(paths.quickOwner, null), readJson(paths.technicians, null), readJson(paths.placeDetails, null), readJson(paths.chatgpt, null),
    ]);
    const reviews = cachedReview ?? place.review_export ?? null;
    if (!cachedReview && reviews) await writeJson(paths.reviews, reviews);
    const { review_export, ...found } = place;
    // Поиск по ID не знает названия и категории: их записал Chrome в reviews.json (business).
    const cleanPlace = found.category_pending && reviews?.business ? { ...found, ...placeFromBrowser(area, found, reviews.business) } : found;
    const inputVersion = digest([reviews, cleanPlace, promptVersion]);
    const research = cachedResearch?.input_digest === inputVersion && cachedResearch.format_version === analysisFormat ? cachedResearch : null;
    // Извлечение техников кэшируется по своей версии и по отзывам, независимо от промпта анализа.
    return {
      place: cleanPlace, paths, reviews, research, inputVersion, owners, ...errors,
      tech_scan: techScan?.version === TECH_SCAN_VERSION && techScan.input_digest === digest([reviews, TECH_SCAN_VERSION]) ? techScan : null,
      // Кэш проходит нормализацию заново, чтобы новые фильтры (отделы вместо людей) действовали без повторных запросов.
      quick_owner: quickOwner?.version === QUICK_OWNER_VERSION ? { ...quickOwner, ...normalizeQuickOwner(quickOwner) } : null,
      // Телефон и сайт из Place Details и ручные ответы ChatGPT лежат отдельно и не влияют на кэш анализа.
      place_details: placeDetails?.version === PLACE_DETAILS_VERSION ? placeDetails : null,
      chatgpt: chatgpt?.version === CHATGPT_VERSION ? chatgpt : null,
      reviews_status: reviews?.complete ? 'complete' : reviews ? 'partial' : errors.reviews_error ? 'error' : 'pending',
      analysis_status: research ? 'complete' : errors.analysis_error ? 'error' : 'pending',
    };
  }));
}

async function loadDiscovery({ folder, manifest, boundary, signal, googleKey, log, fetchPage }) {
  const destination = join(folder, 'discovery.json');
  const saved = await readJson(destination, null);
  if (saved && (saved.dropped_places || manifest.imported)) return saved;
  if (manifest.imported) {
    const source = await readJson(manifest.imported);
    if (!Array.isArray(source?.places)) throw new Error('В файле импорта нужен массив places.');
    const places = [...new Map(source.places.map(place => [place.place_id, place])).values()];
    const discovery = { ...source, area: manifest.area, place_count: places.length, places };
    const summary = { ...discovery, places: places.map(({ review_export, ...place }) => place) };
    for (const { place_id: id, review_export: reviews } of places) {
      if (!safePlaceId(id)) throw new Error('В файле импорта недопустимый Place ID.');
      if (reviews) {
        const path = pathsFor(folder, id).reviews;
        if (!await readJson(path, null)) await writeJson(path, reviews);
      }
    }
    await writeJson(destination, summary);
    return summary;
  }
  const checkpointTile = async (task, search) => {
    const path = join(folder, 'places-tile', digest(task) + '.json');
    const cached = await readJson(path, null);
    if (cached) return cached;
    if (saved) throw new Error('Участок поиска не сохранён: ' + path);
    let result;
    try {
      result = await search();
    } catch (error) {
      if (error.retryAfterMs || signal.aborted) throw error;
      await wait(1_000, undefined, { signal });
      result = await search();
    }
    await writeJson(path, result);
    return result;
  };
  // Ответы Place Details Essentials по каждой карточке (поиск по ID): повторный запуск Google не трогает.
  const checkpointDetails = async (placeId, request) => {
    if (!safePlaceId(placeId)) throw new Error('Places вернул недопустимый Place ID.');
    const path = join(folder, 'places-details', placeId + '.json');
    const cached = await readJson(path, null);
    if (cached) return cached;
    if (saved) throw new Error('Ответ Place Details не сохранён: ' + path);
    const result = await request();
    await writeJson(path, result);
    return result;
  };
  // SKU задаёт манифест (новые прогоны из CLI — поиск по ID + Essentials). Сохранённый поиск пересчитывается в своём SKU,
  // прогоны без places_sku шли по Enterprise; манифест без placesSku (до 2026-12-10) — поля Pro.
  const sku = saved ? saved.places_sku ?? 'enterprise' : manifest.settings.placesSku ?? 'pro';
  const search = () => discoverAreaPlaces({
    area: manifest.area, key: googleKey || 'saved-tiles-only', keywords: manifest.area.keywords, signal, sku, checkpointDetails,
    report: saved ? () => {} : log, fetchPage: saved ? () => { throw new Error('Без запросов к Places.'); } : fetchPage,
    ...territoryFilters(manifest.area, boundary), rich: true, refineDepth: manifest.settings.refineDepth,
    checkpointTile, concurrency: manifest.settings.placeWorkers,
  });
  if (saved) {
    // Прогон собран до учёта отсеянных поиском карточек: пересчитываем их по сохранённым участкам, без запросов к Places.
    try {
      const again = await search();
      const ids = places => [...places.map(place => place.place_id)].sort().join();
      if (ids(again.places) !== ids(saved.places)) return saved;
      const upgraded = { ...saved, dropped_places: again.dropped_places, outside_locality_unidentified: again.outside_locality_unidentified };
      await writeJson(destination, upgraded);
      return upgraded;
    } catch (error) {
      if (signal?.aborted) throw error;
      return saved;
    }
  }
  const discovery = await search();
  await writeJson(destination, discovery);
  return discovery;
}

export async function runResearch(options) {
  const { folder, manifest, basePrompt, pipelinePrompt, signal, log = console.log } = options;
  const settings = manifest.settings;
  const usagePath = join(folder, 'openrouter-usage.jsonl');
  const usage = await readUsage(usagePath);
  const issues = [];
  const codex = options.ownerProvider === 'codex';
  const codexRun = codex ? { model, effort, requests: 0, web_actions: 0, input_tokens: 0, output_tokens: 0 } : undefined;
  const dictionary = dictionaryFrom(basePrompt);
  const promptVersion = digest([basePrompt, pipelinePrompt, settings.webSearches, ...(settings.companySearches ? [settings.companySearches] : [])]);
  const nameCachePath = options.nameCachePath === undefined ? join(dirname(folder), 'name-classes.json') : options.nameCachePath;
  const companyRussianPath = options.companyRussianPath === undefined ? join(dirname(folder), 'company-russian.json') : options.companyRussianPath;
  const stageOptions = { ...options, settings, issues, log, promptVersion, nameCachePath, companyRussianPath,
    nameClasses: await loadNameClasses(nameCachePath),
    companyRussianScores: await loadCompanyRussian(companyRussianPath) };
  if (codex) {
    // Только транспорт модели. Ни ключи API, ни проверка баланса, ни платный Jev CLI не нужны.
    Object.assign(stageOptions, {
      openRouterKey: undefined, experientialKey: undefined, budget: undefined,
      requestModel: createCodexRequest({ execute: options.executeCodex, stats: codexRun }),
      checkCredits: async () => null, analysisWorkers: options.analysisWorkers ?? 1,
    });
  }
  let discovery;
  let entries = [];
  const publish = stage => writeReport(folder, { manifest, discovery, entries, usage, stage, issues, dictionary, codexRun,
    nameClasses: stageOptions.nameClasses, companyRussian: stageOptions.companyRussianScores, quickOwnerSearches: options.quickOwnerSearches ?? 1 });
  try {
    log('Этап 1 из 3 · Google Places');
    discovery = await loadDiscovery(stageOptions);
    entries = await loadEntries(folder, discovery, settings, promptVersion, manifest.area);
    const target = new Set((options.resumePlaces ?? []).map(place => place.toLowerCase()));
    let active = entries.filter(entry => matchesPlace(entry.place, target));
    // Поиск по ID: карточки, которые Chrome отсеял по категории Google или как закрытые, уходят из отчёта в ограничения.
    const screen = () => {
      if (!discovery?.category_pending) return;
      const result = screenDiscovery(discovery, entries);
      discovery = result.discovery;
      entries = result.kept;
      active = active.filter(entry => !entry.reviews?.skipped);
    };
    screen();
    log('Найдено карточек: ' + discovery.place_count + ' · выбрано для обработки: ' + entries.length);
    if (target.size) log('Карточек для этого запуска: ' + active.length);
    if (target.size && !active.length) issues.push('Запрошенные карточки отсутствуют в сохранённом прогоне.');
    if (settings.places.length && !entries.length) issues.push('Запрошенные карточки отсутствуют в результатах поиска или импорта.');
    if (codex) {
      const scores = options.jevScore == null ? null : await readJson(join(folder, 'raw-jev.json'));
      const selection = selectCodexEntries(active, scores, options);
      active = selection.entries;
      codexRun.selection = selection.description;
      codexRun.selected = active.length;
      log(selection.description);
      if (!active.length) throw new Error('Нет подходящих карточек для Codex.');
      // Старый совмещённый ответ — только для офлайн-пересборки. В новом запуске нужен обычный анализ.
      if (!options.ownersOnly && !options.rebuildReport && !options.classifyNames) {
        for (const entry of active) {
          if (entry.owners?.codex_company && entry.research?.model === entry.owners.codex.model &&
              !(await readJson(entry.paths.modelResult, null))?.result?.model) entry.research = null;
        }
      }
    }
    if (options.classifyNames) {
      await rebuildCachedReports(active, stageOptions);
      await namePhase(active, stageOptions, usage, usagePath);
      await ownerRussianPhase(active, stageOptions, usage, usagePath);
    } else if (options.ownersOnly || options.rebuildReport || options.placeContacts || options.chatgptPrompts || options.chatgptImport || options.ownerRussian) {
      if (options.placeContacts) await fetchPlaceDetails(folder, active, { key: options.googleKey, signal, log });
      if (options.chatgptImport) {
        const stats = await importChatgptAnswers(folder, active, { signal, log });
        log('ChatGPT: ответов ' + stats.answered + ', проверено заново ' + stats.checked + ', без изменений ' + stats.unchanged +
          ', не разобрано ' + stats.parse_errors);
      }
      if (options.chatgptPrompts) {
        const result = await writeChatgptPrompts(folder, active, stageOptions.nameClasses, stageOptions.companyRussianScores);
        log('ChatGPT: запросов ' + result.count + ' · порядок работы в ' + join(result.directory, 'ПОРЯДОК.txt'));
      }
      if (options.ownersOnly) {
        await publish('owners');
        await quickOwnerPhase(active, stageOptions, usage, usagePath);
        log('Этап · параллельная проверка владельцев');
        await ownerPhase(active, stageOptions, usage, usagePath);
      }
      await rebuildCachedReports(active, stageOptions);
      if (codexRun && options.ownersOnly) {
        codexRun.completed = active.filter(e => e.owners?.public_verification_done &&
          e.owners.phone_search && e.owners.phone_search.status !== 'error').length;
      }
      if (options.ownerRussian) await ownerRussianPhase(active, stageOptions, usage, usagePath);
    } else {
      await publish('reviews');
      log('Этап 2 из 3 · отзывы в Chrome');
      const owners = [];
      if (!options.collectOnly && !options.noOwnerSearch) {
        owners.push(() => quickOwnerPhase(active, stageOptions, usage, usagePath));
        if (settings.webSearches) owners.push(() => ownerPhase(active, stageOptions, usage, usagePath));
      }
      // При поиске по ID название и категорию даёт только Chrome: владельцев ищем после него и только у оставшихся карточек.
      const namesFromBrowser = Boolean(discovery.category_pending);
      const settle = async stages => {
        const failed = (await Promise.allSettled(stages)).find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      };
      await settle([browserPhase(active, stageOptions), ...(namesFromBrowser ? [] : owners.map(start => start()))]);
      screen();
      if (namesFromBrowser) await settle(owners.map(start => start()));
      await publish('analysis');
      if (!options.collectOnly) {
        log('Этап 3 из 3 · ' + (codex ? model : 'DeepSeek'));
        await technicianPhase(active, stageOptions, usage, usagePath);
        await analysisPhase(active, stageOptions, usage, usagePath);
        await namePhase(active, stageOptions, usage, usagePath);
        await ownerRussianPhase(active, stageOptions, usage, usagePath);
      }
    }
  } catch (error) {
    if (!signal.aborted) issues.push(errorText(error));
  }
  if (signal.aborted) issues.push(errorText(signal.reason));
  // Анализ не удался или ещё не прошёл, а владелец уже найден: владелец и его телефоны всё равно попадают в отчёт.
  for (const entry of entries) {
    if (!entry.research && !entry.owner_view && entry.owners) {
      entry.owner_view = ownerOnlyView({ owners: entry.owners, place: entry.place, settings });
    }
  }
  const complete = discovery && !signal.aborted && !issues.length &&
    entries.every(entry => entry.reviews?.complete && entry.research);
  const stage = complete ? 'complete' : (signal.aborted ? 'paused' : 'partial');
  if (!entries.length && discovery && !settings.places.length) issues.push('В выбранном охвате карточек не найдено.');
  return publish(stage);
}
