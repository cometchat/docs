// node scripts/llms/snippet-baseline.mjs capture --source-ref <ref> --classifier <executable> [--output <file>|-] [--meta <file>]
// node scripts/llms/snippet-baseline.mjs verify [--source-ref <ref>] [--proposed-ref <ref>] [--base-ref <ref>]
//                                             [--bootstrap-ref <commit> --bootstrap-digest <sha256>]
//
// The snippet exception baseline: stable identities for failing blocks, folded fences, fence errors, broken links
// and index failures, the snippet-baseline.jsonl format, the comparison rules and the only renderer either CLI
// prints through. Pages, docs.json and the baseline are read from Git revisions; the checkout is never switched or
// edited. See README.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TOOLING_DIR, CONFIG_PATH, SafeError, sha256, normalizeLanguage, loadConfig, checkPages, isCorpusPage,
} from './check-snippets.mjs';
import { gitSource, checkLinks, checkIndex } from './check-doc-links.mjs';

export const BASELINE_PATH = 'scripts/llms/snippet-baseline.jsonl';
export const META_PATH = 'scripts/llms/snippet-baseline.meta.json';
export const IDENTITY_VERSION = 'snippet-identity/v1';
export const META_SCHEMA = 'snippet-baseline-meta/v2';
export const REASONS = {
  block: 'Existing snippet diagnostic',
  folded: 'Existing folded fence',
  error: 'Existing fence error',
  link: 'Existing link failure',
  index: 'Existing index failure',
};
// An opaque record never says which kind it is.
export const OPAQUE_REASON = REASONS.block;

const HASH = /^[0-9a-f]{64}$/;
const ORDINARY_KEYS = ['id', 'kind', 'file', 'line', 'language', 'reason', 'owner', 'diagnostics'];
const OPAQUE_KEYS = ['id', 'diagnostics', 'reason', 'owner'];
const hashOf = (parts) => sha256(JSON.stringify([IDENTITY_VERSION, ...parts]));

/**
 * Failures with stable identities, from a `checkPages` result plus its `links` and `index` failures. A block's id
 * hashes its page, language, kind, fixture, code and its occurrence among identical blocks on that page; never a
 * line number. A diagnostic's key hashes the block id, code, block-relative position and message. A link's id hashes
 * its page, reason and normalized target with its occurrence; an index failure's, the index path, reason and
 * subject (the missing page, or nothing for a malformed file). Each failure keeps its location and raw text in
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
  for (const link of result.links ?? []) {
    const tuple = [link.file, '', 'link', '', `${link.reason}\n${link.target}`];
    failures.push({
      id: hashOf([...tuple, occurrence(tuple)]), kind: 'link', file: link.file, line: link.line,
      language: '', diagnostics: [], texts: [link.reason, link.target, link.text],
    });
  }
  for (const f of result.index ?? []) {
    failures.push({
      id: hashOf([f.file, '', 'index', '', `${f.reason}\n${f.subject}`, 0]), kind: 'index', file: f.file, line: f.line,
      language: '', diagnostics: [], texts: [f.reason, f.subject],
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

/** The corpus pages of a source (see check-doc-links.mjs `gitSource`), sorted by path. */
export function corpusOf(source, config) {
  return [...source.files].filter((p) => isCorpusPage(p, config)).sort()
    .map((path) => ({ path, text: source.read(path) }));
}

/** The corpus pages at a commit, sorted by path. */
export const corpusAt = (repo, commit, config) => corpusOf(gitSource(repo, commit), config);

// ---------------------------------------------------------------------------------------------------- Pins

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const EXACT = /^\d+\.\d+\.\d+$/;
const REGISTRY = 'https://registry.npmjs.org/';

/**
 * Every pin must agree. package.json lists exactly the SDK, TypeScript and the policy's type packages, each at an
 * exact version, and the SDK's equals the facts file's. The lock's root lists the same, every locked package comes
 * from the npm registry with an integrity hash, and every installed package has its locked version. Returns the
 * pinned versions, sorted by package name.
 */
