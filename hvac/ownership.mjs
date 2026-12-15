const clean = value => typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/g, ' ').trim() : '';
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyWords = value => clean(value).match(/[\p{L}\d'-]+/gu) ?? [];
const boundary = '[\\p{L}\\p{N}]';
const ownerTitle = '(?:(?:co[ -]?)?owners?(?![ -](?:operator|occupied|manual))|sole proprietors?|proprietors?)';
const leaderTitle = '(?:chief executive officer|c\\.?e\\.?o\\.?|(?:vice[ -]|co[ -])?president|(?:chief executive|managing|responsible managing|corporate) officer|officer|general manager|managing member|founder|principal)';
const adjacent = '[\\s,:·*_"’‘/()|–—-]*';
// quoted — цитата модели со страницы, которую программа не смогла перескачать или получила урезанной.
const trust = { confirmed: 5, reported: 4, quoted: 3, candidate: 2, historical: 1 };
// Деловые реестры и справочники: владелец там указан по госданным или самой компанией.
const businessRegistry = /(?:^|\.)(?:bbb\.org|opencorporates\.com|bizprofile\.net|opensosdata\.com|bizapedia\.com|corporationwiki\.com|diamondcertified\.org|buildzoom\.com|californiacompanies\.com)$/i;
// Компания совпала только по названию: дальше кандидата такой источник не поднимает.
const capped = (source, status) => source.company_identity === 'name_only' && status !== 'historical' ? 'candidate' : status;
const passagesOf = source => [...(source.excerpts ?? []).map(text => [text, false]),
  ...(source.quoted_excerpts ?? []).map(text => [text, true])];
const oldRole = /\b(?:former(?:ly)?|previously|retired as|stepped down|ceased to be)\b/i;
const ownershipLead = /(?:%|percent).{0,55}(?:voting stock|membership interest)/i;
const licenseDisclosure = /\bthe qualifying individual\s+([^\n.|]{5,90}?)\s+certified\s+(?:that\s+)?(?:(?:he\/she|he|she|they)\s+)?owns?\s+(\d{1,3})\s*(?:percent|%)\s+or more\s+of\s+the\s+(?:voting stock|membership interest)(?:\/membership interest)?/giu;

const isLicensedShareSource = source => {
  try { return /(?:^|\.)cslb\.ca\.gov$/i.test(new URL(source.url).hostname); } catch { return false; }
};

function isOfficialRegistry(source) {
  try { return /(?:\.gov|\.state\.ca\.us)$/i.test(new URL(source.url).hostname); } catch { return false; }
}

function namesFor(fullName) {
  const words = anyWords(fullName?.replace(/\([^)]*\)/g, '')).filter(word => !/^(?:mr|mrs|ms|dr)$/i.test(word));
  if (words.length < 2) return [];
  const variants = [words];
  if (words.length > 2 && !/^(?:jr|sr|ii|iii|iv)$/i.test(words.at(-1))) {
    variants.push([words[0], words.at(-1)], [words[0], ...words.slice(1, -1).map(word => word[0]), words.at(-1)]);
  }
  return [...new Set(variants.flatMap(parts => [parts.map(escape).join('[\\s.]+'), escape(parts.join(''))]))];
}

function namePattern(name) {
  const alternatives = namesFor(name);
  return alternatives.length ? '(?<!' + boundary + ')(?:' + alternatives.join('|') + ')(?!' + boundary + ')' : null;
}

function sameName(first, second) {
  for (const [full, short] of [[first, second], [second, first]]) {
    const pattern = namePattern(full);
    if (pattern && new RegExp('^' + pattern + '$', 'iu').test(clean(short))) return true;
  }
  return false;
}

export function personById(people, id) {
  return id ? people.find(person => person.person_id === id || person.alias_person_ids?.includes(id)) : undefined;
}

export function roleBearingCitation(citation) {
  return /\b(?:business owners?|(?:co[ -]?)?owners?|owned by|voting stock|chief executive|president|qualifying individual)\b/i.test(citation.content ?? '');
}

function displayName(name) {
  return name === name.toUpperCase() ? name.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, part => part.toUpperCase()) : name;
}

function datedSources(source, checkedAt) {
  const date = clean(source.document_date).match(/^\d{4}(?:-\d{2}){0,2}/)?.[0];
  const time = Date.parse(date ?? '');
  const asOf = Date.parse(checkedAt);
  return Number.isFinite(time) && Number.isFinite(asOf) && asOf - time > 3 * 365.25 * 86400000;
}

