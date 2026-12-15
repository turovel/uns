import { lookup } from 'node:dns/promises';
import { get as httpsGet } from 'node:https';

const relevantRole = /\b(?:owner|founder|proprietor|director|president|officer|ceo|shares|stock|license|ownership|management)\b|владел|директор/i;
const relevantPage = /\b(?:about|team|leadership|owner|license|profile|register|interview|testimonial|government|regulator|cslb|press|shareholder|client[-_ ]story)\b/i;
// Сайты поиска людей и брокеры данных: номер оттуда идёт в отчёт отдельным уровнем доверия, страницы не открываем и адреса не храним.
export const peopleSearchHost = /(?:^|\.)(?:whitepages|spokeo|truepeoplesearch|fastpeoplesearch|beenverified|radaris|intelius|mylife|peoplefinders?|peoplelooker|instantcheckmate|truthfinder|zabasearch|thatsthem|ussearch|411|anywho|addresses|nuwber|clustrmaps|cyberbackgroundchecks|searchpeoplefree|peoplesearchnow|smartbackgroundchecks|advancedbackgroundchecks|publicrecordsnow|neighbor\.report|socialcatfish|checkpeople|familytreenow|idcrawl|usphonebook|callername|sync\.me)\.(?:com|net|org|io|report)$/i;
export const hostName = value => { try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return ''; } };
const publicNumber = value => String(value ?? '').replace(/\D/g, '').slice(-10);
const normalized = value => String(value ?? '').toLowerCase().replace(/[^\p{L}\d]+/gu, ' ').trim();

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !url.hostname.includes('.')) return null;
    if (/\.(?:local|internal|test|localhost|example)$/i.test(url.hostname)) return null;
    url.protocol = 'https:';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function urlKey(value) {
  const url = publicUrl(value);
  if (!url) return null;
  return url.href.replace(/\/$/, '');
}

function isPublicIpv4(address) {
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)))) &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && [18, 19, 51].includes(b)) &&
    !(a === 203 && b === 0 && c === 113);
}

export async function fetchPublicPage(value, signal, hops = 0) {
  const url = publicUrl(value);
  if (!url || signal?.aborted || hops > 4) return null;
  try {
    const addresses = await lookup(url.hostname, { family: 4, all: true });
    const address = addresses.find(item => isPublicIpv4(item.address))?.address;
    if (!address || signal?.aborted) return null;
    const timeout = AbortSignal.timeout(12_000);
    const response = await new Promise((resolve, reject) => {
      httpsGet(url, {
        family: 4, lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [{ address, family: 4 }]);
          else callback(null, address, 4);
        },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept: 'text/html,text/plain', 'accept-encoding': 'identity' },
      }, resolve).once('error', reject);
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      response.resume();
      return fetchPublicPage(new URL(response.headers.location, url).href, signal, hops + 1);
    }
    if (response.statusCode !== 200 || !/^(?:text\/(?:html|plain)|application\/xhtml\+xml)\b/i.test(response.headers['content-type'] ?? '')) {
      response.resume();
      return null;
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 1_500_000) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  }
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘' };

export function pageLines(html) {
  const decode = (whole, entity) => {
    const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : /^#/.test(entity) ? Number(entity.slice(1)) : 0;
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : (entities[entity.toLowerCase()] ?? whole);
  };
  return String(html).replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:br|p|li|h[1-6]|tr|div|section|dt|dd)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, decode)
    .split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function evidenceLines(html, place, people, numbers = []) {
  const lines = pageLines(html);
  const selected = new Set();
  const companyWords = normalized(place.name).split(' ').slice(0, 3).join(' ');
  const street = normalized(place.address?.split(',')[0]).split(' ').slice(0, 3).join(' ');
  const phone = publicNumber(place.phone);
  const names = people.map(person => normalized(person.full_name ?? person.name)).filter(Boolean);
  for (const [index, line] of lines.entries()) {
    const normalizedLine = normalized(line);
    const withName = names.some(name => normalizedLine.includes(name) || normalizedLine.replaceAll(' ', '').includes(name.replaceAll(' ', '')));
    const withLocation = (companyWords.length >= 8 && normalizedLine.includes(companyWords)) ||
      (street.length >= 7 && normalizedLine.includes(street)) || (phone.length === 10 && line.replace(/\D/g, '').includes(phone));
    const digits = line.replace(/\D/g, '');
    const withNumber = numbers.some(number => digits.includes(number));
    if (withLocation || withName || withNumber || relevantRole.test(line)) {
      selected.add(index);
      if (withName || withNumber || relevantRole.test(line)) {
        selected.add(index - 1);
        selected.add(index + 1);
      }
    }
  }
  return [...selected].sort((a, b) => a - b).flatMap(index => lines[index]?.length <= 1200 ? [lines[index]] : [])
    .join('\n').slice(0, 28_000);
}

