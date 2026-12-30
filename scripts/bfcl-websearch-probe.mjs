// Deterministic, zero-LLM probes for the BFCL v4 web_search harness.
//
// Three measurements inform harness configuration without spending model
// budget:
//   1. fetch  - how Wikipedia responds to a disguised browser User-Agent
//               versus an identifiable crawler User-Agent at several request
//               intervals (Wikimedia's User-Agent policy asks clients to be
//               identifiable and to honour rate limits).
//   2. content- where the ground-truth answer appears inside the rendered text
//               of the ground-truth source page, so the content cap can be set
//               from evidence instead of a guess.
//   3. recall - top-10 source recall of each SearXNG engine candidate and of
//               reciprocal-rank fusion over their result lists for the dataset
//               sub-questions.
//
// The script reads only the pinned official dataset files and exits 0 even
// when individual probes fail; the report records what was measured.

import fs from 'node:fs';
import path from 'node:path';

const root = process.env.BFCL_ROOT ?? '/tmp/bfcl-web-search';
const outFile = process.env.PROBE_OUT ?? 'bfcl-websearch-probe.json';
const searxngUrl = (process.env.OPERON_SEARXNG_URL ?? '').trim();
const fetchLimit = Number(process.env.PROBE_FETCH_URLS ?? '12');
const contentLimit = Number(process.env.PROBE_CONTENT_URLS ?? '20');
const recallLimit = Number(process.env.PROBE_RECALL_QUERIES ?? '60');
const probeEngines = (process.env.PROBE_ENGINES ?? 'duckduckgo,bing,brave,google,startpage,yahoo,mojeek,qwant')
  .split(',').map((name) => name.trim()).filter((name) => name !== '');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36';
const COMPLIANT_UA = 'OperonBenchmark/0.1 (https://github.com/AgentiX-E/operon; '
  + 'operon-benchmark@agentix-e.dev) node';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

const answers = readJsonLines(path.join(root, 'possible_answer', 'BFCL_v4_web_search.json'));

