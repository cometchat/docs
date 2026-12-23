// npm ci --prefix scripts/llms && node --test scripts/llms/snippet-baseline.test.mjs
//
// Synthetic pages only. The CLI tests build throwaway Git repositories and run both CLIs as subprocesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractSnippets } from './extract-snippets.mjs';
import { loadConfig, checkBlocks, checkPages, sha256 } from './check-snippets.mjs';
import {
  identifyFailures, toRecord, serialize, parseBaseline, compareBaselines, renderViolations, OPAQUE_REASON,
  BASELINE_PATH, META_PATH,
} from './snippet-baseline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_CLI = path.join(HERE, 'snippet-baseline.mjs');
const CHECK_CLI = path.join(HERE, 'check-snippets.mjs');
const T = '```';
const SDK = '@cometchat/chat-sdk-javascript';
const config = loadConfig();
const page = (...lines) => lines.join('\n');
const blocksOf = (text, pagePath = 'sdk/javascript/a.mdx') => extractSnippets(text, pagePath).blocks;
const codesOf = (result) => result.diagnostics.map((d) => d.code);
const failuresOf = (pages) => identifyFailures(checkPages(pages, { config }));
const H = (c) => c.repeat(64);

// ------------------------------------------------------------------------------------------------- checker policy

test('the policy file has no excluded diagnostics and no fixtures', () => {
  assert.deepEqual(config.excludedDiagnostics, []);
  assert.deepEqual(config.fixtures, {});
  assert.equal(config.compilerOptions.typescript.strict, true);
  assert.equal(config.compilerOptions.javascript.checkJs, true);
});

test('a block with its own import that calls real methods passes, in TS and JS', () => {
  const code = `import { CometChat } from "${SDK}";\nCometChat.getLoggedinUser().then((user) => console.log(user));`;
  const [ts, js] = checkBlocks([{ language: 'typescript', code, fixture: null }, { language: 'javascript', code, fixture: null }], { config });
  assert.deepEqual(ts.diagnostics, []);
  assert.deepEqual(js.diagnostics, []);
});

test('an undeclared name, a missing SDK import, a wrong method and a missing module fail', () => {
  const r = checkBlocks([
    { language: 'ts', code: 'console.log(undeclaredThing);', fixture: null },
    { language: 'ts', code: 'CometChat.getLoggedinUser();', fixture: null },
    { language: 'js', code: 'CometChat.getLoggedinUser();', fixture: null },
    { language: 'ts', code: `import { CometChat } from "${SDK}";\nCometChat.getLoggedInUserNope();`, fixture: null },
    { language: 'ts', code: 'import { x } from "not-installed-anywhere";\nconsole.log(x);', fixture: null },
  ], { config });
  assert.deepEqual(codesOf(r[0]), ['TS2304']);
  assert.ok(r[1].diagnostics.length > 0, 'no implicit SDK import in TS');
  assert.ok(r[2].diagnostics.length > 0, 'no implicit SDK import in JS');
  assert.deepEqual(codesOf(r[3]), ['TS2551']);
  assert.deepEqual(r[3].diagnostics[0].line, 1);
  assert.deepEqual(codesOf(r[4]), ['TS2307']);
});

test('every block is its own module: a declaration never reaches another block', () => {
  const r = checkBlocks([
    { language: 'ts', code: 'const shared = 1;\nconsole.log(shared);', fixture: null },
    { language: 'ts', code: 'const shared = 2;\nconsole.log(shared);', fixture: null },
    { language: 'ts', code: 'console.log(shared);', fixture: null },
  ], { config });
  assert.deepEqual(codesOf(r[0]), []);
  assert.deepEqual(codesOf(r[1]), []);
  assert.deepEqual(codesOf(r[2]), ['TS2304']);
});

test('global augmentations cannot supply names to another block, including with the same fixture', () => {
  const consumer = { language: 'ts', code: 'console.log(sharedOnlyElsewhere);', fixture: null };
  const producer = { language: 'ts', code: 'declare global { const sharedOnlyElsewhere: number; }', fixture: null };
  const alone = checkBlocks([consumer], { config })[0].diagnostics;
  assert.deepEqual(alone.map((d) => d.code), ['TS2304']);
  for (const blocks of [[producer, consumer], [consumer, producer]]) {
    const r = checkBlocks(blocks, { config });
    assert.deepEqual(r[blocks.indexOf(consumer)].diagnostics, alone);
  }
  const sameFixture = checkBlocks([producer, consumer].map((b) => ({ ...b, fixture: 'sharedFixture' })), {
    config, fixtures: { sharedFixture: { declarations: 'declare const fixtureName: number;' } },
  });
  assert.deepEqual(sameFixture[1].diagnostics, alone);
});