export async function verifyOwnerSources(owners, place, { signal, knownPeople = [], fetchPage = fetchPublicPage } = {}) {
  const people = [...knownPeople, ...(Array.isArray(owners.data?.people) ? owners.data.people.filter(Boolean) : [])];
  const contacts = (Array.isArray(owners.data?.contacts) ? owners.data.contacts : []).filter(item => item && typeof item === 'object');
  const numbers = [...new Set(contacts.map(item => publicNumber(item.raw_value)).filter(number => number.length === 10))];
  const cached = Array.isArray(owners.evidence) ? owners.evidence : [];
  const profileQuotes = new Map();
  for (const { url, quote } of owners.codex_company?.profile?.sources ?? []) {
    const key = urlKey(url);
    if (key && quote?.trim()) profileQuotes.set(key, [...profileQuotes.get(key) ?? [], quote.trim().replace(/\s+/g, ' ')]);
  }
  const known = new Set(cached.filter(item => relevantRole.test(item.content || '')).map(item => urlKey(item.url)));
  const visited = new Set((owners.log ?? []).flatMap(item => Array.isArray(item.note) ? item.note.map(urlKey) : []).filter(Boolean));
  const visitedHosts = new Set([...visited].map(url => new URL(url).hostname.replace(/^www\./, '')));
  const listed = Array.isArray(owners.data?.sources) && owners.data.sources.length
    ? owners.data.sources : [...visited].map(url => ({ url, source_type: 'web_search_trace' }));
  const contactPages = contacts.filter(item => typeof item.source_url === 'string')
    .map(item => ({ url: item.source_url, source_type: item.source_type, contact_page: true }));
  const sources = [...listed, ...contactPages].filter(item => item?.source_type !== 'people_search' && !peopleSearchHost.test(hostName(item?.url)));
  // Страницу с номером владельца перескачиваем, даже если она уже есть в кэше без этого номера.
  const cachedHasNumber = url => cached.some(item => urlKey(item.url) === url &&
    numbers.some(number => String(item.content ?? '').replace(/\D/g, '').includes(number)));
  const queued = new Set();
  const candidates = sources.filter(item => {
    const url = urlKey(item?.url);
    if (!url || queued.has(url)) return false;
    if (!profileQuotes.has(url) && known.has(url) && !(item.contact_page && !cachedHasNumber(url))) return false;
    if (!(visited.has(url) || visitedHosts.has(new URL(url).hostname.replace(/^www\./, '')))) return false;
    if (!profileQuotes.has(url) && !isRelevantSource(item, people.length)) return false;
    queued.add(url);
    return true;
  });
  const checkedAt = new Date().toISOString();
  const verified = [];
  for (let index = 0; index < candidates.length && !signal?.aborted; index += 3) {
    const result = await Promise.all(candidates.slice(index, index + 3).map(async item => {
      const html = await fetchPage(item.url, signal);
      if (!html) return null;
      const quotes = profileQuotes.get(urlKey(item.url)) ?? [];
      const visible = quotes.length ? pageLines(html).join(' ').replace(/\s+/g, ' ') : '';
      const content = [evidenceLines(html, place, people, numbers), ...quotes.filter(q => visible.includes(q))].filter(Boolean).join('\n');
      return content ? { url: item.url, title: item.title, content, full_page: true, source_type: item.source_type,
        document_date: item.document_date, provenance: 'public_page_verification', checked_at: checkedAt } : null;
    }));
    verified.push(...result.filter(Boolean));
  }
  return { ...owners, evidence: [...cached, ...verified], public_verification_done: !signal?.aborted };
}

function isRelevantSource(item, hasPeople) {
  return item.contact_page || relevantPage.test([item.url, item.title, item.source_type].join(' ')) ||
    (hasPeople && relevantRole.test(item.evidence_excerpt ?? ''));
}
