// Шлюз Experiential (api.experientiallabs.ai): тот же DeepSeek V4.1 Flash 1017, но по API в стиле OpenAI.
// Сам шлюз выполняет только один веб-поиск за запрос, поэтому цикл «модель просит поиск или страницу → программа выполняет»
// крутится здесь: поиск идёт через шлюз (каждый запрос — отдельный платный поиск), страницы программа открывает сама.
import { fetchPublicPage, hostName, pageLines, peopleSearchHost } from './owner-source-verification.mjs';

export const EXPERIENTIAL_BASE = process.env.EXPLABS_BASE_URL || 'https://api.experientiallabs.ai/v1';
// Явный предел вызовов инструментов на один поиск владельца; при достижении модель обязана выдать итог, а в журнал пишется tool_limit.
export const OWNER_TOOL_CALL_LIMIT = Number(process.env.OWNER_TOOL_CALL_LIMIT) || 80;
// Для поиска телефона после стартовых поисков программы модели нужно меньше шагов.
export const PHONE_TOOL_CALL_LIMIT = Number(process.env.PHONE_TOOL_CALL_LIMIT) || 40;
const pageChars = 14_000;
const reasoningEffort = process.env.DEEPSEEK_REASONING_EFFORT || 'low';

export const isExperientialKey = key => /^xpl_/.test(String(key ?? '').trim());
export const gatewayModel = model => process.env.EXPLABS_MODEL || String(model).replace(/^deepseek\//, '');

const tools = [
  { type: 'function', function: { name: 'web_search', description: 'Веб-поиск. Возвращает страницы с заголовком и дословными фрагментами текста.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Поисковый запрос' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'web_fetch', description: 'Открыть страницу по URL и получить её текст. ' +
    'Если страница длинная, возвращаются начало и строки со словами из find и с телефонными номерами.',
    parameters: { type: 'object', properties: { url: { type: 'string' },
      find: { type: 'array', items: { type: 'string' }, description: 'Слова, строки с которыми нужны в первую очередь (имена, названия, номера)' } },
    required: ['url'] } } },
];

const searchInstructions = 'Ты — инструмент веб-поиска для другой программы. На вопрос не отвечай и ничего не ищи дополнительно. ' +
  'Верни только JSON {"results":[{"url":"...","title":"...","excerpt":"..."}]} по каждой найденной странице. ' +
  'excerpt — дословные куски текста страницы до 900 символов: всё, что связано с запросом, и обязательно все имена людей, должности, ' +
  'названия компаний, телефонные номера, email и подписи вместе с окружающим текстом. Номера и имена копируй точно, как на странице.';

async function post(key, path, body, signal, timeoutMs = 240_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const result = await fetch(EXPERIENTIAL_BASE + path, {
    method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let response;
  try {
    response = await result.json();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw Object.assign(new Error(timeout.aborted ? 'Experiential не закончил ответ в отведённое время.' :
      'Experiential вернул неполный или нечитаемый ответ.', { cause: error }), { status: result.ok ? 502 : result.status });
  }
  if (!result.ok || response?.error) {
    const status = Number(response?.error?.code) || result.status;
    const message = String(response?.error?.message ?? result.statusText).replaceAll(key, '[API key]').slice(0, 250);
    throw Object.assign(new Error('Experiential: ' + status + ' ' + message),
      { status: status >= 400 ? status : result.status, retryAfter: Number(result.headers.get('retry-after')) || null });
  }
  return response;
}

const usageRow = (response, phase, extra = {}) => ({ request_id: response.id ?? null, provider: 'experiential/' + (response.provider ?? ''),
  phase, finish_reason: response.status ?? response.choices?.[0]?.finish_reason ?? null, ...response.usage, ...extra });

function firstJson(text) {
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try { return JSON.parse(text.slice(first, last + 1)); } catch { return null; }
}

// Один поиск через шлюз: запрос уходит как вход, модель шлюза пересказывает выдачу дословными фрагментами.
async function search(key, model, query, { signal, onUsage, phase }) {
  const response = await post(key, '/responses', {
    model, input: [{ role: 'system', content: searchInstructions }, { role: 'user', content: query }],
    tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'], reasoning: { effort: 'low' },
  }, signal);
  await onUsage(usageRow(response, phase, { search_query: query }));
  const output = response.output ?? [];
  const sources = output.filter(item => item.type === 'web_search_call').flatMap(item => item.action?.sources ?? [])
    .map(item => item.url).filter(Boolean);
  const message = output.findLast(item => item.type === 'message');
  const text = (message?.content ?? []).map(part => part.text ?? '').join('').trim();
  const titles = new Map((message?.content ?? []).flatMap(part => part.annotations ?? [])
    .filter(item => item.url).map(item => [item.url, item.title]));
  let results = firstJson(text)?.results;
  if (!Array.isArray(results)) results = [...new Set([...sources, ...titles.keys()])].map(url => ({ url, title: titles.get(url) ?? '', excerpt: '' }));
  results = results.filter(item => item?.url).map(item => ({ url: String(item.url), title: String(item.title ?? titles.get(item.url) ?? ''),
    excerpt: String(item.excerpt ?? '').slice(0, 1500) }));
  return { results, sources: [...new Set([...sources, ...results.map(item => item.url)])], raw: results.length ? '' : text.slice(0, 4000) };
}

const phoneLike = /(?:\+?\d[\s().-]*){10,}/;

// Длинная страница: начало плюс строки со словами из find и с номерами (с соседними строками), чтобы ответ владельца в глубине страницы не потерялся.
export function pageExcerpt(lines, find = [], limit = pageChars) {
  const whole = lines.join('\n');
  if (whole.length <= limit) return whole;
  const words = find.map(word => String(word).toLowerCase().trim()).filter(word => word.length >= 3);
  const keep = new Set();
  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    if (phoneLike.test(line) || words.some(word => lower.includes(word))) for (let i = index - 2; i <= index + 2; i++) keep.add(i);
  });
  const head = whole.slice(0, Math.floor(limit / 4));
  const picked = [...keep].filter(i => i >= 0 && i < lines.length).sort((a, b) => a - b).map(i => lines[i]).join('\n');
  return (head + '\n…\n' + picked).slice(0, limit);
}

async function openPage(url, find, signal) {
  const html = await fetchPublicPage(url, signal);
  if (!html) return null;
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
  return { title, text: pageExcerpt(pageLines(html), find) };
}

// Цикл с инструментами: модель решает, что искать и какие страницы открыть; программа выполняет и возвращает результаты.
export async function experientialAgent({ key, model, prompt, data, maxSearches = Infinity, maxFetches = Infinity,
  maxToolCalls = OWNER_TOOL_CALL_LIMIT, signal, onUsage = () => {}, phase }) {
  const messages = [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(data) }];
  const evidence = [];
  const log = [];
  let searches = 0;
  let fetches = 0;
  let calls = 0;
  let limited = false;
  for (;;) {
    const offerTools = !limited;
    const response = await post(key, '/chat/completions', {
      model, messages, temperature: 0, reasoning: { effort: reasoningEffort },
      ...(offerTools ? { tools } : { response_format: { type: 'json_object' } }),
    }, signal);
    await onUsage(usageRow(response, phase));
    const choice = response.choices?.[0];
    const message = choice?.message;
    if (!message) throw Object.assign(new Error('Experiential вернул пустой ответ.'), { status: 502 });
    messages.push(message);
    const toolCalls = offerTools ? message.tool_calls ?? [] : [];
    if (!toolCalls.length) {
      const parsed = typeof message.content === 'string' ? firstJson(message.content) : null;
      if (parsed) return { data: parsed, evidence, log };
      const reason = 'DeepSeek не завершил выдачу JSON (' + (choice.finish_reason ?? 'нет текста') + ').';
      if (!evidence.length && !log.length) throw new Error(reason);
      return { data: null, evidence, log: log.concat({ search_scope: 'web_search', result_status: 'partial', note: reason }) };
    }
    const results = await Promise.all(toolCalls.map(async call => {
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { /* пустые аргументы ниже дадут понятный ответ модели */ }
      // Предел жёсткий: параллельные вызовы одного хода сверх него не выполняются, поэтому цена карточки ограничена сверху.
      if (calls >= maxToolCalls) return 'Предел инструментов исчерпан (' + maxToolCalls + '). Дай итог.';
      calls += 1;
      if (call.function?.name === 'web_search') {
        const query = String(args.query ?? '').trim();
        if (!query) return 'Пустой запрос.';
        if (searches >= maxSearches) return 'Лимит поисков для этого запроса исчерпан (' + maxSearches + '). Дай итог.';
        searches += 1;
        try {
          const found = await search(key, model, query, { signal, onUsage, phase });
          log.push({ query_or_source: query, search_scope: 'web_search', result_status: found.sources.length ? 'results_returned' : 'no_sources_returned',
            note: found.sources });
          for (const item of found.results) {
            evidence.push({ url: item.url, title: item.title, content: peopleSearchHost.test(hostName(item.url)) ? '' : item.excerpt, full_page: false });
          }
          return JSON.stringify(found.results.length ? found.results : { note: 'Нет результатов', text: found.raw }).slice(0, 12_000);
        } catch (error) {
          if (signal?.aborted || [401, 402, 403].includes(error.status)) throw error;
          log.push({ query_or_source: query, search_scope: 'web_search', result_status: 'error', note: error.message });
          return 'Поиск не удался: ' + error.message;
        }
      }
      if (call.function?.name === 'web_fetch') {
        const url = String(args.url ?? '').trim();
        if (fetches >= maxFetches) return 'Лимит открытия страниц для этого запроса исчерпан (' + maxFetches + ').';
        fetches += 1;
        const page = await openPage(url, Array.isArray(args.find) ? args.find : [], signal);
        log.push({ query_or_source: url, search_scope: 'web_fetch', result_status: page ? 'retrieved' : 'not_retrieved', note: [url] });
        if (!page) return 'Страница не открылась: ошибка, не HTML или защита от ботов. Обходить защиту нельзя — ищи этот текст в другом источнике.';
        // Со страниц поиска людей храним только адрес, но не их содержимое.
        evidence.push({ url, title: page.title, content: peopleSearchHost.test(hostName(url)) ? '' : page.text, full_page: true });
        return 'URL: ' + url + '\nTITLE: ' + page.title + '\n\n' + page.text;
      }
      return 'Неизвестный инструмент.';
    }));
    toolCalls.forEach((call, index) => messages.push({ role: 'tool', tool_call_id: call.id, content: results[index] }));
    if (calls >= maxToolCalls) {
      limited = true;
      log.push({ query_or_source: '', search_scope: 'web_search', result_status: 'tool_limit',
        note: 'Достигнут предел ' + maxToolCalls + ' вызовов инструментов (OWNER_TOOL_CALL_LIMIT); модель выдала итог по собранному.' });
      messages.push({ role: 'user', content: 'Предел инструментов исчерпан. Выдай итоговый JSON строго по заданной схеме по уже собранным данным.' });
    }
  }
}

