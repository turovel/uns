// Проверка классификатора имён на эталоне hvac/name-cases.json. Кэш не используется: каждое имя спрашивается заново.
// node --env-file-if-exists=.env hvac/name-check.mjs
import { readFile } from 'node:fs/promises';
import { deepSeekRequest } from './company-analysis.mjs';
import { classifyNames, nameClassKey } from './name-classes.mjs';

const key = process.env.EXPLABS_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim();
if (!key) throw new Error('Нужен EXPLABS_API_KEY или OPENROUTER_API_KEY в .env.');
const { cases } = JSON.parse(await readFile(new URL('./name-cases.json', import.meta.url), 'utf8'));
let cost = 0;
const spellings = new Map(cases.map(item => [nameClassKey(item.name), item.name]));
const { names, unanswered } = await classifyNames({ spellings, cachePath: null,
  request: args => deepSeekRequest({ ...args, key, onUsage: row => { cost += row.cost ?? 0; } }) });
const wrong = cases.filter(item => !item.expected.includes(names[nameClassKey(item.name)]?.class));
for (const item of wrong) {
  const got = names[nameClassKey(item.name)];
  console.log('ОШИБКА ' + item.name + ' · ждали ' + item.expected.join('/') + ', модель: ' + (got ? got.class + ' (' + got.reason + ')' : 'нет ответа'));
}
console.log('\nВерно ' + (cases.length - wrong.length) + ' из ' + cases.length + ', без ответа ' + unanswered.length + '. Расходы $' + cost.toFixed(4));
process.exitCode = wrong.length ? 1 : 0;
