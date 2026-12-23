// node scripts/llms/snippet-baseline.mjs capture --source-ref <ref> --classifier <executable> [--output <file>|-] [--meta <file>]
// node scripts/llms/snippet-baseline.mjs verify [--source-ref <ref>] [--proposed-ref <ref>] [--base-ref <ref>]
//                                             [--bootstrap-ref <commit> --bootstrap-digest <sha256>]
//
// The snippet exception baseline: stable identities for failing blocks, folded fences and fence errors, the
// snippet-baseline.jsonl format, the comparison rules and the only renderer either CLI prints through. Pages and
// the baseline are read from Git revisions; the checkout is never switched or edited. See README.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TOOLING_DIR, CONFIG_PATH, SafeError, sha256, normalizeLanguage, loadConfig, checkPages, isCorpusPage,
} from './check-snippets.mjs';

export const BASELINE_PATH = 'scripts/llms/snippet-baseline.jsonl';
export const META_PATH = 'scripts/llms/snippet-baseline.meta.json';
export const IDENTITY_VERSION = 'snippet-identity/v1';
export const REASONS = {
  block: 'Existing snippet diagnostic',
  folded: 'Existing folded fence',
  error: 'Existing fence error',
};
// An opaque record never says which kind it is.
export const OPAQUE_REASON = REASONS.block;

const HASH = /^[0-9a-f]{64}$/;
const ORDINARY_KEYS = ['id', 'kind', 'file', 'line', 'language', 'reason', 'owner', 'diagnostics'];
const OPAQUE_KEYS = ['id', 'diagnostics', 'reason', 'owner'];
const hashOf = (parts) => sha256(JSON.stringify([IDENTITY_VERSION, ...parts]));

/**
 * Failures with stable identities, from a `checkPages` result. A block's id hashes its page, language, kind,
 * fixture, code and its occurrence among identical blocks on that page; never a line number. A diagnostic's key
 * hashes the block id, code, block-relative position and message. Each failure keeps its location and raw text in
 * memory only: `{ id, kind, file, line, language, diagnostics: [{ key, code, line, message }], texts }`.
 */
export function identifyFailures(result) {
  const seen = new Map();
  const occurrence = (tuple) => {
    const k = JSON.stringify(tuple);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n;
  };
  const failures = [];
  for (const { block, diagnostics } of result.blocks) {
    const tuple = [block.pagePath, normalizeLanguage(block.language), 'block', block.fixture ?? '', block.code.replace(/\r\n?/g, '\n')];
    const id = hashOf([...tuple, occurrence(tuple)]);
    if (!diagnostics.length) continue;
    failures.push({
      id, kind: 'block', file: block.pagePath, line: block.startLine, language: normalizeLanguage(block.language),
      diagnostics: diagnostics.map((d) => ({
        key: hashOf(['diagnostic', id, d.code, d.line, d.character, d.message]),
        code: d.code, line: block.codeStartLine + d.line, message: d.message,
      })),
      texts: diagnostics.map((d) => `${d.code} ${d.message}`),
    });
  }
  for (const { entry, text } of result.folded) {
    const tuple = [entry.pagePath, normalizeLanguage(entry.language), 'folded', '', text];
    failures.push({
      id: hashOf([...tuple, occurrence(tuple)]), kind: 'folded', file: entry.pagePath, line: entry.line,
      language: normalizeLanguage(entry.language), diagnostics: [], texts: [text],
    });
  }
  for (const { entry, text } of result.errors) {
    const tuple = [entry.pagePath, '', 'error', '', `${entry.message}\n${text}`];
    failures.push({
      id: hashOf([...tuple, occurrence(tuple)]), kind: 'error', file: entry.pagePath, line: entry.line,
      language: '', diagnostics: [], texts: [entry.message, text],
    });
  }
  return failures;
}