// Стартовые поиски, которые программа делает сама (параллельно), до того как модель начнёт свой цикл.
export async function seedSearches(key, model, queries, { signal, onUsage, phase, concurrency = 6 }) {
  const byUrl = new Map();
  const log = [];
  let next = 0;
  const worker = async () => {
    while (next < queries.length && !signal?.aborted) {
      const query = queries[next++];
      try {
        const found = await search(key, model, query, { signal, onUsage, phase });
        log.push({ query_or_source: query, search_scope: 'web_search', result_status: found.sources.length ? 'results_returned' : 'no_sources_returned',
          note: found.sources, seeded: true });
        for (const item of found.results) {
          const row = byUrl.get(item.url) ?? { url: item.url, title: item.title, excerpt: '', queries: [] };
          if (item.excerpt.length > row.excerpt.length) row.excerpt = item.excerpt.slice(0, 700);
          row.queries.push(query);
          byUrl.set(item.url, row);
        }
      } catch (error) {
        if (signal?.aborted || [401, 402, 403].includes(error.status)) throw error;
        log.push({ query_or_source: query, search_scope: 'web_search', result_status: 'error', note: error.message, seeded: true });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queries.length) }, worker));
  const results = [...byUrl.values()];
  const evidence = results.map(item => ({ url: item.url, title: item.title,
    content: peopleSearchHost.test(hostName(item.url)) ? '' : item.excerpt, full_page: false }));
  return { results, evidence, log };
}

