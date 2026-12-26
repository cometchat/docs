#!/usr/bin/env node
// Converts a docs page (MDX) to the Markdown section of a platform llms-full.txt, and compares that Markdown with
// the Markdown Mintlify serves for the same page. No dependencies, no I/O on import; Node 20.
//
//   node scripts/llms/full-text.mjs --compare --base <site> [--file <llms-full.txt>] <page>...
//       fetch <site>/<page>.md for each page and compare it with that page's section of the file
//       (default sdk/javascript/v5/llms-full.txt); exit 1 on a difference that is not presentation
//
// Every code block comes from extract-snippets.mjs: this module has no fence rule of its own. See README.md,
// "Full-text file", for the conversion rules.
import { pathToFileURL } from 'node:url';
import { extractSnippets } from './extract-snippets.mjs';

const CALLOUTS = new Set(['Note', 'Warning', 'Tip', 'Info']);
// The components and attributes a page may use, outside code. An attribute that is not listed could carry text the
// conversion would drop, so it fails the run like an unknown component. Presentation-only attributes are dropped.
const ATTRIBUTES = {
  Tabs: [], Tab: ['title'], Accordion: ['title', 'defaultOpen'], Steps: [], Step: ['title'],
  CardGroup: ['cols'], Card: ['title', 'href', 'icon'], Frame: [], Note: [], Warning: [], Tip: [], Info: [],
  br: [], img: ['src', 'alt'], span: ['id'],
};
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export class ConversionError extends Error {
  constructor(file, line, message) {
    super(`${file}:${line}: ${message}`);
    this.file = file;
    this.line = line;
  }
}

// ---------- links ----------

/** An absolute URL for a link, Card href or image target, resolved against the page the text is rendered on. */
export function resolveTarget(target, base, page) {
  if (SCHEME.test(target)) return target;
  const site = base.replace(/\/$/, '');
  if (target.startsWith('#')) return `${site}/${page}${target}`;
  if (target.startsWith('/')) return `${site}${target}`;
  return new URL(target, `${site}/${page}`).href;
}

/** Rewrites the targets of Markdown links and images in text that holds no inline code. */
function rewriteLinks(text, resolve) {
  let out = '';
  let k = 0;
  while (k < text.length) {
    const at = text.indexOf('](', k);
    if (at === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = at + 2; j < text.length; j++) {
      if (text[j] === '(') depth++;
      else if (text[j] === ')') {
        if (depth === 0) { end = j; break; }
        depth--;
      }
    }
    if (end === -1) break;
    const inner = text.slice(at + 2, end);
    const m = /^(\s*)(\S+?)(\s+"[^"]*")?(\s*)$/.exec(inner);
    out += text.slice(k, at + 2) + (m ? `${m[1]}${resolve(m[2])}${m[3] ?? ''}${m[4]}` : inner) + ')';
    k = end + 1;
  }
  return out + text.slice(k);
}

// ---------- tags ----------

