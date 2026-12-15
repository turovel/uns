import { analyzeCompany, deepSeekRequest, hasResearchFields, mergeWeb, openRouterAvailable, ownerOnlyView, rebuildCompanyResearch, researchOutput } from './company-analysis.mjs';
import { classifyNames, loadNameClasses, nameClassKey, technicianSpellings } from './name-classes.mjs';
import { TECH_SCAN_VERSION, scanTechnicians } from './technician-scan.mjs';
import { ownerCandidates } from './report-owners.mjs';
import { readJson, writeJson } from './json-files.mjs';
import { model as codexModel } from './codex-request.mjs';
import { companyData } from './codex-legacy.mjs';
import { makeReviewSample } from './research-evidence.mjs';
import { experientialSystemOne } from './llm-gateway.mjs';
import { OWNER_RUSSIAN_MODEL } from './owner-russian.mjs';
import { companyRussianFor, companyRussianState, loadCompanyRussian, scoreCompanyRussian } from './company-russian.mjs';
import { digest, analysisFormat, errorText, pool, saveErrors, requestWithRetry, CARD_RESERVE, cardReserve, minRequestCost, overBudget,
  recordUsage, spentOf, usageSaved } from './run-common.mjs';

// Отдельное извлечение техников из отзывов за год: пачки отзывов одной компании идут по очереди, компании — параллельно.
export async function technicianPhase(entries, options, usage, usagePath) {
  const { signal, log, issues, analysisWorkers, openRouterKey, budget, requestModel = deepSeekRequest } = options;
  const pending = entries.filter(entry => !entry.tech_scan && (entry.reviews?.complete || entry.reviews?.reviews?.length));
  if (!pending.length || signal.aborted || options.collectOnly) return;
  if (!openRouterKey && options.ownerProvider !== 'codex') {
    issues.push('Извлечение техников ожидает ключ модели в .env.');
    return;
  }
  log('Этап · извлечение техников из отзывов за год, карточек ' + pending.length);
  let failed = 0;
  let halt;
  const allowed = () => {
    if (signal.aborted || halt) return false;
    if (overBudget(usage, budget)) halt = 'Достигнут заданный порог расходов OpenRouter.';
    return !halt;
  };
  await pool(pending, analysisWorkers, async entry => {
    const record = item => recordUsage(usage, usagePath, item, { place_id: entry.place.place_id, phase: 'technicians' });
    try {
      const request = args => {
        if (!allowed()) throw signal.aborted ? signal.reason : new Error(halt);
        return requestWithRetry(requestModel, { ...args, key: openRouterKey, signal, onUsage: record }, allowed);
      };
      const result = { ...await scanTechnicians({ place: entry.place, reviewExport: entry.reviews, request }),
        input_digest: digest([entry.reviews, TECH_SCAN_VERSION]) };
      await writeJson(entry.paths.technicians, result);
      entry.tech_scan = result;
    } catch (error) {
      if (signal.aborted) return;
      failed++;
      log(entry.place.name + ' · извлечение техников · ' + errorText(error));
    }
  }, () => !allowed());
  await usageSaved(usagePath);
  if (halt) issues.push(halt + ' Без извлечения техников осталось карточек: ' + pending.filter(entry => !entry.tech_scan).length + '.');
  if (failed) issues.push('Извлечение техников завершилось ошибкой у ' + failed + ' карточек: у них «Техников за год» взято из основного анализа.');
}

export async function rebuildCachedReports(entries, { basePrompt, settings, log, issues, signal, nameClasses }) {
  // Карточки без сохранённого ответа считаются одной строкой ограничений, а не строкой на каждую.
  const missing = [];
  for (const entry of entries) {
    if (signal.aborted) break;
    const { paths, place, reviews, inputVersion, owners } = entry;
    const [model, ownWeb, company] = await Promise.all([readJson(paths.modelResult, null), readJson(paths.web, null),
      readJson(paths.companyWeb, null)]);
    const codex = model?.input_digest !== inputVersion && owners?.codex_company?.input_digest === inputVersion
      ? owners.codex_company.profile : null;
    const web = mergeWeb(ownWeb ?? {}, company ?? {});
    if (!codex && model?.input_digest !== inputVersion) {
      entry.owner_view = ownerOnlyView({ owners, place, settings });
      missing.push(entry);
      continue;
    }
    const sample = makeReviewSample(reviews);
    const analysis = rebuildCompanyResearch({ data: codex ? companyData(codex, sample) : model.result.data,
      web, owners, place, sample, reviewExport: reviews, basePrompt, settings, nameClasses, technicianScan: entry.tech_scan,
      historyRequests: codex ? 0 : entry.research?.history_model_requests ?? 0,
      ...(codex ? { checkedAt: owners.codex.checked_at, model: owners.codex.model } : { model: model.result.model }) });
    const result = { ...analysis, input_digest: inputVersion, format_version: analysisFormat };
    await writeJson(paths.analysis, result);
    entry.research = result;
    entry.analysis_status = 'complete';
    entry.analysis_error = null;
    await saveErrors(entry);
  }
  if (missing.length) {
    const ownersOnly = missing.filter(entry => entry.owner_view).length;
    issues.push('Нет подходящего сохранённого ответа модели у ' + missing.length + ' из ' + entries.length + ' карточек' +
      (ownersOnly ? ': у ' + ownersOnly + ' из них в отчёте только владельцы и их телефоны.' : '.'));
  }
  if (signal.aborted) return;
  log('Карточки пересобраны из сохранённых ответов моделей.');
}

