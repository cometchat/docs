// node scripts/llms/run-docs-snippets.mjs [--route] --base <sha> --head <sha> --pr-head <sha>
//                                         --repository <owner/name> --pull-request <number> [--repo <dir>]
//
// The docs-snippets job (.github/workflows/docs-snippets.yml). `--head` is the checked commit, GitHub's test merge
// of the pull request; `--base` must be its first parent and `--pr-head` its second. The job decides from the diff
// whether anything the check reads changed, picks the trusted baseline through the anchor file
// snippet-bootstrap.json and runs `verify` of snippet-baseline.mjs. `--route` only prints `relevant=` and
// `tests=` lines for the workflow. Output is fixed codes, hashes and counts, never a path, line or message from
// the branch. Exit 0 clean, 1 anything else. See README.md, "The docs-snippets job".
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOLING_DIR, SafeError, sha256 } from './check-snippets.mjs';

export const ANCHOR_PATH = 'scripts/llms/snippet-bootstrap.json';
export const WORKFLOW_PATH = '.github/workflows/docs-snippets.yml';
export const SHARED_REFERENCES = [
  'sdk/reference/messages.mdx', 'sdk/reference/entities.mdx', 'sdk/reference/auxiliary.mdx', 'sdk/reference/calls.mdx',
];
// The one pull request whose own anchor is trusted, and only while its base has none. It is not a field of the
// anchor, so the file can't authorize itself.
export const BOOTSTRAP_PR = Object.freeze({ repository: 'cometchat/docs', number: 717 });
export const SNIPPETS_SET = 'snippets';
const BASELINE_PATH = 'scripts/llms/snippet-baseline.jsonl';
const META_PATH = 'scripts/llms/snippet-baseline.meta.json';

const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NUMBER = /^[1-9][0-9]{0,9}$/;
const SET_NAME = /^[a-z][a-z0-9-]*$/;
const TOOL = 'docs-snippets';

/** The anchor's digest check failed: the line names the set and the digest the checked tree needs. */
export class DigestError extends SafeError {
  constructor(set, expected) {
    super('anchor_digest_mismatch');
    this.set = set;
    this.expected = expected;
  }
}

// ---------------------------------------------------------------------------------------------------- Git access

function git(repo, args, encoding = 'utf8') {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    throw new SafeError('git_error');
  }
}

const succeeds = (repo, args) => {
  try {
    git(repo, args);
    return true;
  } catch {
    return false;
  }
};

const has = (repo, commit, path) => git(repo, ['ls-tree', '--name-only', commit, '--', path]).trim() === path;
const bytesAt = (repo, commit, path) => (has(repo, commit, path) ? git(repo, ['show', `${commit}:${path}`], 'buffer') : null);
const textAt = (repo, commit, path) => bytesAt(repo, commit, path)?.toString('utf8') ?? null;

/** SHA-256 of a file's Git blob at a commit, or null when the commit doesn't have it. */
export function digestAt(repo, commit, path) {
  const bytes = bytesAt(repo, commit, path);
  return bytes === null ? null : sha256(bytes);
}

/** The checked commit must be the test merge: exactly two parents, the base first and the PR head second. */
export function checkCheckout(repo, { base, head, prHead }) {
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', `${head}^{commit}`]).trim().split(' ');
  if (parents[0] !== head || parents.length !== 3 || parents[1] !== base || parents[2] !== prHead) {
    throw new SafeError('checkout_mismatch');
  }
}

// ---------------------------------------------------------------------------------------------------- Routing

function corpusDirectory() {
  try {
    const dir = JSON.parse(readFileSync(join(TOOLING_DIR, 'snippet-check.config.json'), 'utf8')).corpus.directory;
    if (typeof dir !== 'string' || !dir) throw new Error('config');
    return dir.replace(/\/+$/, '');
  } catch {
    throw new SafeError('invalid_config');
  }
}

const IMPORT = /^import\s[^\n]*?\sfrom\s+["'](\/snippets\/[^"']+)["']/gm;

/** The `snippets/` files that corpus pages import at a commit. */
function importedSnippets(repo, commit, dir) {
  const files = git(repo, ['ls-tree', '--name-only', '-z', commit, '--', `${dir}/`]).split('\0')
    .filter((p) => p.endsWith('.mdx') && p.slice(dir.length + 1).indexOf('/') === -1);
  const imported = new Set();
  for (const file of files) {
    for (const m of textAt(repo, commit, file).matchAll(IMPORT)) imported.add(m[1].slice(1));
  }
  return imported;
}

/**
 * What the pull request changes, from `git diff base head` (a rename counts as both paths). Relevant: the corpus
 * folder, scripts/llms, docs.json, the four shared reference pages, the workflow, or a snippet a corpus page
 * imports. `tests`: the tooling or the workflow changed.
 */
