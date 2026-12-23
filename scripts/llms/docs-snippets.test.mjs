// npm ci --prefix scripts/llms && node --test scripts/llms/docs-snippets.test.mjs
//
// The docs-snippets job end to end: throwaway Git repositories stand in for `main`, the pull request and GitHub's
// test merge, and run-docs-snippets.mjs runs as a subprocess. Synthetic pages only. Seeded SENSITIVE / SECRET
// markers in paths, code, keys and links must never reach the output.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256, loadConfig } from './check-snippets.mjs';
import { compareBaselines, parseBaseline, serialize, BASELINE_PATH, META_PATH, OPAQUE_REASON } from './snippet-baseline.mjs';
import { trustFor, parseAnchor, ANCHOR_PATH, WORKFLOW_PATH, SHARED_REFERENCES, BOOTSTRAP_PR } from './run-docs-snippets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const CLI = path.join(HERE, 'run-docs-snippets.mjs');
const BASELINE_CLI = path.join(HERE, 'snippet-baseline.mjs');
const T = '```';
const SDK = '@cometchat/chat-sdk-javascript';
const page = (...lines) => `${lines.join('\n')}\n`;
const H = (c, n = 64) => c.repeat(n);
const config = loadConfig();

// ------------------------------------------------------------------------------------------------- repositories

const PUBLIC = page('# Public', '', '## Overview', '', `${T}ts`, 'console.log(SENSITIVE_PUBLIC_NAME);', T, '', `${T}ts`, 'const fine = 1;', T);
const PUBLIC_FIXED = page('# Public', '', '## Overview', '', `${T}ts`, 'const resolved = 1;', T, '', `${T}ts`, 'const fine = 1;', T);
const DOCS = `${JSON.stringify({ navigation: {}, redirects: [{ source: '/sdk/javascript/old-page', destination: '/sdk/javascript/public-page' }] })}\n`;
const BASE_FILES = {
  'README.md': 'docs\n',
  'docs.json': DOCS,
  'sdk/javascript/public-page.mdx': PUBLIC,
  'sdk/javascript/hidden-area.mdx': page('# Hidden', `${T}ts`, 'SECRET_ONE; SECRET_TWO;', T),
  'sdk/javascript/2.0/old.mdx': page(`${T}ts`, 'SENSITIVE_OLD_TWO;', T),
  'sdk/javascript/3.0/old.mdx': page(`${T}ts`, 'SENSITIVE_OLD_THREE;', T),
};

/** A repository whose commits are written through a private index, so the work tree never changes. */
function makeRepo(prefix = 'docs-snippets-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const g = (args, extra = {}) => execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...env, ...extra.env }, input: extra.input }).trim();
  g(['init', '-q', '-b', 'main']);
  let n = 0;
  /** A commit on `parents` (none for a root) with `files` written (`null` deletes). Returns its SHA. */
  const commit = (parents, files, message = 'change') => {
    const index = path.join(root, `index-${n += 1}`);
    const ienv = { env: { GIT_INDEX_FILE: index } };
    if (parents.length) g(['read-tree', parents[0]], ienv);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) g(['update-index', '--force-remove', file], ienv);
      else g(['update-index', '--add', '--cacheinfo', `100644,${g(['hash-object', '-w', '--stdin'], { input: text })},${file}`], ienv);
    }
    const tree = g(['write-tree'], ienv);
    return g(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message]);
  };
  /** GitHub's test merge of `head` into `base`: two parents, the base first. */
  const merge = (base, head) => {
    const tree = g(['merge-tree', '--write-tree', base, head]).split('\n')[0];
    return g(['commit-tree', tree, '-p', base, '-p', head, '-m', 'test merge']);
  };
  const show = (rev, file) => g(['show', `${rev}:${file}`]);
  return { root, repo, g, commit, merge, show };
}

const classifier = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-snippets-classifier-'));
  const file = path.join(dir, 'classify');
  fs.writeFileSync(file, `#!${process.execPath}\nlet s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {items}=JSON.parse(s);`
    + `process.stdout.write(JSON.stringify({opaque:items.filter(i=>i.path.includes('hidden-area')||i.texts.some(t=>t.includes('SECRET'))).map(i=>i.id)}));});\n`);
  fs.chmodSync(file, 0o755);
  return file;
})();

