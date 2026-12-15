import { deepSeekRequest, openRouterAvailable, searchCompanyOwners, searchOwnerPhones } from './company-analysis.mjs';
import { quickOwnerCheck } from './quick-owner.mjs';
import { verifyOwnerSources } from './owner-source-verification.mjs';
import { writeJson } from './json-files.mjs';
import { isExperientialKey } from './llm-gateway.mjs';
import { companyRussianPhase } from './run-analysis.mjs';
import { CARD_RESERVE, cardReserve, errorText, overBudget, pool, recordUsage, requestWithRetry, spentOf, usageSaved } from './run-common.mjs';

// Быстрая проверка владельца: один веб-поиск профиля BBB на карточку, ответ кэшируется в owner-quick.json.
export async function quickOwnerPhase(entries, options, usage, usagePath) {
  const { signal, log, issues, analysisWorkers, openRouterKey, budget, requestModel = deepSeekRequest, quickOwnerSearches = 1 } = options;
  const pending = entries.filter(entry => !entry.quick_owner);
  if (!quickOwnerSearches || !pending.length || signal.aborted) return;
  if (!openRouterKey && options.ownerProvider !== 'codex') {
    issues.push('Быстрая проверка владельца ожидает ключ модели в .env.');
    return;
  }
  log('Этап · быстрая проверка владельца (веб-поиск профиля BBB), карточек ' + pending.length);
  let failed = 0;
  let halt;
  const allowed = () => {
    if (signal.aborted || halt) return false;
    if (overBudget(usage, budget)) halt = 'Достигнут заданный порог расходов OpenRouter.';
    return !halt;
  };
  await pool(pending, analysisWorkers, async entry => {
    const record = item => recordUsage(usage, usagePath, item, { place_id: entry.place.place_id, phase: 'owner_quick' });
    try {
      const request = args => requestWithRetry(requestModel, { ...args, key: openRouterKey, signal, onUsage: record }, allowed);
      const result = await quickOwnerCheck({ place: entry.place, request, searches: quickOwnerSearches });
      await writeJson(entry.paths.quickOwner, result);
      entry.quick_owner = result;
    } catch (error) {
      if (signal.aborted) return;
      failed++;
      log(entry.place.name + ' · быстрая проверка владельца · ' + errorText(error));
    }
  }, () => !allowed());
  await usageSaved(usagePath);
  if (halt) issues.push(halt + ' Без быстрой проверки осталось карточек: ' + pending.filter(entry => !entry.quick_owner).length + '.');
  if (failed) issues.push('Быстрая проверка владельца (веб-поиск профиля BBB) завершилась ошибкой у ' + failed + ' карточек.');
}

export async function ownerPhase(entries, options, usage, usagePath) {
  const { signal, log, issues, analysisWorkers, openRouterKey, budget, requestModel = deepSeekRequest,
    checkCredits = openRouterAvailable, verifyOwners = verifyOwnerSources } = options;
  const cached = entries.filter(entry => entry.owners && !entry.owners.public_verification_done);
  const saveVerified = async (entry, source) => {
    const result = await verifyOwners(source, entry.place, { signal, knownPeople: entry.research?.people ?? [] });
    await writeJson(entry.paths.owners, result);
    entry.owners = result;
  };
  await pool(cached, analysisWorkers, entry => saveVerified(entry, entry.owners), () => signal.aborted);
  // --owners-only: карточки без поиска владельцев проходят его целиком, а с уже найденным владельцем — только поиск телефона.
  const pending = entries.filter(entry => (!entry.owners && (options.ownersOnly || !entry.research)) ||
    ((options.ownersOnly || (options.ownerProvider === 'codex' && entry.owners?.codex_company)) &&
      entry.owners && (!entry.owners.phone_search || entry.owners.phone_search.status === 'error')));
  if (!pending.length || signal.aborted) return;
  if (!openRouterKey && options.ownerProvider !== 'codex') {
    issues.push('Поиск владельцев ожидает OPENROUTER_API_KEY в .env.');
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
  const used = () => spentOf(usage) - spentAtCheck;
  let halt;
  let failed = 0;
  const allowed = () => {
    if (signal.aborted || halt) return false;
    if (overBudget(usage, budget)) halt = 'Достигнут заданный порог расходов OpenRouter.';
    if (funds != null && used() >= funds) halt = 'Доступный остаток OpenRouter исчерпан.';
    return !halt;
  };
  let active = 0;
  const canTake = () => {
    const reserve = active * cardReserve(usage, CARD_RESERVE.owner);
    return allowed() && (budget == null || budget - spentOf(usage) - reserve > 0) && (funds == null || funds - used() - reserve > 0);
  };
  await pool(pending, analysisWorkers, async entry => {
    active++;
    const record = item => recordUsage(usage, usagePath, item, { place_id: entry.place.place_id, phase: item.phase ?? 'ownership' });
    try {
      const request = args => requestWithRetry(requestModel, { ...args, key: openRouterKey, signal, onUsage: record }, allowed);
      const owners = entry.owners ? await searchOwnerPhones({ place: entry.place, owners: entry.owners, request }) :
        await searchCompanyOwners({ place: entry.place, research: entry.research, request });
      if (!owners.evidence?.length && !owners.data?.people?.length && !owners.log?.length) throw new Error('Веб-поиск не вернул сведений о владельце.');
      await writeJson(entry.paths.owners, owners);
      entry.owners = owners;
      if (!signal.aborted) await saveVerified(entry, owners);
      log(entry.place.name + ' · проверка владельцев сохранена');
    } catch (error) {
      if (signal.aborted) return;
      failed++;
      const message = errorText(error);
      if ([401, 402, 403, 429].includes(error.status)) halt = message;
      log(entry.place.name + ' · поиск владельцев · ' + message);
    } finally {
      active--;
    }
  }, () => !canTake());
  await usageSaved(usagePath);
  if (halt) issues.push(halt + ' Без поиска владельцев осталось карточек: ' +
    pending.filter(entry => !entry.owners || (options.ownersOnly && !entry.owners.phone_search)).length + '.');
  if (failed) issues.push('Поиск владельцев завершился ошибкой у ' + failed + ' карточек.');
}

// Оценки Jev: только «Первичная оценка» компании (отдельная оценка владельца по имени убрана по просьбе пользователя).
export async function ownerRussianPhase(entries, options, usage, usagePath) {
  const key = options.experientialKey ?? (isExperientialKey(options.openRouterKey) ? options.openRouterKey : null);
  await companyRussianPhase(entries, options, usage, usagePath, key);
}