export function route(repo, { base, head }) {
  const dir = corpusDirectory();
  const changed = git(repo, ['diff', '--name-only', '-z', '--no-renames', base, head]).split('\0').filter(Boolean);
  const tests = changed.filter((p) => p.startsWith('scripts/llms/') || p === WORKFLOW_PATH).length;
  const direct = (p) => p.startsWith(`${dir}/`) || p.startsWith('scripts/llms/') || p === 'docs.json'
    || p === WORKFLOW_PATH || SHARED_REFERENCES.includes(p);
  let triggers = changed.filter(direct).length;
  const snippets = changed.filter((p) => !direct(p) && p.startsWith('snippets/'));
  if (snippets.length) {
    const imported = importedSnippets(repo, head, dir);
    triggers += snippets.filter((p) => imported.has(p)).length;
  }
  return { changed: changed.length, triggers, relevant: triggers > 0, tests: tests > 0 };
}

// ---------------------------------------------------------------------------------------------------- Anchor

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const relativePath = (p) => typeof p === 'string' && /^[A-Za-z0-9._/-]+$/.test(p) && !p.startsWith('/')
  && p.split('/').every((s) => s && s !== '.' && s !== '..');

/** Parse snippet-bootstrap.json. Anything unexpected is `malformed_anchor`. */
export function parseAnchor(text) {
  let anchor;
  try {
    anchor = JSON.parse(text);
  } catch {
    throw new SafeError('malformed_anchor');
  }
  const ok = exactKeys(anchor, ['version', 'sets']) && anchor.version === 1 && isObject(anchor.sets)
    && Object.entries(anchor.sets).every(([name, e]) => SET_NAME.test(name)
      && exactKeys(e, ['artifact', 'sha256', 'bootstrap']) && relativePath(e.artifact) && HASH.test(e.sha256)
      && exactKeys(e.bootstrap, ['commit', 'sha256']) && COMMIT.test(e.bootstrap.commit) && HASH.test(e.bootstrap.sha256));
  if (!ok) throw new SafeError('malformed_anchor');
  return anchor;
}

const entryOf = (anchor, set) => (Object.hasOwn(anchor.sets, set) ? anchor.sets[set] : null);

/**
 * The trust path is decided by the base commit alone: `base` when it has the anchor, else `bootstrap`. `anchorPath`
 * names the anchor file; by default this job's, snippet-bootstrap.json. Each anchor file decides its own path.
 */
export const trustPath = (repo, base, anchorPath = ANCHOR_PATH) => (has(repo, base, anchorPath) ? 'base' : 'bootstrap');

/**
 * The branch's copy of the anchor, on the base path: never trusted, only checked against the base's copy. Every base
 * entry stays, with the same artifact and bootstrap record; its `sha256` must equal the artifact in the checked tree.
 * An entry the branch adds is ignored: it grants nothing until it is on the base.
 */
function checkBranchAnchor(repo, head, trusted, anchorPath) {
  const text = textAt(repo, head, anchorPath);
  if (text === null) throw new SafeError('anchor_changed');
  let proposed;
  try {
    proposed = parseAnchor(text);
  } catch {
    throw new SafeError('anchor_changed');
  }
  for (const [set, t] of Object.entries(trusted.sets).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const p = entryOf(proposed, set);
    if (!p || p.artifact !== t.artifact || p.bootstrap.commit !== t.bootstrap.commit || p.bootstrap.sha256 !== t.bootstrap.sha256) {
      throw new SafeError('anchor_changed');
    }
    const digest = digestAt(repo, head, p.artifact);
    if (digest === null) throw new SafeError('baseline_removed');
    if (p.sha256 !== digest) throw new DigestError(set, digest);
  }
}