const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** The committed record for a failure: ordinary (located, no message text) or opaque (hashes only). */
export function toRecord(failure, { opaque, owner }) {
  if (opaque) {
    return { id: failure.id, diagnostics: failure.diagnostics.map((d) => d.key).sort(), reason: OPAQUE_REASON, owner };
  }
  return {
    id: failure.id, kind: failure.kind, file: failure.file, line: failure.line, language: failure.language,
    reason: REASONS[failure.kind], owner,
    diagnostics: failure.diagnostics.map((d) => ({ key: d.key, code: d.code, line: d.line })).sort(byKey),
  };
}

const ordered = (record, keys) => Object.fromEntries(keys.map((k) => [k, record[k]]));
const isOpaque = (record) => !Object.hasOwn(record, 'file');
export const diagnosticKeys = (record) => record.diagnostics.map((d) => (typeof d === 'string' ? d : d.key));

/** Canonical JSONL: one record per line, sorted by id, fixed key order, LF, final newline. */
export function serialize(records) {
  return [...records]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => JSON.stringify(isOpaque(r) ? ordered(r, OPAQUE_KEYS) : ordered(r, ORDINARY_KEYS)))
    .map((line) => `${line}\n`).join('');
}

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

function validRecord(r) {
  if (exactKeys(r, OPAQUE_KEYS)) {
    return HASH.test(r.id) && typeof r.reason === 'string' && typeof r.owner === 'string'
      && Array.isArray(r.diagnostics) && r.diagnostics.every((d) => typeof d === 'string' && HASH.test(d));
  }
  return exactKeys(r, ORDINARY_KEYS) && HASH.test(r.id) && Object.hasOwn(REASONS, r.kind)
    && typeof r.file === 'string' && Number.isInteger(r.line) && typeof r.language === 'string'
    && typeof r.reason === 'string' && typeof r.owner === 'string' && Array.isArray(r.diagnostics)
    && r.diagnostics.every((d) => exactKeys(d, ['key', 'code', 'line']) && HASH.test(d.key)
      && typeof d.code === 'string' && Number.isInteger(d.line));
}

/** Parse a baseline. Anything unexpected, including a repeated id, is `malformed_baseline`. */
export function parseBaseline(text) {
  if (typeof text !== 'string' || (text.length && !text.endsWith('\n'))) throw new SafeError('malformed_baseline');
  const records = new Map();
  for (const line of text.split('\n').slice(0, -1)) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new SafeError('malformed_baseline');
    }
    if (!validRecord(record) || records.has(record.id)) throw new SafeError('malformed_baseline');
    records.set(record.id, record);
  }
  return records;
}

/** Elements of `a` not matched one-for-one in `b` (multiset difference). */
function excess(a, b) {
  const left = new Map();
  for (const k of b) left.set(k, (left.get(k) ?? 0) + 1);
  const out = [];
  for (const k of a) {
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else out.push(k);
  }
  return out;
}

// A proposed record may drop diagnostics and move lines; nothing else about a trusted record may change.
const shape = (r) => (isOpaque(r) ? ['opaque', r.reason, r.owner] : ['ordinary', r.kind, r.file, r.language, r.reason, r.owner]);

/**
 * Compare the current failures with the proposed baseline (the file on the branch) and the trusted baseline
 * (the base branch's file, or the bootstrap commit's). Every argument is a Map of id → record; current records
 * carry `diagnostics` as keys or `{ key }`. Returns violations `{ reason, id, diagnostic? }`:
 * - added_exception: the proposed file has a record or diagnostic the trusted one lacks;
 * - altered_exception: a trusted record's kind, form, file, reason or owner changed;
 * - new_failure / new_diagnostic: a current failure the proposed file doesn't list;
 * - stale_exception: a proposed record or diagnostic that no longer fails.
 */