/** Index of the `}` that closes the `{` at `from`, skipping quoted values; -1 when none. */
function braceEnd(text, from) {
  let depth = 0;
  for (let k = from; k < text.length; k++) {
    const c = text[k];
    if (c === '"' || c === "'" || c === '`') {
      const end = text.indexOf(c, k + 1);
      if (end === -1) return -1;
      k = end;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return k;
  }
  return -1;
}

/** Index of the `>` that ends a tag's attributes, skipping quoted and {…} values; -1 when the text ends first. */
function tagEnd(text, from) {
  for (let k = from; k < text.length; k++) {
    const c = text[k];
    if (c === '"' || c === "'") {
      const end = text.indexOf(c, k + 1);
      if (end === -1) return -1;
      k = end;
    } else if (c === '{') {
      const end = braceEnd(text, k);
      if (end === -1) return -1;
      k = end;
    } else if (c === '>') return k;
  }
  return -1;
}

/** JSX attributes: name="v", name='v', name={"v"}, name={`v`}, name={2}, or a bare name (true). */
function parseAttrs(text, fail) {
  const attrs = {};
  let k = 0;
  const s = text.replace(/\/\s*$/, '');
  while (k < s.length) {
    const ws = /^\s+/.exec(s.slice(k));
    if (ws) { k += ws[0].length; continue; }
    const name = /^[A-Za-z_:][\w:.-]*/.exec(s.slice(k));
    if (!name) fail(`unreadable tag attributes "${s.slice(k, k + 20)}"`);
    k += name[0].length;
    if (s[k] !== '=') { attrs[name[0]] = true; continue; }
    k++;
    const c = s[k];
    if (c === '"' || c === "'") {
      const end = s.indexOf(c, k + 1);
      attrs[name[0]] = s.slice(k + 1, end);
      k = end + 1;
    } else if (c === '{') {
      const end = braceEnd(s, k);
      const expr = s.slice(k + 1, end).trim();
      const lit = /^(["'`])([\s\S]*)\1$/.exec(expr);
      if (lit) attrs[name[0]] = lit[2];
      else if (/^-?\d+(\.\d+)?$/.test(expr)) attrs[name[0]] = Number(expr);
      else if (expr === 'true' || expr === 'false') attrs[name[0]] = expr === 'true';
      else if (expr === 'null') attrs[name[0]] = null;
      else fail(`unsupported attribute expression ${name[0]}={…}`);
      k = end + 1;
    } else fail(`unreadable value for attribute ${name[0]}`);
  }
  return attrs;
}

// ---------- prose tokens ----------

/**
 * Splits the prose of one page into events, in source order: { type: 'text', line, text, code } pieces (code = an
 * inline code span), { type: 'tag', line, name, closing, self, attrs } and { type: 'eol', line, blank }. MDX
 * comments are dropped. A tag or comment may continue over several lines.
 */
function tokenize(lines, file, skip, props) {
  const events = [];
  let comment = null;
  let tag = null;
  const fail = (line, message) => { throw new ConversionError(file, line, message); };
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (skip.has(lineNo)) {
      if (comment) fail(comment, 'comment never closes');
      if (tag) fail(tag.line, 'tag never closes');
      events.push({ type: 'skip', line: lineNo, block: skip.get(lineNo) });
      continue;
    }
    let line = lines[i];
    if (tag) {
      tag.text += '\n' + line;
      const end = tagEnd(tag.text, tag.from);
      if (end === -1) continue;
      pushTag(tag, tag.text.slice(tag.from, end));
      line = tag.text.slice(end + 1);
      tag = null;
      // The rest of the line continues below; a tag that closes the line ends it.
    }
    let pos = 0;
    while (pos < line.length) {
      if (comment) {
        const end = line.indexOf('*/}', pos);
        if (end === -1) { pos = line.length; break; }
        pos = end + 3;
        comment = null;
        continue;
      }
      const rest = line.slice(pos);
      const m = /`+|\{\/\*|\\[{}<]|\{|<(\/?)([A-Za-z][\w.]*)|<!--/.exec(rest);
      if (!m) { text(lineNo, rest, false); break; }
      if (m.index) text(lineNo, rest.slice(0, m.index), false);
      const at = pos + m.index;
      const token = m[0];
      if (token[0] === '`') {
        const closer = new RegExp(`(?<!\`)${token}(?!\`)`, 'g');
        closer.lastIndex = at + token.length;
        const c = closer.exec(line);
        if (!c) { text(lineNo, token, false); pos = at + token.length; continue; }
        text(lineNo, line.slice(at, c.index + token.length), true);
        pos = c.index + token.length;
      } else if (token === '{/*') {
        comment = lineNo;
        pos = at + 3;
      } else if (token === '<!--') {
        fail(lineNo, 'HTML comment: use {/* */}');
      } else if (token.startsWith('\\')) {
        text(lineNo, token, false);
        pos = at + 2;
      } else if (token === '{') {
        const end = braceEnd(line, at);
        const name = end === -1 ? null : line.slice(at + 1, end).trim();
        if (name && /^[A-Za-z_]\w*$/.test(name) && props && Object.hasOwn(props, name)) {
          text(lineNo, String(props[name]), false);
          pos = end + 1;
        } else if (name && /^[A-Za-z_]\w*$/.test(name) && props) {
          fail(lineNo, `snippet prop {${name}} is not passed`);
        } else fail(lineNo, 'unsupported {…} expression');
      } else {
        const t = { closing: Boolean(m[1]), name: m[2], line: lineNo, text: line.slice(at), from: token.length };
        const end = tagEnd(t.text, t.from);
        if (end === -1) { tag = t; pos = line.length; break; }
        pushTag(t, t.text.slice(t.from, end));
        pos = at + end + 1;
      }
    }
    if (!tag) events.push({ type: 'eol', line: lineNo, blank: !lines[i].trim() });
  }
  if (comment) fail(comment, 'comment never closes');
  if (tag) fail(tag.line, 'tag never closes');
  return events;

  function text(line, t, code) {
    if (t) events.push({ type: 'text', line, text: t, code });
  }
  function pushTag(t, attrText) {
    const self = /\/\s*$/.test(attrText);
    const attrs = parseAttrs(attrText, (msg) => fail(t.line, `<${t.name}>: ${msg}`));
    events.push({ type: 'tag', line: t.line, name: t.name, closing: t.closing, self, attrs });
  }
}

// ---------- imports ----------

const IMPORT = /^\s*import\s+([A-Za-z_]\w*)\s+from\s+(['"])([^'"]+)\2\s*;?\s*$/;

/**
 * The `import X from '…'` lines of a page or snippet outside code: { name, spec, line }. The generator digests a
 * page with these before converting it, so it reads the same snippets the conversion would.
 */
export function importsOf(text) {
  const inCode = new Set();
  for (const b of extractSnippets(String(text)).blocks) for (let l = b.startLine; l <= b.endLine; l++) inCode.add(l);
  const out = [];
  String(text).split('\n').forEach((l, i) => {
    const m = inCode.has(i + 1) ? null : IMPORT.exec(l.replace(/\r$/, ''));
    if (m) out.push({ name: m[1], spec: m[3], line: i + 1 });
  });
  return out;
}

/** The repository path of an imported snippet: `/x` from the root, `./x` or `../x` from the importer's folder. */
export function snippetPath(spec, importer) {
  if (spec.startsWith('/')) return spec.slice(1);
  const parts = [];
  for (const part of `${importer.split('/').slice(0, -1).join('/')}/${spec}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

// ---------- layout ----------

/**
 * Converts one page or snippet body. `ctx` = { file, page, base, readSnippet(spec, importer) → { file, text } | null,
 * props, depth }. Returns output lines { prefix, text } (blank, code and card lines are marked) for render().
 */
function convertBody(text, ctx) {
  const lines = String(text).split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const file = ctx.file;
  const fail = (line, message) => { throw new ConversionError(file, line, message); };
  const { blocks, folded, errors } = extractSnippets(lines.join('\n'), file);
  if (errors.length) fail(errors[0].line, errors[0].message);
  if (folded.length) fail(folded[0].line, 'folded code fence');
  const skip = new Map();
  for (const b of blocks) for (let l = b.startLine; l <= b.endLine; l++) skip.set(l, l === b.startLine ? b : null);

  // Imports are read first so a use above its import (MDX allows it) still resolves.
  const imports = new Map();
  const importLines = new Set();
  lines.forEach((l, i) => {
    if (skip.has(i + 1)) return;
    if (/^\s*export\s/.test(l)) fail(i + 1, '`export` is not supported');
    const m = IMPORT.exec(l);
    if (m) {
      imports.set(m[1], { spec: m[3], line: i + 1 });
      importLines.add(i + 1);
    } else if (/^\s*import\s/.test(l)) fail(i + 1, 'unsupported import');
  });
  const prose = lines.map((l, i) => (importLines.has(i + 1) ? '' : l));
  const events = tokenize(prose, file, skip, ctx.props);

  const out = []; // { prefix, text } | { prefix, code: true, text }
  const stack = []; // containers: { kind, name, prefix, indent, line }
  let buf = null; // the output line being built: { line, parts: [] }
  const prefix = () => stack.map((c) => c.prefix).join('');
  const frameOf = () => stack[stack.length - 1] ?? root;
  const root = { kind: 'root', indent: null };
  let card = null;
  const resolve = (t) => resolveTarget(t, ctx.base, ctx.page);

  const blank = () => {
    flush();
    const last = out[out.length - 1];
    if (!last || last.blank) return;
    out.push({ prefix: prefix(), text: '', blank: true });
  };
  // A list of cards ends before the next block, so the block is not read as part of the last card.
  const afterCards = () => {
    const last = out[out.length - 1];
    if (last?.card) out.push({ prefix: prefix(), text: '', blank: true });
  };
  const emit = (t) => { afterCards(); out.push({ prefix: prefix(), text: t }); };
  function flush() {
    if (!buf) return;
    const t = buf.parts.join('');
    const b = buf;
    buf = null;
    if (!t.trim()) return;
    let s = t;
    // The container's own indentation is presentation (JSX children are indented); deeper indentation is a nested
    // list or continuation and stays.
    const frame = frameOf();
    const lead = s.length - s.trimStart().length;
    if (frame.indent === null) frame.indent = lead;
    s = s.slice(Math.min(lead, frame.indent));
    if (/^\s*#\s/.test(s) || /^\s*#$/.test(s)) fail(b.line, 'an H1 heading in the body: the page title is the only H1');
    if (/^\s*Source:\s/.test(s)) fail(b.line, 'a body line starting with "Source:" would read as a page boundary');
    if (/^\s*-{3,}\s*$/.test(s)) {
      const last = out[out.length - 1];
      if (last && !last.blank && !last.code) fail(b.line, '`---` right after text is a setext heading: put a blank line before it');
      s = s.replace(/-{3,}/, '***');
    }
    if (/<br\s*\/?>/.test(s) && !/^\s*\|/.test(s)) fail(b.line, '<br/> outside a table cell');
    afterCards();
    out.push({ prefix: prefix(), text: s });
  }
  const addText = (line, t) => {
    if (card) { card.parts.push(t); return; }
    if (!buf) buf = { line, parts: [] };
    buf.parts.push(t);
  };

  let i = 0;
  while (i < events.length) {
    const e = events[i++];
    if (e.type === 'skip') {
      if (!e.block) continue;
      if (card) fail(e.line, 'a code block inside <Card>');
      flush();
      const b = e.block;
      const opening = lines[b.startLine - 1];
      const lead = opening.length - opening.trimStart().length;
      const frame = frameOf();
      const extra = ' '.repeat(Math.max(0, lead - (frame.indent ?? lead)));
      // In a snippet, `{prop}` is filled in inside code too. Any other brace there is code and stays.
      const code = b.code.replace(/\{\s*([A-Za-z_]\w*)\s*\}/g, (all, name) => (ctx.props && Object.hasOwn(ctx.props, name) ? String(ctx.props[name]) : all));
      let ticks = 3;
      for (const m of code.matchAll(/^\s*(`{3,})\s*$/gm)) ticks = Math.max(ticks, m[1].length + 1);
      const fence = '`'.repeat(ticks);
      afterCards();
      out.push({ prefix: prefix() + extra, text: `${fence}${b.language}${b.metadata ? ` ${b.metadata}` : ''}`, code: true });
      for (const c of code.split('\n')) out.push({ prefix: prefix() + extra, text: c, code: true });
      out.push({ prefix: prefix() + extra, text: fence, code: true });
      continue;
    }
    if (e.type === 'eol') {
      if (card) { card.parts.push(' '); continue; }
      if (e.blank) blank();
      else flush();
      continue;
    }
    if (e.type === 'text') {
      let t = e.text;
      if (!e.code) {
        if (/(^|[^\\])\}/.test(t)) fail(e.line, 'a } outside an expression');
        t = rewriteLinks(t, resolve);
      }
      addText(e.line, t);
      continue;
    }
    // tags
    const { name, closing, self, attrs, line } = e;
    if (Object.hasOwn(ATTRIBUTES, name)) {
      const extra = Object.keys(attrs).find((k) => !ATTRIBUTES[name].includes(k));
      if (extra) fail(line, `<${name}> attribute "${extra}" is not supported`);
    }
    if (['br', 'span', 'img'].includes(name)) {
      if (name === 'br') { addText(line, '<br/>'); continue; }
      if (name === 'span') {
        if (closing) continue;
        const next = events[i];
        if (!self && !(next && next.type === 'tag' && next.name === 'span' && next.closing)) fail(line, '<span> with content');
        if (!self) i++;
        continue;
      }
      if (name === 'img') {
        if (closing) continue;
        if (typeof attrs.src !== 'string') fail(line, '<img> without src');
        const alt = typeof attrs.alt === 'string' ? attrs.alt : '';
        // The text on the same line, such as a table row, stays on one line with the image.
        addText(line, `![${alt}](${resolve(attrs.src)})`);
        continue;
      }
    }
    if (imports.has(name)) {
      if (closing) continue;
      if (!self) fail(line, `<${name}> with children: a snippet is used as <${name} />`);
      if (card) fail(line, `<${name}> inside <Card>`);
      if ((ctx.depth ?? 0) > 8) fail(line, 'snippets import each other too deeply');
      const { spec } = imports.get(name);
      const snip = ctx.readSnippet(spec, file);
      if (!snip) fail(line, `snippet ${spec} not found`);
      blank();
      const inner = convertBody(stripFrontmatter(snip.text), { ...ctx, file: snip.file, props: attrs, depth: (ctx.depth ?? 0) + 1 });
      for (const o of inner) out.push({ ...o, prefix: prefix() + o.prefix });
      blank();
      continue;
    }
    if (!Object.hasOwn(ATTRIBUTES, name)) fail(line, `unsupported component <${name}>`);
    if (card && name !== 'Card') fail(line, `<${name}> inside <Card>`);
    if (closing) {
      if (name === 'Card') {
        if (!card) fail(line, '</Card> without <Card>');
        endCard(card);
        card = null;
        continue;
      }
      const top = stack[stack.length - 1];
      if (!top || top.name !== name) fail(line, `</${name}> does not close the open ${top ? `<${top.name}>` : 'page'}`);
      flush();
      // Drop blank lines at the end of the container.
      while (out.length && out[out.length - 1].blank && out[out.length - 1].prefix === prefix()) out.pop();
      stack.pop();
      if (top.kind !== 'group') blank();
      continue;
    }
    if (name === 'Card') {
      if (card) fail(line, '<Card> inside <Card>');
      card = { attrs, parts: [], line };
      if (self) { endCard(card); card = null; }
      continue;
    }
    if (self) fail(line, `<${name} /> without content`);
    const title = typeof attrs.title === 'string' ? attrs.title.trim() : null;
    if (name === 'Tabs' || name === 'CardGroup' || name === 'Frame') {
      flush();
      stack.push({ kind: 'group', name, prefix: '', indent: frameOf().indent, line });
      continue;
    }
    if (name === 'Steps') {
      blank();
      stack.push({ kind: 'group', name, prefix: '', indent: frameOf().indent, line, count: 0 });
      continue;
    }
    if (name === 'Tab' || name === 'Accordion') {
      if (name === 'Tab' && frameOf().name !== 'Tabs') fail(line, '<Tab> outside <Tabs>');
      if (title === null) fail(line, `<${name}> without a title`);
      blank();
      emit(`**${title}**`);
      blank();
      stack.push({ kind: 'section', name, prefix: '', indent: null, line });
      continue;
    }
    if (name === 'Step') {
      const steps = frameOf();
      if (steps.name !== 'Steps') fail(line, '<Step> outside <Steps>');
      steps.count += 1;
      const marker = `${steps.count}. `;
      blank();
      emit(`${marker}${title === null ? '' : `**${title}**`}`.trimEnd());
      stack.push({ kind: 'item', name, prefix: ' '.repeat(marker.length), indent: null, line });
      out.push({ prefix: prefix(), text: '', blank: true });
      continue;
    }
    if (CALLOUTS.has(name)) {
      blank();
      stack.push({ kind: 'callout', name, prefix: '> ', indent: null, line });
      emit(`**${name}**`);
      out.push({ prefix: prefix(), text: '', blank: true });
      continue;
    }
    fail(line, `unsupported component <${name}>`);
  }
  flush();
  if (card) fail(card.line, '<Card> never closes');
  if (stack.length) fail(stack[stack.length - 1].line, `<${stack[stack.length - 1].name}> never closes`);
  return out;

  function endCard(c) {
    const title = typeof c.attrs.title === 'string' ? c.attrs.title.trim() : '';
    if (!title) fail(c.line, '<Card> without a title');
    const body = c.parts.join('').replace(/\s+/g, ' ').trim();
    const label = title.replace(/([\[\]])/g, '\\$1');
    const head = typeof c.attrs.href === 'string' ? `[${label}](${resolve(c.attrs.href)})` : `**${title}**`;
    flush();
    const last = out[out.length - 1];
    if (last && !last.blank && !last.card) blank();
    out.push({ prefix: prefix(), text: `- ${head}${body ? `: ${body}` : ''}`, card: true });
  }
}

