// The link and index checks of the snippet check. No CLI: snippet-baseline.mjs runs them with the compiler check.
//
// Links: every Markdown link, reference definition and MDX `href` in the prose of the corpus pages (never inside a
// code fence, inline code, a comment or the frontmatter) must reach an existing page, heading or file, and never a
// redirect source. External links are not fetched. Index: when the platform index exists, its `Pages` section must
// be well formed and list every eligible navigation page. Pages, docs.json and the index are read from a Git
// revision. Results stay in memory with their locations; only snippet-baseline.mjs prints, through its renderer.
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { SafeError } from './check-snippets.mjs';
import { extractSnippets } from './extract-snippets.mjs';
import { collectSections, parseFrontmatter } from './generate-llms.mjs';

export const LINK_REASONS = ['missing_page', 'missing_anchor', 'redirect_source', 'missing_asset'];
export const INDEX_REASONS = ['index_malformed', 'index_missing_page'];

// ---------------------------------------------------------------------------------------------------- Git source

function git(repo, args, encoding = 'utf8') {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    throw new SafeError('git_error');
  }
}

/** Every file of a commit, and their text on demand. `read` returns null for a path the commit doesn't have. */
export function gitSource(repo, commit) {
  const files = new Set(git(repo, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean));
  const cache = new Map();
  const bytes = (path) => (files.has(path) ? git(repo, ['show', `${commit}:${path}`], 'buffer') : null);
  return {
    files,
    bytes,
    read(path) {
      if (!cache.has(path)) {
        const b = bytes(path);
        cache.set(path, b === null ? null : b.toString('utf8'));
      }
      return cache.get(path);
    },
  };
}

// ---------------------------------------------------------------------------------------------------- Prose

const blank = (s) => s.replace(/[^\n]/g, ' ');

// A static template string that is a JSX attribute's whole value (`href={`/page`}`) is rendered, not inline code.
// `text` is the whole page and `at` the span's offset in it, so the attribute's expression may run over several lines.
function isAttributeTemplate(text, span, ticks, at) {
  if (ticks.length !== 1 || span.includes('${')) return false;
  let i = at - 1;
  const skipSpace = () => { while (i >= 0 && /\s/.test(text[i])) i--; };
  skipSpace();
  if (text[i] !== '{') return false;
  i--;
  skipSpace();
  if (text[i] !== '=') return false;
  i--;
  skipSpace();
  if (i < 0 || !/[\w-]/.test(text[i])) return false;
  const after = /\s*\}/y;
  after.lastIndex = at + span.length;
  return after.test(text);
}

/**
 * The page with everything that is not rendered prose blanked to spaces, so offsets and lines stay: the
 * frontmatter, fenced and folded code (as extract-snippets.mjs finds it), `{/* … *\/}` and `<!-- … -->` comments,
 * and inline code spans. A static template string that is a JSX attribute's whole value stays.
 */
export function proseOf(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const masked = [...lines];
  if (/^﻿?---\s*$/.test(lines[0] ?? '')) {
    const end = lines.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
    for (let i = 0; i <= (end === -1 ? 0 : end); i++) masked[i] = blank(lines[i]);
  }
  const { blocks, folded } = extractSnippets(lines.join('\n'));
  for (const { startLine, endLine } of blocks) for (let n = startLine; n <= endLine; n++) masked[n - 1] = blank(lines[n - 1] ?? '');
  for (const { line, endLine } of folded) for (let n = line; n <= endLine; n++) masked[n - 1] = blank(lines[n - 1] ?? '');
  const joined = masked.join('\n')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank);
  let start = 0;
  return joined.split('\n').map((l) => {
    const offset = start;
    start += l.length + 1;
    return l.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, (span, ticks, at) => (
      isAttributeTemplate(joined, span, ticks, offset + at) ? span : blank(span)));
  }).join('\n');
}

const lineAt = (text, offset) => {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

// ---------------------------------------------------------------------------------------------------- Anchors

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#'
  ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
  : ENTITIES[e.toLowerCase()] ?? m));

