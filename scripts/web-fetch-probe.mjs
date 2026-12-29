#!/usr/bin/env node
// Probe which access paths reach the pages that return HTTP 403/429 from a
// GitHub runner IP during the BFCL v4 web_search arm. Diagnostic only: it
// prints status and size for each variant and never writes a report.

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36';
const DESCRIPTIVE_UA = 'OperonBenchmark/1.0 (https://github.com/AgentiX-E/operon; '
  + 'benchmark@agentix-e.invalid) node-fetch';

const targets = [
  ['wiki-chrome', 'https://en.wikipedia.org/wiki/Bangkok', CHROME_UA],
  ['wiki-descriptive', 'https://en.wikipedia.org/wiki/Bangkok', DESCRIPTIVE_UA],
  ['wiki-mobile-chrome', 'https://en.m.wikipedia.org/wiki/Bangkok', CHROME_UA],
  ['wiki-rest-summary', 'https://en.wikipedia.org/api/rest_v1/page/summary/Bangkok', CHROME_UA],
  ['wiki-action-extracts',
    'https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&titles=Bangkok',
    CHROME_UA],
  ['wiki-action-raw',
    'https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&format=json&titles=Bangkok',
    CHROME_UA],
  ['wiki-raw-path', 'https://en.wikipedia.org/w/index.php?title=Bangkok&action=raw', CHROME_UA],
  ['wikimedia-core',
    'https://api.wikimedia.org/core/v1/wikipedia/en/page/Bangkok', CHROME_UA],
  ['jina-reader', 'https://r.jina.ai/https://en.wikipedia.org/wiki/Bangkok', CHROME_UA],
  ['wikiwand', 'https://www.wikiwand.com/en/articles/Bangkok', CHROME_UA],
  ['wiki-simple', 'https://simple.wikipedia.org/wiki/Bangkok', CHROME_UA],
];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

for (const [name, url, ua] of targets) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': ua, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const body = await response.text();
    console.log(`${name} status=${response.status} bytes=${body.length} ms=${Date.now() - started}`
      + ` head=${JSON.stringify(body.slice(0, 80))}`);
  } catch (error) {
    console.log(`${name} error=${error instanceof Error ? error.message : String(error)}`
      + ` ms=${Date.now() - started}`);
  }
  await sleep(1500);
}
