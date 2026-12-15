import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

export const DEEPSEEK_WORKFORCE_MODEL = 'deepseek/deepseek-v4.1-flash-1017';

const promptPath = new URL('./workforce-prompt.txt', import.meta.url);
const roleTypes = new Set(['field_hvac', 'remote_hvac', 'crew_member']);
const timingTypes = new Set(['near_review', 'older_event', 'unspecified']);
const pluralWorkers = /\b(?:technicians|techs|installers|workers|mechanics|men|guys|gentlemen|crew members|team members)\b/i;
const technicalAction = /\b(?:install\w*|repair\w*|remov\w*|replac\w*|diagnos\w*|fix\w*|maintain\w*|servic\w*|take out|work(?:ed|ing) on|clean\w*(?:\s+(?:out|the|my|our|their|your|entire)){0,3}\s+(?:air ducts?|ductwork|dryer vents?|vents?))\b/i;
const multipleProjects = /\b(?:both|two separate)\s+(?:projects|jobs|installations)\b/i;
const singleWorker = /\b(?:one[- ]m[ae]n[- ]show|one[- ](?:man|person)[- ](?:operation|business)|worked alone|by (?:himself|herself|themself))\b/i;
const genericName = /^(?:(?:the|his|her|their)\s+)?(?:crew|team|staff|owner|technicians?|installers?|workers?|contractors?|son|daughter|guys|men)$/i;
const smallNumbers = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

function normalizedText(text) {
  return String(text ?? '').normalize('NFC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
}

function nameKey(name) {
  return normalizedText(name).toLocaleLowerCase('en');
}

function namePattern(name) {
  const escaped = name.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{M}])' + escaped + '(?![\\p{L}\\p{M}])', 'iu');
}

export function reviewAgeDays(relativeAge) {
  const age = normalizedText(relativeAge).toLowerCase();
  if (/^(just now|today)$/.test(age)) return 0;
  if (age === 'yesterday') return 1;
  if (/^(?:edited\b|изменено(?:\s|:|$))/.test(age)) return null;
  const match = age.match(/^(\d+|an?) (second|minute|hour|day|week|month|year)s? ago$/);
  if (match) {
    const amount = /\d/.test(match[1]) ? Number(match[1]) : 1;
    const daysPerUnit = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30.4375, year: 365.25 };
    return amount * daysPerUnit[match[2]];
  }
  if (age === 'только что' || age === 'сегодня') return 0;
  if (age === 'вчера') return 1;
  const localized = age.match(/^(?:(\d+) )?(секунд[ау]?|минут[ау]?|час(?:а|ов)?|день|дн(?:я|ей)|недел[яиюь]|месяц(?:а|ев)?|год[а]?|лет) назад$/);
  if (!localized) return null;
  const [, amount = '1', unit] = localized;
  const units = [
    [/^секунд/, 1 / 86400], [/^минут/, 1 / 1440], [/^час/, 1 / 24],
    [/^д/, 1], [/^недел/, 7], [/^месяц/, 30.4375], [/^(год|лет)/, 365.25],
  ];
  return Number(amount) * units.find(([prefix]) => prefix.test(unit))[1];
}

function prepareReviews(reviews, maxTextReviews) {
  const seen = new Set();
  return reviews
    .map(review => ({
      source_review_id: review.review_id || null,
      relative_age: review.review_age ?? review.relative_age ?? null,
      text: normalizedText(review.review_text ?? review.text),
    }))
    .filter(review => {
      if (!review.text || (review.source_review_id && seen.has(review.source_review_id))) return false;
      if (review.source_review_id) seen.add(review.source_review_id);
      return true;
    })
    .sort((a, b) => (reviewAgeDays(a.relative_age) ?? Infinity) - (reviewAgeDays(b.relative_age) ?? Infinity))
    .slice(0, maxTextReviews)
    .map((review, index) => ({ review_id: 'r' + (index + 1), ...review }));
}