test('an unrelated SDK import cannot change another block diagnostic or identity', () => {
  for (const language of ['ts', 'js']) {
    const consumer = { path: 'sdk/javascript/a.mdx', text: page(`${T}${language}`, 'CometChat.getLoggedinUser();', T) };
    const importer = { path: 'sdk/javascript/b.mdx', text: page(`${T}${language}`, `import { CometChat } from "${SDK}";`, T) };
    const [alone] = failuresOf([consumer]);
    for (const pages of [[consumer, importer], [importer, consumer]]) {
      const together = failuresOf(pages).find((f) => f.file === consumer.path);
      assert.equal(together.id, alone.id);
      assert.deepEqual(together.diagnostics, alone.diagnostics);
    }
  }
});

test('a fixture marker needs a defined fixture, and a fixture reaches only its own blocks', () => {
  const text = page(
    `${T}ts`, '// fixture: loggedIn', 'console.log(currentUser.getUid());', T,
    `${T}ts`, 'console.log(currentUser.getUid());', T,
    `${T}ts`, '// fixture: unknownOne', 'console.log(1);', T,
  );
  const blocks = blocksOf(text);
  const none = checkBlocks(blocks, { config });
  assert.deepEqual(codesOf(none[0]), ['SNIPPET-FIXTURE-UNKNOWN', 'TS2304']);
  const fixtures = { loggedIn: { declarations: `declare const currentUser: import("${SDK}").User;\n` } };
  const r = checkBlocks(blocks, { config, fixtures });
  assert.deepEqual(codesOf(r[0]), []);
  assert.deepEqual(codesOf(r[1]), ['TS2304']);
  assert.deepEqual(codesOf(r[2]), ['SNIPPET-FIXTURE-UNKNOWN']);
});

test('an invalid fixture is a failure, never a pass', () => {
  const blocks = blocksOf(page(`${T}ts`, '// fixture: broken', 'console.log(1);', T));
  const r = checkBlocks(blocks, { config, fixtures: { broken: { declarations: 'declare const = ;' } } });
  assert.ok(codesOf(r[0]).includes('SNIPPET-FIXTURE-INVALID'));
});

test('only JS and TS blocks are checked; bash and JSON never are', () => {
  const r = checkPages([{
    path: 'sdk/javascript/a.mdx',
    text: page(`${T}bash`, 'npm install nothing', T, `${T}json`, '{ "a": ', T, `${T}js`, 'const ok = 1;', T),
  }], { config });
  assert.equal(r.blocks.length, 1);
  assert.equal(r.blocks[0].block.language, 'js');
});

test('an excluded diagnostic code is dropped, and only that code', () => {
  const withExclusion = { ...config, excludedDiagnostics: [{ code: 2304, reason: 'test' }] };
  const [r] = checkBlocks([{ language: 'ts', code: 'undeclaredThing;\nconst n: number = "s";', fixture: null }], { config: withExclusion });
  assert.deepEqual(codesOf(r), ['TS2322']);
});

test('folded fences and fence errors are failures, never compiled', () => {
  const f = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page('Intro', `${T}javascript const a = 1;`, `a;${T}`, '', `${T}js`, 'never closed') }]);
  assert.deepEqual(f.map((x) => x.kind).sort(), ['error', 'folded']);
  assert.equal(f.find((x) => x.kind === 'folded').line, 2);
});

// ------------------------------------------------------------------------------------------------- identities

const FAILING = page('<Tabs>', '<Tab title="TypeScript">', `${T}typescript`, 'console.log(undeclaredThing);', T, '</Tab>', '</Tabs>');
const PASSING = page(`${T}ts`, 'const fine = 1;', T);

test('identities ignore line numbers: inserting and removing earlier lines keeps them, lines follow', () => {
  const [before] = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page('# Page', '', FAILING) }]);
  const [after] = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page('# Page', 'New prose.', '', 'More.', PASSING, '', FAILING) }]);
  const [removed] = failuresOf([{ path: 'sdk/javascript/a.mdx', text: FAILING }]);
  for (const other of [after, removed]) {
    assert.equal(other.id, before.id);
    assert.deepEqual(other.diagnostics.map((d) => d.key), before.diagnostics.map((d) => d.key));
  }
  assert.deepEqual([before.line, after.line, removed.line], [5, 11, 3]);
  assert.deepEqual([before.diagnostics[0].line, after.diagnostics[0].line], [6, 12]);
  assert.match(before.id, /^[0-9a-f]{64}$/);
});

test('page, code and language are part of a block identity', () => {
  const ids = [
    failuresOf([{ path: 'sdk/javascript/a.mdx', text: FAILING }])[0].id,
    failuresOf([{ path: 'sdk/javascript/b.mdx', text: FAILING }])[0].id,
    failuresOf([{ path: 'sdk/javascript/a.mdx', text: FAILING.replace('undeclaredThing', 'otherThing') }])[0].id,
    failuresOf([{ path: 'sdk/javascript/a.mdx', text: FAILING.replace('typescript', 'javascript') }])[0].id,
  ];
  assert.equal(new Set(ids).size, 4);
  assert.equal(failuresOf([{ path: 'sdk/javascript/a.mdx', text: FAILING.replace('typescript', 'ts') }])[0].id, ids[0]);
});

