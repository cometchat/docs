// node scripts/llms/check-snippets.mjs [--repo <dir>] [--source-ref <ref>]
//
// The snippet check: compiles every JS/TS block of the immediate `sdk/javascript/*.mdx` pages against the published
// SDK typings installed in scripts/llms/node_modules (`npm ci --prefix scripts/llms`). Each block is its own module
// with only its own code: no injected import, no module stub, no global catch-all. Fences come from
// extract-snippets.mjs; listener keys are checked by check-listener-keys.mjs on the same program. Policy:
// snippet-check.config.json. See README.md.
//
// Results stay in memory with their locations. The CLI prints counts and block hashes only, through the same
// renderer as snippet-baseline.mjs, never a path, line, code or message.
import { createRequire } from 'node:module';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractSnippets, selectCheckBlocks } from './extract-snippets.mjs';
import { listenerDiagnostics, createSdkIndex, sdkFileTest } from './check-listener-keys.mjs';

export const TOOLING_DIR = dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = join(TOOLING_DIR, 'snippet-check.config.json');

/** An error the CLIs may report: only its fixed `code` is ever printed. */
export class SafeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const require = createRequire(import.meta.url);
let tsModule = null;
function typescript() {
  if (!tsModule) {
    try {
      tsModule = require('typescript');
    } catch {
      throw new SafeError('tooling_not_installed');
    }
  }
  return tsModule;
}

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** `javascript` → `js`, `typescript` → `ts`; `jsx` and `tsx` stay. Unknown languages are returned lower case. */
export function normalizeLanguage(language) {
  const l = String(language || '').toLowerCase();
  return { javascript: 'js', typescript: 'ts' }[l] ?? l;
}

const isTypeScript = (language) => ['ts', 'tsx'].includes(normalizeLanguage(language));

export const POLICY_VERSION = 2;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const CHECKS = ['listenerKeys', 'links', 'index'];
const INDEX_KEYS = ['path', 'trail', 'baseUrl', 'section'];

/** Read and validate the policy file. Any problem is `invalid_config`. */
export function loadConfig(path = CONFIG_PATH) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new SafeError('invalid_config');
  }
  const ok = isObject(config) && config.policyVersion === POLICY_VERSION
    && typeof config.corpus?.directory === 'string'
    && typeof config.sdk?.package === 'string' && typeof config.sdk?.factsFile === 'string'
    && Array.isArray(config.typePackages) && config.typePackages.every((p) => typeof p === 'string' && /^@types\/[a-z0-9._-]+$/.test(p))
    && new Set(config.typePackages).size === config.typePackages.length
    && typeof config.owner === 'string' && config.owner.length > 0
    && isObject(config.compilerOptions)
    && Array.isArray(config.excludedDiagnostics)
    && config.excludedDiagnostics.every((e) => Number.isInteger(e?.code) && typeof e?.reason === 'string' && e.reason)
    && isObject(config.fixtures)
    && Object.entries(config.fixtures).every(([name, f]) => FIXTURE_NAME.test(name) && isObject(f) && typeof f.declarations === 'string')
    && isObject(config.checks) && Object.keys(config.checks).length === CHECKS.length
    && CHECKS.every((k) => typeof config.checks[k] === 'boolean')
    && isObject(config.index) && INDEX_KEYS.every((k) => typeof config.index[k] === 'string' && config.index[k]);
  if (!ok) throw new SafeError('invalid_config');
  return config;
}

/** Compiler options for one language group: `common` plus `typescript` or `javascript`, converted by TypeScript. */
export function compilerOptionsFor(config, language) {
  const ts = typescript();
  const json = { ...config.compilerOptions.common, ...config.compilerOptions[isTypeScript(language) ? 'typescript' : 'javascript'] };
  const { options, errors } = ts.convertCompilerOptionsFromJson(json, TOOLING_DIR);
  if (errors.length) throw new SafeError('compiler_options');
  return options;
}

const EXTENSIONS = { js: '.js', jsx: '.jsx', ts: '.ts', tsx: '.tsx' };
const FIXTURE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NODE_MODULES = join(TOOLING_DIR, 'node_modules');

/**
 * The installed packages the compiler may see: TypeScript, the SDK, the policy's type packages and the packages
 * the lock says they depend on. Anything else installed stays invisible, so `typePackages` alone decides which
 * framework types exist.
 */
