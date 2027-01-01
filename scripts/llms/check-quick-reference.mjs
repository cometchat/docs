// node scripts/llms/check-quick-reference.mjs --base <sha> --head <sha> --pr-head <sha> --repository <owner/name>
//                                            --pull-request <number> [--repo <dir>]
// node scripts/llms/check-quick-reference.mjs capture --source-ref <ref> --classifier <executable> --out-dir <dir>
//                                            [--repo <dir>]
//
// The Quick Reference check, the second step of the docs-snippets job. It reads every Quick Reference block of the
// immediate `sdk/javascript/*.mdx` pages, titled "AI Integration Quick Reference" or "Quick reference", as an
// accordion or as a heading section, and checks four things: SDK names against the installed typings the facts
// file selects (read-typings.mjs), limits and defaults against the facts file's rows, the server label on
// server-side facts, and visible SDK versions. Known failures and numbers without a fact row are exceptions in
// quick-reference-baseline.jsonl and quick-reference-allowlist.json, trusted through this file's own anchor,
// quick-reference-bootstrap.json, with the shared trust functions of run-docs-snippets.mjs. Exceptions can only be
// removed. Results stay in memory with their locations; the output is fixed codes, hashes and trusted locations.
// Exit 0 clean, 1 anything else. See README.md, "Quick Reference check".
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOLING_DIR, SafeError, sha256, loadConfig, isCorpusPage } from './check-snippets.mjs';
import { extractSnippets, CHECK_LANGUAGES } from './extract-snippets.mjs';
import { compareBaselines, renderViolations, readAt, classify, resolveCommit } from './snippet-baseline.mjs';
import {
  trustFor, parseAnchor, digestAt, checkCheckout, route, DigestError,
} from './run-docs-snippets.mjs';

export const ANCHOR_PATH = 'scripts/llms/quick-reference-bootstrap.json';
export const BASELINE_PATH = 'scripts/llms/quick-reference-baseline.jsonl';
export const ALLOWLIST_PATH = 'scripts/llms/quick-reference-allowlist.json';
export const META_PATH = 'scripts/llms/quick-reference-baseline.meta.json';
export const SETS = Object.freeze({
  'quick-reference-baseline': BASELINE_PATH,
  'quick-reference-allowlist': ALLOWLIST_PATH,
  'quick-reference-metadata': META_PATH,
});
export const IDENTITY_VERSION = 'quick-reference-identity/v1';
export const META_SCHEMA = 'quick-reference-meta/v1';
export const ALLOWLIST_SCHEMA = 'quick-reference-allowlist/v1';
export const TITLES = ['ai integration quick reference', 'quick reference'];
export const SERVER_LABEL = '(enforced by the server)';
const TOOL = 'quick-reference';

// ---------------------------------------------------------------------------------------------------- Rules

/** Every failure rule and the generic reason its record carries. An opaque record never says which rule. */
export const RULES = Object.freeze({
  unknown_name: 'Existing Quick Reference name failure',
  wrong_owner: 'Existing Quick Reference name failure',
  ambiguous_owner: 'Existing Quick Reference name failure',
  unresolved_owner: 'Existing Quick Reference name failure',
  fact_mismatch: 'Existing Quick Reference fact failure',
  wrong_property: 'Existing Quick Reference fact failure',
  unmapped_default: 'Existing Quick Reference fact failure',
  server_label_missing: 'Existing Quick Reference fact failure',
  sdk_version: 'Existing Quick Reference version',
  malformed_block: 'Existing Quick Reference block failure',
});
export const OPAQUE_REASON = 'Existing Quick Reference failure';
export const NUMBER_REASON = 'Existing number without a fact row';

/**
 * Which facts row a claim binds to: the owner and method of the claim's subject, or a setting name the row itself
 * names (`value.setting`). `path` selects the row's part for that owner. Only keys and property names are here;
 * every value is read from the facts file.
 */
export const BINDINGS = Object.freeze([
  { fact: 'messages.setLimit', owner: 'MessagesRequestBuilder', method: 'setLimit', path: [] },
  { fact: 'conversations.setLimit', owner: 'ConversationsRequestBuilder', method: 'setLimit', path: [] },
  { fact: 'entities.setLimit', owner: 'UsersRequestBuilder', method: 'setLimit', path: ['users'] },
  { fact: 'entities.setLimit', owner: 'GroupsRequestBuilder', method: 'setLimit', path: ['groups'] },
  { fact: 'entities.setLimit', owner: 'GroupMembersRequestBuilder', method: 'setLimit', path: ['groupMembers'] },
  { fact: 'users.setUIDs', owner: 'UsersRequestBuilder', method: 'setUIDs', path: [] },
  { fact: 'media.attachments', setting: true, path: [] },
  { fact: 'media.fileSize', setting: true, path: [] },
]);

const STANDARD = new Set([
  'Array', 'ArrayBuffer', 'Blob', 'Boolean', 'Date', 'Error', 'File', 'FileList', 'FormData', 'Function', 'Intl', 'JSON',
  'Map', 'Math', 'Number', 'Object', 'Promise', 'Proxy', 'Record', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol',
  'TypeError', 'Uint8Array', 'URL', 'WeakMap', 'WeakSet', 'Partial', 'Readonly', 'ReturnType', 'Awaited', 'React',
  'console', 'window', 'document', 'globalThis', 'navigator', 'localStorage', 'sessionStorage', 'process', 'require',
  'module', 'exports', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'parseInt',
  'parseFloat', 'isNaN', 'isFinite', 'structuredClone', 'encodeURIComponent', 'decodeURIComponent', 'alert',
  'queueMicrotask', 'requestAnimationFrame', 'useState', 'useEffect', 'useRef', 'useCallback', 'useMemo',
  'useContext', 'useReducer', 'useLayoutEffect',
]);
const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else',
  'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'of', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var',
  'void', 'while', 'yield', 'as', 'type', 'interface', 'enum', 'keyof', 'readonly', 'any', 'unknown', 'never',
  'string', 'number', 'boolean', 'object', 'bigint', 'symbol', 'is', 'declare', 'namespace', 'satisfies',
]);
const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, 'twenty-five': 25, thirty: 30, forty: 40, fifty: 50, hundred: 100, 'one hundred': 100,
};
const WORD = Object.keys(NUMBER_WORDS).sort((a, b) => b.length - a.length).join('|');
const NUM = `(\\d+(?:,\\d{3})*(?:\\.\\d+)?|${WORD})`;
const UNIT = '(?:\\s*(KB|MB|GB|bytes?))?';
const UNITS = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, byte: 1, bytes: 1 };
const CLAIMS = [
  { kind: 'maximum', re: new RegExp(`\\b(?:a\\s+)?(?:max(?:imum)?|at most|up to|no more than|limit(?:ed)?\\s+(?:of|to|is))(?:\\s+(?:of|is))?\\s*:?\\s+${NUM}${UNIT}`, 'gi') },
  { kind: 'minimum', re: new RegExp(`\\b(?:a\\s+)?(?:min(?:imum)?|at least)(?:\\s+(?:of|is))?\\s*:?\\s+${NUM}${UNIT}`, 'gi') },
  { kind: 'default', re: new RegExp(`\\bdefaults?(?:\\s+(?:is|of|to|value(?:\\s+is)?))?\\s*[:(]?\\s*${NUM}${UNIT}`, 'gi') },
  { kind: 'default', re: new RegExp(`${NUM}${UNIT}\\s+by default\\b`, 'gi'), numberFirst: true },
];
const REQUIRED = /\b(?:required|compulsory|mandatory)\b/gi;
const NEGATION = /\b(?:not|never|no longer|isn['\u2019]t|aren['\u2019]t)\s+(?:\w+\s+)?$/i;
// Inline emphasis around prose, blanked so `maximum **thirty**` reads as `maximum thirty`.
const EMPHASIS = /\*+|~~|(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])|<\/?(?:strong|b|em|i)\s*>/g;
const NO_DEFAULT = /\b(?:no default|without a default|has no default)\b/gi;
const OTHER_DEFAULT = /\b(?:defaults? to|by default|default (?:is|sort|order|value|values|behaviou?r))\b/gi;
const VERSION = /(?<![\w.])(?:v?\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?|v\d+\.\d+)(?![\w]|\.\d)/g;
const NUMBER = /(?<![\w.$#-])\d+(?:[.,]\d+)*(?![\w])/g;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const squash = (t) => t.replace(/\s+/g, ' ').trim();
const hashOf = (parts) => sha256(JSON.stringify([IDENTITY_VERSION, ...parts]));

// ---------------------------------------------------------------------------------------------------- Discovery

const ACCORDION_OPEN = /<Accordion\b/g;
const ACCORDION_CLOSE = /<\/Accordion\s*>/g;
const ACCORDION_TITLE = /<Accordion\b[^>]*?\btitle\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`]*)`\s*\})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const isTitle = (t) => TITLES.includes(squash(String(t ?? '')).toLowerCase());
const TAG_LINES = 20;