/** The body after a YAML frontmatter block, which becomes blank lines so line numbers stay true. */
function stripFrontmatter(text) {
  const m = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? '\n'.repeat(m[0].split('\n').length - 1) + text.slice(m[0].length) : text;
}

/** Joins output lines: blank lines collapse, blockquote blanks are `>`, trailing spaces go. */
function render(out) {
  const lines = [];
  for (const o of out) {
    if (o.blank) {
      const t = o.prefix.trimEnd();
      if (lines.length && lines[lines.length - 1].blank) continue;
      lines.push({ text: t, blank: true });
    } else if (o.code) {
      lines.push({ text: o.text === '' ? o.prefix.trimEnd() : o.prefix + o.text });
    } else {
      lines.push({ text: (o.prefix + o.text).trimEnd() });
    }
  }
  while (lines.length && lines[0].blank) lines.shift();
  while (lines.length && lines[lines.length - 1].blank) lines.pop();
  return lines.map((l) => l.text).join('\n');
}

/**
 * One page as a section of llms-full.txt: `# Title`, `Source: <url>`, a blank line, `> description`, then the body.
 * `readSnippet(spec, importerFile)` returns { file, text } for an imported snippet, or null.
 */
export function convertPage(text, { page, file = `${page}.mdx`, base, title, description, readSnippet = () => null }) {
  const out = convertBody(stripFrontmatter(String(text)), { file, page, base, readSnippet, props: null, depth: 0 });
  const head = [`# ${title}`, `Source: ${base.replace(/\/$/, '')}/${page}`, ''];
  if (description) head.push(`> ${description}`, '');
  return [...head, render(out)].join('\n');
}