function findCrewClues(reviews) {
  const clues = [];
  for (const review of reviews) {
    const sentences = review.text.match(/[^.!?]+[.!?]*/g) ?? [];
    for (const sentence of sentences) {
      if (pluralWorkers.test(sentence) && technicalAction.test(sentence) && sentence.trim().length <= 400) {
        clues.push({ review_id: review.review_id, quote: sentence.trim() });
      }
    }
  }
  return clues.slice(0, 20);
}

export function prepareWorkforceInput(places, {
  publicRecordsByPlaceId = {},
  maxTextReviews = 100,
} = {}) {
  if (!Array.isArray(places) || !places.length) throw new Error('Provide at least one place.');
  if (!Number.isSafeInteger(maxTextReviews) || maxTextReviews < 1) throw new Error('maxTextReviews must be a positive integer.');
  const seen = new Set();
  return places.map(place => {
    if (!place.place_id || seen.has(place.place_id)) throw new Error('Each place must have a unique place_id.');
    seen.add(place.place_id);
    const reviewExport = place.review_export ?? {};
    const records = publicRecordsByPlaceId[place.place_id] ?? [];
    if (!Array.isArray(records)) throw new Error('Invalid public records for ' + place.place_id);
    return {
      place_id: place.place_id,
      company_name: place.name ?? reviewExport.business?.name ?? place.place_id,
      review_export: {
        complete: reviewExport.complete ?? null,
        collected_on: reviewExport.collected_on ?? null,
        source_sort: reviewExport.sort ?? null,
        text_reviews_in_export: reviewExport.text_review_count ?? null,
      },
      public_records: records,
      reviews: prepareReviews(reviewExport.reviews ?? [], maxTextReviews),
    };
  });
}

export async function extractWorkforceEvidence(companies, {
  apiKey = process.env.OPENROUTER_API_KEY,
  maxTokens = 24000,
  provider,
  timeoutMs = 240000,
  taskPrompt,
  promptSuffix = '',
  maxCrewClues = 20,
} = {}) {
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is missing.');
  const prompt = taskPrompt ?? await readFile(promptPath, 'utf8');
  const systemPrompt = promptSuffix ? prompt + '\n\n' + promptSuffix : prompt;
  const input = companies.map(company => ({
    ...company,
    reviews: company.reviews.map(({ source_review_id, ...review }) => review),
    crew_clues: findCrewClues(company.reviews).slice(0, maxCrewClues),
  }));
  const started = performance.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
      'X-Title': 'HVAC workforce evidence',
    },
    body: JSON.stringify({
      model: DEEPSEEK_WORKFORCE_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify({ companies: input }) },
      ],
      temperature: 0,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      ...(provider ? { provider } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    const detail = normalizedText(data.error?.message).replace(/https?:\/\/\S+/g, '[link omitted]').slice(0, 400);
    throw new Error('OpenRouter HTTP ' + response.status + (detail ? ' ' + detail : ''));
  }
  const choice = data.choices?.[0];
  const metadata = {
    model: DEEPSEEK_WORKFORCE_MODEL,
    provider: data.provider ?? null,
    elapsed_ms: Math.round(performance.now() - started),
    finish_reason: choice?.finish_reason ?? null,
    usage: data.usage ?? null,
  };
  const raw = choice?.message?.content;
  let output;
  try {
    output = JSON.parse(raw);
  } catch {
    return { ...metadata, status: 'invalid_json', output: null, raw: raw ?? null };
  }
  if (choice.finish_reason !== 'stop' || !Array.isArray(output?.companies)) {
    return { ...metadata, status: 'incomplete', output: null, raw: raw ?? null };
  }
  return { ...metadata, status: 'ok', output };
}

function hasDirectStaffRange(record, kind) {
  return record.kind === kind && record.entity_match === 'verified'
    && Number.isSafeInteger(record.min) && Number.isSafeInteger(record.max)
    && record.min >= 0 && record.max >= record.min;
}

