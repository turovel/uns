// Программа сама открывает страницы из стартовых поисков и ищет номера рядом с фамилией владельца.
// Фамилия сравнивается по «скелету» (транслитерация, без гласных), поэтому находит и Kositsyn, и «Косицин».
import { fetchPublicPage, hostName, pageLines, peopleSearchHost } from './owner-source-verification.mjs';
import { nameSkeleton, selfPublished, usPhone } from './research-evidence.mjs';

const digits = value => String(value ?? '').replace(/\D/g, '').slice(-10);
const allPhones = new RegExp(usPhone.source, 'gi');

// Скелеты фамилий: последнее слово полного имени (короткие вроде «K.» не годятся — слишком много совпадений).
export function surnameKeys(people) {
  return people.flatMap(person => {
    const words = String(person?.full_name ?? '').split(/\s+/).filter(Boolean);
    const key = nameSkeleton(words.at(-1) ?? '');
    return words.length >= 2 && key.length >= 3 ? [{ person: person.full_name, key }] : [];
  });
}

// Строки страницы с номером, рядом с которым (±2 строки) стоит фамилия владельца.
export function phoneMentions(lines, url, keys, companyNumbers = []) {
  const known = new Set(companyNumbers.map(digits).filter(Boolean));
  const found = [];
  lines.forEach((line, index) => {
    const numbers = [...line.matchAll(allPhones)].map(match => match[1] + match[2] + match[3]).filter(number => !known.has(number));
    if (!numbers.length) return;
    const context = lines.slice(Math.max(0, index - 2), index + 3).join(' ');
    const words = new Set(context.split(/[^\p{L}]+/u).filter(word => word.length >= 3).map(nameSkeleton));
    for (const { person, key } of keys) {
      if (!words.has(key)) continue;
      for (const number of new Set(numbers)) {
        found.push({ person_name: person, number, source_url: url, excerpt: line.slice(0, 500),
          self_published: selfPublished.test(line) });
      }
    }
  });
  return found;
}

export async function scanPagesForPhones(urls, people, companyNumbers, { signal, fetchPage = fetchPublicPage, concurrency = 8 } = {}) {
  const keys = surnameKeys(people);
  const queue = [...new Set(urls)].filter(url => !peopleSearchHost.test(hostName(url)));
  const mentions = [];
  let opened = 0;
  let next = 0;
  if (!keys.length) return { mentions, opened, scanned: queue.length };
  const worker = async () => {
    while (next < queue.length && !signal?.aborted) {
      const url = queue[next++];
      const html = await fetchPage(url, signal);
      if (!html) continue;
      opened += 1;
      mentions.push(...phoneMentions(pageLines(html), url, keys, companyNumbers));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  const seen = new Set();
  return { mentions: mentions.filter(item => { const key = item.number + item.source_url; return !seen.has(key) && seen.add(key); }),
    opened, scanned: queue.length };
}
