#!/usr/bin/env node
// Probe Wikimedia rate-limit dynamics from a GitHub runner IP: how many
// sequential page requests succeed before HTTP 429, whether Retry-After is
// sent, how long the block lasts, and which alternative endpoints still answer
// while the HTML path is blocked. Diagnostic only.

const CHROME_UA = 'Mozilla/5.0 (Windows NT 22.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function probe(label, url, ua = CHROME_UA) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': ua, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
    const body = await response.text();
    const retryAfter = response.headers.get('retry-after');
    console.log(`P2 ${label} status=${response.status} bytes=${body.length} ms=${Date.now() - started}`
      + ` retry-after=${retryAfter === null ? 'none' : retryAfter}`);
    return response.status;
  } catch (error) {
    console.log(`P2 ${label} error=${error instanceof Error ? error.message : String(error)}`
      + ` ms=${Date.now() - started}`);
    return 0;
  }
}

const titles = ['Bangkok', 'Chiang_Mai', 'Phuket', 'Krabi', 'Pattaya', 'Ayutthaya',
  'Sukhothai', 'Chiang_Rai', 'Hat_Yai', 'Surat_Thani'];

let okCount = 0;
for (let i = 0; i < titles.length; i += 1) {
  const status = await probe(`burst-${i}-${titles[i]}`, `https://en.wikipedia.org/wiki/${titles[i]}`);
  if (status === 200) okCount += 1;
  else break;
  await sleep(700);
}
console.log(`P2 burst-summary ok=${okCount}`);

await sleep(5000);
await probe('after5-wiki', 'https://en.wikipedia.org/wiki/Bangkok');
await probe('after5-rest-html', 'https://en.wikipedia.org/api/rest_v1/page/html/Bangkok');
await probe('after5-rest-summary', 'https://en.wikipedia.org/api/rest_v1/page/summary/Bangkok');
await probe('after5-mobile', 'https://en.m.wikipedia.org/wiki/Bangkok');

await sleep(15000);
await probe('after20-wiki', 'https://en.wikipedia.org/wiki/Bangkok');

await sleep(30000);
await probe('after50-wiki', 'https://en.wikipedia.org/wiki/Bangkok');

await probe('jina', 'https://r.jina.ai/https://en.wikipedia.org/wiki/Bangkok');