/** Make a commit available by SHA: present already, or fetched from `origin` by exactly that SHA. */
function ensureCommit(repo, commit) {
  const present = () => succeeds(repo, ['cat-file', '-e', `${commit}^{commit}`]);
  if (present()) return;
  if (succeeds(repo, ['remote', 'get-url', 'origin'])) {
    succeeds(repo, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', commit]);
  }
  if (!present()) throw new SafeError('trusted_base_unavailable');
}

/**
 * Where the trusted set for `set` comes from. Base path: the base's artifact, checked against the base's anchor.
 * Bootstrap path, only for BOOTSTRAP_PR with a base that has no anchor and none of the artifacts: the checked
 * tree's anchor, whose digests are the authority; the bootstrap commit is only where the bytes are, fetched only when
 * the artifact no longer equals the bootstrap artifact. `trustFiles` are further files the base must not have on
 * the bootstrap path. `anchorPath` names the anchor file, by default snippet-bootstrap.json; it is always a
 * constant of the calling check, never an input. Returns `{ path, artifact, baseRef }` or
 * `{ path, artifact, bootstrapRef, bootstrapDigest }`.
 */
export function trustFor({ repo, base, head, repository, pullRequest, set, trustFiles = [], anchorPath = ANCHOR_PATH }) {
  if (trustPath(repo, base, anchorPath) === 'base') {
    const trusted = parseAnchor(textAt(repo, base, anchorPath));
    const entry = entryOf(trusted, set);
    if (!entry) throw new SafeError('trusted_anchor_missing');
    const digest = digestAt(repo, base, entry.artifact);
    if (digest === null) throw new SafeError('trusted_anchor_missing');
    if (digest !== entry.sha256) throw new SafeError('trusted_anchor_mismatch');
    checkBranchAnchor(repo, head, trusted, anchorPath);
    return { path: 'base', artifact: entry.artifact, baseRef: base };
  }
  if (repository !== BOOTSTRAP_PR.repository || pullRequest !== BOOTSTRAP_PR.number) throw new SafeError('trusted_anchor_missing');
  const text = textAt(repo, head, anchorPath);
  if (text === null) throw new SafeError('trusted_anchor_missing');
  const anchor = parseAnchor(text);
  const artifacts = [...Object.values(anchor.sets).map((e) => e.artifact), ...trustFiles];
  if (artifacts.some((p) => has(repo, base, p))) throw new SafeError('trusted_anchor_missing');
  const entry = entryOf(anchor, set);
  if (!entry) throw new SafeError('trusted_anchor_missing');
  const digest = digestAt(repo, head, entry.artifact);
  if (digest === null) throw new SafeError('trusted_anchor_missing');
  if (digest !== entry.sha256) throw new DigestError(set, digest);
  if (entry.sha256 === entry.bootstrap.sha256) {
    return { path: 'bootstrap', artifact: entry.artifact, bootstrapRef: head, bootstrapDigest: entry.bootstrap.sha256 };
  }
  ensureCommit(repo, entry.bootstrap.commit);
  if (digestAt(repo, entry.bootstrap.commit, entry.artifact) !== entry.bootstrap.sha256) throw new SafeError('trusted_anchor_mismatch');
  return { path: 'bootstrap', artifact: entry.artifact, bootstrapRef: entry.bootstrap.commit, bootstrapDigest: entry.bootstrap.sha256 };
}

// ---------------------------------------------------------------------------------------------------- CLI

const FLAGS = ['base', 'head', 'pr-head', 'repository', 'pull-request', 'repo'];

export function parseArgs(argv) {
  const options = { route: false };
  for (let i = 0; i < argv.length;) {
    const flag = argv[i];
    if (flag === '--route' && !options.route) {
      options.route = true;
      i += 1;
      continue;
    }
    const name = flag?.startsWith('--') ? flag.slice(2) : null;
    const value = argv[i + 1];
    if (!FLAGS.includes(name) || value === undefined || Object.hasOwn(options, name)) throw new SafeError('invalid_arguments');
    options[name] = value;
    i += 2;
  }
  const ok = COMMIT.test(options.base ?? '') && COMMIT.test(options.head ?? '') && COMMIT.test(options['pr-head'] ?? '')
    && REPOSITORY.test(options.repository ?? '') && NUMBER.test(options['pull-request'] ?? '');
  if (!ok) throw new SafeError('invalid_arguments');
  return {
    route: options.route, repo: options.repo, base: options.base, head: options.head, prHead: options['pr-head'],
    repository: options.repository, pullRequest: Number(options['pull-request']),
  };
}

const renderError = (error) => `${TOOL}: error ${error instanceof SafeError ? error.code : 'internal_error'}`;

export async function runCli(argv, out = process.stdout, err = process.stderr) {
  try {
    const options = parseArgs(argv);
    const repo = options.repo ?? git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    checkCheckout(repo, options);
    const routing = route(repo, options);
    err.write(`${TOOL}: changed ${routing.changed}, relevant ${routing.triggers}, tests ${routing.tests ? 'yes' : 'no'}\n`);
    if (options.route) {
      out.write(`relevant=${routing.relevant}\ntests=${routing.tests}\n`);
      return 0;
    }
    if (!routing.relevant) {
      err.write(`${TOOL}: nothing relevant changed\n`);
      return 0;
    }
    out.write(`trust_path=${trustPath(repo, options.base)}\n`);
    const trust = trustFor({ ...options, repo, set: SNIPPETS_SET, trustFiles: [BASELINE_PATH, META_PATH] });
    if (trust.artifact !== BASELINE_PATH) throw new SafeError('trusted_anchor_mismatch');
    const { verify } = await import('./snippet-baseline.mjs');
    let result;
    try {
      result = verify({
        repo, sourceRef: options.head, proposedRef: options.head, baseRef: options.base,
        bootstrapRef: trust.bootstrapRef, bootstrapDigest: trust.bootstrapDigest,
      });
    } catch (error) {
      throw error instanceof SafeError && error.code === 'bootstrap_mismatch' ? new SafeError('trusted_anchor_mismatch') : error;
    }
    for (const line of result.lines) out.write(`${line}\n`);
    if (result.indexApplicable === false) err.write(`${TOOL}: index not applicable\n`);
    err.write(result.ok ? `${TOOL}: ok, ${result.matched} failures match the baseline\n` : `${TOOL}: ${result.lines.length} violations\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof DigestError) out.write(`anchor_digest_mismatch ${error.set} ${error.expected}\n`);
    err.write(`${renderError(error)}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write(`${TOOL}: error internal_error\n`);
    process.exitCode = 1;
  });
}
