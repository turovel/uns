import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveTerritory, HVAC_CATEGORIES, FIELD_SERVICE, FIELD_SERVICE_NAMES, keywordsFor, normalizeCategory } from './territory.mjs';
import { lockRun, readJson, writeAtomic, writeJson } from './json-files.mjs';
import { runResearch } from './run.mjs';
import { PLACES_SEARCH_SKU } from './maps-area-reviews.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const outputRoot = join(root, 'hvac-runs');
const repositoryPrompt = path => new URL('./prompts/' + path, import.meta.url);
const help = [
  'HVAC Research · выбор территории, отзывы Google Maps и отчёт по компаниям',
  '',
  'npm run hvac                                  меню Windows / терминала',
  'npm run hvac -- --area "Bay Area"               девять округов',
  'npm run hvac -- --area "San Francisco"          город Сан-Франциско',
  'npm run hvac -- --area "Oakland, CA"             границы города из Places',
  'npm run hvac -- --area "territory.json"          свои границы и категории',
  'npm run hvac -- --resume "hvac-runs/..."         продолжить по контрольным точкам',
  '',
  '--category "HVAC contractor"   оставить только эти категории Google (по умолчанию все, кроме магазинов)',
  '--category field-service        широкий список выездных услуг: HVAC, сантехники, электрики, ремонт техники и др. (hvac/territory.mjs)',
  '--keyword "AC repair"           поисковые фразы, повторяйте для нескольких',
  '--output "folder"               папка нового прогона',
  '--prompt "prompt.md"            заменить основной промпт, сохранив дополнение',
  '--min-technicians 5             фильтр в отчёте по числу техников',
  '--min-reviews 30                фильтр в отчёте по общему числу отзывов',
  '--hours 2                       сохранить результаты и остановиться через 2 часа',
  '--budget 5                      порог OpenRouter в USD для этого прогона',
  '--web-searches 3                число веб-поисков на карточку, 0 отключает их',
  '--company-searches 2            поиски о самой компании для колонки «Анализ» (сайт, команда, интервью), 0 отключает',
  '--no-owner-search               не искать владельца и его телефон, брать их только из кэша',
  '--owner-provider codex          анализ компаний, владельцы и телефоны через Codex CLI (GPT-6.3 Astra, low)',
  '--jev-score 4                   при --resume отобрать по Jev по всем отзывам (1–5)',
  '--top-reviews 3                 при --resume взять N карточек с наибольшим числом отзывов',
  '--quick-owner-searches 1        быстрая проверка руководства веб-поиском профиля BBB до тяжёлого поиска владельца (веб-поисков на карточку), 0 отключает',
  '--max-places 5                  обработать первые 5 найденных карточек',
  '--place "Название или ID"       обработать конкретные карточки, в том числе при --resume',
  '--review-workers 2              число вкладок Chrome, от 1 до 4',
  '--review-pause 0                пауза между карточками в секундах; если Google перестаёт отдавать отзывы, сбор сам ждёт 30, 60, 120 мин',
  '--analysis-workers 16           число параллельных запросов DeepSeek, от 1 до 64',
  '--review-minutes 30             задать время на карточку, по умолчанию зависит от числа отзывов',
  '--from-export "old-export.json" импортировать старую браузерную выгрузку',
  '--cached-only                   использовать сохранённые отзывы и не запускать Chrome',
  '--collect-only                  собрать карточки и отзывы без DeepSeek',
  '--owners-only                   поиск владельцев и телефонов без анализа отзывов в сохранённом прогоне',
  '--rebuild-report                пересобрать отчёт из кэша без запросов к DeepSeek',
  '--classify-names                классифицировать имена техников (общий кэш) и пересобрать отчёт',
  '--place-contacts                взять телефон и сайт карточек из Google Places (Place Details, ~$0.02 за карточку)',
  '--chatgpt-prompts               подготовить запросы для ручного поиска в ChatGPT (папка chatgpt/)',
  '--chatgpt-import                разобрать ответы ChatGPT из папки chatgpt/, проверить ссылки и пересобрать отчёт',
  '--owner-russian                 оценить владельцев 1–5 «русскоязычный по имени» моделью Jev (общий кэш, ~$0.00003 за имя)',
  '--headless                      скрытый Chrome с уже настроенным профилем',
];