/**
 * The opening `<Accordion …>` tag that starts on line `i`, which may run over several lines: `{ text, after, end }`,
 * the line's text up to the tag's `>`, the rest of the tag's last line, and that line's index. A tag that never
 * closes within a few prose lines, or meets a fence, is only its first line.
 */
function openingTag(lines, i) {
  const first = lines[i].text;
  const at = first.search(/<Accordion\b/);
  if (at === -1) return { text: first, after: '', end: i };
  let quote = null;
  let braces = 0;
  let text = '';
  for (let k = i; k < lines.length && k < i + TAG_LINES; k++) {
    if (k > i && lines[k].fence) break;
    const s = k === i ? first.slice(at) : lines[k].text;
    for (let j = 0; j < s.length; j++) {
      const c = s[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{') braces++;
      else if (c === '}') braces--;
      else if (c === '>' && braces <= 0) return { text: first.slice(0, at) + text + s.slice(0, j + 1), after: s.slice(j + 1), end: k };
    }
    text += `${s}\n`;
  }
  return { text: first, after: '', end: i };
}

/**
 * Lines of a page with MDX comments blanked and fence lines marked: `fence` is `open`, `body` or `close` (folded
 * fences count as body). Comments inside fences are code and stay. Returns `{ lines, extracted }`.
 */
function pageLines(text, page) {
  const raw = String(text).replace(/\r\n?/g, '\n').split('\n');
  const extracted = extractSnippets(text, page);
  const fence = new Array(raw.length + 1).fill(null);
  const fenceOf = new Array(raw.length + 1).fill(null);
  for (const b of extracted.blocks) {
    fence[b.startLine] = 'open';
    for (let n = b.startLine + 1; n < b.endLine; n++) {
      fence[n] = 'body';
      fenceOf[n] = b;
    }
    fence[b.endLine] = 'close';
  }
  for (const f of extracted.folded) for (let n = f.line; n <= f.endLine; n++) fence[n] = 'body';
  const lines = [];
  let comment = null;
  for (let i = 0; i < raw.length; i++) {
    const no = i + 1;
    if (fence[no]) {
      lines.push({ no, text: raw[i], fence: fence[no], block: fenceOf[no] });
      continue;
    }
    let out = '';
    let s = raw[i];
    while (s.length) {
      if (comment) {
        const end = s.indexOf(comment);
        if (end === -1) {
          out += ' '.repeat(s.length);
          s = '';
        } else {
          out += ' '.repeat(end + comment.length);
          s = s.slice(end + comment.length);
          comment = null;
        }
        continue;
      }
      const m = /\{\/\*|<!--/.exec(s);
      if (!m) {
        out += s;
        break;
      }
      out += s.slice(0, m.index);
      comment = m[0] === '<!--' ? '-->' : '*/}';
      out += ' '.repeat(m[0].length);
      s = s.slice(m.index + m[0].length);
    }
    lines.push({ no, text: out, fence: null, block: null });
  }
  return { lines, extracted, unclosedComment: comment !== null };
}

/**
 * The Quick Reference blocks of one page: `{ blocks, malformed }`. A block is `{ page, form, startLine, endLine,
 * lines }` with the lines between its opening and closing lines. An accordion ends at its matching
 * `</Accordion>`; a heading section at the next heading of the same or a higher level, or the end of the page. A
 * title inside a fence or an MDX comment is not a block. An unclosed accordion, a block inside a block, or a fence
 * or comment that never closes inside a block is malformed: `{ page, line, form }`.
 */
export function findBlocks(text, page) {
  const { lines, extracted, unclosedComment } = pageLines(text, page);
  const blocks = [];
  const malformed = [];
  const errorLines = extracted.errors.map((e) => e.line);
  let open = null;
  const finish = (endIndex) => {
    const end = lines[endIndex]?.no ?? lines.length;
    const inner = lines.slice(open.bodyFrom, open.form === 'accordion' ? endIndex : endIndex + 1);
    const bad = errorLines.some((n) => n >= open.startLine && n <= end) || (unclosedComment && endIndex >= lines.length - 1);
    if (bad) malformed.push({ page, line: open.startLine, form: open.form });
    else blocks.push({ page, form: open.form, startLine: open.startLine, endLine: end, lines: inner });
    open = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.fence) continue;
    const heading = HEADING.exec(line.text);
    if (open?.form === 'heading' && heading && heading[1].length <= open.level) finish(i - 1);
    const tag = openingTag(lines, i);
    const titled = ACCORDION_TITLE.exec(tag.text);
    const startsAccordion = titled && isTitle(titled.slice(1).find((v) => v !== undefined));
    const startsHeading = heading && isTitle(heading[2]);
    if (open?.form === 'accordion') {
      if (startsAccordion || startsHeading) {
        malformed.push({ page, line: open.startLine, form: open.form });
        open = null;
      } else {
        open.depth += (line.text.match(ACCORDION_OPEN) ?? []).length;
        open.depth -= (line.text.match(ACCORDION_CLOSE) ?? []).length;
        if (open.depth <= 0) finish(i);
        continue;
      }
    }
    if (open?.form === 'heading' && (startsAccordion || startsHeading)) {
      malformed.push({ page, line: open.startLine, form: open.form });
      open = null;
    }
    if (startsAccordion) {
      // The block starts after the tag's last line, which counts toward the depth like a one-line tag's.
      const opened = `${tag.text}${tag.after}`;
      const depth = (opened.match(ACCORDION_OPEN) ?? []).length - (opened.match(ACCORDION_CLOSE) ?? []).length;
      open = { form: 'accordion', startLine: line.no, depth, bodyFrom: tag.end + 1 };
      if (depth <= 0) malformed.push({ page, line: line.no, form: 'accordion' }), (open = null);
      i = tag.end;
    } else if (startsHeading) {
      open = { form: 'heading', startLine: line.no, level: heading[1].length, bodyFrom: i + 1 };
    }
  }
  if (open?.form === 'accordion') malformed.push({ page, line: open.startLine, form: 'accordion' });
  else if (open?.form === 'heading') finish(lines.length - 1);
  return { blocks, malformed };
}

// ---------------------------------------------------------------------------------------------------- Units

const SPAN = /(`+)([\s\S]*?[^`])\1(?!`)/g;

/** Link targets go: `[text](target)` keeps its text, `href="…"` its attribute name. Same length, so offsets hold. */
const stripTargets = (t) => t.replace(/\]\(([^)\s]*)\)/g, (m) => `]${' '.repeat(m.length - 1)}`)
  .replace(/\b(href|src)\s*=\s*(["'])[^"']*\2/g, (m) => ' '.repeat(m.length));

/**
 * The block's units: a table cell or prose line (`prose`, with its code spans) or a whole fence (`code`). Each has
 * the page line of every offset through `lineAt`.
 */
function unitsOf(block) {
  const units = [];
  let fence = null;
  for (const line of block.lines) {
    if (line.fence === 'open') {
      fence = { kind: 'code', language: line.block?.language ?? '', parts: [], lines: [] };
      continue;
    }
    if (line.fence === 'close') {
      if (fence) units.push(codeUnit(fence));
      fence = null;
      continue;
    }
    if (line.fence === 'body') {
      if (!fence) fence = { kind: 'code', language: '', parts: [], lines: [] };
      fence.parts.push(line.text);
      fence.lines.push(line.no);
      continue;
    }
    const text = stripTargets(line.text);
    if (!text.trim()) continue;
    const cells = /^\s*\|/.test(text) ? splitCells(text) : [{ text, offset: 0 }];
    for (const cell of cells) {
      if (/^\s*:?-{3,}:?\s*$/.test(cell.text)) continue;
      const spans = [];
      for (const m of cell.text.matchAll(SPAN)) {
        spans.push({ start: m.index, end: m.index + m[0].length, code: m[2].replace(/\\\|/g, '|').trim() });
      }
      units.push({ kind: 'prose', text: cell.text, spans, line: line.no, lineAt: () => line.no, rowText: text });
    }
  }
  if (fence && fence.parts.length) units.push(codeUnit(fence));
  return units;
}

function codeUnit(fence) {
  const text = fence.parts.join('\n');
  const starts = [];
  let at = 0;
  for (const p of fence.parts) {
    starts.push(at);
    at += p.length + 1;
  }
  const lineAt = (offset) => {
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1] <= offset) k++;
    return fence.lines[k] ?? fence.lines[0];
  };
  return { kind: 'code', text, language: fence.language, spans: [], line: fence.lines[0], lineAt };
}

/** Table cells of a row, split on `|` outside code spans and escapes. */
function splitCells(row) {
  const cells = [];
  let start = 0;
  let tick = 0;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '`') {
      let n = 1;
      while (row[i + n] === '`') n++;
      tick = tick === 0 ? n : tick === n ? 0 : tick;
      i += n - 1;
    } else if (c === '\\') i++;
    else if (c === '|' && tick === 0) {
      cells.push({ text: row.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  cells.push({ text: row.slice(start), offset: start });
  return cells.filter((c) => c.text.trim());
}

// ---------------------------------------------------------------------------------------------------- Names

/** Code with string contents and comments blanked; comments are returned with their offsets. */
function maskCode(code) {
  let out = '';
  const comments = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i) === -1 ? code.length : code.indexOf('\n', i);
      comments.push({ start: i, text: code.slice(i, end) });
      out += ' '.repeat(end - i);
      i = end - 1;
    } else if (c === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      comments.push({ start: i, text: code.slice(i, end) });
      out += code.slice(i, end).replace(/[^\n]/g, ' ');
      i = end - 1;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c && !(c !== '`' && code[j] === '\n')) j += code[j] === '\\' ? 2 : 1;
      out += c + code.slice(i + 1, j).replace(/[^\n]/g, ' ') + (j < code.length ? c : '');
      i = j;
    } else out += c;
  }
  return { masked: out, comments };
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT = /[\w$]/;