function datedStaffRange(reports, asOfDate) {
  const candidates = reports.filter(record => {
    const elapsedDays = (Date.parse(asOfDate) - Date.parse(record.as_of)) / 86400000;
    return elapsedDays >= 0 && elapsedDays <= 365;
  })
    .sort((a, b) => b.as_of.localeCompare(a.as_of));
  if (!candidates.length) return { status: 'unknown', min: null, max: null, as_of: null, source_ids: [] };
  const latest = candidates.filter(record => record.as_of === candidates[0].as_of);
  const [{ min, max, as_of }] = latest;
  const source_ids = latest.map(record => record.source_id);
  if (latest.some(record => record.min !== min || record.max !== max)) {
    return { status: 'conflicting_reports', min: null, max: null, as_of, source_ids };
  }
  return { status: 'reported', min, max, as_of, source_ids };
}

function isNamedPerson(name) {
  return name.length >= 2 && name.length <= 70 && /\p{L}/u.test(name) && !genericName.test(name);
}

function quoteProof(item, reviewsById) {
  const review = reviewsById.get(item?.review_id);
  if (!review) return null;
  let quote = normalizedText(item?.quote);
  if (!review.text.includes(quote)) quote = quote.replace(/[.!?…]+$/, '');
  if (quote.length < 12 || quote.length > 420 || !review.text.includes(quote)) return null;
  const days = reviewAgeDays(review.relative_age);
  const timing = timingTypes.has(item.event_timing) ? item.event_timing : 'unspecified';
  return {
    input_review_id: item.review_id,
    review_id: review.source_review_id,
    relative_review_age: review.relative_age,
    review_within_24_months: days !== null && days < 730.5,
    event_timing: timing,
    quote,
  };
}

function validFieldCount(item, proof, review, people) {
  if (item.kind === 'plural_field_workers' && pluralWorkers.test(proof.quote)
    && technicalAction.test(proof.quote)) return 2;
  if (item.kind === 'numbered_field_workers' && Number.isSafeInteger(item.count)
    && item.count >= 2 && item.count <= 100 && technicalAction.test(proof.quote)) {
    const countText = [String(item.count), smallNumbers[item.count]].filter(Boolean).join('|');
    const workerCount = new RegExp('\\b(?:' + countText + ')\\s+(?:(?:field|hvac|service)\\s+)?(?:technicians|techs|installers|workers|mechanics|men|guys|gentlemen|people|crew members|team members)\\b|\\b(?:crew|team|group) of (?:' + countText + ')\\b', 'i');
    if (workerCount.test(proof.quote)) return item.count;
  }
  if (item.kind === 'named_field_workers' && Array.isArray(item.names) && !multipleProjects.test(review.text)) {
    const names = [...new Set(item.names.map(nameKey))];
    const spans = names.map(name => ({
      name, located: proof.quote.match(namePattern(name)),
      qualified: people.some(person => nameKey(person.name) === name
        && person.input_review_id === proof.input_review_id && person.role !== 'remote_hvac'),
    }));
    if (spans.length < 2 || spans.some(span => !span.qualified || !span.located)) return null;
    spans.sort((a, b) => a.located.index - b.located.index);
    if (spans.some((span, i) => i > 0 && span.located.index < spans[i - 1].located.index + spans[i - 1].located[0].length)) return null;
    return names.length;
  }
  return null;
}

function rowsFor(analysis, field) {
  return Array.isArray(analysis[field]) ? analysis[field] : [];
}

function recentObservation(observation) {
  return observation.review_within_24_months && observation.event_timing !== 'older_event';
}

function largestCrew(crew) {
  return crew.reduce((largest, job) => !largest || job.at_least > largest.at_least ? job : largest, null);
}