export async function analysisPhase(entries, options, usage, usagePath) {
  const { signal, log, issues, settings, analysisWorkers, openRouterKey, budget, basePrompt, pipelinePrompt,
    requestModel = deepSeekRequest, checkCredits = openRouterAvailable } = options;
  const pending = entries.filter(entry => !entry.research && (entry.reviews?.complete || entry.reviews?.reviews?.length));
  if (!pending.length || signal.aborted || options.collectOnly) return;
  if (!openRouterKey && options.ownerProvider !== 'codex') {
    issues.push('Анализ ожидает OPENROUTER_API_KEY в .env.');
    return;
  }
  let funds;
  try {
    funds = await checkCredits(openRouterKey, { signal });
  } catch (error) {
    issues.push(errorText(error));
    return;
  }
  // Остаток OpenRouter проверен сейчас: расход после проверки считается по всем этапам, включая параллельные.
  const spentAtCheck = spentOf(usage);
  let halt;
  const lowest = minRequestCost(settings.webSearches);
  const budgetLeft = () => Math.min(budget == null ? Infinity : budget - spentOf(usage), funds == null ? Infinity : funds - (spentOf(usage) - spentAtCheck));
  const canStart = () => {
    if (halt || signal.aborted) return false;
    if (budgetLeft() >= lowest) return true;
    halt = budget != null && budget - spentOf(usage) < lowest ? 'Достигнут заданный порог расходов OpenRouter.' :
      'Доступного остатка OpenRouter не хватает для следующей карточки.';
    return false;
  };
  let active = 0;
  const canTake = () => canStart() && budgetLeft() - active * cardReserve(usage, CARD_RESERVE.analysis) >= lowest;
  await pool(pending, analysisWorkers, async entry => {
    active++;
    const { place, reviews, paths, inputVersion } = entry;
    const onUsage = item => recordUsage(usage, usagePath, item, { place_id: place.place_id });
    try {
      const analysis = await analyzeCompany({
        place, reviewExport: reviews, basePrompt, pipelinePrompt, settings, owners: entry.owners, nameClasses: options.nameClasses,
        technicianScan: entry.tech_scan,
        cacheWeb: async collect => {
          const existing = await readJson(paths.web, null);
          if (existing) return existing;
          // --no-owner-search: старый поиск владельца и лицензии берётся только из кэша.
          if (options.noOwnerSearch) return {};
          const item = await collect();
          await writeJson(paths.web, item);
          return item;
        },
        cacheCompanyWeb: async collect => {
          const existing = await readJson(paths.companyWeb, null);
          if (existing) return existing;
          const item = await collect();
          await writeJson(paths.companyWeb, item);
          return item;
        },
        cacheAnalysis: async collect => {
          const existing = await readJson(paths.modelResult, null);
          // Ответ без основных полей не годится для отчёта: такой запрашиваем заново.
          if (existing?.input_digest === inputVersion && hasResearchFields(researchOutput(existing.result?.data))) return existing.result;
          const result = await collect();
          // Оплаченный ответ сохраняется сразу, до разбора: пропущенные разделы уходят в ограничения карточки,
          // а --rebuild-report и повторный запуск не платят за него ещё раз.
          await writeJson(paths.modelResult, { input_digest: inputVersion, result });
          return result;
        },
        cacheBatch: async (index, collect) => {
          const path = paths.historicalBatch(inputVersion, index);
          const existing = await readJson(path, null);
          if (existing) return existing;
          const item = await collect();
          if (Array.isArray(item.data?.observations)) await writeJson(path, item);
          return item;
        },
        request: async request => {
          if (!canStart()) throw signal.aborted ? signal.reason : new Error(halt);
          return requestWithRetry(requestModel, { ...request, key: openRouterKey, signal, onUsage }, canStart);
        },
      });
      entry.research = { ...analysis, input_digest: inputVersion, format_version: analysisFormat };
      await writeJson(paths.analysis, entry.research);
      entry.analysis_status = 'complete';
      entry.analysis_error = null;
      log(place.name + ' · анализ сохранён (' + analysis.model + ')');
    } catch (error) {
      if (signal.aborted) { active--; return; }
      entry.analysis_error = errorText(error);
      entry.analysis_status = 'error';
      if ([401, 402, 403, 429].includes(error.status)) halt = entry.analysis_error;
      log(place.name + ' · ' + entry.analysis_error);
    }
    active--;
    await saveErrors(entry);
  }, () => !canTake());
  await usageSaved(usagePath);
  if (halt) issues.push(halt + ' Без анализа осталось карточек: ' + pending.filter(entry => !entry.research).length + '.');
}