function matchClose(text, i, open, close) {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    if (text[j] === open) depth++;
    else if (text[j] === close && --depth === 0) return j;
  }
  return text.length - 1;
}

/**
 * Member chains in masked code: `{ start, segs: [{ name, call }], root, isNew, leadingDot, key, assignTo }`.
 * `root` is null for a chain that starts with `.` (only at the start of an inline span).
 */
export function chainsOf(masked, { span = false } = {}) {
  const chains = [];
  const readIdent = (i) => {
    let j = i;
    while (j < masked.length && IDENT.test(masked[j])) j++;
    return masked.slice(i, j);
  };
  const parse = (i, firstName) => {
    const segs = [{ name: firstName, call: false }];
    let j = i + firstName.length;
    for (;;) {
      let k = j;
      while (k < masked.length && /\s/.test(masked[k])) k++;
      if (masked[k] === '<' && segs.length && /^[A-Za-z_$][\w$]*$/.test(segs.at(-1).name) && masked[matchClose(masked, k, '<', '>') + 1] === '(') {
        k = matchClose(masked, k, '<', '>') + 1;
      }
      if (masked[k] === '(') {
        segs.at(-1).call = true;
        j = matchClose(masked, k, '(', ')') + 1;
        continue;
      }
      if (masked[k] === '!' && masked[k + 1] !== '=') k++;
      if (masked[k] === '?' && masked[k + 1] === '.') k++;
      if (masked[k] === '.' && masked[k + 1] !== '.') {
        let m = k + 1;
        while (m < masked.length && /\s/.test(masked[m])) m++;
        if (m < masked.length && IDENT_START.test(masked[m])) {
          const name = readIdent(m);
          segs.push({ name, call: false });
          j = m + name.length;
          continue;
        }
      }
      return { segs, end: j, next: masked[k] };
    }
  };
  if (span) {
    const lead = /^\s*\.(?!\.)\s*([A-Za-z_$][\w$]*)/.exec(masked);
    if (lead) {
      const at = masked.indexOf(lead[1], lead.index);
      const { segs } = parse(at, lead[1]);
      chains.push({ start: at, segs, root: null, isNew: false, leadingDot: true, key: false, assignTo: null });
    }
  }
  for (let i = 0; i < masked.length; i++) {
    if (!IDENT_START.test(masked[i]) || (i > 0 && IDENT.test(masked[i - 1]))) continue;
    const name = readIdent(i);
    let p = i - 1;
    while (p >= 0 && /\s/.test(masked[p])) p--;
    const isMember = masked[p] === '.' && !(masked[p - 1] === '.' && masked[p - 2] === '.');
    const afterEllipsis = masked[p] === '…';
    if (isMember || afterEllipsis || /^\d/.test(name)) {
      i += name.length - 1;
      continue;
    }
    const before = masked.slice(0, i);
    const isNew = /\bnew\s+$/.test(before);
    const assign = /(?:^|[^=!<>])(?:\b(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:new\s+)?$/.exec(before);
    const { segs, next } = parse(i, name);
    const key = segs.length === 1 && !segs[0].call && next === ':' && masked[masked.indexOf(':', i) + 1] !== ':';
    chains.push({ start: i, segs, root: name, isNew, leadingDot: false, key, assignTo: assign ? assign[1] : null });
    i += name.length - 1;
  }
  return chains.sort((a, b) => a.start - b.start);
}

const isConstantName = (n) => /^[A-Z][A-Z0-9_]+$/.test(n);
const isTypeName = (n) => /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(n);
// A span of plain words (`Run Start`, `Conversation & Advanced Search`) is a label, not code.
const isLabel = (code) => /\s/.test(code) && /^[A-Za-z][A-Za-z0-9&'\u2019 -]*$/.test(code);

/**
 * Names a page declares in its own JS/TS fences: application identifiers, never checked as SDK names. `functions`
 * are the ones a bare call can mean (functions, methods, variables holding a function); `values` are all of them.
 */
export function declaredNames(ts, text, page, sdkPackage) {
  const names = new Set();
  const functions = new Set();
  for (const block of extractSnippets(text, page).blocks) {
    if (!CHECK_LANGUAGES.has(block.language)) continue;
    const kind = /^(ts|typescript)$/.test(block.language) ? ts.ScriptKind.TS : /tsx/.test(block.language) ? ts.ScriptKind.TSX : ts.ScriptKind.JSX;
    const sf = ts.createSourceFile('block', block.code, ts.ScriptTarget.Latest, false, kind);
    const bind = (n) => {
      if (!n) return;
      if (ts.isIdentifier(n)) names.add(n.text);
      else if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) n.elements.forEach((e) => e.name && bind(e.name));
    };
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) {
        bind(node.name);
        const init = node.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(node.name)) functions.add(node.name.text);
        if (ts.isParameter(node) && ts.isIdentifier(node.name)) functions.add(node.name.text);
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        bind(node.name);
        functions.add(node.name.text);
      } else if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)
        || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isFunctionExpression(node)) && node.name) bind(node.name);
      else if (ts.isTypeParameterDeclaration(node)) bind(node.name);
      else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text !== sdkPackage) {
        const clause = node.importClause;
        if (clause?.name) bind(clause.name);
        clause?.namedBindings?.elements?.forEach((e) => bind(e.name));
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bind(clause.namedBindings.name);
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        names.add(node.name.text);
        functions.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  for (const n of names) if (/^[A-Z]/.test(n)) functions.add(n);
  return { values: names, functions };
}