export function assembleWorkforceReport(companies, extracted, { asOfDate }) {
  const resultsById = new Map(extracted.companies.map(result => [result.place_id, result]));
  if (extracted.companies.length !== companies.length || resultsById.size !== companies.length) {
    throw new Error('DeepSeek must return exactly one analysis per company.');
  }
  return companies.map(company => {
    const analysis = resultsById.get(company.place_id);
    if (!analysis) throw new Error('DeepSeek omitted place ' + company.place_id);
    const reviewsById = new Map(company.reviews.map(review => [review.review_id, review]));
    const discarded = { people: 0, jobs: 0, solo: 0, source_notes: 0 };
    const people = [];
    const seenPeople = new Set();
    for (const item of rowsFor(analysis, 'people')) {
      const proof = quoteProof(item, reviewsById);
      const name = normalizedText(item?.name);
      if (!proof || !roleTypes.has(item?.role) || !isNamedPerson(name) || !namePattern(name).test(proof.quote)) {
        discarded.people++;
        continue;
      }
      const key = nameKey(name) + '|' + item.role + '|' + proof.input_review_id;
      if (seenPeople.has(key)) continue;
      seenPeople.add(key);
      people.push({ name, role: item.role, ...proof });
    }

    const jobs = [];
    for (const item of rowsFor(analysis, 'jobs')) {
      const proof = quoteProof(item, reviewsById);
      const at_least = proof && validFieldCount(item, proof, reviewsById.get(item.review_id), people);
      if (at_least === null) {
        discarded.jobs++;
        continue;
      }
      jobs.push({ at_least, kind: item.kind, names: Array.isArray(item.names) ? item.names : [], ...proof });
    }
    const singleFieldObservations = people.filter(person => person.role === 'field_hvac')
      .map(person => ({ ...person, at_least: 1, kind: 'individual_field_work' }));
    const crewEvidence = [...jobs, ...singleFieldObservations];

    const solo = [];
    for (const item of rowsFor(analysis, 'solo')) {
      const proof = quoteProof(item, reviewsById);
      if (!proof || !['one_job', 'customer_description'].includes(item?.scope) || !singleWorker.test(proof.quote)) {
        discarded.solo++;
        continue;
      }
      solo.push({ scope: item.scope, ...proof });
    }
    const sourceIds = new Set(company.public_records.map(record => record.source_id));
    const sourceNotes = rowsFor(analysis, 'source_notes').filter(note => {
      const knownSource = sourceIds.has(note?.source_id) && typeof note?.note === 'string';
      if (!knownSource) discarded.source_notes++;
      return knownSource;
    });

    const nameForms = new Map(people.map(person => [nameKey(person.name), person.name]));
    const recentNameKeys = new Set(people.filter(recentObservation).map(person => nameKey(person.name)));
    const sameJobMinimum = largestCrew(crewEvidence);
    const recentSameJobMinimum = largestCrew(crewEvidence.filter(recentObservation));
    const hasSoloSignal = solo.some(item => item.scope === 'customer_description' && recentObservation(item));
    const reviewSignal = sameJobMinimum?.at_least >= 2 ? 'multi_worker_job_observed'
      : hasSoloSignal ? 'solo_operator_suggested' : people.length ? 'technical_work_observed' : 'insufficient';
    const reportedEmployees = company.public_records.filter(record => hasDirectStaffRange(record, 'reported_total_employees'));
    const reportedTechnicians = company.public_records.filter(record => hasDirectStaffRange(record, 'reported_field_hvac_technicians'));
    return {
      place_id: company.place_id,
      company_name: company.company_name,
      current_total_employees: datedStaffRange(reportedEmployees, asOfDate),
      current_field_hvac_technicians: datedStaffRange(reportedTechnicians, asOfDate),
      reported_total_employees: reportedEmployees,
      reported_field_hvac_technicians: reportedTechnicians,
      public_workforce_records: company.public_records,
      public_source_notes: sourceNotes,
      review_sample: { ...company.review_export, text_reviews_analyzed: company.reviews.length },
      review_observations: {
        name_forms: [...nameForms.values()],
        recent_review_name_forms: [...recentNameKeys].map(key => nameForms.get(key)),
        name_form_count: nameForms.size,
        largest_minimum_on_one_job: sameJobMinimum,
        largest_minimum_on_one_job_in_recent_reviews: recentSameJobMinimum,
        review_signal: reviewSignal,
        people,
        jobs,
        solo,
      },
      validation: { discarded },
    };
  });
}

export async function analyzeWorkforce(places, options = {}) {
  const companies = prepareWorkforceInput(places, options);
  const extraction = await extractWorkforceEvidence(companies, options);
  const asOfDate = options.asOfDate ?? new Date().toISOString().slice(0, 10);
  return {
    ...extraction,
    as_of: asOfDate,
    evidence_window_months: 24,
    companies: extraction.status === 'ok' ? assembleWorkforceReport(companies, extraction.output, { asOfDate }) : [],
  };
}
