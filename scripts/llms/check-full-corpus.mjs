#!/usr/bin/env node
// Checks that /llms-full.txt on a deployed docs site is still the full-text corpus (page bodies and
// code), not a page index. Mintlify generates that file; a root llms-full.txt in the repo would
// replace it, which generate-llms.mjs --check refuses. This script checks the deployed result.
// It then checks every registered platform file (llms.config.json platformFiles: <folder>llms.txt and
// <folder>llms-full.txt): each must answer 200, as text/plain, with the bytes of the repository file.
//
//   node scripts/llms/check-full-corpus.mjs --base https://www.cometchat.com/docs [--timeout 900]
//   node scripts/llms/check-full-corpus.mjs --base <preview> --wait-for llms.txt [--timeout 900]
//       first waits until <base>/llms.txt equals the local llms.txt, so the deployment under test
//       is this commit's, then checks <base>/llms-full.txt
//       Seen on 25 Dec 2026 (b9f4762e, b1f2370a): a branch's preview kept the platform files of its first push,
//       although its pages and its root llms.txt were updated. It wasn't a cache: last-modified was the first push.
//       So with --wait-for, other bytes than the repository's only warn. A wrong status or content type still fails.
//       A platform file that does not match yet is fetched again every 20 s until --timeout.
//   node scripts/llms/check-full-corpus.mjs --file <corpus.txt>   check a local copy (tests); no platform files
//   --root <dir>                                                   read the platform files from another checkout
//
// What it requires (scripts/llms/llms.config.json, fullCorpus): at least minBytes, and every sample
// line (each unique to one page's body) present. No dependencies; Node 18+.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registeredOutputs } from './generate-llms.mjs';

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

/**
 * Returns a list of problems with a served platform file; empty means it is the repository file.
 * `served` = { status, contentType, body: Buffer }; `expected` = the repository bytes, or null when the file is absent.
 */
export function checkServedFile(name, served, expected) {
  if (expected === null) return [`${name} is registered but not in the repository: run node scripts/llms/generate-llms.mjs`];
  if (served.status !== 200) return [`${name} returned ${served.status}`];
  const problems = [];
  const type = served.contentType ?? '';
  if (!/^text\/plain(;|$)/i.test(type.trim())) problems.push(`${name} is served as ${type || 'no content type'}, not text/plain`);
  if (!served.body.equals(expected)) {
    let at = 0;
    while (at < served.body.length && at < expected.length && served.body[at] === expected[at]) at++;
    problems.push(`${name} differs from the repository file: ${served.body.length} bytes served, ${expected.length} in the repository, first difference at byte ${at}`);
  }
  return problems;
}

/** Whether a problem from checkServedFile is only that the served bytes are not the repository's. */
export const isByteDifference = (problem) => / differs from the repository file: /.test(problem);

async function get(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
  return { status: res.status, text: await res.text() };
}

async function getBytes(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
  const cache = ['age', 'cache-control', 'cf-cache-status', 'x-vercel-cache', 'x-cache', 'etag', 'last-modified']
    .filter((h) => res.headers.has(h)).map((h) => `${h}: ${res.headers.get(h)}`).join(', ');
  return { status: res.status, contentType: res.headers.get('content-type'), cache, body: Buffer.from(await res.arrayBuffer()) };
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(arg('--root') ?? path.join(here, '..', '..'));
  const config = JSON.parse(fs.readFileSync(arg('--config') ?? path.join(here, 'llms.config.json'), 'utf8'));
  let text;
  const platform = [];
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
    // A deployment can serve the new llms.txt a little before the other files (and production can be mid-deploy),
    // so a platform file that does not match yet is fetched again until the deadline.
    for (const name of registeredOutputs(config)) {
      const file = path.join(root, name);
      const expected = fs.existsSync(file) ? fs.readFileSync(file) : null;
      let found;
      for (;;) {
        const served = await getBytes(`${base}/${name}`).catch((e) => ({ status: `no answer (${e.message})`, contentType: null, body: Buffer.alloc(0) }));
        found = checkServedFile(name, served, expected);
        if (!found.length || expected === null || Date.now() >= deadline) break;
        console.log(`${base}/${name} does not match yet (${found[0]}; ${served.cache || 'no cache headers'}); retrying`);
        await new Promise((ok) => setTimeout(ok, 20000));
      }
      platform.push(...found);
      console.log(`${name}: ${found.length ? 'does not match' : `200 text/plain, ${expected.length} bytes, equal to the repository file`}`);
    }
  }
  // A preview can keep the platform files of its branch's first push (see the top), so there a byte difference only
  // warns. Production has to serve the repository's files.
  const preview = arg('--wait-for') !== undefined;
  const warnings = platform.filter((p) => preview && isByteDifference(p));
  const problems = [...checkCorpus(text, config.fullCorpus), ...platform.filter((p) => !warnings.includes(p))];
  for (const w of warnings) console.log(`::warning::${w} (a preview can keep the files of the branch's first push; the run on production fails on this)`);
  for (const p of problems) console.error(`error: ${p}`);
  console.log(`llms-full.txt: ${Buffer.byteLength(text, 'utf8')} bytes, ${(config.fullCorpus?.samples ?? []).length} sample pages checked; ${registeredOutputs(config).length && !arg('--file') ? `${registeredOutputs(config).length} platform file(s) checked; ` : ''}${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