/**
 * Resolves chains against the typings. A state is `{ owner, side }` (`static` for the class itself, `instance`),
 * `{ keys }` for a typed object literal, or null when the chain leaves the SDK (a Promise, `any`, an array).
 */
class Resolver {
  constructor(typings, bindingOf = () => null) {
    this.t = typings;
    this.bindingOf = bindingOf;
  }

  step(state, name) {
    if (state.keys) return state.keys.includes(name) ? { next: null } : { fail: 'unknown_name', subject: `${state.of}.${name}` };
    // `Owner.member` also names an instance member: the docs' shorthand for a method of Owner's instances.
    const entries = this.t.member(state.owner, name, state.side)
      ?? (state.side === 'static' && state.owner !== 'CometChat' ? this.t.member(state.owner, name, 'instance') : null);
    if (!entries) {
      if (state.owner === 'CometChat' && state.side === 'static') return { fail: 'unknown_name', subject: `CometChat.${name}` };
      const elsewhere = this.t.ownersOf(name, 'instance').length + this.t.ownersOf(name, 'static').length > 0
        || this.t.member(state.owner, name, state.side === 'static' ? 'instance' : 'static');
      return { fail: elsewhere ? 'wrong_owner' : 'unknown_name', subject: `${state.owner}.${name}` };
    }
    const e = entries[0];
    if (e.kind === 'property' && e.aliasOf && this.t.isOwner(e.aliasOf)) return { next: { owner: e.aliasOf, side: 'static' }, entry: e };
    if (e.kind === 'property' && e.keys) return { next: { keys: e.keys, of: `${state.owner}.${name}` }, entry: e };
    const returns = e.returns === 'this' ? state.owner : e.returns;
    if (e.kind === 'constructor') return { next: { owner: state.owner, side: 'instance' }, entry: e };
    return { next: returns && this.t.isOwner(returns) ? { owner: returns, side: 'instance' } : null, entry: e };
  }

  /** Walk `segs` from `state`. Returns `{ owners, fail, last }`: every owner reached and the last member's owner. */
  walk(state, segs, { isNew = false } = {}) {
    const owners = new Set();
    let s = state;
    let last = null;
    let newPending = isNew;
    for (const seg of segs) {
      if (!s) break;
      const r = this.step(s, seg.name);
      if (r.fail) return { owners, fail: r.fail, subject: r.subject, last };
      last = { owner: s.owner ?? null, name: seg.name, entry: r.entry };
      s = r.next;
      if (s?.owner) owners.add(s.owner);
      if (newPending && seg.call) {
        newPending = false;
        if (s?.owner && s.side === 'static') s = { owner: s.owner, side: 'instance' };
        else if (last.entry?.kind === 'property' && last.entry.aliasOf) s = { owner: last.entry.aliasOf, side: 'instance' };
      }
    }
    return { owners, fail: null, last, state: s };
  }

  /**
   * A member name with no receiver: the first context level where an owner has it decides; two owners fail. Owners
   * that declare it word for word are one answer only while no fact row tells them apart.
   */
  inContext(name, levels) {
    for (const level of levels) {
      const hits = new Map();
      for (const owner of level) {
        for (const side of ['instance', 'static']) {
          const entries = this.t.member(owner, name, side);
          if (entries) {
            // The same declaration, inherited, is one answer whatever owner reached it.
            hits.set(`${entries[0].owner}\0${entries[0].static}`, { owner, side, entry: entries[0], entries });
            break;
          }
        }
      }
      const found = [...hits.values()];
      const text = (h) => `${h.entry.static}\0${h.entries.map((e) => e.signature).join('\n')}`;
      const fact = (h) => this.bindingOf(h.owner, name);
      if (found.length === 1) return { hit: found[0] };
      if (found.length > 1 && found.every((h) => text(h) === text(found[0]) && fact(h) === null)) return { hit: found.at(-1) };
      if (found.length > 1) return { fail: 'ambiguous_owner' };
    }
    const anywhere = this.t.ownersOf(name, 'instance').length + this.t.ownersOf(name, 'static').length > 0;
    return { fail: anywhere ? 'unresolved_owner' : 'unknown_name' };
  }
}

/** The receiver's owner from its name: `conversationsRequest` is a `ConversationsRequest`. */
function ownerByName(typings, name) {
  const lower = name.toLowerCase();
  for (const d of typings.declarations.values()) {
    if (typings.isOwner(d.name) && d.name.toLowerCase() === lower) return d.name;
  }
  return null;
}

/**
 * Check the SDK names of one block. Returns `{ diagnostics, subjects }`: name failures `{ rule, subject, line }`,
 * and every resolved method mention by unit and offset, for the fact check.
 */
function checkNames(block, units, { typings, appNames, facts }) {
  const resolver = new Resolver(typings, (owner, method) => bindingFor(facts, owner, method));
  const diagnostics = [];
  const blockOwners = new Set();
  const pending = [];
  const subjects = new Map(units.map((u) => [u, []]));
  const bindings = new Map();
  const addBuildReturns = (set) => {
    for (const o of [...set]) {
      const b = typings.member(o, 'build', 'instance');
      if (b?.[0]?.returns && typings.isOwner(b[0].returns)) set.add(b[0].returns);
    }
  };

  for (const unit of units) {
    unit.owners = new Set();
    unit.marks = [];
    const pieces = unit.kind === 'code' ? [{ code: unit.text, offset: 0, span: false }]
      : unit.spans.filter((sp) => !isLabel(sp.code)).map((sp) => ({ code: sp.code, offset: sp.start, span: true }));
    // The state the previous span's last chain ended in: `.build()` → `.fetchNext()` continues it.
    let previous = null;
    for (const piece of pieces) {
      const { masked } = maskCode(piece.code);
      let ended = null;
      for (const chain of chainsOf(masked, { span: piece.span })) {
        const at = unit.lineAt(piece.offset + chain.start);
        const ref = { unit, chain, line: at, offset: piece.offset + chain.start };
        const root = chain.root;
        const fail = (rule, subject) => diagnostics.push({ rule, subject, line: at });
        const mark = (owners) => owners.size && unit.marks.push({ offset: ref.offset, owners });
        const record = (r) => {
          for (const o of r.owners) unit.owners.add(o);
          mark(r.owners);
          if (r.fail) fail(r.fail, r.subject);
          else if (r.last) subjects.get(unit).push({ offset: ref.offset, owner: r.last.owner, method: r.last.name });
          ended = r.fail ? null : r.state;
          return r;
        };
        if (chain.leadingDot) {
          if (previous) {
            const r = resolver.walk(previous, chain.segs);
            if (!r.fail) {
              record(r);
              continue;
            }
          }
          if (isConstantName(chain.segs[0].name)) continue;
          pending.push(ref);
          continue;
        }
        if (chain.key || KEYWORDS.has(root) || STANDARD.has(root)) continue;
        const decl = typings.decl(root);
        if (root === 'CometChat' || typings.isOwner(root) || decl?.kind === 'function') {
          if (decl.kind === 'function') {
            const fn = decl.overloads[0];
            if (chain.segs.length > 1 && fn.returns && typings.isOwner(fn.returns)) record(resolver.walk({ owner: fn.returns, side: 'instance' }, chain.segs.slice(1)));
            continue;
          }
          if (root !== 'CometChat') {
            unit.owners.add(root);
            mark(new Set([root]));
          }
          // `new X()` and a called class `X()` give an instance of X.
          const constructed = root !== 'CometChat' && (chain.isNew || chain.segs[0].call);
          const start = { owner: root, side: constructed ? 'instance' : 'static' };
          const r = record(resolver.walk(start, chain.segs.slice(1), { isNew: chain.isNew && !constructed }));
          const state = chain.segs.length === 1 && constructed ? start : r.state;
          if (chain.segs.length === 1) ended = state;
          if (chain.assignTo && state?.owner) bindings.set(chain.assignTo, state);
          continue;
        }
        if (decl && (decl.kind === 'const' || decl.kind === 'type')) continue;
        if (isConstantName(root) || root.length === 1) continue;
        if (bindings.has(root)) {
          const r = record(resolver.walk(bindings.get(root), chain.segs.slice(1)));
          if (chain.assignTo && r.state?.owner) bindings.set(chain.assignTo, r.state);
          continue;
        }
        const bareCall = chain.segs.length === 1 && chain.segs[0].call;
        if (bareCall ? appNames.functions.has(root) : appNames.values.has(root)) continue;
        if (isTypeName(root)) {
          if (chain.segs.length === 1 && !chain.segs[0].call) fail('unknown_name', root);
          else pending.push(ref);
          continue;
        }
        if (chain.segs.length === 1 && !chain.segs[0].call) continue;
        // A lowercase path with no call (`file.size.max`, `error.code`) is a key or an application value.
        if (!chain.segs.some((sg) => sg.call) && !ownerByName(typings, root)) continue;
        const named = chain.segs.length > 1 ? ownerByName(typings, root) : null;
        if (named) {
          unit.owners.add(named);
          mark(new Set([named]));
          record(resolver.walk({ owner: named, side: 'instance' }, chain.segs.slice(1)));
          continue;
        }
        pending.push(ref);
      }
      previous = ended;
    }
    addBuildReturns(unit.owners);
    for (const o of unit.owners) blockOwners.add(o);
  }
  addBuildReturns(blockOwners);

  // Second pass: names without a receiver, and receivers the first pass couldn't name, through the context.
  for (const { unit, chain, line, offset } of pending) {
    const fail = (rule, subject) => diagnostics.push({ rule, subject, line });
    const receiverless = chain.leadingDot || (chain.segs.length === 1 && chain.segs[0].call);
    const segs = receiverless ? chain.segs : chain.segs.slice(1);
    const first = segs[0];
    // The owners the unit names last before this mention come first: "`CometChat.User` (via `getTags()`)".
    const nearest = [...unit.marks].reverse().find((m) => m.offset < offset)?.owners ?? new Set();
    const levels = [nearest, unit.owners, blockOwners, ...(receiverless ? [new Set(['CometChat'])] : [])];
    const found = resolver.inContext(first.name, levels);
    if (found.fail) {
      fail(found.fail, `${receiverless ? '' : '?.'}${first.name}`);
      continue;
    }
    const r = resolver.walk({ owner: found.hit.owner, side: found.hit.side }, segs);
    if (r.fail) fail(r.fail, r.subject);
    else if (r.last) subjects.get(unit).push({ offset, owner: r.last.owner, method: r.last.name });
  }
  return { diagnostics, subjects };
}

