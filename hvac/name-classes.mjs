import { readFile, writeFile, rename } from 'node:fs/promises';

// Классификация имён техников моделью вместо словаря. Каждое написание спрашивается один раз,
// ответ ложится в общий кэш (по умолчанию hvac-runs/name-classes.json) и переиспользуется всеми прогонами.
export const NAME_CLASSES_VERSION = 'names-v3';
export const NAME_BATCH_SIZE = 150;
export const NAME_CLASSES = ['russian', 'ambiguous', 'other'];

export const nameClassKey = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('en')
  .replace(/[^\p{L}\p{M}]+/gu, ' ').trim();

export const namePrompt = `Тебе дан список имён техников из отзывов Google и владельцев или руководителей сервисных компаний в США (HVAC, ремонт техники и т. п.).
Имена записаны так, как их написали клиенты или справочники: часто с ошибками, сокращениями, в разной транслитерации, иногда с фамилией.

Для каждого написания определи, указывает ли форма имени и фамилии на выходца из русскоязычной среды, то есть из бывшего СССР:
русские, украинские, белорусские, молдавские, казахские, узбекские, киргизские, таджикские, туркменские, азербайджанские,
армянские, грузинские и другие имена и фамилии, привычные в бывшем СССР, включая уменьшительные формы, советскую транслитерацию и кириллицу.

Классы:
- "russian": такая форма почти не встречается вне бывшего СССР. Примеры имён: Dmitriy, Sergey, Aleksandr, Oleksandr, Stas, Sasha, Kolya, Vova, Maks, Yuriy, Andrei, Artem, Vitaliy, Сергей,
  Temirlan, Nurlan, Yerlan, Dauren, Bakhtiyor, Dilshod, Sherzod, Farrukh, Rustam, Ulugbek, Aibek, Gocha, Givi. Примеры фамилий: Borisov, Ivanov, Shevchenko, Kovalenko, Tkachuk,
  Lutvaliyev, Karimov, Abdullaev, Nurmagambetov, Beridze, Kapanadze, Gelashvili, Mammadov, Aliyev.
- "ambiguous": форма обычна и для бывшего СССР, и для других мест, и заметно чаще выходцы из СССР пишут себя именно так. Примеры: Alex, Max, Nick, Serge, Ivan, Roman, Anton, Timur, Arman,
  армянские фамилии на -yan/-ian (большая армянская диаспора в США не из СССР), еврейские фамилии, распространённые и в СССР, и вне его, балканские фамилии на -ovic/-vich.
- "other": форма не связана с бывшим СССР. Примеры: John, Carlos, Kevin, Jose, Tyler, Mohammed, John Smith.

Правила:
- Оценивай только форму имени, без догадок о человеке. Это не определение национальности и не подтверждение языка.
- Если дана фамилия, учитывай её вместе с именем: постсоветская фамилия (-ov, -ev, -enko, -uk, -chuk, -shvili, -dze, -bekov, -iyev и т. п.)
  делает класс "russian" даже при американском имени (Ron Borisov → "russian"), а нейтральное имя с нейтральной фамилией — "other".
- Сомневаешься между "russian" и "ambiguous" — выбирай "ambiguous".
- Обычные англоязычные имена (Mike, Dan, Sam, Chris, Steve, Tony) — "other", хотя русскоязычные иногда берут такие американские формы.
- Верни ответ строго по каждому входному написанию, не пропуская и не добавляя.

Ответ: JSON {"names":[{"name":"<написание как во входе>","class":"russian|ambiguous|other","reason":"кратко по-русски"}]}.`;

export async function loadNameClasses(path) {
  if (!path) return {};
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    // Ответы прошлой версии промпта не используются: такие имена спрашиваются заново.
    return Object.fromEntries(Object.entries(data?.names && typeof data.names === 'object' ? data.names : {})
      .filter(([, item]) => item?.version === NAME_CLASSES_VERSION));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function saveNameClasses(path, names) {
  const temp = path + '.tmp';
  await writeFile(temp, JSON.stringify({ version: NAME_CLASSES_VERSION, names }, null, 2) + '\n');
  await rename(temp, path);
}

// Все написания, которые встретились у техников в анализах (основное имя и варианты).
export function technicianSpellings(researchList) {
  const spellings = new Map();
  for (const research of researchList) {
    for (const record of research?.technician_name_records ?? []) {
      for (const spelling of [record.normalized_name, ...(record.observed_spellings ?? [])]) {
        const key = nameClassKey(spelling);
        if (key && !spellings.has(key)) spellings.set(key, String(spelling).trim());
      }
    }
  }
  return spellings;
}

// Спрашивает модель только о написаниях, которых нет в кэше. Лимит один: пачки по NAME_BATCH_SIZE имён.
export async function classifyNames({ spellings, cachePath, request, model = '', checkedAt = new Date().toISOString() }) {
  const names = await loadNameClasses(cachePath);
  const missing = [...spellings].filter(([key]) => !names[key]);
  let asked = 0;
  for (let start = 0; start < missing.length; start += NAME_BATCH_SIZE) {
    const batch = missing.slice(start, start + NAME_BATCH_SIZE);
    const result = await request({ prompt: namePrompt, phase: 'names', maxOutput: 16_000,
      data: { names: batch.map(([, spelling]) => spelling) } });
    asked += batch.length;
    const byKey = new Map((Array.isArray(result?.data?.names) ? result.data.names : [])
      .filter(item => item && NAME_CLASSES.includes(item.class))
      .map(item => [nameClassKey(item.name), item]));
    for (const [key, spelling] of batch) {
      const item = byKey.get(key);
      if (!item) continue;
      names[key] = { name: spelling, class: item.class, reason: String(item.reason ?? '').slice(0, 300),
        version: NAME_CLASSES_VERSION, model, checked_at: checkedAt };
    }
    if (cachePath) await saveNameClasses(cachePath, names);
  }
  const unanswered = missing.filter(([key]) => !names[key]).map(([, spelling]) => spelling);
  return { names, asked, unanswered };
}

// Класс записи техника: по основному имени, иначе самый «русский» из вариантов написания.
export function recordClass(record, names) {
  if (!names) return null;
  const main = names[nameClassKey(record.normalized_name)];
  if (main) return main;
  const found = (record.observed_spellings ?? []).map(spelling => names[nameClassKey(spelling)]).filter(Boolean);
  return NAME_CLASSES.map(type => found.find(item => item.class === type)).find(Boolean) ?? null;
}