const { values } = parseArgs({ options: {
  'owner-provider': { type: 'string' }, 'jev-score': { type: 'string' }, 'top-reviews': { type: 'string' },
  area: { type: 'string' }, resume: { type: 'string' }, output: { type: 'string' }, prompt: { type: 'string' },
  category: { type: 'string', multiple: true }, keyword: { type: 'string', multiple: true }, place: { type: 'string', multiple: true },
  'from-export': { type: 'string' }, 'headless': { type: 'boolean' }, 'cached-only': { type: 'boolean' },
  'collect-only': { type: 'boolean' }, 'no-owner-search': { type: 'boolean' }, 'owners-only': { type: 'boolean' }, 'rebuild-report': { type: 'boolean' }, 'classify-names': { type: 'boolean' },
  'place-contacts': { type: 'boolean' }, 'chatgpt-prompts': { type: 'boolean' }, 'chatgpt-import': { type: 'boolean' }, 'owner-russian': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  ...Object.fromEntries(['hours', 'budget', 'min-technicians', 'min-reviews', 'max-places', 'web-searches', 'company-searches', 'quick-owner-searches', 'review-workers', 'review-pause',
    'analysis-workers', 'review-minutes', 'refine-depth', 'places-workers'].map(key => [key, { type: 'string' }])),
} });

function number(key, { defaultValue = null, min = 0, max = 10_000, integer = true } = {}) {
  if (values[key] === undefined) return defaultValue;
  const parsed = Number(values[key]);
  if (!values[key].trim() || (integer ? !Number.isInteger(parsed) : !Number.isFinite(parsed)) || parsed < min || parsed > max) {
    throw new Error('В --' + key + ' укажите ' + (integer ? 'целое число ' : 'число ') + 'от ' + min + ' до ' + max + '.');
  }
  return parsed;
}

const items = list => [...new Set(list.map(item => item.trim()).filter(Boolean))];
const promptText = path => readFile(path, 'utf8').then(text => text.replace(/^\uFEFF/, ''));