// ---------------------------------------------------------------------------------------------------- Facts

const valueAt = (value, path) => path.reduce((v, k) => (isObject(v) && Object.hasOwn(v, k) ? v[k] : undefined), value);
const numberOf = (text) => {
  const t = text.toLowerCase().replace(/,/g, '');
  return Object.hasOwn(NUMBER_WORDS, t) ? NUMBER_WORDS[t] : Number(t);
};

/** The method binding of `owner.method`, or null. */
const bindingFor = (bindings, owner, method) => bindings.find((x) => !x.setting && x.owner === owner && x.method === method) ?? null;

/** The rows the bindings name, with the setting each setting binding answers to. Missing rows fail. */
function bindingsFor(facts) {
  return BINDINGS.map((b) => {
    const row = facts.facts[b.fact];
    if (!row) throw new SafeError('facts_binding_missing');
    const value = valueAt(row.value, b.path);
    if (!isObject(value)) throw new SafeError('facts_binding_missing');
    if (b.setting && typeof value.setting !== 'string') throw new SafeError('facts_binding_missing');
    return { ...b, value, serverSide: row.serverSide, settingName: b.setting ? value.setting : null };
  });
}

/** Clauses of a prose unit, split on `;`, `·` and sentence ends outside code spans: `[{ start, end }]`. */
function clausesOf(unit) {
  const text = unit.text;
  const inSpan = (i) => unit.spans.some((s) => i >= s.start && i < s.end);
  const cuts = [0];
  for (let i = 0; i < text.length; i++) {
    if (inSpan(i)) continue;
    if (text[i] === ';' || text[i] === '·' || (text[i] === '.' && /\s/.test(text[i + 1] ?? '') && /[A-Z]/.test(text.slice(i + 1).trimStart()[0] ?? ''))) cuts.push(i + 1);
  }
  cuts.push(text.length);
  const out = [];
  for (let k = 0; k + 1 < cuts.length; k++) if (text.slice(cuts[k], cuts[k + 1]).trim()) out.push({ start: cuts[k], end: cuts[k + 1] });
  return out;
}

/** Prose with its emphasis blanked outside code spans; same length, so every offset holds. */
const unformatted = (unit) => (unit.kind === 'code' ? unit.text : unit.text.replace(EMPHASIS, (m, at) => (
  unit.spans.some((sp) => at >= sp.start && at < sp.end) ? m : ' '.repeat(m.length))));

/**
 * Check limits, defaults, the server label and versions in one block. Returns `{ diagnostics, numbers }`:
 * fact and version failures `{ rule, subject, line }`, and numbers no fact row covers `{ context, literal, line }`.
 */