test('identical blocks keep their multiplicity: one more copy is one more failure', () => {
  const two = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page(FAILING, FAILING) }]);
  const three = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page(FAILING, 'x', FAILING, FAILING) }]);
  assert.equal(new Set(two.map((f) => f.id)).size, 2);
  assert.equal(new Set(three.map((f) => f.id)).size, 3);
  assert.ok(two.every((f) => three.some((g) => g.id === f.id)));
  const map = (fs_) => new Map(fs_.map((f) => [f.id, toRecord(f, { opaque: false, owner: 'o' })]));
  const v = compareBaselines({ trusted: map(two), proposed: map(two), current: map(three) });
  assert.deepEqual(v.map((x) => x.reason), ['new_failure']);
});

// ------------------------------------------------------------------------------------------------- records

test('an opaque record holds only hashes, the generic reason and the owner', () => {
  const [f] = failuresOf([{ path: 'sdk/javascript/secret-page.mdx', text: page(`${T}ts`, 'SECRETNAME; SECRETNAME;', T) }]);
  const r = toRecord(f, { opaque: true, owner: 'raj-dubey1' });
  assert.deepEqual(Object.keys(r), ['id', 'diagnostics', 'reason', 'owner']);
  assert.equal(r.reason, OPAQUE_REASON);
  assert.equal(r.diagnostics.length, 2);
  assert.deepEqual(r.diagnostics, [...r.diagnostics].sort());
  const line = serialize([r]);
  assert.doesNotMatch(line, /secret|SECRETNAME|TS2304|mdx/i);
});

test('an ordinary record has file, line, reason, owner, identity and located diagnostics, no message text', () => {
  const [f] = failuresOf([{ path: 'sdk/javascript/a.mdx', text: page('# P', FAILING) }]);
  const r = toRecord(f, { opaque: false, owner: 'raj-dubey1' });
  assert.deepEqual(r, {
    id: f.id, kind: 'block', file: 'sdk/javascript/a.mdx', line: 4, language: 'ts', reason: 'Existing snippet diagnostic',
    owner: 'raj-dubey1', diagnostics: [{ key: f.diagnostics[0].key, code: 'TS2304', line: 5 }],
  });
  assert.doesNotMatch(serialize([r]), /undeclaredThing|Cannot find/);
});

test('repeated diagnostics keep their multiplicity in opaque records', () => {
  const failure = { id: H('a'), kind: 'block', diagnostics: [{ key: H('2') }, { key: H('1') }, { key: H('2') }] };
  assert.deepEqual(toRecord(failure, { opaque: true, owner: 'o' }).diagnostics, [H('1'), H('2'), H('2')]);
});

test('serialization is canonical: sorted by id, fixed key order, one line each, final newline', () => {
  const a = { owner: 'o', reason: 'r', diagnostics: [], id: H('b') };
  const b = { diagnostics: [], id: H('a'), reason: 'r', owner: 'o' };
  const text = serialize([a, b]);
  assert.equal(text, `{"id":"${H('a')}","diagnostics":[],"reason":"r","owner":"o"}\n{"id":"${H('b')}","diagnostics":[],"reason":"r","owner":"o"}\n`);
  assert.equal(serialize(parseBaseline(text).values()), text);
});

test('a malformed baseline is rejected without quoting it', () => {
  const good = `{"id":"${H('a')}","diagnostics":[],"reason":"r","owner":"o"}\n`;
  for (const bad of [good.trimEnd(), good + good, `{"id":"${H('a')}","diagnostics":[],"reason":"r","owner":"o","x":1}\n`,
    'SENSITIVE not json\n', `{"id":"short","diagnostics":[],"reason":"r","owner":"o"}\n`]) {
    assert.throws(() => parseBaseline(bad), (e) => e.code === 'malformed_baseline' && !/SENSITIVE/.test(e.message));
  }
});

// ------------------------------------------------------------------------------------------------- comparison

const opaque = (id, ...diagnostics) => ({ id, diagnostics: diagnostics.sort(), reason: OPAQUE_REASON, owner: 'o' });
const ordinary = (id, ...keys) => ({
  id, kind: 'block', file: 'sdk/javascript/a.mdx', line: 3, language: 'ts', reason: 'Existing snippet diagnostic', owner: 'o',
  diagnostics: keys.map((key) => ({ key, code: 'TS2304', line: 4 })),
});
const current = (id, ...diagnostics) => ({ id, diagnostics });
const M = (...records) => new Map(records.map((r) => [r.id, r]));
const reasons = (v) => v.map((x) => `${x.reason}${x.diagnostic ? `:${x.diagnostic[0]}` : ''}`);