export function compareBaselines({ trusted, proposed, current }) {
  const violations = [];
  const sortedIds = (map) => [...map.keys()].sort();
  for (const id of sortedIds(proposed)) {
    const p = proposed.get(id);
    const t = trusted.get(id);
    if (!t) {
      violations.push({ reason: 'added_exception', id });
      continue;
    }
    if (JSON.stringify(shape(p)) !== JSON.stringify(shape(t))) violations.push({ reason: 'altered_exception', id });
    for (const k of excess(diagnosticKeys(p), diagnosticKeys(t)).sort()) violations.push({ reason: 'added_exception', id, diagnostic: k });
  }
  for (const id of sortedIds(current)) {
    const c = current.get(id);
    const p = proposed.get(id);
    if (!p) {
      violations.push({ reason: 'new_failure', id });
      continue;
    }
    for (const k of excess(diagnosticKeys(c), diagnosticKeys(p)).sort()) violations.push({ reason: 'new_diagnostic', id, diagnostic: k });
  }
  for (const id of sortedIds(proposed)) {
    const p = proposed.get(id);
    const c = current.get(id);
    if (!c) {
      violations.push({ reason: 'stale_exception', id });
      continue;
    }
    for (const k of excess(diagnosticKeys(p), diagnosticKeys(c)).sort()) violations.push({ reason: 'stale_exception', id, diagnostic: k });
  }
  return violations;
}

/**
 * The only output boundary. A violation prints its reason and hashes; a location is added only from a trusted
 * ordinary record. Current failures, proposed records and error payloads never reach the output.
 */
export function renderViolations(violations, trusted) {
  return violations.map((v) => {
    const t = trusted.get(v.id);
    const where = t && !isOpaque(t) ? ` ${t.file}:${t.line}` : '';
    return `${v.reason} ${v.id}${v.diagnostic ? ` ${v.diagnostic}` : ''}${where}`;
  });
}

export const renderError = (tool, error) => `${tool}: error ${error instanceof SafeError ? error.code : 'internal_error'}`;

// ---------------------------------------------------------------------------------------------------- Git access

function git(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    throw new SafeError('git_error');
  }
}

export const resolveCommit = (repo, ref) => git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();

/** A file at a commit, or null when the commit doesn't have it. */
export function readAt(repo, commit, path) {
  const listed = git(repo, ['ls-tree', '--name-only', commit, '--', path]).trim();
  return listed === path ? git(repo, ['show', `${commit}:${path}`]) : null;
}

/** The corpus pages at a commit, sorted by path. */
export function corpusAt(repo, commit, config) {
  const dir = config.corpus.directory.replace(/\/+$/, '');
  return git(repo, ['ls-tree', '--name-only', commit, '--', `${dir}/`]).split('\n')
    .filter((p) => p && isCorpusPage(p, config)).sort()
    .map((path) => ({ path, text: git(repo, ['show', `${commit}:${path}`]) }));
}

// ---------------------------------------------------------------------------------------------------- Pins

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** The SDK pin in this checkout's facts file must match package.json, the lock and the installed package. */
export function checkPins(config) {
  try {
    const facts = readJson(join(TOOLING_DIR, '..', '..', config.sdk.factsFile));
    const pkg = readJson(join(TOOLING_DIR, 'package.json'));
    const lock = readJson(join(TOOLING_DIR, 'package-lock.json'));
    const installed = readJson(join(TOOLING_DIR, 'node_modules', config.sdk.package, 'package.json'));
    const typescriptVersion = readJson(join(TOOLING_DIR, 'node_modules', 'typescript', 'package.json')).version;
    const versions = [pkg.devDependencies?.[config.sdk.package], lock.packages?.[`node_modules/${config.sdk.package}`]?.version, installed.version];
    if (facts.package !== config.sdk.package || versions.some((v) => v !== facts.version)) throw new Error('pin');
    if (pkg.devDependencies?.typescript !== typescriptVersion || lock.packages?.['node_modules/typescript']?.version !== typescriptVersion) throw new Error('pin');
    return { sdk: { package: config.sdk.package, version: facts.version }, typescript: typescriptVersion };
  } catch {
    throw new SafeError('sdk_version_mismatch');
  }
}

const fileDigest = (path) => {
  try {
    return sha256(readFileSync(path));
  } catch {
    throw new SafeError('tooling_not_installed');
  }
};