export function checkPins(config, toolingDir = TOOLING_DIR) {
  try {
    const facts = readJson(join(toolingDir, '..', '..', config.sdk.factsFile));
    const pkg = readJson(join(toolingDir, 'package.json'));
    const lock = readJson(join(toolingDir, 'package-lock.json'));
    const pinned = [config.sdk.package, 'typescript', ...config.typePackages].sort();
    const dev = pkg.devDependencies ?? {};
    if (facts.package !== config.sdk.package || dev[config.sdk.package] !== facts.version) throw new Error('pin');
    if (pkg.dependencies || Object.keys(dev).sort().join('\n') !== pinned.join('\n')) throw new Error('pin');
    if (!pinned.every((name) => EXACT.test(dev[name]))) throw new Error('pin');
    const root = lock.packages?.[''] ?? {};
    if (lock.lockfileVersion !== 3 || root.dependencies || JSON.stringify(root.devDependencies ?? {}) !== JSON.stringify(dev)) throw new Error('pin');
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      if (key === '') continue;
      if (!key.startsWith('node_modules/') || entry.link || !EXACT.test(entry.version ?? '')
        || !String(entry.resolved ?? '').startsWith(REGISTRY) || !String(entry.integrity ?? '').startsWith('sha512-')) throw new Error('pin');
      if (readJson(join(toolingDir, key, 'package.json')).version !== entry.version) throw new Error('pin');
    }
    const versions = Object.fromEntries(pinned.map((name) => {
      if (lock.packages[`node_modules/${name}`]?.version !== dev[name]) throw new Error('pin');
      return [name, dev[name]];
    }));
    return { sdk: { package: config.sdk.package, version: facts.version }, versions };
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

/**
 * Check the corpus at a commit: compiler and listener diagnostics, folded fences, fence errors, links and the
 * index, as the policy turns them on. Returns the failures with identities, the counts (printed, never stored) and
 * whether the index check applied (null when the policy turns it off).
 */
export function runCheck({ repo, commit, config, parseCache = true }) {
  const source = gitSource(repo, commit);
  const pages = corpusOf(source, config);
  let result;
  let index = { applicable: null, failures: [] };
  try {
    result = checkPages(pages, { config, parseCache });
    result.links = config.checks.links ? checkLinks(pages, source) : [];
    if (config.checks.index) index = checkIndex(source, config.index);
    result.index = index.failures;
  } catch (error) {
    throw error instanceof SafeError ? error : new SafeError('checker_failed');
  }
  const failures = identifyFailures(result);
  const failingBlocks = failures.filter((f) => f.kind === 'block').length;
  return {
    failures,
    indexApplicable: index.applicable,
    counts: {
      pages: result.pages,
      blocks: result.blocks.length,
      passing: result.blocks.length - failingBlocks,
      failing: failingBlocks,
      diagnostics: failures.reduce((n, f) => n + f.diagnostics.length, 0),
      folded: result.folded.length,
      errors: result.errors.length,
      links: result.links.length,
      index: result.index.length,
    },
  };
}

const KINDS = Object.keys(REASONS);

/**
 * The stored counts: they depend only on the exception set, so adding or removing a passing block or page changes
 * none of them. Records by kind, hash-only records, and diagnostics by family.
 */
export function exceptionCounts(failures, records) {
  const counts = { records: failures.length };
  for (const kind of KINDS) counts[kind] = failures.filter((f) => f.kind === kind).length;
  counts.hashOnly = [...records].filter(isOpaque).length;
  const codes = failures.flatMap((f) => f.diagnostics.map((d) => d.code));
  counts.diagnostics = codes.length;
  counts.compiler = codes.filter((c) => c.startsWith('TS')).length;
  counts.listener = codes.filter((c) => c.startsWith('SNIPPET-LISTENER-')).length;
  counts.fixture = codes.filter((c) => c.startsWith('SNIPPET-FIXTURE-')).length;
  return counts;
}

/** The metadata for a baseline: no time, no machine path. */
const metaOf = ({ commit, config, pins, configPath, jsonl, counts }) => ({
  schema: META_SCHEMA,
  sourceCommit: commit,
  corpus: `${config.corpus.directory}/*.mdx`,
  identity: IDENTITY_VERSION,
  sdk: pins.sdk,
  versions: pins.versions,
  digests: {
    config: fileDigest(configPath),
    lock: fileDigest(join(TOOLING_DIR, 'package-lock.json')),
    baseline: sha256(jsonl),
  },
  counts,
});
const META_KEYS = ['schema', 'sourceCommit', 'corpus', 'identity', 'sdk', 'versions', 'digests', 'counts'];

/** Capture the baseline for the corpus at `sourceRef`. Returns `{ jsonl, meta, counts, opaque, indexApplicable }`. */
export function capture({ repo, sourceRef, classifier, configPath = CONFIG_PATH }) {
  const config = loadConfig(configPath);
  const pins = checkPins(config);
  const commit = resolveCommit(repo, sourceRef);
  const { failures, counts, indexApplicable } = runCheck({ repo, commit, config });
  const opaque = classify(classifier, failures);
  const records = failures.map((f) => toRecord(f, { opaque: opaque.has(f.id), owner: config.owner }));
  const jsonl = serialize(records);
  const meta = metaOf({ commit, config, pins, configPath, jsonl, counts: exceptionCounts(failures, records) });
  return { jsonl, meta: `${JSON.stringify(meta, null, 2)}\n`, counts, opaque: opaque.size, indexApplicable };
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

const sameVersions = (a, b) => exactKeys(a, Object.keys(b)) && Object.entries(b).every(([k, v]) => a[k] === v);

/**
 * The trusted metadata must describe the trusted baseline and name the installed versions, config and lock. A
 * baseline captured under another metadata schema was captured under another policy.
 */
function checkTrustedMeta(trusted, pins, configPath) {
  let meta;
  try {
    meta = JSON.parse(trusted.meta);
  } catch {
    throw new SafeError('trusted_base_unavailable');
  }
  if (meta?.digests?.baseline !== sha256(trusted.text)) throw new SafeError('trusted_base_mismatch');
  if (meta?.schema !== META_SCHEMA) throw new SafeError('policy_mismatch');
  if (meta?.sdk?.package !== pins.sdk.package || meta?.sdk?.version !== pins.sdk.version || !sameVersions(meta?.versions, pins.versions)) {
    throw new SafeError('sdk_version_mismatch');
  }
  if (meta?.digests?.config !== fileDigest(configPath) || meta?.digests?.lock !== fileDigest(join(TOOLING_DIR, 'package-lock.json'))) {
    throw new SafeError('policy_mismatch');
  }
}

/** Accepted proposals must remain usable as the next trusted base, including after exception reductions. */
function checkProposedMeta(text, baseline, pins, config, configPath, expectedCounts) {
  let meta;
  try {
    meta = JSON.parse(text);
  } catch {
    throw new SafeError('proposed_metadata_mismatch');
  }
  if (!exactKeys(meta, META_KEYS) || meta.schema !== META_SCHEMA || meta.identity !== IDENTITY_VERSION
    || !/^[0-9a-f]{40}$/.test(meta.sourceCommit ?? '')
    || meta.corpus !== `${config.corpus.directory}/*.mdx`
    || !exactKeys(meta.sdk, ['package', 'version'])
    || meta.sdk.package !== pins.sdk.package || meta.sdk.version !== pins.sdk.version
    || !sameVersions(meta.versions, pins.versions)
    || !exactKeys(meta.digests, ['config', 'lock', 'baseline'])
    || meta.digests.baseline !== sha256(baseline.text)
    || meta.digests.config !== fileDigest(configPath)
    || meta.digests.lock !== fileDigest(join(TOOLING_DIR, 'package-lock.json'))
    || !sameVersions(meta.counts, expectedCounts)) {
    throw new SafeError('proposed_metadata_mismatch');
  }
}

/**
 * Verify the corpus at `sourceRef` against the proposed and trusted baselines. Returns
 * `{ lines, ok, matched, indexApplicable }`.
 */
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
  const { failures, indexApplicable } = runCheck({ repo, commit: resolveCommit(repo, sourceRef), config });
  const current = new Map(failures.map((f) => [f.id, { id: f.id, diagnostics: f.diagnostics.map((d) => d.key) }]));
  const violations = compareBaselines({ trusted: trusted.records, proposed, current });
  if (!violations.length) {
    // With no violation the current failures are exactly the proposed records, so these are the set's counts.
    checkProposedMeta(readAt(repo, proposedCommit, META_PATH), { text: proposedText, records: proposed }, pins, config,
      configPath, exceptionCounts(failures, proposed.values()));
  }
  return { lines: renderViolations(violations, trusted.records), ok: violations.length === 0, matched: current.size, indexApplicable };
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
    const { failures, counts, indexApplicable } = runCheck({ repo, commit: resolveCommit(repo, options['source-ref'] ?? 'HEAD'), config });
    for (const f of [...failures].sort((a, b) => (a.id < b.id ? -1 : 1))) out.write(`failure ${f.id}\n`);
    if (indexApplicable === false) err.write('check-snippets: index not applicable\n');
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
      if (result.indexApplicable === false) err.write(`${tool}: index not applicable\n`);
      err.write(`${tool}: captured ${Object.entries(result.counts).map(([k, v]) => `${k} ${v}`).join(', ')}, opaque ${result.opaque}\n`);
      return 0;
    }
    const result = verify({
      repo, sourceRef: options['source-ref'], proposedRef: options['proposed-ref'] ?? options['source-ref'],
      baseRef: options['base-ref'], bootstrapRef: options['bootstrap-ref'], bootstrapDigest: options['bootstrap-digest'],
      configPath: configOf(options),
    });
    for (const line of result.lines) out.write(`${line}\n`);
    if (result.indexApplicable === false) err.write(`${tool}: index not applicable\n`);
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