function checkFacts(block, units, subjectsByUnit, { bindings }) {
  const diagnostics = [];
  const numbers = [];
  for (const unit of units) {
    const text = unit.text;
    const plain = unformatted(unit);
    const taken = [];
    const take = (start, end) => taken.push([start, end]);
    const isTaken = (i) => taken.some(([s, e]) => i >= s && i < e);
    // Versions first: a version literal is never a number.
    for (const m of text.matchAll(VERSION)) {
      diagnostics.push({ rule: 'sdk_version', subject: m[0], line: unit.lineAt(m.index) });
      take(m.index, m.index + m[0].length);
    }
    const clauses = unit.kind === 'code' ? codeClauses(unit) : clausesOf(unit);
    let inherited = null;
    for (const clause of clauses) {
      const body = text.slice(clause.start, clause.end);
      const plainBody = plain.slice(clause.start, clause.end);
      const subjects = [];
      for (const s of subjectsByUnit.get(unit) ?? []) {
        if (s.offset < clause.start || s.offset >= clause.end) continue;
        const b = bindingFor(bindings, s.owner, s.method);
        subjects.push({ offset: s.offset, binding: b, name: `${s.owner}.${s.method}` });
      }
      for (const span of unit.spans) {
        if (span.start < clause.start || span.start >= clause.end) continue;
        const b = bindings.find((x) => x.setting && x.settingName === span.code) ?? null;
        if (b) subjects.push({ offset: span.start, binding: b, name: span.code });
      }
      subjects.sort((a, b) => a.offset - b.offset);
      const subjectFor = (at) => [...subjects].reverse().find((s) => s.offset < at) ?? subjects[0] ?? inherited;
      const claims = [];
      for (const { kind, re, numberFirst } of CLAIMS) {
        re.lastIndex = 0;
        for (const m of plainBody.matchAll(re)) {
          const at = clause.start + m.index;
          if (isTaken(at) || unit.spans.some((s) => at >= s.start && at < s.end)) continue;
          const literal = numberFirst ? m[1] : m[1];
          const numAt = clause.start + m.index + m[0].toLowerCase().indexOf(literal.toLowerCase(), numberFirst ? 0 : 1);
          if (claims.some((c) => c.numAt === numAt)) continue;
          claims.push({ kind, at, end: at + m[0].length, numAt, literal, unit: m[2] ?? null, value: numberOf(literal) });
        }
      }
      claims.sort((a, b) => a.at - b.at);
      // Where the claims without a number start, outside code spans.
      const outside = (re) => [...plainBody.matchAll(re)].map((m) => ({ at: clause.start + m.index, m }))
        .filter(({ at }) => !unit.spans.some((sp) => at >= sp.start && at < sp.end));
      const required = outside(REQUIRED);
      const noDefault = outside(NO_DEFAULT);
      const otherDefault = outside(OTHER_DEFAULT);
      // A label belongs to the claim before it, up to the next claim or subject.
      const stops = [...claims.map((c) => c.at), ...[...required, ...noDefault, ...otherDefault].map((x) => x.at), ...subjects.map((x) => x.offset)];
      for (const claim of claims) {
        const subject = subjectFor(claim.at);
        take(claim.numAt, claim.numAt + claim.literal.length);
        const line = unit.lineAt(claim.at);
        if (!subject?.binding) {
          numbers.push({ context: squash(body), literal: claim.literal, line });
          continue;
        }
        const v = subject.binding.value;
        const key = `${subject.binding.fact}${subject.binding.path.length ? `.${subject.binding.path.join('.')}` : ''}`;
        let expected;
        let actual = claim.value;
        if (claim.kind === 'default' && Object.hasOwn(v, 'defaultBytes')) {
          expected = v.defaultBytes;
          actual = claim.unit ? claim.value * UNITS[claim.unit.toLowerCase()] : claim.value;
        } else if (Object.hasOwn(v, claim.kind)) expected = v[claim.kind];
        else {
          diagnostics.push({ rule: 'wrong_property', subject: `${key}.${claim.kind}=${claim.literal}`, line });
          continue;
        }
        if (expected !== actual) {
          diagnostics.push({ rule: 'fact_mismatch', subject: `${key}.${claim.kind}=${claim.literal}${claim.unit ?? ''}`, line });
          continue;
        }
        if (subject.binding.serverSide === true) {
          const stop = Math.min(clause.end, ...stops.filter((x) => x >= claim.end));
          const after = text.slice(claim.end, stop);
          if (!after.trimStart().startsWith(SERVER_LABEL) && !after.includes(` ${SERVER_LABEL}`) && !after.startsWith(SERVER_LABEL)) {
            diagnostics.push({ rule: 'server_label_missing', subject: `${key}.${claim.kind}`, line });
          }
        }
      }
      // Non-numeric claims: required, no default, and defaults that are not numbers.
      for (const { at } of required) {
        const subject = subjectFor(at);
        if (!subject?.binding) continue;
        const v = subject.binding.value;
        const key = `${subject.binding.fact}${subject.binding.path.length ? `.${subject.binding.path.join('.')}` : ''}`;
        // "is not required" claims the opposite.
        const negated = NEGATION.test(plain.slice(clause.start, at));
        if (!Object.hasOwn(v, 'required')) diagnostics.push({ rule: 'wrong_property', subject: `${key}.required`, line: unit.lineAt(at) });
        else if (negated && v.required !== false) diagnostics.push({ rule: 'fact_mismatch', subject: `${key}.required=false`, line: unit.lineAt(at) });
        else if (!negated && v.required !== true) diagnostics.push({ rule: 'fact_mismatch', subject: `${key}.required`, line: unit.lineAt(at) });
      }
      for (const { at } of noDefault) {
        const subject = subjectFor(at);
        if (!subject?.binding) {
          diagnostics.push({ rule: 'unmapped_default', subject: `${subject?.name ?? ''}:no default`, line: unit.lineAt(at) });
          continue;
        }
        const v = subject.binding.value;
        const key = `${subject.binding.fact}${subject.binding.path.length ? `.${subject.binding.path.join('.')}` : ''}`;
        if (!Object.hasOwn(v, 'default')) diagnostics.push({ rule: 'wrong_property', subject: `${key}.default`, line: unit.lineAt(at) });
        else if (v.default !== null) diagnostics.push({ rule: 'fact_mismatch', subject: `${key}.default=none`, line: unit.lineAt(at) });
      }
      for (const { at } of otherDefault) {
        if (claims.some((c) => c.kind === 'default' && Math.abs(c.at - at) < 40)) continue;
        const subject = subjectFor(at);
        diagnostics.push({ rule: 'unmapped_default', subject: `${subject?.name ?? ''}:${squash(body).toLowerCase()}`, line: unit.lineAt(at) });
      }
      if (subjects.length) inherited = subjects.at(-1);
    }
    // Every other number needs an allowlist record.
    for (const m of text.matchAll(NUMBER)) {
      if (isTaken(m.index)) continue;
      if (unit.kind === 'prose' && /^\s*\d+[.)]\s/.test(text) && m.index === text.search(/\d/)) continue;
      const clause = clauses.find((c) => m.index >= c.start && m.index < c.end) ?? { start: 0, end: text.length };
      numbers.push({ context: squash(text.slice(clause.start, clause.end)), literal: m[0], line: unit.lineAt(m.index) });
    }
  }
  return { diagnostics, numbers };
}

/** A fence's clauses: one per code line, so a comment's claims stay with its line. */
function codeClauses(unit) {
  const out = [];
  let start = 0;
  for (const line of unit.text.split('\n')) {
    if (line.trim()) out.push({ start, end: start + line.length });
    start += line.length + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- The check

/**
 * Check corpus pages (`[{ path, text }]`). Returns located failures and numbers with stable identities, in memory
 * only: `{ blocks, failures: [{ id, rule, file, line, texts }], numbers: [{ id, page, context, literal, occurrence,
 * line }] }`. An identity hashes the rule, the page, the subject (owner and name, or fact property and value) and
 * its occurrence among identical failures on that page; never a line.
 */
export function checkPages(pages, { typings, facts, sdkPackage, ts }) {
  const bindings = bindingsFor(facts);
  const failures = [];
  const numbers = [];
  let blockCount = 0;
  for (const page of pages) {
    const { blocks, malformed } = findBlocks(page.text, page.path);
    blockCount += blocks.length + malformed.length;
    const seen = new Map();
    const occurrence = (tuple) => {
      const k = JSON.stringify(tuple);
      const n = seen.get(k) ?? 0;
      seen.set(k, n + 1);
      return n;
    };
    const lines = page.text.replace(/\r\n?/g, '\n').split('\n');
    const push = (rule, subject, line) => {
      const tuple = [rule, page.path, subject];
      failures.push({ id: hashOf([...tuple, occurrence(tuple)]), rule, file: page.path, line, texts: [subject, (lines[line - 1] ?? '').trim()] });
    };
    for (const m of malformed) push('malformed_block', `${m.form}`, m.line);
    if (!blocks.length) continue;
    const appNames = declaredNames(ts, page.text, page.path, sdkPackage);
    for (const block of blocks) {
      const units = unitsOf(block);
      const names = checkNames(block, units, { typings, appNames, facts: bindings });
      const factResult = checkFacts(block, units, names.subjects, { bindings });
      const diagnostics = [...names.diagnostics, ...factResult.diagnostics].sort((a, b) => a.line - b.line);
      for (const d of diagnostics) push(d.rule, d.subject, d.line);
      for (const n of factResult.numbers.sort((a, b) => a.line - b.line)) {
        const tuple = ['unknown_number', page.path, n.context, n.literal];
        const occ = occurrence(tuple);
        numbers.push({ id: allowlistId({ page: page.path, context: n.context, literal: n.literal, occurrence: occ }), page: page.path, context: n.context, literal: n.literal, occurrence: occ, line: n.line });
      }
    }
  }
  return { blocks: blockCount, failures, numbers };
}

export const allowlistId = ({ page, context, literal, occurrence }) => hashOf(['unknown_number', page, context, literal, occurrence]);

// ---------------------------------------------------------------------------------------------------- Records

const ORDINARY_KEYS = ['id', 'kind', 'file', 'line', 'reason', 'owner', 'diagnostics'];
const OPAQUE_KEYS = ['id', 'diagnostics', 'reason', 'owner'];
const NUMBER_KEYS = ['id', 'page', 'context', 'literal', 'occurrence', 'reason', 'owner', 'diagnostics'];
const HASH = /^[0-9a-f]{64}$/;
const ordered = (r, keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));
const isOpaque = (r) => !Object.hasOwn(r, 'file') && !Object.hasOwn(r, 'page');
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const nonempty = (v) => typeof v === 'string' && v.length > 0;

/** Canonical baseline JSONL: sorted by id, fixed key order, LF, final newline. */
export function serializeBaseline(records) {
  return [...records].sort(byId).map((r) => `${JSON.stringify(isOpaque(r) ? ordered(r, OPAQUE_KEYS) : ordered(r, ORDINARY_KEYS))}\n`).join('');
}

/** Canonical allowlist JSON. */
export function serializeAllowlist(records) {
  const sorted = [...records].sort(byId).map((r) => (isOpaque(r) ? ordered(r, OPAQUE_KEYS) : ordered(r, NUMBER_KEYS)));
  return `${JSON.stringify({ schema: ALLOWLIST_SCHEMA, records: sorted }, null, 2)}\n`;
}

/** Parse a baseline. Anything unexpected, a repeated id, or a missing reason or owner is `malformed_baseline`. */
export function parseBaselineText(text) {
  if (typeof text !== 'string' || (text.length && !text.endsWith('\n'))) throw new SafeError('malformed_baseline');
  const records = new Map();
  for (const line of text.split('\n').slice(0, -1)) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      throw new SafeError('malformed_baseline');
    }
    const ok = exactKeys(r, OPAQUE_KEYS)
      ? HASH.test(r.id) && r.reason === OPAQUE_REASON && nonempty(r.owner) && Array.isArray(r.diagnostics) && r.diagnostics.length === 0
      : exactKeys(r, ORDINARY_KEYS) && HASH.test(r.id) && Object.hasOwn(RULES, r.kind) && r.reason === RULES[r.kind]
        && nonempty(r.file) && Number.isInteger(r.line) && r.line > 0 && nonempty(r.owner) && Array.isArray(r.diagnostics) && r.diagnostics.length === 0;
    if (!ok || records.has(r.id)) throw new SafeError('malformed_baseline');
    records.set(r.id, r);
  }
  return records;
}