// ---------------------------------------------------------------------------------------------------- Capture

/**
 * Ask the classifier which failures must be opaque (hash-only). It gets `{"items":[{id, path, texts}]}` on stdin and
 * must print `{"opaque":[id, …]}` and exit 0. Anything else fails the capture: there is no fallback.
 */
export function classify(classifier, failures) {
  if (!classifier) throw new SafeError('classifier_required');
  const input = JSON.stringify({ items: failures.map((f) => ({ id: f.id, path: f.file, texts: f.texts })) });
  const run = spawnSync(classifier, [], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (run.error || run.status !== 0) throw new SafeError('classifier_failed');
  let out;
  try {
    out = JSON.parse(run.stdout);
  } catch {
    throw new SafeError('classifier_failed');
  }
  const ids = new Set(failures.map((f) => f.id));
  if (!exactKeys(out, ['opaque']) || !Array.isArray(out.opaque) || !out.opaque.every((id) => ids.has(id))) {
    throw new SafeError('classifier_failed');
  }
  return new Set(out.opaque);
}

/** Check the corpus at a commit; returns the failures with identities and the counts. */
export function runCheck({ repo, commit, config }) {
  const pages = corpusAt(repo, commit, config);
  let result;
  try {
    result = checkPages(pages, { config });
  } catch (error) {
    throw error instanceof SafeError ? error : new SafeError('checker_failed');
  }
  const failures = identifyFailures(result);
  const failingBlocks = failures.filter((f) => f.kind === 'block').length;
  return {
    failures,
    counts: {
      pages: result.pages,
      blocks: result.blocks.length,
      passing: result.blocks.length - failingBlocks,
      failing: failingBlocks,
      diagnostics: failures.reduce((n, f) => n + f.diagnostics.length, 0),
      folded: result.folded.length,
      errors: result.errors.length,
    },
  };
}

/** Capture the baseline for the corpus at `sourceRef`. Returns `{ jsonl, meta, counts, opaque }`. */
export function capture({ repo, sourceRef, classifier, configPath = CONFIG_PATH }) {
  const config = loadConfig(configPath);
  const pins = checkPins(config);
  const commit = resolveCommit(repo, sourceRef);
  const { failures, counts } = runCheck({ repo, commit, config });
  const opaque = classify(classifier, failures);
  const records = failures.map((f) => toRecord(f, { opaque: opaque.has(f.id), owner: config.owner }));
  const jsonl = serialize(records);
  const meta = {
    schema: 'snippet-baseline-meta/v1',
    sourceCommit: commit,
    corpus: `${config.corpus.directory}/*.mdx`,
    sdk: pins.sdk,
    typescript: pins.typescript,
    identity: IDENTITY_VERSION,
    digests: {
      config: fileDigest(configPath),
      lock: fileDigest(join(TOOLING_DIR, 'package-lock.json')),
      baseline: sha256(jsonl),
    },
    counts: { ...counts, records: records.length },
  };
  return { jsonl, meta: `${JSON.stringify(meta, null, 2)}\n`, counts, opaque: opaque.size };
}

// ---------------------------------------------------------------------------------------------------- Verify

/** True when any commit reachable from `commit` added, changed or deleted `path`. */
const hadFile = (repo, commit, path) => git(repo, ['rev-list', '-1', commit, '--', path]).trim() !== '';

/**
 * The trusted baseline and metadata: the base revision's files, else the bootstrap commit's, checked by digest.
 * The bootstrap is only for a base that predates the baseline: a base whose history ever held either file has been
 * initialized, so a missing file there fails closed instead of restoring the bootstrap set.
 */
export function loadTrusted({ repo, baseRef, bootstrapRef, bootstrapDigest }) {
  if (baseRef) {
    const commit = resolveCommit(repo, baseRef);
    const text = readAt(repo, commit, BASELINE_PATH);
    if (text !== null) return { text, records: parseBaseline(text), meta: readAt(repo, commit, META_PATH) };
    if (hadFile(repo, commit, BASELINE_PATH) || hadFile(repo, commit, META_PATH)) throw new SafeError('baseline_removed');
  }
  if (bootstrapRef && bootstrapDigest) {
    const commit = resolveCommit(repo, bootstrapRef);
    const text = readAt(repo, commit, BASELINE_PATH);
    if (text === null || sha256(text) !== bootstrapDigest) throw new SafeError('bootstrap_mismatch');
    return { text, records: parseBaseline(text), meta: readAt(repo, commit, META_PATH) };
  }
  throw new SafeError('trusted_base_unavailable');
}

/** The trusted metadata must describe the trusted baseline and name the installed SDK, compiler, config and lock. */
function checkTrustedMeta(trusted, pins, configPath) {
  let meta;
  try {
    meta = JSON.parse(trusted.meta);
  } catch {
    throw new SafeError('trusted_base_unavailable');
  }
  if (meta?.digests?.baseline !== sha256(trusted.text)) throw new SafeError('trusted_base_mismatch');
  if (meta?.sdk?.package !== pins.sdk.package || meta?.sdk?.version !== pins.sdk.version || meta?.typescript !== pins.typescript) {
    throw new SafeError('sdk_version_mismatch');
  }
  if (meta?.digests?.config !== fileDigest(configPath) || meta?.digests?.lock !== fileDigest(join(TOOLING_DIR, 'package-lock.json'))) {
    throw new SafeError('policy_mismatch');
  }
}

/** Accepted proposals must remain usable as the next trusted base, including after exception reductions. */
function checkProposedMeta(text, baseline, pins, config, configPath, counts) {
  let meta;
  try {
    meta = JSON.parse(text);
  } catch {
    throw new SafeError('proposed_metadata_mismatch');
  }
  const expectedCounts = { ...counts, records: baseline.records.size };
  if (meta?.schema !== 'snippet-baseline-meta/v1' || meta?.identity !== IDENTITY_VERSION
    || !/^[0-9a-f]{40}$/.test(meta?.sourceCommit ?? '')
    || meta?.corpus !== `${config.corpus.directory}/*.mdx`
    || meta?.sdk?.package !== pins.sdk.package || meta?.sdk?.version !== pins.sdk.version
    || meta?.typescript !== pins.typescript
    || meta?.digests?.baseline !== sha256(baseline.text)
    || meta?.digests?.config !== fileDigest(configPath)
    || meta?.digests?.lock !== fileDigest(join(TOOLING_DIR, 'package-lock.json'))
    || !exactKeys(meta?.counts, Object.keys(expectedCounts))
    || Object.entries(expectedCounts).some(([key, value]) => meta.counts[key] !== value)) {
    throw new SafeError('proposed_metadata_mismatch');
  }
}

/** Verify the corpus at `sourceRef` against the proposed and trusted baselines. Returns `{ lines, ok, matched }`. */
export function verify({ repo, sourceRef = 'HEAD', proposedRef = sourceRef, baseRef, bootstrapRef, bootstrapDigest, configPath = CONFIG_PATH }) {
  const config = loadConfig(configPath);
  const pins = checkPins(config);
  const trusted = loadTrusted({ repo, baseRef, bootstrapRef, bootstrapDigest });
  if (trusted.meta === null) throw new SafeError('trusted_base_unavailable');
  checkTrustedMeta(trusted, pins, configPath);
  const proposedCommit = resolveCommit(repo, proposedRef);
  // The file stays tracked once the last exception goes: an empty file is the initialized empty set.
  const proposedText = readAt(repo, proposedCommit, BASELINE_PATH);
  if (proposedText === null) throw new SafeError('baseline_removed');
  const proposed = parseBaseline(proposedText);
  const { failures, counts } = runCheck({ repo, commit: resolveCommit(repo, sourceRef), config });
  const current = new Map(failures.map((f) => [f.id, { id: f.id, diagnostics: f.diagnostics.map((d) => d.key) }]));
  const violations = compareBaselines({ trusted: trusted.records, proposed, current });
  if (!violations.length) {
    checkProposedMeta(readAt(repo, proposedCommit, META_PATH), { text: proposedText, records: proposed }, pins, config, configPath, counts);
  }
  return { lines: renderViolations(violations, trusted.records), ok: violations.length === 0, matched: current.size };
}

// ---------------------------------------------------------------------------------------------------- CLI

const FLAGS = {
  capture: ['repo', 'source-ref', 'classifier', 'output', 'meta', 'config'],
  verify: ['repo', 'source-ref', 'proposed-ref', 'base-ref', 'bootstrap-ref', 'bootstrap-digest', 'config'],
  check: ['repo', 'source-ref', 'config'],
};

export function parseArgs(argv, command) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || !FLAGS[command].includes(flag.slice(2)) || value === undefined || Object.hasOwn(options, flag.slice(2))) {
      throw new SafeError('invalid_arguments');
    }
    options[flag.slice(2)] = value;
  }
  if (options['bootstrap-digest'] !== undefined && !HASH.test(options['bootstrap-digest'])) throw new SafeError('invalid_arguments');
  if (Boolean(options['bootstrap-ref']) !== Boolean(options['bootstrap-digest'])) throw new SafeError('invalid_arguments');
  return options;
}