for (const [form, make] of [['opaque', opaque], ['ordinary', ordinary]]) {
  test(`${form}: the bootstrap set itself passes`, () => {
    const base = M(make(H('a'), H('1'), H('2')), make(H('b')));
    assert.deepEqual(compareBaselines({ trusted: base, proposed: base, current: M(current(H('a'), H('2'), H('1')), current(H('b'))) }), []);
  });

  test(`${form}: an added block or nested diagnostic is never accepted`, () => {
    const trusted = M(make(H('a'), H('1')));
    const proposed = M(make(H('a'), H('1'), H('2')), make(H('b')));
    const v = compareBaselines({ trusted, proposed, current: M(current(H('a'), H('1'), H('2')), current(H('b'))) });
    assert.deepEqual(reasons(v), ['added_exception:2', 'added_exception']);
  });

  test(`${form}: d1/d2 — a new d3, a stale d2, removing d2, full resolution, record removal`, () => {
    const trusted = M(make(H('a'), H('1'), H('2')));
    // Unchanged block gains d3.
    assert.deepEqual(reasons(compareBaselines({ trusted, proposed: trusted, current: M(current(H('a'), H('1'), H('2'), H('3'))) })), ['new_diagnostic:3']);
    // d2 resolved but still listed.
    assert.deepEqual(reasons(compareBaselines({ trusted, proposed: trusted, current: M(current(H('a'), H('1'))) })), ['stale_exception:2']);
    // d2 resolved and removed.
    assert.deepEqual(compareBaselines({ trusted, proposed: M(make(H('a'), H('1'))), current: M(current(H('a'), H('1'))) }), []);
    // Fully resolved, record kept.
    assert.deepEqual(reasons(compareBaselines({ trusted, proposed: trusted, current: M() })), ['stale_exception']);
    // Fully resolved, record deleted.
    assert.deepEqual(compareBaselines({ trusted, proposed: M(), current: M() }), []);
    // A diagnostic that still fails can't be removed from the proposed set.
    assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(make(H('a'), H('1'))), current: M(current(H('a'), H('1'), H('2'))) })), ['new_diagnostic:2']);
    // Nor can a block that still fails.
    assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(), current: M(current(H('a'), H('1'), H('2'))) })), ['new_failure']);
  });
}

test('changing a trusted record (opaque to ordinary, another file or owner) is a violation', () => {
  const trusted = M(opaque(H('a'), H('1')), ordinary(H('b'), H('2')));
  const now = M(current(H('a'), H('1')), current(H('b'), H('2')));
  assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(ordinary(H('a'), H('1')), ordinary(H('b'), H('2'))), current: now })), ['altered_exception']);
  assert.deepEqual(reasons(compareBaselines({ trusted, proposed: M(opaque(H('a'), H('1')), { ...ordinary(H('b'), H('2')), owner: 'x' }), current: now })), ['altered_exception']);
  // A moved line is not a change.
  assert.deepEqual(compareBaselines({ trusted, proposed: M(opaque(H('a'), H('1')), { ...ordinary(H('b'), H('2')), line: 40 }), current: now }), []);
});

test('the renderer prints hashes, plus a location only from a trusted ordinary record', () => {
  const trusted = M(opaque(H('a'), H('1')), ordinary(H('b'), H('2')));
  const proposed = M({ ...ordinary(H('a'), H('1')), file: 'sdk/javascript/SENSITIVE.mdx' }, ordinary(H('b'), H('2')));
  const v = compareBaselines({ trusted, proposed, current: M(current(H('a'), H('1'), H('3')), current(H('b'), H('2'), H('4')), current(H('c'))) });
  const lines = renderViolations(v, trusted);
  assert.deepEqual(lines, [
    `altered_exception ${H('a')}`,
    `new_diagnostic ${H('a')} ${H('3')}`,
    `new_diagnostic ${H('b')} ${H('4')} sdk/javascript/a.mdx:3`,
    `new_failure ${H('c')}`,
  ]);
});

// ------------------------------------------------------------------------------------------------- CLIs

const SENSITIVE = ['SENSITIVE', 'hidden-area', 'SECRET'];
const LINE = /^(new_failure|new_diagnostic|stale_exception|added_exception|altered_exception|failure) [0-9a-f]{64}( [0-9a-f]{64})?( sdk\/javascript\/public-page\.mdx:\d+)?$/;
const SUMMARY = /^(snippet-baseline|check-snippets): (ok, \d+ failures match the baseline|\d+ violations|captured [a-z0-9 ,]+|[a-z]+ \d+(, [a-z]+ \d+)*|error [a-z_]+)$/;