/**
 * Parse an allowlist. A record with content must have the id its content hashes to: a record cannot keep its id
 * and change what it allows. Anything unexpected is `malformed_allowlist`.
 */
export function parseAllowlistText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SafeError('malformed_allowlist');
  }
  if (!exactKeys(data, ['schema', 'records']) || data.schema !== ALLOWLIST_SCHEMA || !Array.isArray(data.records)) throw new SafeError('malformed_allowlist');
  const records = new Map();
  for (const r of data.records) {
    const ok = exactKeys(r, OPAQUE_KEYS)
      ? HASH.test(r.id) && r.reason === OPAQUE_REASON && nonempty(r.owner) && Array.isArray(r.diagnostics) && r.diagnostics.length === 0
      : exactKeys(r, NUMBER_KEYS) && HASH.test(r.id) && nonempty(r.page) && nonempty(r.context) && nonempty(r.literal)
        && Number.isInteger(r.occurrence) && r.occurrence >= 0 && r.reason === NUMBER_REASON && nonempty(r.owner)
        && Array.isArray(r.diagnostics) && r.diagnostics.length === 0;
    if (!ok || records.has(r.id)) throw new SafeError('malformed_allowlist');
    if (!isOpaque(r) && allowlistId(r) !== r.id) throw new SafeError('allowlist_identity_mismatch');
    records.set(r.id, r);
  }
  return records;
}

/** The committed records: ordinary (located, no text) or opaque (hashes only), as the classifier decides. */
export function toRecords(result, opaque, owner) {
  const baseline = result.failures.map((f) => (opaque.has(f.id)
    ? { id: f.id, diagnostics: [], reason: OPAQUE_REASON, owner }
    : { id: f.id, kind: f.rule, file: f.file, line: f.line, reason: RULES[f.rule], owner, diagnostics: [] }));
  const allowlist = result.numbers.map((n) => (opaque.has(n.id)
    ? { id: n.id, diagnostics: [], reason: OPAQUE_REASON, owner }
    : { id: n.id, page: n.page, context: n.context, literal: n.literal, occurrence: n.occurrence, reason: NUMBER_REASON, owner, diagnostics: [] }));
  return { baseline, allowlist };
}

// ---------------------------------------------------------------------------------------------------- Git

function git(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    throw new SafeError('git_error');
  }
}

/** The corpus pages at a commit, sorted by path. */
function corpusAt(repo, commit, config) {
  const dir = config.corpus.directory.replace(/\/+$/, '');
  return git(repo, ['ls-tree', '--name-only', '-z', commit, '--', `${dir}/`]).split('\0').filter(Boolean)
    .filter((p) => isCorpusPage(p, config)).sort()
    .map((path) => ({ path, text: readAt(repo, commit, path) }));
}

const readFacts = (config) => {
  try {
    return JSON.parse(readFileSync(join(TOOLING_DIR, '..', '..', config.sdk.factsFile), 'utf8'));
  } catch {
    throw new SafeError('invalid_facts');
  }
};

/** Run the check for the corpus at `commit`. Loads the compiler and the typings only here. */
export async function runCheck({ repo, commit, config = loadConfig() }) {
  const { loadTypings, typescript } = await import('./read-typings.mjs');
  const { typings, package: sdkPackage } = loadTypings({ config });
  const facts = readFacts(config);
  if (facts.package !== sdkPackage) throw new SafeError('sdk_version_mismatch');
  try {
    return checkPages(corpusAt(repo, commit, config), { typings, facts, sdkPackage, ts: typescript() });
  } catch (error) {
    throw error instanceof SafeError ? error : new SafeError('checker_failed');
  }
}

// ---------------------------------------------------------------------------------------------------- Trust

const SET_NAMES = Object.keys(SETS);

/** The trusted copy of this check's anchor must have exactly the three fixed entries and one capture commit. */
function checkEntries(anchor, code) {
  const names = Object.keys(anchor.sets).sort();
  const ok = names.length === SET_NAMES.length && SET_NAMES.every((n) => names.includes(n) && anchor.sets[n].artifact === SETS[n]);
  const commits = new Set(SET_NAMES.map((n) => anchor.sets[n]?.bootstrap.commit));
  if (!ok || commits.size !== 1) throw new SafeError(code);
  if (anchor.sets['quick-reference-metadata'].sha256 !== anchor.sets['quick-reference-metadata'].bootstrap.sha256) {
    throw new SafeError('trusted_anchor_mismatch');
  }
}

const textAt = (repo, commit, path) => readAt(repo, commit, path);

/**
 * The trusted baseline and allowlist for this run, through the shared trust functions with this check's anchor,
 * plus the checks the shared per-set loader doesn't make: the three fixed entries, one capture commit, an
 * unchanging manifest whose digests match the bootstrap record, and, when any set needed the capture commit, all
 * three artifacts there. Returns `{ path, trusted: { baseline, allowlist } }` as text.
 */
export function trustedSets({ repo, base, head, repository, pullRequest }) {
  const trust = Object.fromEntries(SET_NAMES.map((set) => [set, trustFor({ repo, base, head, repository, pullRequest, set, anchorPath: ANCHOR_PATH })]));
  const paths = new Set(Object.values(trust).map((t) => t.path));
  if (paths.size !== 1) throw new SafeError('trusted_anchor_mismatch');
  const [path] = paths;
  const trustedAnchor = parseAnchor(textAt(repo, path === 'base' ? base : head, ANCHOR_PATH));
  checkEntries(trustedAnchor, 'malformed_anchor');
  if (path === 'base') {
    let branch;
    try {
      branch = parseAnchor(textAt(repo, head, ANCHOR_PATH));
    } catch {
      throw new SafeError('anchor_changed');
    }
    checkEntries(branch, 'anchor_changed');
  }
  const refOf = (set) => trust[set].baseRef ?? trust[set].bootstrapRef;
  const metaText = textAt(repo, refOf('quick-reference-metadata'), META_PATH);
  let meta;
  try {
    meta = JSON.parse(metaText);
  } catch {
    throw new SafeError('trusted_anchor_mismatch');
  }
  if (meta?.digests?.baseline !== trustedAnchor.sets['quick-reference-baseline'].bootstrap.sha256
    || meta?.digests?.allowlist !== trustedAnchor.sets['quick-reference-allowlist'].bootstrap.sha256) {
    throw new SafeError('trusted_anchor_mismatch');
  }
  if (path === 'bootstrap' && SET_NAMES.some((set) => trust[set].bootstrapRef !== head)) {
    const capture = trustedAnchor.sets['quick-reference-baseline'].bootstrap.commit;
    for (const set of SET_NAMES) {
      if (digestAt(repo, capture, SETS[set]) !== trustedAnchor.sets[set].bootstrap.sha256) throw new SafeError('trusted_anchor_mismatch');
    }
  }
  return {
    path,
    trusted: {
      baseline: textAt(repo, refOf('quick-reference-baseline'), BASELINE_PATH),
      allowlist: textAt(repo, refOf('quick-reference-allowlist'), ALLOWLIST_PATH),
    },
  };
}