/** The baseline and metadata captured at `rev`, as the maintainers' capture writes them. */
function capture(t, rev) {
  const out = path.join(t.root, `capture-${rev}.jsonl`);
  const meta = path.join(t.root, `capture-${rev}.json`);
  const r = spawnSync(process.execPath, [BASELINE_CLI, 'capture', '--repo', t.repo, '--source-ref', rev, '--classifier', classifier, '--output', out, '--meta', meta], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { jsonl: fs.readFileSync(out, 'utf8'), meta: fs.readFileSync(meta, 'utf8') };
}

const anchorText = ({ digest, commit, bootstrapDigest = digest, artifact = BASELINE_PATH, extra = {} }) => `${JSON.stringify({
  version: 1,
  sets: { snippets: { artifact, sha256: digest, bootstrap: { commit, sha256: bootstrapDigest } }, ...extra },
}, null, 2)}\n`;

const setFiles = ({ jsonl, meta }) => ({ [BASELINE_PATH]: jsonl, [META_PATH]: meta });

/**
 * The shared history. `main` is M0 (pages, no baseline, no anchor) then M1 (an unrelated change). The bootstrap
 * pull request is C (the capture) then A (the anchor), on M0. `landed` is `main` after a merge commit of it.
 */
let history = null;
function bootstrapHistory() {
  if (history) return history;
  const t = makeRepo();
  const m0 = t.commit([], BASE_FILES, 'pages');
  const set = capture(t, m0);
  const digest = sha256(set.jsonl);
  const c = t.commit([m0], setFiles(set), 'capture');
  const a = t.commit([c], { [ANCHOR_PATH]: anchorText({ digest, commit: c }) }, 'anchor');
  const m1 = t.commit([m0], { 'README.md': 'docs, again\n' }, 'unrelated');
  t.g(['update-ref', 'refs/heads/m1', m1]);
  const landed = t.merge(m1, a);
  t.g(['update-ref', 'refs/heads/landed', landed]);
  // The set once the public page's failure is fixed, captured as a removal would commit it.
  const fixedPages = t.commit([m0], { 'sdk/javascript/public-page.mdx': PUBLIC_FIXED }, 'fixed');
  const reduced = capture(t, fixedPages);
  history = { t, m0, m1, c, a, landed, set, digest, reduced, reducedDigest: sha256(reduced.jsonl) };
  return history;
}

// ------------------------------------------------------------------------------------------------- the job

const STDOUT = /^(trust_path=(base|bootstrap)|relevant=(true|false)|tests=(true|false)|anchor_digest_mismatch [a-z][a-z0-9-]* [0-9a-f]{64}|(new_failure|new_diagnostic|stale_exception|added_exception|altered_exception) [0-9a-f]{64}( [0-9a-f]{64})?( sdk\/javascript\/public-page\.mdx:\d+)?)$/;
const STDERR = /^docs-snippets: (changed \d+, relevant \d+, tests (yes|no)|nothing relevant changed|index not applicable|ok, \d+ failures match the baseline|\d+ violations|error [a-z_]+)$/;
const SEEDED = ['SENSITIVE', 'SECRET', 'hidden-area', 'onConnecting', 'notAFixture', 'not-installed', 'currentUser', 'Cannot find', 'implicitly'];

/** No seeded text, path, message or stack in any output, and every line in a fixed form. */
function assertSafe(r) {
  for (const text of [r.stdout, r.stderr]) {
    for (const word of SEEDED) assert.ok(!text.includes(word), `output leaked ${word}`);
    assert.doesNotMatch(text, /at \S+ \(|Error:|\/tmp|\/var\/|\.mdx:\d+:\d+/);
  }
  for (const line of r.stdout.split('\n').filter(Boolean)) assert.match(line, STDOUT);
  for (const line of r.stderr.split('\n').filter(Boolean)) assert.match(line, STDERR);
}

function job(t, { base, head, prHead, repository = BOOTSTRAP_PR.repository, pr = BOOTSTRAP_PR.number, route = false, args = null }) {
  const argv = args ?? [...(route ? ['--route'] : []), '--base', base, '--head', head, '--pr-head', prHead, '--repository', repository, '--pull-request', String(pr)];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, '--repo', t.repo, ...argv], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const r = { status: error ? error.code : 0, stdout, stderr };
      assertSafe(r);
      resolve(r);
    });
  });
}

/** Open a pull request on `base` with `files` and run the job on its test merge. */
async function pr(t, base, files, options = {}) {
  const prHead = options.prHead ?? t.commit([options.from ?? base], files, 'pull request');
  return job(t, { base, head: t.merge(base, prHead), prHead, ...options });
}

const kinds = (r) => r.stdout.split('\n').filter(Boolean).filter((l) => !l.startsWith('trust_path=')).map((l) => l.split(' ')[0]);
const errorOf = (r) => r.stderr.match(/error ([a-z_]+)/)?.[1] ?? null;
const pathOf = (r) => r.stdout.match(/^trust_path=(\w+)$/m)?.[1] ?? null;

// ------------------------------------------------------------------------------------------------- routing [CA1]