// ---------- comparison with Mintlify's .md ----------

// Mintlify serves <Note> and <Info> both as [!NOTE].
const CALLOUT_LABELS = { NOTE: 'note', INFO: 'note', WARNING: 'warning', TIP: 'tip' };

/**
 * Removes what Mintlify adds around a page's .md: the agent frontmatter, the "Documentation Index" and "Agent
 * Instructions" blockquotes before the H1, and the hosting footer.
 */
export function stripPreamble(md) {
  let t = md.replace(/^---\n[\s\S]*?\n---\n/, '');
  const h1 = t.search(/^# /m);
  if (h1 > 0 && /^\s*(>[^\n]*\n|\s*\n)*$/.test(t.slice(0, h1))) t = t.slice(h1);
  return t.replace(/\n+This documentation is built and hosted on \[Mintlify\]\([^)]*\)[^\n]*\n*$/, '\n');
}

/** One page's section of an llms-full.txt, without its `Source:` line; null when the file has none. */
export function sectionOf(fullText, url) {
  const parts = fullText.split(/\n\n---\n\n/);
  for (const p of parts) {
    const lines = p.split('\n');
    if (lines[0].startsWith('# ') && lines[1] === `Source: ${url}`) return [lines[0], ...lines.slice(2)].join('\n');
  }
  return null;
}