async function interactive(options, consoleInput, signal) {
  if (options.area || options.resume || options['from-export']) return;
  if (!consoleInput) throw new Error('Укажите --area "Bay Area" или --resume "папка прогона".');
  const ask = input => consoleInput.question(input, { signal }).then(answer => answer.trim());
  process.stdout.write('\n1  San Francisco\n2  Bay Area (9 counties)\n3  Другой город США или путь к JSON\n4  Продолжить прогон\n\n');
  const selection = await ask('Территория [1]: ');
  if (selection === '4') {
    const folders = (await readdir(outputRoot, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse();
    console.log(folders.slice(0, 10).join('\n') || 'Сохранённых прогонов нет.');
    const answer = await ask('Папка прогона' + (folders[0] ? ' [' + folders[0] + ']' : '') + ': ');
    if (!answer && !folders[0]) throw new Error('Укажите путь к существующему прогону.');
    options.resume = answer && !folders.includes(answer) ? answer : join(outputRoot, answer || folders[0]);
    return;
  }
  if (!['', '1', '2', '3'].includes(selection)) throw new Error('Выберите пункт от 1 до 4.');
  options.area = selection === '3' ? await ask('Город и штат или JSON: ') : selection === '2' ? 'Bay Area' : 'San Francisco';
  if (!options.area) throw new Error('Нужны название города и штат или путь к файлу территории.');
  if (options.category === undefined) {
    const answer = await ask('Оставить только категории, через запятую, или field-service — широкий список выездных услуг [все, кроме магазинов]: ');
    if (answer) options.category = answer.split(',');
  }
}

async function initRun(folder, { googleKey, signal, imported }) {
  const paths = { manifest: join(folder, 'run.json'), base: join(folder, 'prompt.base.md'), pipeline: join(folder, 'prompt.pipeline.md'),
    boundary: join(folder, 'boundary.geojson') };
  if (values.resume) {
    const manifest = await readJson(paths.manifest);
    if (manifest.schema_version !== '1.0' || !manifest.area || !manifest.settings) throw new Error('Эта папка не содержит совместимого прогона.');
    return { manifest, basePrompt: await promptText(paths.base), pipelinePrompt: await promptText(paths.pipeline),
      boundary: await readJson(paths.boundary, null) };
  }
  const existing = (await readdir(folder)).filter(name => name !== 'run.lock');
  if (existing.length) throw new Error('Папка вывода уже содержит файлы. Укажите новую папку или запустите --resume.');
  const preset = imported ? { area: (await readJson(imported)).area } : await resolveTerritory(values.area, { googleKey, signal });
  if (!preset.area?.name) throw new Error('В территории или импорте не указано название area.name.');
  const area = preset.area;
  // Категории — только явный белый список пользователя; по умолчанию берутся все, кроме магазинов.
  // «field-service» раскрывается в широкий список выездных услуг из territory.mjs вместе с его поисковыми фразами.
  const isPreset = category => FIELD_SERVICE_NAMES.has(category.trim().toLowerCase());
  const source = values.category ?? area.categories ?? [];
  const fieldService = source.some(isPreset);
  const chosen = source.filter(category => !isPreset(category)).map(normalizeCategory);
  area.categories = items([...(fieldService ? FIELD_SERVICE.categories : []), ...chosen]);
  area.keywords = items(values.keyword ?? (values.category || fieldService
    ? [...(fieldService ? FIELD_SERVICE.keywords : []), ...keywordsFor(chosen)]
    : area.keywords ?? keywordsFor(HVAC_CATEGORIES)));
  if (!area.keywords.length) throw new Error('Укажите хотя бы одну поисковую фразу.');
  const basePrompt = await promptText(values.prompt || repositoryPrompt('company-research.base.md'));
  const pipelinePrompt = await promptText(repositoryPrompt('company-research.pipeline.md'));
  const settings = { places: items(values.place ?? []), webSearches: number('web-searches', { defaultValue: 3, max: 6 }),
    companySearches: number('company-searches', { defaultValue: 2, max: 4 }),
    refineDepth: number('refine-depth', { defaultValue: 1, max: 3 }), placeWorkers: number('places-workers', { defaultValue: 4, min: 1, max: 8 }),
    minReviews: number('min-reviews'), minTechnicians: number('min-technicians', { min: 1 }),
    maxPlaces: number('max-places', { min: 1 }),
    // Поиск только по Place ID (бесплатно) + Place Details Essentials; название и категорию читает Chrome.
    placesSku: PLACES_SEARCH_SKU,
  };
  const manifest = { schema_version: '1.0', area, settings, imported: imported ?? null, created_at: new Date().toISOString() };
  await Promise.all([writeAtomic(paths.base, basePrompt), writeAtomic(paths.pipeline, pipelinePrompt),
    preset.boundary && writeJson(paths.boundary, preset.boundary)].filter(Boolean));
  await writeJson(paths.manifest, manifest);
  return { manifest, basePrompt, pipelinePrompt, boundary: preset.boundary };
}

async function main() {
  if (values.help) {
    console.log(help.join('\n'));
    return;
  }
  const resumableOverrides = ['area', 'output', 'prompt', 'category', 'keyword', 'from-export',
    'web-searches', 'company-searches', 'min-reviews', 'min-technicians', 'max-places', 'refine-depth', 'places-workers'];
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort(new Error('Прогон остановлен по Ctrl+C. Сохранённые этапы доступны для продолжения.'));
  process.once('SIGINT', cancel);
  const input = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  input?.on('SIGINT', cancel);
  let release;
  let timer;
  try {
    await interactive(values, input, signal);
    const codex = values['owner-provider'] === 'codex';
    if (values['owner-provider'] !== undefined && !codex && values['owner-provider'] !== 'deepseek') {
      throw new Error('В --owner-provider укажите codex или deepseek.');
    }
    if (codex && ['collect-only', 'place-contacts', 'rebuild-report', 'chatgpt-prompts', 'chatgpt-import', 'owner-russian']
      .some(key => values[key])) throw new Error('В этом режиме провайдер анализа не используется.');
    if (values['owners-only'] && (values['no-owner-search'] || values['classify-names'])) {
      throw new Error('Для --owners-only не задавайте --no-owner-search и --classify-names.');
    }
    if ((values['jev-score'] !== undefined || values['top-reviews'] !== undefined) && !(codex && values.resume)) {
      throw new Error('Для отбора укажите --resume и --owner-provider codex.');
    }
    if ((values['owners-only'] || values['rebuild-report'] || values['classify-names'] || values['place-contacts'] ||
      values['chatgpt-prompts'] || values['chatgpt-import'] || values['owner-russian']) && !values.resume) {
      throw new Error('Для обновления сохранённого прогона укажите --resume.');
    }
    if (values.resume && resumableOverrides.some(key => values[key] !== undefined)) {
      throw new Error('При продолжении используются сохранённые границы, категории, фильтры и промпт.');
    }
    if (values.area && values['from-export']) throw new Error('Импорт уже содержит настройки территории.');
    const googleKey = (process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_BROWSER_KEY)?.trim();
    // Ключ шлюза Experiential (EXPLABS_API_KEY) главнее OpenRouter: модель та же, DeepSeek V4.1 Flash 1017.
    const openRouterKey = process.env.EXPLABS_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim();
    if (codex) console.log('Codex CLI через ChatGPT · GPT-6.3 Astra, low');
    if (process.env.EXPLABS_API_KEY?.trim() && !codex && !values['rebuild-report']) console.log('Модель · DeepSeek через шлюз Experiential');
    const imported = values['from-export'] ? resolve(values['from-export']) : null;
    const hours = number('hours', { min: 0.001, max: 168, integer: false });
    const reviewMinutes = number('review-minutes', { min: 1, max: 120 });
    const reviewWorkers = number('review-workers', { defaultValue: 2, min: 1, max: 4 });
    const reviewPause = number('review-pause', { defaultValue: 0, min: 0, max: 600 });
    const analysisWorkers = number('analysis-workers', { defaultValue: codex ? 1 : 16, min: 1, max: 64 });
    const budget = number('budget', { min: 0, integer: false });
    const now = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const label = (values.area ?? 'import').replace(/[^a-z0-9]+/gi, '-').slice(0, 45).toLowerCase();
    const folder = resolve(values.resume ?? values.output ?? join(outputRoot, now + '-' + label + '-' + randomUUID().slice(0, 5)));
    if (hours) timer = setTimeout(() => controller.abort(new Error('Достигнут заданный лимит времени. Прогон можно продолжить.')),
      hours * 3_600_000).unref();
    if (values.resume) await readJson(join(folder, 'run.json'));
    release = await lockRun(folder);
    const init = await initRun(folder, { googleKey, signal, imported });
    const ensureLogin = input ? async browser => {
      const page = await browser.newPage();
      await page.goto('https://www.google.com/maps?hl=en', { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      const answer = await input.question('Chrome запросил вход. Войдите в открывшемся профиле и нажмите Enter. Введите s, чтобы продолжить с собранными данными: ',
        { signal }).catch(() => 's');
      await page.close().catch(() => {});
      return answer.trim().toLowerCase() !== 's';
    } : undefined;
    console.log('Папка результатов · ' + folder);
    const report = await runResearch({
      ...init, folder, signal, googleKey, openRouterKey, ensureLogin, budget, reviewMinutes, reviewWorkers, reviewPause, analysisWorkers,
      resumePlaces: values.resume ? items(values.place ?? []) : [],
      headless: Boolean(values.headless), cachedOnly: Boolean(values['cached-only']), collectOnly: Boolean(values['collect-only']),
      ownersOnly: Boolean(values['owners-only']), noOwnerSearch: Boolean(values['no-owner-search']),
      ownerProvider: values['owner-provider'], jevScore: number('jev-score', { min: 1, max: 5 }),
      topReviews: number('top-reviews', { min: 1, max: Number.MAX_SAFE_INTEGER }),
      quickOwnerSearches: number('quick-owner-searches', { defaultValue: 1, max: 3 }), rebuildReport: Boolean(values['rebuild-report']),
      classifyNames: Boolean(values['classify-names']), placeContacts: Boolean(values['place-contacts']),
      chatgptPrompts: Boolean(values['chatgpt-prompts']), chatgptImport: Boolean(values['chatgpt-import']),
      ownerRussian: Boolean(values['owner-russian']), experientialKey: process.env.EXPLABS_API_KEY?.trim() || null,
    });
    console.log('Готово · карточек ' + report.run.counts.found + ', полных выгрузок ' + report.run.counts.reviews_complete +
      ', анализов ' + report.run.counts.analyzed + '.');
    console.log('Отчёт · ' + join(folder, 'report.md'));
    for (const issue of report.run.limitations.slice(1)) console.log(issue);
    if (codex && values['owners-only']) {
      const stats = report.run.codex_run;
      if (stats) console.log('Codex · поиск владельцев и телефонов завершён у ' + (stats.completed ?? 0) + ' из ' + (stats.selected ?? 0) + ', запросов ' + stats.requests + '.');
      process.exitCode = stats?.selected && stats.completed === stats.selected && !signal.aborted ? 0 : 2;
    } else {
      if (!codex && report.run.stage !== 'complete') console.log('Продолжение · npm run hvac -- --resume "' + folder + '"');
      process.exitCode = report.run.stage === 'complete' || values['collect-only'] ? 0 : 2;
    }
  } finally {
    clearTimeout(timer);
    input?.close();
    await release?.();
    process.removeListener('SIGINT', cancel);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