describe('routing', { concurrency: true }, () => {
  const t = makeRepo();
  const base = t.commit([], {
    ...BASE_FILES,
    'sdk/javascript/imports.mdx': page('import Shared from "/snippets/shared/imported.mdx";', '', '# Imports', '', '<Shared />'),
    'snippets/shared/imported.mdx': 'Shared text.\n',
    'snippets/shared/unused.mdx': 'Other text.\n',
    'ui-kit/react/page.mdx': '# UI Kit\n',
  }, 'base');
  const cases = [
    ['a corpus page', { 'sdk/javascript/new.mdx': '# New\n' }, true, false],
    ['an old-version page', { 'sdk/javascript/2.0/old.mdx': '# Old\n' }, true, false],
    ['the tooling', { 'scripts/llms/README.md': 'x\n' }, true, true],
    ['the workflow', { [WORKFLOW_PATH]: 'name: x\n' }, true, true],
    ['docs.json', { 'docs.json': '{}\n' }, true, false],
    ...SHARED_REFERENCES.map((ref) => [`the shared reference ${ref}`, { [ref]: '# Ref\n' }, true, false]),
    ['a snippet a corpus page imports', { 'snippets/shared/imported.mdx': 'Changed.\n' }, true, false],
    ['a snippet no corpus page imports', { 'snippets/shared/unused.mdx': 'Changed.\n' }, false, false],
    ['an unrelated page', { 'ui-kit/react/page.mdx': '# Changed\n' }, false, false],
    ['a corpus page renamed away', { 'sdk/javascript/public-page.mdx': null, 'guides/public-page.mdx': PUBLIC }, true, false],
    ['a corpus page deleted', { 'sdk/javascript/hidden-area.mdx': null }, true, false],
  ];
  for (const [name, files, relevant, tests] of cases) {
    it(`${name}: relevant ${relevant}, tests ${tests}`, async () => {
      const r = await pr(t, base, files, { route: true, pr: 42 });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.stdout.trim().split('\n'), [`relevant=${relevant}`, `tests=${tests}`]);
    });
  }
  it('an unrelated PR without an anchor succeeds without reading trust data [CA19]', async () => {
    const r = await pr(t, base, { 'ui-kit/react/page.mdx': '# Again\n' }, { pr: 42 });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /nothing relevant changed/);
    assert.equal(pathOf(r), null);
  });
  it('fails closed on malformed Git input and arguments [CA1, CA19]', async () => {
    const prHead = t.commit([base], { 'sdk/javascript/new.mdx': '# New\n' });
    const head = t.merge(base, prHead);
    const args = (over) => Object.entries({ base, head, 'pr-head': prHead, repository: 'cometchat/docs', 'pull-request': '717', ...over })
      .flatMap(([k, v]) => (v === null ? [] : [`--${k}`, v]));
    const cases = [
      [args({ base: 'main' }), 'invalid_arguments'],
      [args({ head: H('a', 39) }), 'invalid_arguments'],
      [args({ 'pull-request': '0' }), 'invalid_arguments'],
      [args({ repository: 'not a repo' }), 'invalid_arguments'],
      [args({ repository: null }), 'invalid_arguments'],
      [[...args({}), '--unknown', 'x'], 'invalid_arguments'],
      [args({ head: H('e', 40) }), 'git_error'],
      // The checked commit must be the test merge of exactly this base and head.
      [args({ head: prHead }), 'checkout_mismatch'],
      [args({ 'pr-head': base }), 'checkout_mismatch'],
      [args({ base: prHead }), 'checkout_mismatch'],
    ];
    for (const [argv, code] of cases) {
      for (const route of [[], ['--route']]) {
        const r = await job(t, { args: [...route, ...argv] });
        assert.equal(r.status, 1, code);
        assert.equal(errorOf(r), code);
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------- bootstrap path [CA18, FC8]

describe('bootstrap path', { concurrency: true }, () => {
  const absent = H('9', 40);
  it('PR 717 on a base with no anchor and no baseline: the exact set passes [CA18, CA6]', async () => {
    const h = bootstrapHistory();
    const r = await job(h.t, { base: h.m1, head: h.t.merge(h.m1, h.a), prHead: h.a });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pathOf(r), 'bootstrap');
    assert.match(r.stderr, /ok, 2 failures match the baseline/);
    assert.match(r.stderr, /index not applicable/);
    // Old-version pages are never checked: their failures aren't in the set, and the job writes nothing.
    assert.ok([...parseBaseline(h.set.jsonl).values()].every((rec) => !rec.file || !/\/(2|3)\.0\//.test(rec.file)));
    assert.equal(h.t.g(['status', '--porcelain']), '');
  });
  it('another PR number, another repository, or no anchor in the tree fails [CA18]', async () => {
    const h = bootstrapHistory();
    const head = h.t.merge(h.m1, h.a);
    for (const [repository, pr] of [['cometchat/docs', 718], ['someone/docs', 717]]) {
      const r = await job(h.t, { base: h.m1, head, prHead: h.a, repository, pr });
      assert.equal(r.status, 1);
      assert.equal(errorOf(r), 'trusted_anchor_missing');
    }
    const r = await job(h.t, { base: h.m1, head: h.t.merge(h.m1, h.c), prHead: h.c });
    assert.equal(errorOf(r), 'trusted_anchor_missing');
  });
  it('a current digest that differs from the checked artifact fails and names the digest [CA18]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.m1, { [ANCHOR_PATH]: anchorText({ digest: H('a'), commit: h.c, bootstrapDigest: h.digest }) }, { from: h.a });
    assert.equal(r.status, 1);
    assert.equal(errorOf(r), 'anchor_digest_mismatch');
    assert.match(r.stdout, new RegExp(`^anchor_digest_mismatch snippets ${h.digest}$`, 'm'));
  });
  it('a resolved exception removed: passes with the bootstrap commit, fails without it [CA18]', async () => {
    const h = bootstrapHistory();
    const files = (commit) => ({
      'sdk/javascript/public-page.mdx': PUBLIC_FIXED, ...setFiles(h.reduced),
      [ANCHOR_PATH]: anchorText({ digest: h.reducedDigest, commit, bootstrapDigest: h.digest }),
    });
    const ok = await pr(h.t, h.m1, files(h.c), { from: h.a });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /ok, 1 failures match/);
    const missing = await pr(h.t, h.m1, files(absent), { from: h.a });
    assert.equal(missing.status, 1);
    assert.equal(errorOf(missing), 'trusted_base_unavailable');
  });
  it('the bootstrap commit is never needed while the artifact is the bootstrap artifact [CA18]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.m1, { [ANCHOR_PATH]: anchorText({ digest: h.digest, commit: absent }) }, { from: h.a });
    assert.equal(r.status, 0, r.stderr);
  });
  it('an artifact at the bootstrap commit with another digest fails [CA18]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.m1, {
      'sdk/javascript/public-page.mdx': PUBLIC_FIXED, ...setFiles(h.reduced),
      [ANCHOR_PATH]: anchorText({ digest: h.reducedDigest, commit: h.c, bootstrapDigest: H('b') }),
    }, { from: h.a });
    assert.equal(errorOf(r), 'trusted_anchor_mismatch');
  });
  it('an extra block or nested diagnostic beyond the bootstrap set fails, whatever the anchor says [FC8, CA14]', async () => {
    const h = bootstrapHistory();
    const records = [...parseBaseline(h.set.jsonl).values()];
    const located = records.find((r) => r.file);
    const forged = { ...located, id: H('f'), file: 'sdk/javascript/SENSITIVE_FORGED.mdx', line: 99 };
    const extraKey = records.map((r) => (r === located ? { ...r, diagnostics: [...r.diagnostics, { key: H('d'), code: 'TS2304', line: 6 }] } : r));
    for (const [name, set] of [['block', [...records, forged]], ['diagnostic', extraKey]]) {
      const jsonl = serialize(set);
      const r = await pr(h.t, h.m1, {
        [BASELINE_PATH]: jsonl, [ANCHOR_PATH]: anchorText({ digest: sha256(jsonl), commit: h.c, bootstrapDigest: h.digest }),
      }, { from: h.a });
      assert.equal(r.status, 1, name);
      assert.ok(kinds(r).includes('added_exception'), name);
    }
  });
  it('an anchor that names an earlier, narrower capture is not a bootstrap for its replacement [CA18]', async () => {
    const t = makeRepo();
    const m0 = t.commit([], { ...BASE_FILES, 'sdk/javascript/public-page.mdx': PUBLIC_FIXED }, 'pages');
    const narrow = capture(t, m0);
    const e = t.commit([m0], setFiles(narrow), 'earlier capture');
    const more = t.commit([e], { 'sdk/javascript/public-page.mdx': PUBLIC }, 'stricter pages');
    const replacement = capture(t, more);
    const c2 = t.commit([more], setFiles(replacement), 'replacement capture');
    const a = t.commit([c2], { [ANCHOR_PATH]: anchorText({ digest: sha256(replacement.jsonl), commit: e, bootstrapDigest: sha256(narrow.jsonl) }) });
    const r = await job(t, { base: m0, head: t.merge(m0, a), prHead: a });
    assert.equal(r.status, 1);
    assert.ok(kinds(r).includes('added_exception'));
  });
  it('a base that has an artifact but no anchor never bootstraps, for any PR number [CA17]', async () => {
    const h = bootstrapHistory();
    const lost = h.t.commit([h.landed], { [ANCHOR_PATH]: null }, 'anchor deleted on main');
    for (const prNumber of [717, 5]) {
      const r = await pr(h.t, lost, { [ANCHOR_PATH]: `${h.t.show(h.a, ANCHOR_PATH)}\n`, 'sdk/javascript/new.mdx': '# New\n' }, { pr: prNumber });
      assert.equal(pathOf(r), 'bootstrap');
      assert.equal(errorOf(r), 'trusted_anchor_missing', String(prNumber));
    }
  });
});