function assertSafe(run) {
  for (const text of [run.stdout, run.stderr]) {
    for (const word of SENSITIVE) assert.ok(!text.includes(word), `output leaked ${word}`);
    assert.doesNotMatch(text, /at \S+ \(|Error:|\/tmp|\/var\/|undeclared|Cannot find/);
  }
  for (const line of run.stdout.split('\n').filter(Boolean)) assert.match(line, LINE);
  for (const line of run.stderr.split('\n').filter(Boolean)) assert.match(line, SUMMARY);
}

function run(cli, args, cwd) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A throwaway repository with one located page and one hash-only page; the classifier lives outside it. */
function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snippet-baseline-'));
  const repo = path.join(root, 'repo');
  const tools = path.join(root, 'tools');
  fs.mkdirSync(path.join(repo, 'sdk/javascript/3.0'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts/llms'), { recursive: true });
  fs.mkdirSync(tools);
  const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  const commit = (message) => {
    g('add', '-A');
    g('commit', '-q', '--allow-empty', '-m', message);
    return g('rev-parse', 'HEAD');
  };
  write('sdk/javascript/public-page.mdx', page('# Public', `${T}ts`, 'console.log(SENSITIVE_PUBLIC_NAME);', T, `${T}ts`, 'const fine = 1;', T, ''));
  write('sdk/javascript/hidden-area.mdx', page('# Hidden', `${T}ts`, 'SECRET_ONE; SECRET_TWO;', T, ''));
  write('sdk/javascript/3.0/old.mdx', page(`${T}ts`, 'oldVersionOnly;', T, ''));
  const classifier = path.join(tools, 'classify');
  fs.writeFileSync(classifier, `#!${process.execPath}\nlet s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {items}=JSON.parse(s);` +
    `process.stdout.write(JSON.stringify({opaque:items.filter(i=>i.path.includes('hidden-area')||i.texts.some(t=>t.includes('SECRET'))).map(i=>i.id)}));});\n`);
  fs.chmodSync(classifier, 0o755);
  return { root, repo, tools, g, write, commit, classifier };
}

function captureInto(t, source) {
  const out = path.join(t.tools, 'baseline.jsonl');
  const meta = path.join(t.tools, 'meta.json');
  const r = run(BASELINE_CLI, ['capture', '--repo', t.repo, '--source-ref', source, '--classifier', t.classifier, '--output', out, '--meta', meta]);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r);
  return { jsonl: fs.readFileSync(out, 'utf8'), meta: fs.readFileSync(meta, 'utf8') };
}

const commitBaseline = (t, jsonl, meta, message) => {
  t.write(BASELINE_PATH, jsonl);
  t.write(META_PATH, meta);
  return t.commit(message);
};

// Rewrite a baseline and its metadata digest together, as a trusted base would hold them.
function edited(captured, edit) {
  const jsonl = serialize([...parseBaseline(captured.jsonl).values()].map(edit));
  const meta = JSON.parse(captured.meta);
  meta.digests.baseline = sha256(jsonl);
  return { jsonl, meta: `${JSON.stringify(meta, null, 2)}\n` };
}

test('CLI: capture is deterministic, covers only immediate pages and classifies before writing', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const one = captureInto(t, b);
  const two = captureInto(t, b);
  assert.equal(one.jsonl, two.jsonl);
  assert.equal(one.meta, two.meta);
  const records = [...parseBaseline(one.jsonl).values()];
  assert.equal(records.length, 2);
  const hidden = records.find((r) => !r.file);
  assert.equal(hidden.diagnostics.length, 2);
  assert.deepEqual(records.find((r) => r.file).file, 'sdk/javascript/public-page.mdx');
  for (const word of [...SENSITIVE, '3.0']) assert.ok(!one.jsonl.includes(word));
  const meta = JSON.parse(one.meta);
  assert.equal(meta.sourceCommit, b);
  assert.equal(meta.sdk.version, '4.3.1');
  assert.equal(meta.digests.baseline, sha256(one.jsonl));
  assert.deepEqual(meta.counts, { pages: 2, blocks: 3, passing: 1, failing: 2, diagnostics: 3, folded: 0, errors: 0, records: 2 });
});

test('CLI: capture fails closed without a working classifier, and quotes nothing', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const bad = path.join(t.tools, 'bad-classifier');
  fs.writeFileSync(bad, '#!/bin/sh\necho "SENSITIVE classifier output" >&2\necho SENSITIVE\nexit 1\n');
  fs.chmodSync(bad, 0o755);
  const liar = path.join(t.tools, 'liar');
  fs.writeFileSync(liar, '#!/bin/sh\necho \'{"opaque":["SENSITIVE"]}\'\n');
  fs.chmodSync(liar, 0o755);
  for (const [args, code] of [
    [['--classifier', bad], 'classifier_failed'],
    [['--classifier', liar], 'classifier_failed'],
    [['--classifier', path.join(t.tools, 'SENSITIVE-missing')], 'classifier_failed'],
    [[], 'invalid_arguments'],
  ]) {
    const r = run(BASELINE_CLI, ['capture', '--repo', t.repo, '--source-ref', b, ...args, '--output', '-']);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `snippet-baseline: error ${code}\n`);
  }
});

