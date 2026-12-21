// node scripts/llms/check-snippets.mjs [--repo <dir>] [--source-ref <ref>]
//
// The snippet check: compiles every JS/TS block of the immediate `sdk/javascript/*.mdx` pages against the published
// SDK typings installed in scripts/llms/node_modules (`npm ci --prefix scripts/llms`). Each block is its own module
// with only its own code: no injected import, no module stub, no global catch-all. Fences come from
// extract-snippets.mjs. Policy: snippet-check.config.json. See README.md.
//
// Results stay in memory with their locations. The CLI prints counts and block hashes only, through the same
// renderer as snippet-baseline.mjs, never a path, line, code or message.
import { createRequire } from 'node:module';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractSnippets, selectCheckBlocks } from './extract-snippets.mjs';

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

/** Read and validate the policy file. Any problem is `invalid_config`. */
export function loadConfig(path = CONFIG_PATH) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new SafeError('invalid_config');
  }
  const ok = config && config.policyVersion === 1
    && typeof config.corpus?.directory === 'string'
    && typeof config.sdk?.package === 'string' && typeof config.sdk?.factsFile === 'string'
    && typeof config.owner === 'string' && config.owner.length > 0
    && config.compilerOptions && typeof config.compilerOptions === 'object'
    && Array.isArray(config.excludedDiagnostics)
    && config.excludedDiagnostics.every((e) => Number.isInteger(e?.code) && typeof e?.reason === 'string' && e.reason)
    && config.fixtures && typeof config.fixtures === 'object' && !Array.isArray(config.fixtures);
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

/**
 * A compiler host that sees the virtual snippet and fixture files plus the installed packages only. Module
 * resolution never reaches a node_modules folder above scripts/llms, so a machine's other packages can't change a
 * result.
 */
function createHost(ts, options, virtual) {
  const host = ts.createCompilerHost(options, true);
  const nodeModules = join(TOOLING_DIR, 'node_modules');
  const inside = (p) => p === nodeModules || p.startsWith(nodeModules + '/');
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => (virtual.has(fileName)
    ? ts.createSourceFile(fileName, virtual.get(fileName), languageVersion, true)
    : getSourceFile(fileName, languageVersion, onError, shouldCreate));
  host.fileExists = (p) => virtual.has(p) || (inside(p) && existsSync(p) && statSync(p).isFile());
  host.readFile = (p) => (virtual.has(p) ? virtual.get(p) : inside(p) ? ts.sys.readFile(p) : undefined);
  host.directoryExists = (p) => inside(p) && existsSync(p) && statSync(p).isDirectory();
  host.getDirectories = (p) => (inside(p) ? ts.sys.getDirectories(p) : []);
  host.realpath = (p) => p;
  host.writeFile = () => {};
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
 * config's, which is empty.
 */
export function checkBlocks(blocks, { config = loadConfig(), fixtures = config.fixtures } = {}) {
  const ts = typescript();
  const excluded = new Set(config.excludedDiagnostics.map((e) => e.code));
  const virtualDir = join(TOOLING_DIR, '__snippets__');
  const results = blocks.map((block) => ({ block, diagnostics: [] }));

  // One program per language group and fixture: a fixture's global declarations reach only its own blocks.
  const groups = new Map();
  results.forEach((result, index) => {
    const language = normalizeLanguage(result.block.language);
    if (!EXTENSIONS[language]) throw new SafeError('unsupported_language');
    const fixture = result.block.fixture ?? null;
    if (fixture !== null && !Object.hasOwn(fixtures, fixture)) {
      result.diagnostics.push({ code: 'SNIPPET-FIXTURE-UNKNOWN', line: 0, character: 0, message: `Unknown fixture ${fixture}` });
    }
    const known = fixture !== null && Object.hasOwn(fixtures, fixture) ? fixture : null;
    const key = `${isTypeScript(language) ? 'ts' : 'js'}\u0000${known ?? ''}`;
    if (!groups.has(key)) groups.set(key, { language, fixture: known, members: [] });
    groups.get(key).members.push({ index, file: join(virtualDir, `${String(index).padStart(5, '0')}${EXTENSIONS[language]}`) });
  });

  for (const group of groups.values()) {
    const options = compilerOptionsFor(config, group.language);
    const virtual = new Map(group.members.map((m) => [m.file, results[m.index].block.code.replace(/\r\n?/g, '\n')]));
    let fixtureFile = null;
    if (group.fixture !== null) {
      const fixture = fixtures[group.fixture];
      if (!FIXTURE_NAME.test(group.fixture) || typeof fixture?.declarations !== 'string') throw new SafeError('invalid_config');
      fixtureFile = join(virtualDir, '__fixtures__', `${group.fixture}.d.ts`);
      virtual.set(fixtureFile, fixture.declarations);
    }
    const program = ts.createProgram([...virtual.keys()], options, createHost(ts, options, virtual));
    if (program.getOptionsDiagnostics().length || program.getGlobalDiagnostics().length) throw new SafeError('compiler_options');
    const fixtureBroken = fixtureFile !== null && program.getSyntacticDiagnostics(program.getSourceFile(fixtureFile)).length > 0;
    for (const member of group.members) {
      const sourceFile = program.getSourceFile(member.file);
      const target = results[member.index].diagnostics;
      if (fixtureBroken) {
        target.push({ code: 'SNIPPET-FIXTURE-INVALID', line: 0, character: 0, message: `Invalid fixture ${group.fixture}` });
      }
      for (const d of [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)]) {
        if (excluded.has(d.code)) continue;
        const at = d.start == null ? { line: 0, character: 0 } : sourceFile.getLineAndCharacterOfPosition(d.start);
        target.push({ code: `TS${d.code}`, line: at.line, character: at.character, message: normalizeMessage(ts, d.messageText, virtualDir) });
      }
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