// ------------------------------------------------------------------------------------------------- base path [CA17, CA4]

describe('base path', { concurrency: true }, () => {
  /** `main` after the bootstrap PR landed as a squash or a rebase: the bootstrap commit never reaches it. */
  function landedWithout(method) {
    const h = bootstrapHistory();
    const t = makeRepo();
    t.g(['fetch', '-q', h.t.repo, 'refs/heads/m1:refs/remotes/upstream/main']);
    const anchor = { [ANCHOR_PATH]: `${h.t.show(h.a, ANCHOR_PATH)}\n` };
    const main = method === 'squash'
      ? t.commit([h.m1], { ...setFiles(h.set), ...anchor }, 'squash')
      : t.commit([t.commit([h.m1], setFiles(h.set), 'rebased capture')], anchor, 'rebased anchor');
    return { t, main, c: h.c };
  }
  const prose = { 'sdk/javascript/public-page.mdx': PUBLIC.replace('# Public\n', '# Public\n\nMore words.\n\nAnd more.\n') };

  it('after a merge commit, a squash and a rebase: baseline-only failures pass, line shifts included [CA17]', async () => {
    const h = bootstrapHistory();
    const merged = await pr(h.t, h.landed, prose, { pr: 12 });
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(pathOf(merged), 'base');
    for (const method of ['squash', 'rebase']) {
      const l = landedWithout(method);
      assert.throws(() => l.t.g(['cat-file', '-e', `${l.c}^{commit}`]), method);
      const r = await pr(l.t, l.main, prose, { pr: 12 });
      assert.equal(r.status, 0, `${method}: ${r.stderr}`);
      assert.equal(pathOf(r), 'base');
    }
  });
  it('a new failure, a stale exception, a folded fence and an unmarked undeclared name each fail [CA4, CA2]', async () => {
    const h = bootstrapHistory();
    const cases = [
      [{ 'sdk/javascript/SENSITIVE_PAGE.mdx': page('# New', `${T}ts`, 'console.log(SENSITIVE_NEW_NAME);', T) }, ['new_failure']],
      [{ 'sdk/javascript/public-page.mdx': PUBLIC_FIXED }, ['stale_exception']],
      [{ 'sdk/javascript/folded.mdx': page('# Folded', `${T}javascript const SENSITIVE_FOLDED = 1;`, `SENSITIVE_FOLDED;${T}`) }, ['new_failure']],
      [{ 'sdk/javascript/unmarked.mdx': page('# Unmarked', `${T}ts`, 'console.log(currentUser.getUid());', T) }, ['new_failure']],
    ];
    for (const [files, expected] of cases) {
      const r = await pr(h.t, h.landed, files, { pr: 12 });
      assert.equal(r.status, 1, JSON.stringify(Object.keys(files)));
      assert.deepEqual(kinds(r).sort(), expected.sort());
    }
  });
  it('the stale exception names its trusted location and nothing from the branch [CA2, CA14]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.landed, { 'sdk/javascript/public-page.mdx': PUBLIC_FIXED }, { pr: 12 });
    assert.match(r.stdout, /^stale_exception [0-9a-f]{64} sdk\/javascript\/public-page\.mdx:5$/m);
  });
  it('resolved exception removed: passes with the anchor digest updated, fails without [CA17, CA4]', async () => {
    const h = bootstrapHistory();
    const removal = { 'sdk/javascript/public-page.mdx': PUBLIC_FIXED, ...setFiles(h.reduced) };
    const ok = await pr(h.t, h.landed, { ...removal, [ANCHOR_PATH]: anchorText({ digest: h.reducedDigest, commit: h.c, bootstrapDigest: h.digest }) }, { pr: 12 });
    assert.equal(ok.status, 0, ok.stderr);
    const stale = await pr(h.t, h.landed, removal, { pr: 12 });
    assert.equal(errorOf(stale), 'anchor_digest_mismatch');
    assert.match(stale.stdout, new RegExp(`^anchor_digest_mismatch snippets ${h.reducedDigest}$`, 'm'));
  });
  it('a new violation with its own new exception and an updated digest fails [CA17, CA4, CA3]', async () => {
    const h = bootstrapHistory();
    const pages = h.t.commit([h.landed], { 'sdk/javascript/SENSITIVE_PAGE.mdx': page('# New', `${T}ts`, 'console.log(SENSITIVE_NEW_NAME);', T) });
    const listed = capture(h.t, pages);
    const prHead = h.t.commit([pages], {
      ...setFiles(listed), [ANCHOR_PATH]: anchorText({ digest: sha256(listed.jsonl), commit: h.c, bootstrapDigest: h.digest }),
    });
    const r = await job(h.t, { base: h.landed, head: h.t.merge(h.landed, prHead), prHead, pr: 12 });
    assert.equal(r.status, 1);
    assert.deepEqual(kinds(r), ['added_exception']);
  });
  it('the branch copy of the anchor is checked, never trusted [CA17]', async () => {
    const h = bootstrapHistory();
    const anchor = JSON.parse(h.t.show(h.landed, ANCHOR_PATH));
    const variant = (edit) => {
      const copy = structuredClone(anchor);
      edit(copy.sets.snippets);
      return { [ANCHOR_PATH]: `${JSON.stringify(copy)}\n`, 'sdk/javascript/new.mdx': '# New\n' };
    };
    const cases = [
      [{ [ANCHOR_PATH]: null, 'sdk/javascript/new.mdx': '# New\n' }, 'anchor_changed'],
      [{ [ANCHOR_PATH]: '{"version":1}\n' }, 'anchor_changed'],
      [variant((e) => { e.artifact = 'scripts/llms/other.jsonl'; }), 'anchor_changed'],
      [variant((e) => { e.bootstrap.commit = H('1', 40); }), 'anchor_changed'],
      [variant((e) => { e.bootstrap.sha256 = H('2'); }), 'anchor_changed'],
      [variant((e) => { e.sha256 = H('3'); }), 'anchor_digest_mismatch'],
    ];
    for (const [files, code] of cases) {
      const r = await pr(h.t, h.landed, files, { pr: 12 });
      assert.equal(r.status, 1, code);
      assert.equal(pathOf(r), 'base');
      assert.equal(errorOf(r), code);
    }
  });
  it('a malformed or inconsistent base fails closed, for every PR [CA17]', async () => {
    const h = bootstrapHistory();
    const records = [...parseBaseline(h.set.jsonl).values()];
    const bases = [
      [{ [ANCHOR_PATH]: '{"version":1}\n' }, 'malformed_anchor'],
      [{ [BASELINE_PATH]: serialize(records.slice(1)) }, 'trusted_anchor_mismatch'],
      [{ [BASELINE_PATH]: null }, 'trusted_anchor_missing'],
    ];
    for (const [files, code] of bases) {
      const base = h.t.commit([h.landed], files, 'pushed to main');
      for (const prNumber of [717, 12]) {
        const r = await pr(h.t, base, { 'sdk/javascript/new.mdx': '# New\n' }, { pr: prNumber });
        assert.equal(r.status, 1, code);
        assert.equal(errorOf(r), code);
      }
    }
  });
  it('a malformed proposed baseline fails without echoing it [CA14]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.landed, { [BASELINE_PATH]: '{"id":"SENSITIVE_GARBAGE"}\n', [ANCHOR_PATH]: anchorText({ digest: sha256('{"id":"SENSITIVE_GARBAGE"}\n'), commit: h.c, bootstrapDigest: h.digest }) }, { pr: 12 });
    assert.equal(r.status, 1);
    assert.equal(errorOf(r), 'malformed_baseline');
  });
  it('a fork pull request runs on the base path with its head fetched like GitHub does [CA5, CA8]', async () => {
    const h = bootstrapHistory();
    const fork = makeRepo('docs-snippets-fork-');
    fork.g(['fetch', '-q', h.t.repo, 'refs/heads/landed:refs/remotes/upstream/main']);
    const forkHead = fork.commit([h.landed], prose, 'fork change');
    fork.g(['update-ref', 'refs/heads/feature', forkHead]);
    h.t.g(['fetch', '-q', fork.repo, 'refs/heads/feature:refs/pull/99/head']);
    const r = await job(h.t, { base: h.landed, head: h.t.merge(h.landed, forkHead), prHead: forkHead, pr: 99 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pathOf(r), 'base');
  });
});