test('CLI: classifier-free verify passes the bootstrap set and fails every unmatched change with hashes only', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const captured = captureInto(t, b);
  const c = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
  const ok = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', c]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  assertSafe(ok);

  // A new hash-only block, and a changed one.
  t.write('sdk/javascript/hidden-area.mdx', page('# Hidden', `${T}ts`, 'SECRET_ONE; SECRET_CHANGED;', T, `${T}ts`, 'SECRET_NEW;', T, ''));
  const changed = t.commit('hash-only change');
  const r1 = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', changed, '--base-ref', c]);
  assert.equal(r1.status, 1);
  assertSafe(r1);
  const reasons1 = r1.stdout.trim().split('\n').map((l) => l.split(' ')[0]).sort();
  assert.deepEqual(reasons1, ['new_failure', 'new_failure', 'stale_exception']);
  t.g('reset', '-q', '--hard', c);

  // An unchanged opaque block, and an unchanged ordinary block whose message holds sensitive text, each gain a
  // diagnostic: the trusted base lists one fewer than the check now finds.
  const fewer = edited(captured, (r) => ({ ...r, diagnostics: r.diagnostics.slice(1) }));
  const base = commitBaseline(t, fewer.jsonl, fewer.meta, 'trusted base with fewer diagnostics');
  const r2 = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', base, '--base-ref', base]);
  assert.equal(r2.status, 1);
  assertSafe(r2);
  const lines = r2.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.startsWith('new_diagnostic ')));
  assert.equal(lines.filter((l) => l.endsWith('sdk/javascript/public-page.mdx:2')).length, 1);
});

test('CLI: a proposed file cannot reclassify, add or unlock output; trusted ordinary fields only', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const captured = captureInto(t, b);
  const c = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
  const unlocked = [...parseBaseline(captured.jsonl).values()].map((r) => (r.file ? r : {
    id: r.id, kind: 'block', file: 'sdk/javascript/hidden-area.mdx', line: 2, language: 'ts', reason: 'SENSITIVE reason', owner: 'o',
    diagnostics: r.diagnostics.map((key) => ({ key, code: 'SENSITIVE', line: 3 })),
  }));
  t.write('sdk/javascript/hidden-area.mdx', page('# Hidden', `${T}ts`, 'SECRET_ONE; SECRET_TWO;', T, `${T}ts`, 'SECRET_NEW;', T, ''));
  t.write(BASELINE_PATH, serialize(unlocked));
  const head = t.commit('proposed');
  const r = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head, '--base-ref', c]);
  assert.equal(r.status, 1);
  assertSafe(r);
  assert.deepEqual(r.stdout.trim().split('\n').map((l) => l.split(' ')[0]), ['altered_exception', 'new_failure']);

  // The new failure listed as a new exception: still refused.
  const withNew = captureInto(t, head);
  t.write(BASELINE_PATH, withNew.jsonl);
  const head2 = t.commit('proposed exception');
  const r2 = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head2, '--base-ref', c]);
  assert.equal(r2.status, 1);
  assertSafe(r2);
  assert.deepEqual(r2.stdout.trim().split('\n').map((l) => l.split(' ')[0]), ['added_exception']);
});

test('CLI: bootstrap — a base without the file uses only the recorded commit and digest', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const captured = captureInto(t, b);
  const c = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
  const digest = sha256(captured.jsonl);
  // The PR's base predates the baseline (b); its head adds a failure and a matching exception.
  t.write('sdk/javascript/public-page.mdx', page('# Public', `${T}ts`, 'console.log(SENSITIVE_PUBLIC_NAME);', T, `${T}ts`, 'newBadName;', T, ''));
  t.write(BASELINE_PATH, captureInto(t, t.commit('new failure')).jsonl);
  const head = t.commit('new exception');

  const none = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head, '--base-ref', b]);
  assert.deepEqual([none.status, none.stderr], [2, 'snippet-baseline: error trusted_base_unavailable\n']);
  const wrong = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head, '--base-ref', b, '--bootstrap-ref', c, '--bootstrap-digest', H('0')]);
  assert.deepEqual([wrong.status, wrong.stderr], [2, 'snippet-baseline: error bootstrap_mismatch\n']);
  const elsewhere = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head, '--base-ref', b, '--bootstrap-ref', head, '--bootstrap-digest', digest]);
  assert.deepEqual([elsewhere.status, elsewhere.stderr], [2, 'snippet-baseline: error bootstrap_mismatch\n']);
  const boot = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', head, '--base-ref', b, '--bootstrap-ref', c, '--bootstrap-digest', digest]);
  assert.equal(boot.status, 1);
  assertSafe(boot);
  assert.deepEqual(boot.stdout.trim().split('\n').map((l) => l.split(' ')[0]), ['added_exception']);
  const exact = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', b, '--bootstrap-ref', c, '--bootstrap-digest', digest]);
  assert.equal(exact.status, 0, exact.stderr);
});