const sourceEntries = [];
for (const row of answers) {
  for (const entry of row.source ?? []) {
    if (typeof entry?.source !== 'string' || !/^https?:\/\//.test(entry.source)) continue;
    sourceEntries.push({
      id: row.id,
      url: entry.source.replace(/#:~:.*$/, ''),
      subquestion: entry.subquestion ?? '',
      answer: entry.answer ?? '',
      groundTruth: row.ground_truth ?? [],
    });
  }
}
const uniqueSources = [];
const seenUrl = new Set();
for (const entry of sourceEntries) {
  if (seenUrl.has(entry.url)) continue;
  seenUrl.add(entry.url);
  uniqueSources.push(entry);
}
const wikipediaSources = uniqueSources.filter((entry) => /wikipedia\.org/.test(entry.url));
const otherSources = uniqueSources.filter((entry) => !/wikipedia\.org/.test(entry.url));

function pick(list, count) {
  return list.slice(0, Math.max(0, count));
}

async function timedFetch(url, headers, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    const body = await response.text();
    return {
      status: response.status, body, error: null, ms: Date.now() - started,
      retryAfter: response.headers.get('retry-after'),
    };
  } catch (error) {
    return { status: 0, body: '', error: error instanceof Error ? error.message : String(error), ms: Date.now() - started, retryAfter: null };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeStatuses(results) {
  const statuses = {};
  let errors = 0;
  let totalMs = 0;
  let bodyChars = 0;
  for (const result of results) {
    if (result.error !== null || result.status === 0) {
      errors += 1;
      statuses.error = (statuses.error ?? 0) + 1;
      continue;
    }
    statuses[result.status] = (statuses[result.status] ?? 0) + 1;
    totalMs += result.ms;
    bodyChars += result.body.length;
  }
  const ok = results.filter((result) => result.error === null && result.status >= 200 && result.status < 300).length;
  return {
    requests: results.length, ok, errors, statuses,
    avgMs: results.length === 0 ? 0 : Math.round(totalMs / Math.max(1, results.length)),
    avgBodyChars: results.length === 0 ? 0 : Math.round(bodyChars / Math.max(1, results.length)),
  };
}

async function fetchProbe() {
  const wiki = pick(wikipediaSources, Math.max(4, Math.floor(fetchLimit * 0.75)));
  const other = pick(otherSources, Math.max(2, fetchLimit - wiki.length));
  const urls = [...wiki.map((entry) => entry.url), ...other.map((entry) => entry.url)];
  const configs = [
    { name: 'browser-ua-interval-0', ua: BROWSER_UA, intervalMs: 0 },
    { name: 'compliant-ua-interval-0', ua: COMPLIANT_UA, intervalMs: 0 },
    { name: 'compliant-ua-interval-500', ua: COMPLIANT_UA, intervalMs: 500 },
    { name: 'compliant-ua-interval-2000', ua: COMPLIANT_UA, intervalMs: 2000 },
  ];
  const out = [];
  for (const config of configs) {
    const results = [];
    for (const url of urls) {
      const result = await timedFetch(url, {
        'user-agent': config.ua,
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      });
      results.push({ url, ...result });
      if (config.intervalMs > 0) await sleep(config.intervalMs);
    }
    const wikiResults = results.slice(0, wiki.length);
    const otherResults = results.slice(wiki.length);
    out.push({
      config: config.name,
      uaKind: config.ua === BROWSER_UA ? 'browser' : 'compliant',
      intervalMs: config.intervalMs,
      all: summarizeStatuses(results),
      wikipedia: summarizeStatuses(wikiResults),
      other: summarizeStatuses(otherResults),
    });
  }
  // Endpoint fallbacks on two Wikipedia pages when the canonical page fails.
  const endpoints = [];
  for (const entry of pick(wikipediaSources, 2)) {
    const parsed = new URL(entry.url);
    if (parsed.hostname !== 'en.wikipedia.org' || !parsed.pathname.startsWith('/wiki/')) continue;
    const title = decodeURIComponent(parsed.pathname.slice('/wiki/'.length));
    const variants = [
      { kind: 'canonical', url: entry.url },
      { kind: 'rest-summary', url: `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}` },
      { kind: 'action-raw', url: `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title.replaceAll('_', ' '))}&action=raw` },
      { kind: 'api-extracts', url: `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&titles=${encodeURIComponent(title.replaceAll('_', ' '))}` },
    ];
    for (const variant of variants) {
      const result = await timedFetch(variant.url, { 'user-agent': COMPLIANT_UA, accept: '*/*' });
      endpoints.push({ page: entry.url, kind: variant.kind, status: result.status, chars: result.body.length, error: result.error });
      await sleep(1500);
    }
  }
  return { urls: urls.length, wikipediaUrls: wiki.length, configs: out, endpoints };
}

function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    // Decode named entities before the ampersand so "&amp;lt;" stays literal.
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function contentProbe() {
  const candidates = [...pick(wikipediaSources, Math.max(4, Math.floor(contentLimit * 0.6))),
    ...pick(otherSources, Math.max(2, contentLimit - Math.floor(contentLimit * 0.6)))];
  const pages = [];
  for (const entry of candidates) {
    const targets = [entry.answer, ...entry.groundTruth].filter((value) => typeof value === 'string' && value.trim().length >= 2);
    const result = await timedFetch(entry.url, {
      'user-agent': COMPLIANT_UA,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    }, 20000);
    if (result.error !== null || result.status < 200 || result.status >= 300) {
      pages.push({ url: entry.url, status: result.status, error: result.error, textChars: 0, offset: null });
      await sleep(1000);
      continue;
    }
    const text = htmlToText(result.body);
    const lower = text.toLowerCase();
    let offset = null;
    let found = null;
    for (const target of targets) {
      const at = lower.indexOf(target.toLowerCase());
      if (at !== -1 && (offset === null || at < offset)) {
        offset = at;
        found = target;
      }
    }
    pages.push({
      url: entry.url, status: result.status, bodyChars: result.body.length, textChars: text.length,
      offset, found, foundAt8000: offset !== null && offset < 8000,
      foundAt16000: offset !== null && offset < 16000, foundAt24000: offset !== null && offset < 24000,
    });
    await sleep(1000);
  }
  const ok = pages.filter((page) => page.status >= 200 && page.status < 300);
  const located = ok.filter((page) => page.offset !== null);
  return {
    pages,
    summary: {
      attempted: pages.length, ok: ok.length, answerLocated: located.length,
      foundWithin8000: ok.filter((page) => page.foundAt8000).length,
      foundWithin16000: ok.filter((page) => page.foundAt16000).length,
      foundWithin24000: ok.filter((page) => page.foundAt24000).length,
      medianTextChars: ok.length === 0 ? 0 : [...ok].map((page) => page.textChars).sort((a, b) => a - b)[Math.floor(ok.length / 2)],
    },
  };
}

function normalizeUrlPattern(pattern) {
  const parsed = new URL(pattern);
  return {
    host: parsed.hostname.replace(/^www\./, '').toLowerCase(),
    path: parsed.pathname.replace(/\/+$/, '').toLowerCase(),
  };
}

function resultMatches(expected, url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    const hostMatches = host === expected.host || host.endsWith(`.${expected.host}`) || expected.host.endsWith(`.${host}`);
    if (!hostMatches) return false;
    if (expected.host === 'wikipedia.org' || expected.host.endsWith('.wikipedia.org')) {
      const expectedTitle = expected.path.split('/wiki/')[1] ?? '';
      const actualTitle = parsed.pathname.split('/wiki/')[1] ?? '';
      if (expectedTitle === '') return true;
      return actualTitle.toLowerCase().replace(/\/+$/, '') === expectedTitle;
    }
    return parsed.pathname.toLowerCase().includes(expected.path) || expected.path.includes(parsed.pathname.toLowerCase());
  } catch {
    return false;
  }
}

async function searxngSearch(engine, query) {
  const url = `${searxngUrl}/search?q=${encodeURIComponent(query)}&engines=${encodeURIComponent(engine)}&format=json&language=all`;
  const result = await timedFetch(url, { accept: 'application/json' }, 15000);
  if (result.error !== null || result.status !== 200) return { ok: false, hits: [], error: result.error ?? `status ${result.status}`, unresponsive: [] };
  try {
    const payload = JSON.parse(result.body);
    const hits = Array.isArray(payload.results) ? payload.results.map((hit) => hit.url).filter((u) => typeof u === 'string') : [];
    const unresponsive = Array.isArray(payload.unresponsive_engines) ? payload.unresponsive_engines : [];
    return { ok: true, hits, unresponsive };
  } catch (error) {
    return { ok: false, hits: [], error: String(error), unresponsive: [] };
  }
}

function rrfFuse(lists, limit = 10, k = 60) {
  const scores = new Map();
  const seen = new Map();
  for (const list of lists) {
    list.slice(0, limit).forEach((url, index) => {
      scores.set(url, (scores.get(url) ?? 0) + 1 / (k + index + 1));
      if (!seen.has(url)) seen.set(url, index);
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([url]) => url);
}

async function recallProbe() {
  if (searxngUrl === '') return { skipped: true, reason: 'no SearXNG URL configured' };
  const queries = [];
  const seen = new Set();
  for (const entry of sourceEntries) {
    const query = entry.subquestion.trim();
    if (query === '' || seen.has(query)) continue;
    seen.add(query);
    queries.push({ query, expected: normalizeUrlPattern(entry.url), url: entry.url });
    if (queries.length >= recallLimit) break;
  }
  const engines = probeEngines;
  const perEngine = Object.fromEntries(engines.map((engine) => [engine, {
    ok: 0, failed: 0, noResults: 0, hits: 0, recall: 0, recalls: [], totalHits: 0, unresponsive: {}, sampleUrls: [],
  }]));
  const rrf = { ok: 0, recall: 0, recalls: [] };
  const records = [];
  for (const item of queries) {
    const lists = [];
    for (const engine of engines) {
      const outcome = await searxngSearch(engine, item.query);
      const bucket = perEngine[engine];
      if (!outcome.ok) {
        bucket.failed += 1;
        lists.push([]);
        continue;
      }
      bucket.ok += 1;
      bucket.hits += outcome.hits.length;
      bucket.totalHits += outcome.hits.length;
      if (outcome.hits.length === 0) bucket.noResults += 1;
      for (const engine of outcome.unresponsive) {
        const key = JSON.stringify(engine).slice(0, 120);
        bucket.unresponsive[key] = (bucket.unresponsive[key] ?? 0) + 1;
      }
      if (bucket.sampleUrls.length < 6) {
        for (const url of outcome.hits.slice(0, 2)) bucket.sampleUrls.push(url.slice(0, 140));
      }
      const top10 = outcome.hits.slice(0, 10);
      lists.push(top10);
      const hit = top10.some((url) => resultMatches(item.expected, url));
      if (hit) bucket.recall += 1;
      bucket.recalls.push(hit ? 1 : 0);
    }
    const fused = rrfFuse(lists, 10, 60);
    const fusedHit = fused.some((url) => resultMatches(item.expected, url));
    rrf.recalls.push(fusedHit ? 1 : 0);
    if (fusedHit) rrf.recall += 1;
    records.push({ query: item.query, url: item.url, hitCounts: Object.fromEntries(engines.map((engine, index) => [engine, lists[index].length])), topUrls: records.length < 5 ? Object.fromEntries(engines.map((engine, index) => [engine, lists[index].slice(0, 3)])) : null, hit: Object.fromEntries(engines.map((engine, index) => [engine, lists[index].some((url) => resultMatches(item.expected, url))])), fused: fusedHit });
  }
  const summarize = (bucket) => ({
    recallAt10: bucket.recalls.length === 0 ? null : bucket.recall / bucket.recalls.length,
    hits: bucket.recall, of: bucket.recalls.length, ok: bucket.ok, failed: bucket.failed,
    noResults: bucket.noResults ?? 0, totalHits: bucket.totalHits ?? 0,
    unresponsive: bucket.unresponsive ?? {}, sampleUrls: bucket.sampleUrls ?? [],
  });
  return {
    queries: queries.length,
    engines: Object.fromEntries(engines.map((engine) => [engine, summarize(perEngine[engine])])),
    rrf: summarize(rrf),
    records,
  };
}

const report = {
  schema: 'operon.benchmark.bfcl-websearch-probe/v1',
  generatedAt: new Date().toISOString(),
  settings: { fetchLimit, contentLimit, recallLimit, searxng: searxngUrl !== '' },
  fetch: null,
  content: null,
  recall: null,
  errors: [],
};

for (const [name, run] of [['fetch', fetchProbe], ['content', contentProbe], ['recall', recallProbe]]) {
  try {
    report[name] = await run();
    console.log(`probe ${name} complete`);
  } catch (error) {
    report.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`probe ${name} failed`, error);
  }
}

fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);

const lines = ['# BFCL web_search deterministic probes', ''];
if (report.fetch !== null) {
  lines.push('## Fetch status matrix', '', '| config | requests | ok | errors | statuses | wikipedia ok/errors | other ok/errors |', '|---|---|---|---|---|---|---|');
  const fmt = (values) => Object.entries(values).map(([key, value]) => `${key}×${value}`).join(', ') || '—';
  for (const entry of report.fetch.configs) {
    lines.push(`| ${entry.config} | ${entry.all.requests} | ${entry.all.ok} | ${entry.all.errors} | ${fmt(entry.all.statuses)} | ${entry.wikipedia.ok}/${entry.wikipedia.errors} | ${entry.other.ok}/${entry.other.errors} |`);
  }
  lines.push('', 'Endpoints:', '');
  for (const entry of report.fetch.endpoints) {
    lines.push(`- ${entry.kind} ${entry.page}: status ${entry.status}, chars ${entry.chars}${entry.error ? `, error ${entry.error}` : ''}`);
  }
  lines.push('');
}
if (report.content !== null) {
  lines.push('## Content position', '', '| summary | value |', '|---|---|');
  for (const [key, value] of Object.entries(report.content.summary)) lines.push(`| ${key} | ${value} |`);
  lines.push('', '| url | status | textChars | answer offset | found@8k | found@16k | found@24k |', '|---|---|---|---|---|---|---|');
  for (const page of report.content.pages) {
    lines.push(`| ${page.url.slice(0, 110)} | ${page.status} | ${page.textChars} | ${page.offset ?? '—'} | ${page.foundAt8000 ?? '—'} | ${page.foundAt16000 ?? '—'} | ${page.foundAt24000 ?? '—'} |`);
  }
  lines.push('');
}
if (report.recall !== null) {
  lines.push('## Search recall@10', '');
  if (report.recall.skipped) lines.push(`skipped: ${report.recall.reason}`);
  else {
    lines.push('| engine | recall@10 | hits/of | ok | failed |', '|---|---|---|---|---|');
    for (const [name, value] of Object.entries(report.recall.engines)) {
      lines.push(`| ${name} | ${value.recallAt10 === null ? '—' : value.recallAt10.toFixed(3)} | ${value.hits}/${value.of} | ${value.ok} | ${value.failed} |`);
    }
    lines.push(`| rrf | ${report.recall.rrf.recallAt10 === null ? '—' : report.recall.rrf.recallAt10.toFixed(3)} | ${report.recall.rrf.hits}/${report.recall.rrf.of} | — | — |`);
  }
  lines.push('');
}
if (report.errors.length > 0) lines.push('errors:', ...report.errors.map((line) => `- ${line}`), '');
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