// ---------------------------------------------------------------------------------------------------- Verify

/**
 * Compare the corpus at `head` with the proposed sets (the checked tree's) and the trusted ones, each set on its
 * own, with the shared comparator; render through the shared renderer. Returns `{ lines, ok, matched }`.
 */
export async function verify({ repo, head, trusted }) {
  const trustedBaseline = parseBaselineText(trusted.baseline);
  const trustedAllowlist = parseAllowlistText(trusted.allowlist);
  const proposedBaselineText = textAt(repo, head, BASELINE_PATH);
  const proposedAllowlistText = textAt(repo, head, ALLOWLIST_PATH);
  if (proposedBaselineText === null || proposedAllowlistText === null) throw new SafeError('baseline_removed');
  const proposedBaseline = parseBaselineText(proposedBaselineText);
  const proposedAllowlist = parseAllowlistText(proposedAllowlistText);
  const result = await runCheck({ repo, commit: head });
  const current = (items) => new Map(items.map((x) => [x.id, { id: x.id, diagnostics: [] }]));
  const baselineViolations = compareBaselines({ trusted: trustedBaseline, proposed: proposedBaseline, current: current(result.failures) });
  const allowlistViolations = compareBaselines({ trusted: trustedAllowlist, proposed: proposedAllowlist, current: current(result.numbers) });
  // The shared renderer prints a location only from a trusted record with `file`; allowlist records have none.
  const lines = [
    ...renderViolations(baselineViolations, trustedBaseline).map((l) => `baseline ${l}`),
    ...renderViolations(allowlistViolations, trustedAllowlist).map((l) => `allowlist ${l}`),
  ];
  return { lines, ok: lines.length === 0, matched: { failures: result.failures.length, numbers: result.numbers.length } };
}

// ---------------------------------------------------------------------------------------------------- Capture

/** Capture the three artifacts for the corpus at `sourceRef`. Returns their texts and the counts. */
export async function capture({ repo, sourceRef, classifier }) {
  if (!classifier) throw new SafeError('classifier_required');
  const config = loadConfig();
  const commit = resolveCommit(repo, sourceRef);
  const result = await runCheck({ repo, commit, config });
  const items = [
    ...result.failures.map((f) => ({ id: f.id, file: f.file, texts: f.texts })),
    ...result.numbers.map((n) => ({ id: n.id, file: n.page, texts: [n.context, n.literal] })),
  ];
  const opaque = classify(classifier, items);
  const { baseline, allowlist } = toRecords(result, opaque, config.owner);
  const baselineText = serializeBaseline(baseline);
  const allowlistText = serializeAllowlist(allowlist);
  const byRule = Object.fromEntries(Object.keys(RULES).map((r) => [r, result.failures.filter((f) => f.rule === r).length]));
  const counts = {
    blocks: result.blocks,
    failures: result.failures.length,
    numbers: result.numbers.length,
    hashOnly: [...baseline, ...allowlist].filter(isOpaque).length,
    ...byRule,
  };
  const digest = (file) => sha256(readFileSync(join(TOOLING_DIR, file)));
  const meta = {
    schema: META_SCHEMA,
    sourceCommit: commit,
    corpus: `${config.corpus.directory}/*.mdx`,
    identity: IDENTITY_VERSION,
    digests: {
      checker: digest('check-quick-reference.mjs'),
      reader: digest('read-typings.mjs'),
      facts: sha256(readFileSync(join(TOOLING_DIR, '..', '..', config.sdk.factsFile))),
      baseline: sha256(baselineText),
      allowlist: sha256(allowlistText),
    },
    counts,
  };
  return { baseline: baselineText, allowlist: allowlistText, meta: `${JSON.stringify(meta, null, 2)}\n`, counts, opaque: opaque.size };
}

// ---------------------------------------------------------------------------------------------------- CLI

const COMMIT = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR_NUMBER = /^[1-9][0-9]{0,9}$/;
const FLAGS = {
  check: ['base', 'head', 'pr-head', 'repository', 'pull-request', 'repo'],
  capture: ['source-ref', 'classifier', 'out-dir', 'repo'],
};

export function parseArgs(argv) {
  const command = argv[0] === 'capture' ? 'capture' : 'check';
  const rest = command === 'capture' ? argv.slice(1) : argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i]?.startsWith('--') ? rest[i].slice(2) : null;
    const value = rest[i + 1];
    if (!FLAGS[command].includes(name) || value === undefined || Object.hasOwn(options, name)) throw new SafeError('invalid_arguments');
    options[name] = value;
  }
  if (command === 'check') {
    const ok = COMMIT.test(options.base ?? '') && COMMIT.test(options.head ?? '') && COMMIT.test(options['pr-head'] ?? '')
      && REPOSITORY.test(options.repository ?? '') && PR_NUMBER.test(options['pull-request'] ?? '');
    if (!ok) throw new SafeError('invalid_arguments');
    return {
      command, repo: options.repo, base: options.base, head: options.head, prHead: options['pr-head'],
      repository: options.repository, pullRequest: Number(options['pull-request']),
    };
  }
  if (!options['source-ref'] || !options.classifier || !options['out-dir']) throw new SafeError('invalid_arguments');
  return { command, repo: options.repo, sourceRef: options['source-ref'], classifier: options.classifier, outDir: options['out-dir'] };
}

const renderError = (error) => `${TOOL}: error ${error instanceof SafeError ? error.code : 'internal_error'}`;

export async function runCli(argv, out = process.stdout, err = process.stderr) {
  try {
    const options = parseArgs(argv);
    const repo = options.repo ?? git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    if (options.command === 'capture') {
      const result = await capture({ repo, sourceRef: options.sourceRef, classifier: options.classifier });
      try {
        mkdirSync(options.outDir, { recursive: true });
        writeFileSync(join(options.outDir, 'quick-reference-baseline.jsonl'), result.baseline);
        writeFileSync(join(options.outDir, 'quick-reference-allowlist.json'), result.allowlist);
        writeFileSync(join(options.outDir, 'quick-reference-baseline.meta.json'), result.meta);
      } catch {
        throw new SafeError('write_failed');
      }
      err.write(`${TOOL}: captured ${Object.entries(result.counts).map(([k, v]) => `${k} ${v}`).join(', ')}, opaque ${result.opaque}\n`);
      return 0;
    }
    checkCheckout(repo, options);
    if (!route(repo, options).relevant) {
      err.write(`${TOOL}: nothing relevant changed\n`);
      return 0;
    }
    const { path, trusted } = trustedSets({ ...options, repo });
    out.write(`quick_reference_trust_path=${path}\n`);
    const result = await verify({ repo, head: options.head, trusted });
    for (const line of result.lines) out.write(`${line}\n`);
    err.write(result.ok
      ? `${TOOL}: ok, ${result.matched.failures} failures match the baseline, ${result.matched.numbers} numbers match the allowlist\n`
      : `${TOOL}: ${result.lines.length} violations\n`);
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