/**
 * The content of a Markdown text as a list of units, presentation removed: code blocks ({ code, language }) and
 * prose words. Links become "label <absolute target>", so relative and absolute forms of the same target are equal.
 */
function units(md, { base, page, side }) {
  const site = base.replace(/\/$/, '');
  const origin = new URL(`${site}/`);
  const canonical = (target) => {
    let t = target.replace(/\\(.)/g, '$1');
    if (side === 'served' && /^https:\/\/mintcdn\.com\/[^/]+\/[^/]+\//.test(t)) {
      // Mintlify serves images from its CDN: /<project>/<hash>/<repository path>?<resize options>.
      t = `/${t.replace(/^https:\/\/mintcdn\.com\/[^/]+\/[^/]+\//, '').split('?')[0]}`;
    }
    let u;
    try { u = new URL(resolveTarget(t, site, page)); } catch { return t; }
    // Mintlify links the .md version of a docs page.
    if (u.origin === origin.origin && u.pathname.startsWith(origin.pathname)) u.pathname = u.pathname.replace(/\.md$/, '');
    return u.href;
  };
  // Blockquote levels are presentation here (callouts, tabs, accordions and cards are all blockquotes on the served
  // side): strip them from prose, then read the fences with the shared extractor.
  const original = md.split('\n');
  const lines = original.map((l) => l.replace(/^(\s*>\s?)+/, ''));
  const { blocks } = extractSnippets(lines.join('\n'), page);
  const out = [];
  const line = (s) => {
    s = s.replace(/<br\s*\/?>/g, ' ');
    s = s.replace(/^\s*\[(tab|accordion|card)\]\s*/i, ' ');
    s = s.replace(/^\s*\[!([A-Z]+)\]\s*$/, (_, k) => ` [callout:${CALLOUT_LABELS[k] ?? k.toLowerCase()}] `);
    s = s.replace(/^\s*\*\*(Note|Warning|Tip|Info)\*\*(:\s*)?/, (_, k) => ` [callout:${CALLOUT_LABELS[k.toUpperCase()]}] `);
    if (/^\s*(\*\*\*|---|___)\s*$/.test(s)) return ' [break] ';
    // Bullet markers are presentation; numbers stay. A step is served as "**1. Title**", ours is "1. **Title**".
    return s.replace(/^\s*[-*+]\s+/, ' ');
  };
  // Inline code is content: each span is kept whole, as written, and never normalised.
  const spans = [];
  const protect = (text) => text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (m) => `\u0000${spans.push(m.replace(/\n/g, ' ')) - 1}\u0001`);
  const restore = (w) => w.replace(/\u0000(\d+)\u0001/g, (_, n) => spans[Number(n)]);
  const words = (text) => {
    // Links and images, which may wrap over lines: label, then the canonical target.
    let t = protect(text);
    t = t.replace(/(!?)\[((?:[^\][]|\\[\][]|\[[^\]]*\])*)\]\(\s*(\S+?)(?:\s+"[^"]*")?\s*\)/g,
      (_, img, label, target) => ` ${img ? '[image] ' : ''}${label} <${canonical(target)}> `);
    t = t.replace(/\*\*|__/g, '').replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,:;!?]|$)/gm, '$1$2');
    // Backslash escapes of ASCII punctuation (CommonMark): Mintlify adds some (\~, \&).
    t = t.replace(/\\([!-/:-@[-`{-~])/g, '$1');
    // A lone colon: a card is served as its link, then its text; ours is one "- [title](href): text" item.
    return t.split(/\s+/).filter((w) => w && w !== ':').map(restore);
  };
  // A table row is one unit: its cells, in order, so text cannot move between cells unnoticed.
  const row = (text) => {
    const t = protect(text.trim()).replace(/^\|/, '').replace(/(^|[^\\])\|\s*$/, '$1');
    return { cells: t.split(/(?<!\\)\|/).map((c) => words(c.replace(/\u0000(\d+)\u0001/g, (_, n) => spans[Number(n)])).join(' ')) };
  };
  const prose = (chunk) => {
    const units = [];
    let para = [];
    const flush = () => { if (para.length) units.push(...words(para.join('\n'))); para = []; };
    for (const raw of chunk) {
      const l = line(raw);
      if (/^\s*\|/.test(l)) {
        flush();
        // A separator row is presentation (`| --- |` against `| - |`).
        if (!/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l)) units.push(row(l));
      } else para.push(l);
    }
    flush();
    return units;
  };
  // Code is compared byte for byte: indentation, blank lines and trailing space included (whitespace in a template
  // string or heredoc is a runtime value); only line endings and one final newline are normalised. A code line loses only its container's prefix, the text before
  // the opening fence's backticks (`> `, `   > `, an indent), never a `>` of its own.
  const unprefix = (line, prefix) => {
    let i = 0;
    for (const c of prefix) {
      if (line[i] === c) i++;
      else if (c !== ' ' && c !== '\t') return line;
    }
    return line.slice(i);
  };
  const code = (b) => {
    const opening = original[b.startLine - 1];
    const prefix = opening.slice(0, opening.indexOf('`'));
    // Byte for byte, except line endings and one final newline.
    return original.slice(b.startLine, b.endLine - 1).map((l) => unprefix(l.replace(/\r$/, ''), prefix)).join('\n').replace(/\n$/, '');
  };
  let li = 0;
  for (const b of blocks) {
    out.push(...prose(lines.slice(li, b.startLine - 1)));
    out.push({ language: b.language, code: code(b) });
    li = b.endLine;
  }
  out.push(...prose(lines.slice(li)));
  return out;
}

const show = (u) => {
  if (u === undefined) return '(end)';
  if (typeof u === 'string') return u;
  if (u.cells) return `| ${u.cells.join(' | ')} |`;
  return `\`\`\`${u.language} ${u.code.slice(0, 60)}…`;
};
const same = (x, y) => {
  if (typeof x === 'string' || typeof y === 'string') return x === y;
  if (x.cells || y.cells) return Boolean(x.cells && y.cells) && x.cells.length === y.cells.length && x.cells.every((c, i) => c === y.cells[i]);
  return x.language === y.language && x.code === y.code;
};

/**
 * Compares our section of a page with the Markdown Mintlify serves for it, normalising presentation only. Returns
 * { equal, at, ours, served, context } where `at` is the index of the first differing unit.
 */
export function compareMarkdown(ours, served, { base, page }) {
  const a = units(ours, { base, page, side: 'ours' });
  const b = units(stripPreamble(served), { base, page, side: 'served' });
  const n = Math.max(a.length, b.length);
  for (let k = 0; k < n; k++) {
    if (a[k] === undefined || b[k] === undefined || !same(a[k], b[k])) {
      const ctx = a.slice(Math.max(0, k - 8), k).map(show).join(' ');
      return { equal: false, at: k, ours: show(a[k]), served: show(b[k]), context: ctx };
    }
  }
  return { equal: true, at: -1, units: a.length };
}

// ---------- CLI ----------

async function main(argv) {
  const { readFileSync } = await import('node:fs');
  const options = { '--base': null, '--file': 'sdk/javascript/v5/llms-full.txt' };
  const pages = [];
  let compare = false;
  for (let k = 0; k < argv.length; k++) {
    if (argv[k] === '--compare') compare = true;
    else if (Object.hasOwn(options, argv[k])) options[argv[k]] = argv[++k];
    else pages.push(argv[k].replace(/^\//, '').replace(/\.mdx?$/, ''));
  }
  if (!compare || !options['--base'] || !pages.length) {
    console.error('usage: node scripts/llms/full-text.mjs --compare --base <site> [--file <llms-full.txt>] <page>...');
    return 64;
  }
  const site = options['--base'].replace(/\/$/, '');
  const config = JSON.parse(readFileSync(new URL('./llms.config.json', import.meta.url), 'utf8'));
  const base = config.baseUrl.replace(/\/$/, '');
  const full = readFileSync(options['--file'], 'utf8');
  let failed = 0;
  for (const page of pages) {
    const ours = sectionOf(full, `${base}/${page}`);
    if (!ours) { console.log(`${page}: no section in ${options['--file']}`); failed++; continue; }
    const res = await fetch(`${site}/${page}.md`);
    if (res.status !== 200) { console.log(`${page}: HTTP ${res.status}`); failed++; continue; }
    const r = compareMarkdown(ours, await res.text(), { base, page });
    if (r.equal) console.log(`${page}: equal (${r.units} units)`);
    else {
      failed++;
      console.log(`${page}: differs at unit ${r.at}\n  ours:   ${r.ours}\n  served: ${r.served}\n  after:  ${r.context}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