/** Prose → the text Mintlify renders: inline markup gone, escapes resolved, smart punctuation applied. */
function renderedText(source) {
  let t = decodeEntities(String(source)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ''))
    .replace(/\*+/g, '')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1');
  t = t.replace(/\.\.\./g, '…').replace(/---/g, '—').replace(/--/g, '–');
  t = t.replace(/(^|[\s([{“‘])"/g, '$1“').replace(/"/g, '”');
  return t.replace(/(^|[\s([{“‘])'/g, '$1‘').replace(/'/g, '’');
}

/**
 * A heading's source → its parts as Mintlify renders them: `{ code, text }`, where `code` marks an inline code
 * span (kept verbatim) and other text has its markup and escapes resolved.
 */
export function headingParts(source) {
  const parts = [];
  const raw = String(source);
  let last = 0;
  for (const m of raw.matchAll(/(`+)((?:(?!\1)[\s\S])*?)\1/g)) {
    if (m.index > last) parts.push({ code: false, text: renderedText(raw.slice(last, m.index)) });
    parts.push({ code: true, text: m[2] });
    last = m.index + m[0].length;
  }
  if (last < raw.length) parts.push({ code: false, text: renderedText(raw.slice(last)) });
  return parts;
}

// Characters a heading id drops. Letters, digits, `-`, `_`, `/`, `&`, `+`, `@` and typographic punctuation stay.
// Prose also drops `<`, `>`, `$` and `|`; an inline code span keeps them.
const DROPPED = /[,:;?!"'`*#%^=~\\[\]{}]|\p{Extended_Pictographic}|\uFE0F/gu;

/**
 * Mintlify's heading id for a heading's source text, before duplicates are numbered. The heading is trimmed, then
 * lower-cased; `(`, `)` and `.` become `-` (a run of parentheses in code is one `-`), and each space becomes `-`. In
 * prose the spaces around a `-` go with it. Trailing `-` are dropped; a leading one stays.
 */
export function slugOf(source) {
  const parts = headingParts(source);
  let slug = '';
  parts.forEach(({ code, text }, i) => {
    let t = text;
    if (i === 0) t = t.trimStart();
    if (i === parts.length - 1) t = t.trimEnd();
    t = t.toLowerCase().replace(DROPPED, '');
    if (code) {
      t = t.replace(/[()]+/g, '-').replace(/\./g, '-').replace(/\s/g, '-');
    } else {
      t = t.replace(/[<>$|]/g, '').replace(/[().]/g, '-').replace(/\s*-\s*/g, '-').replace(/\s/g, '-');
    }
    slug += slug.endsWith('-') && t.startsWith('-') && !code ? t.slice(1) : t;
  });
  return slug.replace(/-+$/, '');
}

const HEADING = /^[ \t]*(#{1,6})[ \t]+(.*?)[ \t]*$/;

/** The headings of a page's prose: `{ level, text, line, id }`; a repeated id gets `-2`, `-3`, … in page order. */
export function headingsOf(text) {
  const original = String(text).replace(/\r\n?/g, '\n').split('\n');
  const prose = proseOf(text).split('\n');
  const used = new Map();
  const out = [];
  prose.forEach((masked, i) => {
    if (!HEADING.test(masked)) return;
    const [, hashes, raw] = original[i].match(HEADING);
    const base = slugOf(raw.replace(/[ \t]+#+$/, ''));
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    out.push({ level: hashes.length, text: raw, line: i + 1, id: n === 1 ? base : `${base}-${n}` });
  });
  return out;
}

const ID_ATTRIBUTE = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`$]*)`\s*\})/g;

/** Every anchor a page renders from its own text: heading ids and explicit `id` attributes in its prose. */
export function anchorsOf(text) {
  const ids = new Set(headingsOf(text).map((h) => h.id));
  for (const m of proseOf(text).matchAll(ID_ATTRIBUTE)) ids.add(m.slice(1).find((v) => v !== undefined));
  return ids;
}

// ---------------------------------------------------------------------------------------------------- Links

const INLINE_LINK = /!?\[(?:\\.|[^\[\]\\]|\[(?:\\.|[^\[\]\\])*\])*\]\(\s*(<[^<>\n]*>|(?:[^\s()<>]|\([^\s()]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;
const DEFINITION = /^[ \t]{0,3}\[((?:\\.|[^\[\]\\])+)\]:[ \t]*(<[^<>\n]*>|\S+)/gm;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`$]*)`\s*\})/g;

/** The links in a page's prose: `{ target, text, line }`, in page order. */
export function linksOf(text) {
  const original = String(text).replace(/\r\n?/g, '\n');
  const prose = proseOf(original);
  const found = [];
  for (const m of prose.matchAll(INLINE_LINK)) found.push({ at: m.index, target: m[1], text: original.slice(m.index, m.index + m[0].length) });
  for (const m of prose.matchAll(DEFINITION)) found.push({ at: m.index, target: m[2], text: original.slice(m.index, m.index + m[0].length) });
  for (const m of prose.matchAll(HREF)) found.push({ at: m.index, target: m.slice(1).find((v) => v !== undefined), text: original.slice(m.index, m.index + m[0].length) });
  return found.sort((a, b) => a.at - b.at)
    .map(({ at, target, text: t }) => ({ target: target.replace(/^<|>$/g, ''), text: t, line: lineAt(original, at) }));
}

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * A link target relative to the docs root: `{ path, fragment, normalized }`, where `path` has no leading or
 * trailing slash and `normalized` is `/<path>[#<fragment>]`. Null for an external link (a scheme or `//`).
 */
export function resolveTarget(raw, pagePath) {
  const target = String(raw).trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null;
  const hash = target.indexOf('#');
  const beforeHash = hash === -1 ? target : target.slice(0, hash);
  const fragment = hash === -1 ? '' : decode(target.slice(hash + 1));
  let path = decode(beforeHash.replace(/\?.*$/, ''));
  if (path === '') path = pagePath.replace(/\.mdx?$/, '');
  else if (path.startsWith('/')) path = path.replace(/^\/docs(?=\/|$)/, '');
  else path = posix.join(posix.dirname(pagePath), path);
  path = posix.normalize(`/${path}`).replace(/^\/+|\/+$/g, '');
  return { path, fragment, normalized: `/${path}${fragment ? `#${fragment}` : ''}` };
}

/** A matcher for docs.json redirect sources: exact paths and `:name` / `:name*` segments. */
export function redirectSources(redirects) {
  const exact = new Set();
  const patterns = [];
  for (const r of Array.isArray(redirects) ? redirects : []) {
    if (typeof r?.source !== 'string') continue;
    const source = `/${r.source.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '')}`;
    if (!source.includes(':') && !source.includes('*')) {
      exact.add(source);
      continue;
    }
    const body = source.split('/').slice(1).map((seg) => {
      if (/^:[A-Za-z_]\w*\*$/.test(seg)) return '(?:/.*)?';
      if (/^:[A-Za-z_]\w*[+]$/.test(seg)) return '/.+';
      if (/^:[A-Za-z_]\w*\??$/.test(seg)) return seg.endsWith('?') ? '(?:/[^/]+)?' : '/[^/]+';
      return `/${seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
    }).join('');
    patterns.push(new RegExp(`^${body}/?$`));
  }
  return (path) => exact.has(path) || patterns.some((p) => p.test(path));
}

const PAGE_EXTENSIONS = ['.mdx', '.md'];

/** The page file for a docs path, or null. */
export function pageFileOf(files, path) {
  for (const candidate of path === '' ? ['index'] : [path, `${path}/index`]) {
    for (const ext of PAGE_EXTENSIONS) if (files.has(`${candidate}${ext}`)) return `${candidate}${ext}`;
  }
  return null;
}

/**
 * Check the links of the corpus pages (`[{ path, text }]`) against `source` (see gitSource). Returns one failure
 * per broken link, in page order: `{ file, line, reason, target, text }` with `target` normalized.
 */
export function checkLinks(pages, source) {
  let docs;
  try {
    docs = JSON.parse(source.read('docs.json'));
  } catch {
    throw new SafeError('invalid_docs_json');
  }
  if (!docs || typeof docs !== 'object') throw new SafeError('invalid_docs_json');
  const isRedirect = redirectSources(docs.redirects);
  const anchors = new Map();
  const anchorsAt = (file) => {
    if (!anchors.has(file)) anchors.set(file, anchorsOf(source.read(file) ?? ''));
    return anchors.get(file);
  };
  const failures = [];
  for (const page of pages) {
    for (const link of linksOf(page.text)) {
      const t = resolveTarget(link.target, page.path);
      if (t === null) continue;
      const fail = (reason) => failures.push({ file: page.path, line: link.line, reason, target: t.normalized, text: link.text });
      const ext = posix.extname(t.path);
      if (isRedirect(`/${t.path}`)) fail('redirect_source');
      else if (ext && !PAGE_EXTENSIONS.includes(ext)) {
        if (!source.files.has(t.path)) fail('missing_asset');
      } else {
        const file = pageFileOf(source.files, ext ? t.path.slice(0, -ext.length) : t.path);
        if (file === null) fail('missing_page');
        else if (t.fragment && !anchorsAt(file).has(t.fragment)) fail('missing_anchor');
      }
    }
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------------- Index

const isTrue = (v) => /^true$/i.test(String(v ?? '').trim());

/** The eligible pages of the configured navigation section, current version only, sorted. */
export function eligiblePages(docs, source, index) {
  const section = collectSections(docs.navigation).find((s) => s.trail.join(' > ') === index.trail);
  if (!section) throw new SafeError('index_section_missing');
  if (section.hidden) return [];
  const eligible = new Set();
  for (const { page } of section.pages) {
    const file = pageFileOf(source.files, page);
    if (file === null) continue;
    const fm = parseFrontmatter(source.read(file) ?? '');
    if (fm.url || isTrue(fm.noindex) || isTrue(fm.hidden)) continue;
    eligible.add(page);
  }
  return [...eligible].sort();
}

const ATX = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;

/**
 * Check the platform index at `index.path`. Returns `{ applicable, failures }`; each failure is
 * `{ file, line, reason, subject }`: one `index_malformed` (subject empty) for a malformed file, else one
 * `index_missing_page` per eligible page without an entry in the section. Order, titles, descriptions, extra entries
 * and other sections are not checked here.
 */
export function checkIndex(source, index) {
  const bytes = source.bytes(index.path);
  if (bytes === null) return { applicable: false, failures: [] };
  const malformed = (line) => ({ applicable: true, failures: [{ file: index.path, line, reason: 'index_malformed', subject: '' }] });
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return malformed(1);
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const headings = lines.map((l, i) => ({ m: l.match(ATX), i })).filter((h) => h.m);
  const named = headings.filter((h) => h.m[2].trim() === index.section);
  if (named.length === 0) return malformed(1);
  if (named.length > 1) return malformed(named[1].i + 1);
  const start = named[0].i;
  const level = named[0].m[1].length;
  const next = headings.find((h) => h.i > start && h.m[1].length <= level);
  const end = next ? next.i : lines.length;
  const base = index.baseUrl.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ENTRY = new RegExp(`^- \\[(?:\\\\.|[^\\[\\]\\\\])*\\]\\(${base}/([^\\s()]+)\\.md\\)(?:: .*)?$`);
  const listed = new Set();
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const heading = line.match(ATX);
    if (heading && heading[1].length > level) continue;
    const entry = line.match(ENTRY);
    if (!entry || listed.has(entry[1])) return malformed(i + 1);
    listed.add(entry[1]);
  }
  let docs;
  try {
    docs = JSON.parse(source.read('docs.json'));
  } catch {
    throw new SafeError('invalid_docs_json');
  }
  const failures = eligiblePages(docs, source, index).filter((p) => !listed.has(p))
    .map((subject) => ({ file: index.path, line: start + 1, reason: 'index_missing_page', subject }));
  return { applicable: true, failures };
}