function visiblePackages(config) {
  let lock = {};
  try {
    lock = JSON.parse(readFileSync(join(TOOLING_DIR, 'package-lock.json'), 'utf8'));
  } catch {
    throw new SafeError('sdk_version_mismatch');
  }
  const visible = new Set();
  const add = (name) => {
    if (visible.has(name)) return;
    visible.add(name);
    for (const dep of Object.keys(lock.packages?.[`node_modules/${name}`]?.dependencies ?? {})) add(dep);
  };
  for (const name of ['typescript', config.sdk.package, ...config.typePackages]) add(name);
  return [...visible].map((name) => join(NODE_MODULES, ...name.split('/')));
}

// Declaration files parsed once per process and language group, shared by every block's program. Each block still
// gets its own program, so its own declarations never reach another block.
const parsed = new Map();
export const parseCounts = new Map();
export function resetParseCache() {
  parsed.clear();
  parseCounts.clear();
}

/**
 * A compiler host that sees the virtual snippet and fixture files plus the visible installed packages only.
 * Module resolution never reaches a node_modules folder above scripts/llms, so a machine's other packages can't
 * change a result.
 */
function createHost(ts, options, virtual, { packages, cacheKey = null }) {
  const host = ts.createCompilerHost(options, true);
  const nodeModules = NODE_MODULES;
  const atOrBelow = (p, dir) => p === dir || p.startsWith(dir + '/');
  // Folders that lead to a visible package (`node_modules`, a scope) can be listed and probed; their files can't.
  const inside = (p) => packages.some((dir) => atOrBelow(p, dir));
  const leadsTo = (p) => atOrBelow(p, nodeModules) && packages.some((dir) => atOrBelow(dir, p));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    if (virtual.has(fileName)) return ts.createSourceFile(fileName, virtual.get(fileName), languageVersion, true);
    const version = typeof languageVersion === 'object' ? languageVersion.languageVersion : languageVersion;
    const format = typeof languageVersion === 'object' ? languageVersion.impliedNodeFormat ?? '' : '';
    const key = cacheKey === null ? null : `${cacheKey}\0${version}\0${format}\0${fileName}`;
    if (key !== null && parsed.has(key)) return parsed.get(key);
    const file = getSourceFile(fileName, languageVersion, onError, shouldCreate);
    parseCounts.set(fileName, (parseCounts.get(fileName) ?? 0) + 1);
    if (key !== null && file) parsed.set(key, file);
    return file;
  };
  host.fileExists = (p) => virtual.has(p) || (inside(p) && existsSync(p) && statSync(p).isFile());
  host.readFile = (p) => (virtual.has(p) ? virtual.get(p) : inside(p) ? ts.sys.readFile(p) : undefined);
  host.directoryExists = (p) => (inside(p) || leadsTo(p)) && existsSync(p) && statSync(p).isDirectory();
  host.getDirectories = (p) => (inside(p) ? ts.sys.getDirectories(p)
    : leadsTo(p) ? ts.sys.getDirectories(p).filter((d) => leadsTo(join(p, d)) || inside(join(p, d))) : []);
  host.realpath = (p) => p;
  host.writeFile = () => {};
  host.trace = () => {};
  return host;
}

/** Diagnostic text with the machine's paths replaced, so the same block gives the same text everywhere. */
function normalizeMessage(ts, messageText, virtualDir) {
  return ts.flattenDiagnosticMessageText(messageText, '\n')
    .replaceAll(virtualDir, '<snippet>')
    .replaceAll(TOOLING_DIR, '<tooling>')
    .replace(/\r\n?/g, '\n');
}

/**
 * Compile blocks (extractor records). Returns, in input order, `{ block, diagnostics }` where each diagnostic is
 * `{ code, line, character, message }`: `code` is `TS<n>` or a `SNIPPET-…` code, `line`/`character` are 0-based in
 * the block's `code`. `fixtures` maps a marker name to `{ declarations }` (a global `.d.ts` script); by default the
 * config's. Listener diagnostics follow the compiler's when the policy turns that check on. `parseCache: false`
 * parses every declaration file again for every block; results are the same.
 */