const repoOf = (options) => options.repo ?? git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
const configOf = (options) => options.config ?? CONFIG_PATH;

/** check-snippets.mjs CLI: counts and failing block hashes for the corpus at a revision. */
export async function runCheckCli(argv, out = process.stdout, err = process.stderr) {
  try {
    const options = parseArgs(argv, 'check');
    const repo = repoOf(options);
    const config = loadConfig(configOf(options));
    checkPins(config);
    const { failures, counts } = runCheck({ repo, commit: resolveCommit(repo, options['source-ref'] ?? 'HEAD'), config });
    for (const f of [...failures].sort((a, b) => (a.id < b.id ? -1 : 1))) out.write(`failure ${f.id}\n`);
    err.write(`check-snippets: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}\n`);
    return failures.length ? 1 : 0;
  } catch (error) {
    err.write(`${renderError('check-snippets', error)}\n`);
    return 2;
  }
}

export async function runBaselineCli(argv, out = process.stdout, err = process.stderr) {
  const tool = 'snippet-baseline';
  try {
    const [command, ...rest] = argv;
    if (command !== 'capture' && command !== 'verify') throw new SafeError('invalid_arguments');
    const options = parseArgs(rest, command);
    const repo = repoOf(options);
    if (command === 'capture') {
      if (!options['source-ref'] || !options.classifier) throw new SafeError('invalid_arguments');
      const result = capture({ repo, sourceRef: options['source-ref'], classifier: options.classifier, configPath: configOf(options) });
      try {
        if (!options.output || options.output === '-') out.write(result.jsonl);
        else writeFileSync(options.output, result.jsonl);
        if (options.meta) writeFileSync(options.meta, result.meta);
      } catch {
        throw new SafeError('write_failed');
      }
      err.write(`${tool}: captured ${Object.entries(result.counts).map(([k, v]) => `${k} ${v}`).join(', ')}, opaque ${result.opaque}\n`);
      return 0;
    }
    const result = verify({
      repo, sourceRef: options['source-ref'], proposedRef: options['proposed-ref'] ?? options['source-ref'],
      baseRef: options['base-ref'], bootstrapRef: options['bootstrap-ref'], bootstrapDigest: options['bootstrap-digest'],
      configPath: configOf(options),
    });
    for (const line of result.lines) out.write(`${line}\n`);
    err.write(result.ok ? `${tool}: ok, ${result.matched} failures match the baseline\n` : `${tool}: ${result.lines.length} violations\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    err.write(`${renderError(tool, error)}\n`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runBaselineCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write('snippet-baseline: error internal_error\n');
    process.exitCode = 2;
  });
}