for (const form of ['ordinary', 'opaque']) {
  test(`CLI: ${form} reductions require current metadata and become a usable trusted base`, () => {
    const t = makeRepo();
    const b = t.commit('pages');
    const captured = captureInto(t, b);
    const c = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
    const file = form === 'ordinary' ? 'sdk/javascript/public-page.mdx' : 'sdk/javascript/hidden-area.mdx';
    t.write(file, PASSING);
    const fixed = t.commit('fixed example');
    const reduced = captureInto(t, fixed);
    const stale = commitBaseline(t, reduced.jsonl, captured.meta, 'removed exception with old metadata');
    const args = ['verify', '--repo', t.repo, '--base-ref', c];
    const rejected = run(BASELINE_CLI, [...args, '--source-ref', stale]);
    assert.deepEqual([rejected.status, rejected.stdout, rejected.stderr], [2, '', 'snippet-baseline: error proposed_metadata_mismatch\n']);
    for (const field of ['counts', 'sdk', 'typescript', 'corpus', 'identity', 'sourceCommit', 'digests']) {
      const bad = JSON.parse(reduced.meta);
      if (field === 'counts') bad.counts.diagnostics += 1;
      else if (field === 'digests') bad.digests.config = H('0');
      else bad[field] = 'SENSITIVE';
      const altered = commitBaseline(t, reduced.jsonl, JSON.stringify(bad), 'invalid proposed metadata');
      const result = run(BASELINE_CLI, [...args, '--source-ref', altered]);
      assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', 'snippet-baseline: error proposed_metadata_mismatch\n']);
    }
    const accepted = commitBaseline(t, reduced.jsonl, reduced.meta, 'reduced baseline and metadata');
    const first = run(BASELINE_CLI, [...args, '--source-ref', accepted]);
    assert.equal(first.status, 0, first.stderr);
    const next = t.commit('next revision');
    const second = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', next, '--base-ref', accepted]);
    assert.equal(second.status, 0, second.stderr);
    assertSafe(second);
  });
}

test('CLI: the resolved set stays an empty tracked file; deleting it never reopens the bootstrap set', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const captured = captureInto(t, b);
  const c0 = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
  const digest = sha256(captured.jsonl);
  const boot = ['--bootstrap-ref', c0, '--bootstrap-digest', digest];
  t.write('sdk/javascript/public-page.mdx', PASSING);
  t.write('sdk/javascript/hidden-area.mdx', PASSING);
  const fixed = t.commit('every example fixed');
  const resolved = captureInto(t, fixed);
  assert.equal(resolved.jsonl, '');

  // Deleting the file, with or without its metadata, is rejected even when every example passes.
  fs.rmSync(path.join(t.repo, BASELINE_PATH));
  t.write(META_PATH, resolved.meta);
  const deleted = t.commit('baseline file deleted');
  fs.rmSync(path.join(t.repo, META_PATH));
  const bothDeleted = t.commit('baseline and metadata deleted');
  for (const source of [deleted, bothDeleted]) {
    const r = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', source, '--base-ref', c0, ...boot]);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'snippet-baseline: error baseline_removed\n']);
  }

  // An empty file with current metadata is the resolved set, and works as the next trusted base.
  const empty = commitBaseline(t, '', resolved.meta, 'empty baseline');
  const accepted = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', empty, '--base-ref', c0]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const next = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', t.commit('next revision'), '--base-ref', empty, ...boot]);
  assert.equal(next.status, 0, next.stderr);

  // Restoring the old failures and exceptions on top of the empty set is an addition, bootstrap or not.
  const restore = () => {
    t.write('sdk/javascript/public-page.mdx', page('# Public', `${T}ts`, 'console.log(SENSITIVE_PUBLIC_NAME);', T, `${T}ts`, 'const fine = 1;', T, ''));
    t.write('sdk/javascript/hidden-area.mdx', page('# Hidden', `${T}ts`, 'SECRET_ONE; SECRET_TWO;', T, ''));
    return commitBaseline(t, captured.jsonl, captured.meta, 'old failures and exceptions restored');
  };
  const regrown = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', restore(), '--base-ref', empty, ...boot]);
  assert.equal(regrown.status, 1);
  assertSafe(regrown);
  assert.deepEqual(regrown.stdout.trim().split('\n').map((l) => l.split(' ')[0]), ['added_exception', 'added_exception']);

  // A base that once held the baseline and lost it fails closed; the bootstrap is only for a base that predates it.
  fs.rmSync(path.join(t.repo, BASELINE_PATH));
  fs.rmSync(path.join(t.repo, META_PATH));
  t.write('sdk/javascript/public-page.mdx', PASSING);
  t.write('sdk/javascript/hidden-area.mdx', PASSING);
  const lost = t.commit('base lost the baseline');
  const reopened = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', restore(), '--base-ref', lost, ...boot]);
  assert.deepEqual([reopened.status, reopened.stdout, reopened.stderr], [2, '', 'snippet-baseline: error baseline_removed\n']);
  const predates = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', c0, '--base-ref', b, ...boot]);
  assert.equal(predates.status, 0, predates.stderr);
});