// Классификация имён техников: один общий запрос на новые написания, ответы в общем кэше.
export async function namePhase(entries, options, usage, usagePath) {
  const { signal, log, issues, openRouterKey, budget, requestModel = deepSeekRequest, nameCachePath } = options;
  const analyzed = entries.filter(entry => entry.research);
  const spellings = technicianSpellings(analyzed.map(entry => entry.research));
  // Имена из отдельного шага извлечения техников тоже нужны в классификации.
  for (const entry of entries) {
    for (const person of entry.tech_scan?.people ?? []) {
      for (const spelling of [person.normalized_name, ...(person.observed_spellings ?? [])]) {
        const key = nameClassKey(spelling);
        if (key && !spellings.has(key)) spellings.set(key, String(spelling).trim());
      }
    }
  }
  // Имена владельцев и руководства (включая BBB) классифицируются целиком, с фамилией.
  for (const entry of entries) {
    for (const person of ownerCandidates(entry)) {
      const key = nameClassKey(person.name);
      if (key && !spellings.has(key)) spellings.set(key, person.name);
    }
  }
  const cached = await loadNameClasses(nameCachePath);
  const missing = [...spellings.keys()].filter(key => !cached[key]).length;
  if (missing && !signal.aborted) {
    if (!openRouterKey && options.ownerProvider !== 'codex') {
      issues.push('Классификация имён ожидает ключ модели в .env.');
    } else {
      log('Этап · классификация имён техников и владельцев, новых написаний ' + missing + ' из ' + spellings.size);
      const onUsage = item => recordUsage(usage, usagePath, item, { place_id: null, phase: 'names' });
      const allowed = () => !signal.aborted && !overBudget(usage, budget);
      try {
        const result = await classifyNames({ spellings, cachePath: nameCachePath, model: options.ownerProvider === 'codex' ? codexModel : 'deepseek',
          request: args => requestWithRetry(requestModel, { ...args, key: openRouterKey, signal, onUsage }, allowed) });
        if (result.unanswered.length) issues.push('Модель не классифицировала имён: ' + result.unanswered.length + '.');
      } catch (error) {
        if (!signal.aborted) issues.push('Классификация имён: ' + errorText(error));
      }
      await usageSaved(usagePath);
    }
  }
  options.nameClasses = await loadNameClasses(nameCachePath);
  if (analyzed.length) await rebuildCachedReports(analyzed, { ...options, log: () => {} });
}

// «Первичная оценка» компании моделью Jev по всем её именам: один запрос на компанию, заново — только если имена изменились.
export async function companyRussianPhase(entries, options, usage, usagePath, key) {
  const { signal, log, issues, budget, companyRussianPath } = options;
  const cached = await loadCompanyRussian(companyRussianPath);
  const missing = entries.filter(entry => companyRussianState(entry) && !companyRussianFor(cached, entry)).length;
  if (missing && !signal.aborted) {
    if (!key) {
      if (options.ownerRussian === true) issues.push('Первичная оценка (Jev) ожидает EXPLABS_API_KEY в .env: не оценено компаний ' + missing + '.');
    } else {
      log('Этап · первичная оценка компаний (Jev), новых ' + missing + ' из ' + entries.length);
      const result = await scoreCompanyRussian({ entries, cachePath: companyRussianPath, signal,
        request: ({ state, questions, placeId }) => {
          if (overBudget(usage, budget)) throw new Error('Достигнут заданный порог расходов.');
          const onUsage = item => recordUsage(usage, usagePath, item, { place_id: placeId, phase: 'company_russian' });
          return experientialSystemOne({ key, model: OWNER_RUSSIAN_MODEL, state, questions, signal, onUsage, phase: 'company_russian' });
        } });
      await usageSaved(usagePath);
      if (result.failed.length) issues.push('Jev не дал первичную оценку компаниям: ' + result.failed.length + ' (' +
        result.failed.map(item => item.name + ': ' + item.error).join('; ') + ').');
    }
  }
  options.companyRussianScores = await loadCompanyRussian(companyRussianPath);
}
