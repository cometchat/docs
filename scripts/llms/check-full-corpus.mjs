#!/usr/bin/env node
// Checks that /llms-full.txt on a deployed docs site is still the full-text corpus (page bodies and
// code), not a page index. Mintlify generates that file; a root llms-full.txt in the repo would
// replace it, which generate-llms.mjs --check refuses. This script checks the deployed result.
//
//   node scripts/llms/check-full-corpus.mjs --base https://www.cometchat.com/docs
//   node scripts/llms/check-full-corpus.mjs --base <preview> --wait-for llms.txt [--timeout 900]
//       first waits until <base>/llms.txt equals the local llms.txt, so the deployment under test
//       is this commit's, then checks <base>/llms-full.txt
//   node scripts/llms/check-full-corpus.mjs --file <corpus.txt>   check a local copy (tests)
//
// What it requires (scripts/llms/llms.config.json, fullCorpus): at least minBytes, and every sample
// line (each unique to one page's body) present. No dependencies; Node 18+.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Returns a list of problems with a corpus; empty means it holds the page bodies. */
export function checkCorpus(text, fullCorpus) {
  const problems = [];
  const bytes = Buffer.byteLength(text ?? '', 'utf8');
  const min = fullCorpus?.minBytes ?? 0;
  if (bytes < min) problems.push(`llms-full.txt is ${bytes} bytes, below ${min}: it is not the full-text corpus (a page index is about 0.4 MB)`);
  for (const s of fullCorpus?.samples ?? []) {
    if (!text.includes(s.text)) problems.push(`llms-full.txt lacks the body of /${s.page}: "${s.text}" is missing`);
  }
  return problems;
}

async function get(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
  return { status: res.status, text: await res.text() };
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..', '..');
  const config = JSON.parse(fs.readFileSync(arg('--config') ?? path.join(here, 'llms.config.json'), 'utf8'));
  let text;
  if (arg('--file')) {
    text = fs.readFileSync(arg('--file'), 'utf8');
  } else {
    const base = (arg('--base') ?? config.baseUrl).replace(/\/$/, '');
    const waitFor = arg('--wait-for');
    const deadline = Date.now() + Number(arg('--timeout') ?? 900) * 1000;
    if (waitFor) {
      const want = fs.readFileSync(path.resolve(root, waitFor), 'utf8');
      for (;;) {
        const r = await get(`${base}/llms.txt`).catch((e) => ({ status: 0, text: String(e) }));
        if (r.status === 200 && r.text === want) break;
        if (Date.now() > deadline) {
          console.error(`error: ${base}/llms.txt never matched the local ${waitFor} (last status ${r.status}); the deployment of this commit was not found`);
          process.exit(1);
        }
        await new Promise((ok) => setTimeout(ok, 20000));
      }
      console.log(`${base} serves this commit's llms.txt`);
    }
    // A fresh preview can serve the new llms.txt a little before Mintlify has generated
    // llms-full.txt (seen on f6cf824e: 404, then 200 a minute later). When waiting for a
    // deployment, keep retrying until the same deadline; a production run fails at once.
    let r;
    for (;;) {
      r = await get(`${base}/llms-full.txt`).catch((e) => ({ status: 0, text: String(e) }));
      if (r.status === 200 || !waitFor || Date.now() > deadline) break;
      console.log(`${base}/llms-full.txt returned ${r.status}; retrying`);
      await new Promise((ok) => setTimeout(ok, 20000));
    }
    if (r.status !== 200) { console.error(`error: ${base}/llms-full.txt returned ${r.status}`); process.exit(1); }
    text = r.text;
  }
  const problems = checkCorpus(text, config.fullCorpus);
  for (const p of problems) console.error(`error: ${p}`);
  console.log(`llms-full.txt: ${Buffer.byteLength(text, 'utf8')} bytes, ${(config.fullCorpus?.samples ?? []).length} sample pages checked; ${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
