import { has } from './research-evidence.mjs';

// Только чтение старых объединённых ответов из owner-evidence.json при пересборке.
export function companyData(profile, sample) {
  const quality = { recurring_praise: [], recurring_complaints: [], communication_issues: [] };
  for (const { category, theme, review_ids } of profile.themes) {
    quality[category].push({ theme, review_ids });
  }
  const recent = new Map(sample.chosen.map(r => [r.review_id, r.review_text]));
  const technicians = profile.technicians.map(({ name, role, evidence }) => ({
    normalized_name: name, observed_spellings: [name], role_status: role, identity_status: 'name_only',
    evidence: evidence.filter(item => has(recent.get(item.review_id), item.excerpt)),
  }));
  const rejected = profile.technicians.reduce((n, t, i) => n + t.evidence.length - technicians[i].evidence.length, 0);
  return {
    services: profile.services, service_areas: profile.service_areas,
    team_analysis: profile.team_analysis, team_estimate: profile.team_estimate, sales_summary: profile.sales_summary,
    technician_name_records: technicians, review_quality: [quality],
    language_evidence: profile.language_evidence.map(item => ({ ...item, language: 'ru', status: 'supported',
      evidence_type: item.channel === 'owner_response' ? 'company_claim' : 'reviewer_reported' })),
    sources: profile.sources.map((s, i) => ({ source_id: 'codex-company-' + (i + 1), url: s.url,
      source_type: 'company profile', title: s.title, evidence_excerpt: s.quote })),
    limitations: [...profile.limitations, ...(rejected ? ['Codex · отклонено цитат техников вне выборки или без точного совпадения: ' + rejected] : [])],
    language_indirect: [], people: [], contacts: [], legal_entities: [], related_companies: [], research_log: [],
    sales_angles: [], conflicts: [], missing_fields: [],
  };
}

// Цитаты остаются предположениями модели, пока отдельный загрузчик не откроет страницу.