function evidenceStatus(source, excerpt, checkedAt) {
  if (datedSources(source, checkedAt) || oldRole.test(excerpt)) return 'historical';
  if (source.company_official && !source.document_date && /\/(?:blog|news|articles)\//i.test(new URL(source.url).pathname)) return 'candidate';
  if (source.company_official || isOfficialRegistry(source)) return 'confirmed';
  const host = new URL(source.url).hostname;
  if (businessRegistry.test(host) || /(?:testimonial|interview|client showcase)/i.test(source.source_type ?? '')) return 'reported';
  return 'candidate';
}

function evidenceFromTitles(person, source, checkedAt) {
  const name = namePattern(person.full_name);
  if (!name) return [];
  const wanted = person.exact_roles?.join?.(' ') || '';
  const patterns = [
    { kind: 'owner', title: ownerTitle },
    { kind: 'decision_maker', title: leaderTitle },
  ];
  return patterns.flatMap(({ kind, title }) => {
    const before = '(?<!' + boundary + ')(?:former\\s+|formerly\\s+(?:the\\s+)?)?' + title + '(?!' + boundary + ')' +
      '(?:\\s+(?:and|&)\\s+' + (kind === 'owner' ? leaderTitle : ownerTitle) + ')?' + adjacent +
      '(?:(?:mr|mrs|ms|dr)\\.?\\s+)?' + name;
    const after = name + adjacent + '(?:(?:is|was|serves as|acts as)\\s+(?:the\\s+)?)?' +
      '(?:formerly\\s+|former\\s+)?(?:business\\s+)?' +
      (kind === 'owner' ? '(?:' + leaderTitle + '\\s*[/&]\\s*)?' : '') + title + '(?!' + boundary + ')';
    const ownedBy = kind === 'owner' ? '|\\b(?:owned\\s+by|(?:is|was)\\s+solely\\s+owned\\s+by)\\s+' +
      '(?:(?:mr|mrs|ms|dr)\\.?\\s+)?' + name : '';
    const finds = new RegExp('(?<leading>' + before + ')|(?:' + after + ownedBy + ')', 'giu');
    const roleOnly = new RegExp('^[\\s*_>]*' + title + '[\\s*_.,:]*$', 'iu');
    const personOnly = new RegExp('^[\\s*_>]*(?:mr\\.?\\s+|ms\\.?\\s+)?' + name + '[\\s*_]*$', 'iu');
    let best;
    for (const [paragraph, quoted] of passagesOf(source)) {
      const lines = paragraph.split(/\r?\n/).map(clean);
      for (const [index, line] of lines.entries()) {
        const paired = personOnly.test(line) && roleOnly.test(lines[index + 1] ?? '') ? line + ' ' + lines[index + 1] : line;
        for (const match of paired.matchAll(finds)) {
          const excerpt = match[0];
          const prefix = paired.slice(Math.max(0, match.index - 24), match.index);
          if (/\b(?:not|never)\s+(?:an?\s+|the\s+)?$/i.test(prefix)) continue;
          if (match.groups.leading && /^\s*[,|–—]\s*(?:assistant|receptionist|customer service|employee)\b/i
            .test(paired.slice(match.index + excerpt.length))) continue;
          const found = evidenceStatus(source, (/\bformer(?:ly)?\s*$/i.test(prefix) ? 'former ' : '') + excerpt, checkedAt);
          const status = capped(source, quoted && found !== 'historical' ? 'quoted' : found);
          if (kind === 'decision_maker' && /^officer\W/i.test(excerpt) && !/\b(?:officer|president|ceo)\b/i.test(wanted)) continue;
          if (!best || trust[status] > trust[best.status]) {
            best = { kind, status, excerpt, source_id: source.source_id, source_date: source.document_date ?? null,
              ...(source.company_identity === 'name_only' ? { identity: 'name_only' } : {}) };
          }
        }
      }
    }
    return best ? [best] : [];
  });
}

function disclosedShares(sources, checkedAt) {
  const found = [];
  for (const source of sources) {
    if (!isLicensedShareSource(source)) continue;
    for (const [excerpt, quoted] of passagesOf(source)) {
      for (const match of clean(excerpt).matchAll(licenseDisclosure)) {
        const share = Number(match[2]);
        if (share <= 0 || share > 100 || !ownershipLead.test(match[0])) continue;
        found.push({ full_name: displayName(clean(match[1])), evidence: {
          kind: 'ownership_disclosure', status: capped(source, quoted ? 'quoted' : evidenceStatus(source, match[0], checkedAt)), excerpt: match[0],
          ...(source.company_identity === 'name_only' ? { identity: 'name_only' } : {}),
          source_id: source.source_id, source_date: source.document_date ?? null, minimum_voting_interest_pct: share,
        } });
      }
    }
  }
  return found;
}

// Короткие цитаты Codex иногда заканчиваются сразу после «percent or more».
// Для CSLB сохраняем их только на уровне цитаты модели, если и имя, и доля
// совпадают с заявленной ролью. Полное подтверждение выше имеет приоритет.
function quotedShare(person, source) {
  if (!isLicensedShareSource(source) || !source.quoted_excerpts?.length) return [];
  const name = namePattern(person.full_name);
  if (!name) return [];
  const match = new RegExp(name + String.raw`\s+certified\s+(?:that\s+)?(?:he\/she|he|she|they)\s+owns?\s+(\d{1,3})\s*(?:percent|%)\s+or more\b`, 'iu');
  for (const quote of source.quoted_excerpts) {
    const hit = clean(quote).match(match);
    const share = Number(hit?.[1]);
    if (!(share > 0 && share <= 100)) continue;
    const role = new RegExp('\\b' + share + '\\s*(?:%|percent).{0,35}(?:voting stock|membership interest)', 'i');
    if (!person.exact_roles?.some?.(value => role.test(value) && /qualifying individual/i.test(value))) continue;
    return [{ kind: 'ownership_disclosure', status: capped(source, 'quoted'), excerpt: hit[0],
      source_id: source.source_id, source_date: source.document_date ?? null, minimum_voting_interest_pct: share }];
  }
  return [];
}

export function supportedPeople(people, sources, checkedAt) {
  const result = [];
  for (const person of people) {
    if (typeof person?.full_name !== 'string' || !person.full_name.trim()) continue;
    const existing = result.find(item => sameName(item.full_name, person.full_name));
    if (!existing) {
      result.push({ ...person, person_id: person.person_id ?? 'person-' + (result.length + 1), role_evidence: [] });
      continue;
    }
    if (person.person_id && person.person_id !== existing.person_id) {
      existing.alias_person_ids = [...new Set([...(existing.alias_person_ids ?? []), person.person_id])];
    }
    existing.exact_roles = [...new Set([...(Array.isArray(existing.exact_roles) ? existing.exact_roles : []),
      ...(Array.isArray(person.exact_roles) ? person.exact_roles : [])])];
  }
  for (const share of disclosedShares(sources, checkedAt)) {
    const existing = result.find(person => sameName(share.full_name, person.full_name));
    if (existing) existing.role_evidence.push(share.evidence);
    else result.push({ person_id: 'person-' + (result.length + 1), full_name: share.full_name,
      exact_roles: ['qualifying_individual', 'declared_shareholder'], role_evidence: [share.evidence] });
  }
  return result.map(person => {
    const roleEvidence = [...sources.flatMap(source => quotedShare(person, source)), ...person.role_evidence,
      ...sources.flatMap(source => evidenceFromTitles(person, source, checkedAt))];
    const distinct = [...new Map(roleEvidence.map(item => [item.kind + ':' + item.source_id, item])).values()]
      .sort((a, b) => trust[b.status] - trust[a.status]);
    const ownership = distinct.find(item => ['owner', 'ownership_disclosure'].includes(item.kind));
    const leadership = distinct.find(item => item.kind === 'decision_maker');
    const backed = evidence => evidence && ['confirmed', 'reported'].includes(evidence.status);
    return { ...person, source_ids: [...new Set(distinct.map(item => item.source_id))],
      role_excerpt: (ownership ?? leadership)?.excerpt ?? null, role_evidence: distinct,
      owner_evidence_status: ownership?.status ?? 'unknown', ownership_evidence_type: ownership?.kind ?? null,
      decision_maker_supported: Boolean(backed(leadership) || backed(ownership) && ownership.kind === 'owner'),
      owner_supported: Boolean(backed(ownership)),
    };
  });
}