// ------------------------------------------------------------------------------------------------- the policy through the job

describe('checker policy through the job', { concurrency: true }, () => {
  const imp = (name, from = SDK) => `import { ${name} } from "${from}";`;
  const ts = (...code) => [`${T}ts`, ...code, T, ''];
  const listener = (keys) => `new CometChat.ConnectionListener({ ${keys.map((k) => `${k}: () => {}`).join(', ')} });`;
  const PASSING = page(
    '# Policy', '', '## Policy heading', '',
    `${T}tsx`, 'import React from "react";', 'export const View = () => <div>{React.version}</div>;', T, '',
    ...ts(imp('readFileSync', 'node:fs'), 'console.log(readFileSync);'),
    `${T}js`, 'export function f(x) { return x; }', T, '',
    ...ts(imp('registerOfflineIpc', `${SDK}/electron/main`), 'registerOfflineIpc();'),
    ...ts(imp('installCometChatBridge', `${SDK}/electron/preload`), 'installCometChatBridge();'),
    ...ts(imp('CometChat'), listener(['onConnected', 'inConnecting', 'onDisconnected', 'onFeatureThrottled'])),
    ...ts('// fixture: loggedIn', 'const connectionStatus: string = CometChat.getConnectionStatus();', 'console.log(currentUser.getUid(), connectionStatus);'),
    `${T}javascript`, '// fixture: loggedIn', 'const connectionStatus = CometChat.getConnectionStatus();', 'console.log(currentUser.getUid(), connectionStatus);', T, '',
    `${T}bash`, 'npm install SENSITIVE nothing', T, '', `${T}json`, '{ "SENSITIVE": ', T, '',
    '[ok](/sdk/javascript/public-page) [same page](#policy-heading) [with anchor](/sdk/javascript/public-page#overview) [docs prefix](/docs/sdk/javascript/public-page)',
  );
  // One failure per item: compiler, listener, fixture, folded and link families.
  const FAILING = [
    ['TS implicit any', ts('export function f(x) { return x; }')],
    ['TS syntax in JS', [`${T}js`, 'const SENSITIVE_N: number = 1;', T, '']],
    ['missing module', ts(imp('x', 'not-installed-anywhere'), 'console.log(x);')],
    ['missing Electron export', ts(imp('SENSITIVE_NOTHING', `${SDK}/electron/main`), 'console.log(SENSITIVE_NOTHING);')],
    ['missing Electron subpath', ts(imp('x', `${SDK}/electron/SENSITIVE_nope`), 'console.log(x);')],
    ['misspelled listener key, literal', ts(imp('CometChat'), listener(['onConnecting']))],
    ['misspelled listener key, alias', ts(imp('CometChat'), 'const SensitiveAlias = CometChat.ConnectionListener;', 'new SensitiveAlias({ onConnecting: () => {} });')],
    ['misspelled listener key, variable object', ts(imp('CometChat'), 'const handlers = { onConnecting: () => {} };', 'new CometChat.ConnectionListener(handlers);')],
    ['unknown fixture', ts('// fixture: notAFixture', 'console.log(1);')],
    ['marked code without its marker', ts('const connectionStatus: string = CometChat.getConnectionStatus();', 'console.log(currentUser.getUid(), connectionStatus);')],
    ['folded fence', [`${T}javascript const SENSITIVE_FOLDED = 1;`, `SENSITIVE_FOLDED;${T}`, '']],
    ['missing page', ['[SENSITIVE link](/sdk/javascript/SENSITIVE-gone)', '']],
    ['missing heading', ['[SENSITIVE link](/sdk/javascript/public-page#SENSITIVE-heading)', '']],
    ['redirect source', ['[SENSITIVE link](/sdk/javascript/old-page)', '']],
    ['reference link', ['[SENSITIVE link][ref]', '', '[ref]: /sdk/javascript/SENSITIVE-ref', '']],
    ['MDX href', ['<Card title="SENSITIVE" href="/sdk/javascript/SENSITIVE-card" />', '']],
    ['relative link', ['[SENSITIVE link](./SENSITIVE-relative)', '']],
  ];

  it('real framework types, Electron subpaths, valid listener keys, the fixture and links pass [CA9, CA10, CA12, CA13, CA16]', async () => {
    const h = bootstrapHistory();
    const r = await pr(h.t, h.landed, { 'sdk/javascript/policy.mdx': PASSING }, { pr: 12 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  it('each failing item is its own new failure, in every family [CA9, CA10, CA12, CA13, CA15, CA16]', async () => {
    const h = bootstrapHistory();
    const text = page('# Failing', '', ...FAILING.flatMap(([, lines]) => lines));
    const r = await pr(h.t, h.landed, { 'sdk/javascript/SENSITIVE_POLICY.mdx': text }, { pr: 12 });
    assert.equal(r.status, 1);
    assert.deepEqual(kinds(r), FAILING.map(() => 'new_failure'), FAILING.map(([n]) => n).join(', '));
  });
  it('once the index exists, a navigation page missing from it fails [CA13]', async () => {
    const h = bootstrapHistory();
    const nav = `${JSON.stringify({
      navigation: { products: [{ product: 'Chat & Messaging', tabs: [{ tab: 'SDKs', dropdowns: [{ dropdown: 'JavaScript', versions: [
        { version: 'v4', default: true, groups: [{ group: 'All', pages: ['sdk/javascript/public-page'] }] },
      ] }] }] }] },
      redirects: [{ source: '/sdk/javascript/old-page', destination: '/sdk/javascript/public-page' }],
    })}\n`;
    const r = await pr(h.t, h.landed, { 'docs.json': nav, [config.index.path]: '# JS\n\n## Pages\n' }, { pr: 12 });
    assert.equal(r.status, 1);
    assert.deepEqual(kinds(r), ['new_failure']);
  });
});

// ------------------------------------------------------------------------------------------------- the comparator for any set [CA3, CA4]

describe('the ratchet for any exception set', () => {
  const opaque = (id, ...keys) => ({ id, diagnostics: keys.sort(), reason: OPAQUE_REASON, owner: 'o' });
  const ordinary = (id, ...keys) => ({ id, kind: 'block', file: 'x.mdx', line: 1, language: 'ts', reason: 'Existing snippet diagnostic', owner: 'o', diagnostics: keys.map((key) => ({ key, code: 'TS1', line: 2 })) });
  const current = (id, ...keys) => ({ id, diagnostics: keys });
  const M = (...records) => new Map(records.map((r) => [r.id, r]));
  const reasons = (v) => v.map((x) => x.reason).sort();
  const [b1, d1, d2, d3] = [H('1'), H('a'), H('b'), H('c')];

  for (const [form, record] of [['ordinary', ordinary], ['opaque', opaque]]) {
    it(`${form} records: added, partly resolved, nested and whole removal, multiplicity`, () => {
      const trusted = M(record(b1, d1, d2));
      // An unchanged block gains d3.
      assert.deepEqual(reasons(compareBaselines({ trusted, proposed: trusted, current: M(current(b1, d1, d2, d3)) })), ['new_diagnostic']);
      // d3 added to the exception as well.
      assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(record(b1, d1, d2, d3)), current: M(current(b1, d1, d2, d3)) })), ['added_exception']);
      // d1 alone still fails: d2 is stale until it is removed.
      assert.deepEqual(reasons(compareBaselines({ trusted, proposed: trusted, current: M(current(b1, d1)) })), ['stale_exception']);
      assert.deepEqual(compareBaselines({ trusted, proposed: M(record(b1, d1)), current: M(current(b1, d1)) }), []);
      // Fully resolved: the record must go.
      assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(record(b1, d1)), current: M() })), ['stale_exception']);
      assert.deepEqual(compareBaselines({ trusted, proposed: M(), current: M() }), []);
      // Repeats count.
      const twice = M(record(b1, d1, d1));
      assert.deepEqual(reasons(compareBaselines({ trusted: twice, proposed: twice, current: M(current(b1, d1)) })), ['stale_exception']);
      assert.deepEqual(reasons(compareBaselines({ trusted: M(record(b1, d1)), proposed: twice, current: M(current(b1, d1, d1)) })), ['added_exception']);
    });
  }

  it('a second set follows the anchor too: its own entry on the base, never one the branch adds [CA3, CA17]', () => {
    const h = bootstrapHistory();
    const second = 'scripts/llms/second-set.jsonl';
    const trustedText = serialize([ordinary(b1, d1)]);
    const proposedText = serialize([ordinary(b1, d1), ordinary(H('2'), d2)]);
    const anchor = JSON.parse(h.t.show(h.landed, ANCHOR_PATH));
    const files = (text) => {
      const copy = structuredClone(anchor);
      copy.sets.second = { artifact: second, sha256: sha256(text), bootstrap: { commit: h.c, sha256: sha256(trustedText) } };
      return { [second]: text, [ANCHOR_PATH]: `${JSON.stringify(copy, null, 2)}\n` };
    };
    const args = (base, prHead, pullRequest = 12) => ({ repo: h.t.repo, base, head: h.t.merge(base, prHead), repository: 'cometchat/docs', pullRequest, set: 'second' });
    // Added only by the branch: it grants nothing.
    assert.throws(() => trustFor(args(h.landed, h.t.commit([h.landed], files(trustedText)))), { code: 'trusted_anchor_missing' });
    // On the base: trusted from the base, and a violation with its own new exception still fails.
    const base = h.t.commit([h.landed], files(trustedText));
    const prHead = h.t.commit([base], files(proposedText));
    assert.equal(trustFor(args(base, prHead)).path, 'base');
    const v = compareBaselines({
      trusted: parseBaseline(`${h.t.show(base, second)}\n`),
      proposed: parseBaseline(`${h.t.show(prHead, second)}\n`),
      current: M(current(b1, d1), current(H('2'), d2)),
    });
    assert.deepEqual(reasons(v), ['added_exception']);
    // A base without the anchor but with the second artifact never bootstraps it.
    const pre = h.t.commit([h.m1], { [second]: trustedText });
    assert.throws(() => trustFor(args(pre, h.t.commit([pre], { [ANCHOR_PATH]: files(trustedText)[ANCHOR_PATH] }), 717)), { code: 'trusted_anchor_missing' });
  });
});