// Обычный запрос без веба (анализ отзывов).
// Некоторые маршруты шлюза зацикливаются в рассуждениях и тратят весь max_tokens без ответа (finish_reason length,
// пустой content). Такой ответ повторяется явно, до CHAT_EMPTY_RETRIES раз; модель бесплатная, каждая попытка пишется в расходы.
export const CHAT_EMPTY_RETRIES = 2;

// Модели «решений» (Jev от TypeSafe) не умеют чат: вопрос с готовыми уровнями отправляется на /systemone,
// ответ приходит в answers[id] с вероятностями уровней и уверенностью.
export async function experientialSystemOne({ key, model, state, questions, signal, onUsage = () => {}, phase }) {
  const response = await post(key, '/systemone', { model, state, questions }, signal, 120_000);
  await onUsage(usageRow(response, phase, { model: response.model ?? model }));
  return response;
}

export async function experientialChat({ key, model, prompt, data, maxOutput, signal, onUsage = () => {}, phase }) {
  let response;
  for (let attempt = 0; attempt <= CHAT_EMPTY_RETRIES; attempt++) {
    response = await post(key, '/chat/completions', {
      model, max_tokens: maxOutput, temperature: 0, response_format: { type: 'json_object' }, reasoning: { effort: reasoningEffort },
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(data) }],
    }, signal, 600_000);
    await onUsage(usageRow(response, phase, attempt ? { retry: attempt } : {}));
    const choice = response.choices?.[0];
    if (!(choice?.finish_reason === 'length' && !choice.message?.content)) break;
  }
  return response;
}