export function checkBlocks(blocks, { config = loadConfig(), fixtures = config.fixtures, parseCache = true } = {}) {
  const ts = typescript();
  const excluded = new Set(config.excludedDiagnostics.map((e) => e.code));
  const virtualDir = join(TOOLING_DIR, '__snippets__');
  const results = blocks.map((block) => ({ block, diagnostics: [] }));
  const packages = visiblePackages(config);
  // The policy's digest keys the cache, so two policies in one process never share parsed files.
  const policyKey = sha256(JSON.stringify([config.compilerOptions, config.typePackages, config.sdk]));
  const isSdkFile = sdkFileTest(TOOLING_DIR, config.sdk.package);
  let sdkIndex = null;
  const sdkIndexOnce = () => {
    if (!sdkIndex) {
      const options = compilerOptionsFor(config, 'ts');
      sdkIndex = createSdkIndex(ts, {
        sdkPackage: config.sdk.package, options, isSdkFile, fileName: join(virtualDir, '__sdk__', 'index.ts'),
        createHost: (t, o, v) => createHost(t, o, v, { packages, cacheKey: parseCache ? `${policyKey}\0ts` : null }),
      });
    }
    return sdkIndex;
  };

  // A separate program prevents global augmentations and imported declarations in one block from changing
  // any other block's diagnostics. Virtual names also stay independent of corpus order and size.
  for (const result of results) {
    const { block, diagnostics } = result;
    const language = normalizeLanguage(block.language);
    if (!EXTENSIONS[language]) throw new SafeError('unsupported_language');
    const fixtureName = block.fixture ?? null;
    const known = fixtureName !== null && Object.hasOwn(fixtures, fixtureName);
    if (fixtureName !== null && !known) {
      diagnostics.push({ code: 'SNIPPET-FIXTURE-UNKNOWN', line: 0, character: 0, message: `Unknown fixture ${fixtureName}` });
    }
    const options = compilerOptionsFor(config, language);
    const file = join(virtualDir, `snippet${EXTENSIONS[language]}`);
    const virtual = new Map([[file, block.code.replace(/\r\n?/g, '\n')]]);
    let fixtureFile = null;
    if (known) {
      const fixture = fixtures[fixtureName];
      if (!FIXTURE_NAME.test(fixtureName) || typeof fixture?.declarations !== 'string') throw new SafeError('invalid_config');
      fixtureFile = join(virtualDir, '__fixtures__', `${fixtureName}.d.ts`);
      virtual.set(fixtureFile, fixture.declarations);
    }
    const group = isTypeScript(language) ? 'ts' : 'js';
    const host = createHost(ts, options, virtual, { packages, cacheKey: parseCache ? `${policyKey}\0${group}` : null });
    const program = ts.createProgram([...virtual.keys()], options, host);
    if (program.getOptionsDiagnostics().length || program.getGlobalDiagnostics().length) throw new SafeError('compiler_options');
    if (fixtureFile !== null && program.getSyntacticDiagnostics(program.getSourceFile(fixtureFile)).length > 0) {
      diagnostics.push({ code: 'SNIPPET-FIXTURE-INVALID', line: 0, character: 0, message: `Invalid fixture ${fixtureName}` });
    }
    const sourceFile = program.getSourceFile(file);
    const compilerDiagnostics = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)];
    for (const d of compilerDiagnostics) {
      if (excluded.has(d.code)) continue;
      const at = d.start == null ? { line: 0, character: 0 } : sourceFile.getLineAndCharacterOfPosition(d.start);
      diagnostics.push({ code: `TS${d.code}`, line: at.line, character: at.character, message: normalizeMessage(ts, d.messageText, virtualDir) });
    }
    if (config.checks.listenerKeys) {
      diagnostics.push(...listenerDiagnostics(ts, { program, sourceFile, compilerDiagnostics, isSdkFile, sdkIndex: sdkIndexOnce }));
    }
  }
  return results;
}

/**
 * Check whole pages (`[{ path, text }]`). Returns every extracted record with its location:
 * `{ pages, blocks: [{ block, diagnostics }], folded: [{ entry, text }], errors: [{ entry, text }] }`. Folded fences
 * of any language and extractor errors are failures; neither is compiled.
 */
export function checkPages(pages, options = {}) {
  const extracted = [];
  const folded = [];
  const errors = [];
  for (const page of pages) {
    const lines = page.text.replace(/\r\n?/g, '\n').split('\n');
    const result = extractSnippets(page.text, page.path);
    extracted.push(...selectCheckBlocks(result.blocks));
    for (const entry of result.folded) {
      folded.push({ entry, text: lines.slice(entry.line - 1, entry.endLine).map((l) => l.trim()).join('\n') });
    }
    for (const entry of result.errors) errors.push({ entry, text: (lines[entry.line - 1] ?? '').trim() });
  }
  return { pages: pages.length, blocks: checkBlocks(extracted, options), folded, errors };
}

/** Is `path` one of the corpus pages: an immediate `.mdx` file of the configured directory (never `2.0/`, `3.0/`)? */
export function isCorpusPage(path, config) {
  const dir = config.corpus.directory.replace(/\/+$/, '');
  return posix.dirname(path) === dir && path.endsWith('.mdx');
}

async function main(argv) {
  const { runCheckCli } = await import('./snippet-baseline.mjs');
  process.exitCode = await runCheckCli(argv);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('check-snippets: error internal_error\n');
    process.exitCode = 2;
  });
}