test('CLI: compiler tracing stays silent in both tools, including before failed classification', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const tracing = path.join(t.tools, 'trace-config.json');
  fs.writeFileSync(tracing, JSON.stringify({ ...config, compilerOptions: {
    ...config.compilerOptions, common: { ...config.compilerOptions.common, traceResolution: true, extendedDiagnostics: true, listFiles: true },
  } }));
  t.write('sdk/javascript/hidden-area.mdx', page(`${T}ts`, 'import { value } from "SECRET-module-SENSITIVE";', T));
  const imports = t.commit('module resolution input');
  const check = run(CHECK_CLI, ['--repo', t.repo, '--source-ref', imports, '--config', tracing]);
  assert.equal(check.status, 1);
  assertSafe(check);
  const bad = path.join(t.tools, 'SENSITIVE-missing-classifier');
  const failedCapture = run(BASELINE_CLI, ['capture', '--repo', t.repo, '--source-ref', imports, '--config', tracing, '--classifier', bad]);
  assert.deepEqual([failedCapture.status, failedCapture.stdout, failedCapture.stderr], [2, '', 'snippet-baseline: error classifier_failed\n']);
  // Successful capture uses the same silent compiler host before it emits the classified artifact.
  const out = path.join(t.tools, 'traced.jsonl');
  const meta = path.join(t.tools, 'traced.meta.json');
  const capture = run(BASELINE_CLI, ['capture', '--repo', t.repo, '--source-ref', imports, '--config', tracing,
    '--classifier', t.classifier, '--output', out, '--meta', meta]);
  assert.equal(capture.status, 0, capture.stderr);
  assertSafe(capture);
  const base = commitBaseline(t, fs.readFileSync(out, 'utf8'), fs.readFileSync(meta, 'utf8'), 'traced baseline');
  const verify = run(BASELINE_CLI, ['verify', '--repo', t.repo, '--source-ref', base, '--base-ref', base, '--config', tracing]);
  assert.equal(verify.status, 0, verify.stderr);
  assertSafe(verify);
});

test('CLI: error paths print one fixed code and nothing they were given', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const captured = captureInto(t, b);
  const c = commitBaseline(t, captured.jsonl, captured.meta, 'baseline');
  t.write(BASELINE_PATH, 'SENSITIVE {not json\n');
  const malformed = t.commit('malformed');
  const badConfig = path.join(t.tools, 'config.json');
  fs.writeFileSync(badConfig, JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, common: { ...config.compilerOptions.common, target: 'SENSITIVE_TARGET' } } }));
  const brokenConfig = path.join(t.tools, 'broken.json');
  fs.writeFileSync(brokenConfig, '{ SENSITIVE');
  const tampered = edited(captured, (r) => r);
  t.write(BASELINE_PATH, captured.jsonl.replace(/"owner":"raj-dubey1"/, '"owner":"someone"'));
  t.write(META_PATH, tampered.meta);
  const mismatched = t.commit('baseline that does not match its metadata');
  const cases = [
    [['verify', '--repo', t.repo, '--source-ref', malformed, '--base-ref', c], 'malformed_baseline'],
    [['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', malformed], 'malformed_baseline'],
    [['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', mismatched], 'trusted_base_mismatch'],
    [['verify', '--repo', t.repo, '--source-ref', 'SENSITIVE_REF', '--base-ref', c], 'git_error'],
    [['verify', '--repo', path.join(t.tools, 'SENSITIVE-nowhere'), '--base-ref', c], 'git_error'],
    [['capture', '--repo', t.repo, '--source-ref', b, '--classifier', t.classifier, '--config', badConfig], 'compiler_options'],
    [['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', c, '--config', badConfig], 'policy_mismatch'],
    [['verify', '--repo', t.repo, '--source-ref', c, '--base-ref', c, '--config', brokenConfig], 'invalid_config'],
    [['verify', '--SENSITIVE', 'x'], 'invalid_arguments'],
    [['verify', '--bootstrap-ref', c], 'invalid_arguments'],
    [['verify', '--bootstrap-ref', c, '--bootstrap-digest', 'SENSITIVE'], 'invalid_arguments'],
    [['SENSITIVE'], 'invalid_arguments'],
    [['capture', '--repo', t.repo, '--source-ref', b, '--classifier', t.classifier, '--output', path.join(t.tools, 'SENSITIVE-dir', 'x')], 'write_failed'],
  ];
  for (const [args, code] of cases) {
    const r = run(BASELINE_CLI, args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `snippet-baseline: error ${code}\n`], args.join(' '));
  }
  const check = run(CHECK_CLI, ['--repo', t.repo, '--source-ref', 'SENSITIVE_REF']);
  assert.deepEqual([check.status, check.stdout, check.stderr], [2, '', 'check-snippets: error git_error\n']);
});

test('CLI: check-snippets prints counts and failing block hashes only', () => {
  const t = makeRepo();
  const b = t.commit('pages');
  const r = run(CHECK_CLI, ['--repo', t.repo, '--source-ref', b]);
  assert.equal(r.status, 1);
  assertSafe(r);
  assert.equal(r.stdout.trim().split('\n').length, 2);
  assert.equal(r.stderr, 'check-snippets: pages 2, blocks 3, passing 1, failing 2, diagnostics 3, folded 0, errors 0\n');
});