// ------------------------------------------------------------------------------------------------- the workflow and the code [CA1, CA5, CA15, CA19]

describe('workflow and code', () => {
  const workflow = fs.readFileSync(path.join(ROOT, WORKFLOW_PATH), 'utf8');
  const cli = fs.readFileSync(CLI, 'utf8');
  const scripts = fs.readdirSync(HERE).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  const facts = JSON.parse(fs.readFileSync(path.join(ROOT, config.sdk.factsFile), 'utf8'));

  it('one unfiltered pull_request job named docs-snippets, read-only, with no secret or variable', () => {
    assert.match(workflow, /^on:\n {2}pull_request:\n\n/m);
    assert.doesNotMatch(workflow, /paths:|pull_request_target|workflow_run|secrets\.|vars\.|^ {4}if:/m);
    assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
    assert.match(workflow, /^jobs:\n {2}docs-snippets:\n {4}name: docs-snippets\n/m);
    assert.equal((workflow.match(/^ {2}[a-z-]+:\n {4}name:/gm) ?? []).length, 1, 'exactly one job');
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /fetch-depth: 2/);
    assert.match(workflow, /npm ci --prefix scripts\/llms/);
    assert.match(workflow, /node-version: 20\n/);
    // Event values reach the CLI through the environment, never as shell text.
    for (const line of workflow.split('\n').filter((l) => l.includes('${{'))) assert.match(line, /^\s+[A-Z_]+: \$\{\{ github\.[a-z_.]+ \}\}$/);
  });
  it('the tooling tests run only when the tooling or the workflow changed', () => {
    const step = workflow.slice(workflow.indexOf('- name: Tooling tests'));
    assert.match(step, /if: steps\.route\.outputs\.tests == 'true'/);
    for (const file of ['docs-snippets.test.mjs', 'snippet-baseline.test.mjs', 'check-listener-keys.test.mjs', 'check-doc-links.test.mjs']) {
      assert.ok(step.split('- name:')[1].includes(`scripts/llms/${file}`), file);
    }
  });
  it('no default SHA, digest or SDK version in the workflow or the scripts; the PR identity is the one constant', () => {
    for (const [name, text] of [['workflow', workflow], ...scripts.map((f) => [f, fs.readFileSync(path.join(HERE, f), 'utf8')])]) {
      assert.doesNotMatch(text, /\b[0-9a-f]{40}\b/, name);
      assert.ok(!text.includes(facts.version), `${name} names the SDK version`);
    }
    assert.match(cli, /BOOTSTRAP_PR = Object\.freeze\(\{ repository: 'cometchat\/docs', number: 717 \}\)/);
  });
  it('the checker uses the shared extractor; the job parses no fence itself', () => {
    assert.match(fs.readFileSync(path.join(HERE, 'check-snippets.mjs'), 'utf8'), /import \{ extractSnippets, selectCheckBlocks \} from '\.\/extract-snippets\.mjs';/);
    assert.ok(!cli.includes(T) && !cli.includes('extractSnippets'));
  });
  it('the committed anchor has one entry, for the snippet set, and agrees with the committed artifact', () => {
    const anchor = parseAnchor(fs.readFileSync(path.join(ROOT, ANCHOR_PATH), 'utf8'));
    assert.deepEqual(Object.keys(anchor.sets), ['snippets']);
    assert.equal(anchor.sets.snippets.artifact, BASELINE_PATH);
    assert.equal(anchor.sets.snippets.sha256, sha256(fs.readFileSync(path.join(ROOT, BASELINE_PATH))));
  });
});
