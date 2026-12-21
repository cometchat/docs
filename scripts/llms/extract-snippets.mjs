// node scripts/llms/extract-snippets.mjs [--json] <page.mdx>...
//
// The one code-fence parser for scripts/: the snippet check and the llms-full.txt generator both import it, so
// they see the same code. Line rules only, no MDX parser and no dependencies. See README.md for the contract.
import { pathToFileURL } from 'node:url';

/** Languages the snippet check compiles. Every other fence is still extracted, for the generator. */
export const CHECK_LANGUAGES = new Set(['js', 'javascript', 'jsx', 'ts', 'typescript', 'tsx']);

const OPENING = /^(\s*)(`{3,})(.*)$/;
const LANGUAGE = /^[A-Za-z0-9_+#.-]*/;
// Code on the opening line, outside quoted titles and {…} option values: `;`, ` = ` or `=>`. A bare `(` is not
// enough: titles such as `App.tsx (v4)` or `getTemplate()` are options.
const CODE_SIGNAL = /;|\s=\s|=>/;
const MARKER = /^\/\/\s*fixture\s*:/i;
const VALID_MARKER = /^\/\/ fixture: ([A-Za-z_][A-Za-z0-9_]*)$/;
// The next thing that matters on a prose line: an inline code span, a comment, or a <Tabs>/<Tab> tag.
const TOKEN = /`+|\{\/\*|<!--|<(\/?)(Tabs|Tab)(?=[\s/>]|$)/;
const TITLE = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`]*)`\s*\})/;

const leadingSpace = (line) => line.length - line.trimStart().length;

/**
 * Opening-line options outside quoted and {…} values. A quote opens a value at the start of the options or after a
 * space or `=`; an apostrophe inside a word (`Don't`) is text. `unclosed` when a value opened and never closed.
 */
function optionsOutsideValues(rest) {
  let outside = '';
  for (let k = 0; k < rest.length; k++) {
    const c = rest[k];
    if (c === '"' || (c === "'" && (k === 0 || /[\s=]/.test(rest[k - 1])))) {
      const end = rest.indexOf(c, k + 1);
      if (end === -1) return { outside: outside + rest.slice(k + 1), unclosed: true };
      outside += ' ';
      k = end;
    } else if (c === '{') {
      const end = valueEnd(rest, k);
      if (end === -1) return { outside: outside + rest.slice(k + 1), unclosed: true };
      outside += ' ';
      k = end;
    } else if (c === '}') {
      return { outside: outside + rest.slice(k + 1), unclosed: true };
    } else {
      outside += c;
    }
  }
  return { outside, unclosed: false };
}

/** Index of the `}` that closes the `{` at `from`, skipping strings and template literals; -1 when none. */
function valueEnd(text, from) {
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

/** Opening-line metadata with code on it, or a backtick in it, means the fence is folded into inline code. */
function classifyHeader(rest) {
  if (rest.includes('`')) return 'folded';
  const { outside, unclosed } = optionsOutsideValues(rest);
  if (CODE_SIGNAL.test(outside)) return 'folded';
  return unclosed ? 'ambiguous' : 'normal';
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
      const end = valueEnd(text, k);
      if (end === -1) return -1;
      k = end;
    } else if (c === '>') return k;
  }
  return -1;
}

/** Apply one complete <Tabs>, </Tabs>, <Tab …> or </Tab> to the open groups. */
function applyTag({ closing, name, line }, attrs, groups, error) {
  if (!closing && attrs.trimEnd().endsWith('/')) return;
  const top = groups[groups.length - 1];
  if (name === 'Tabs' && !closing) {
    groups.push({ groupStartLine: line, title: null, open: false });
  } else if (name === 'Tabs') {
    if (!top) error(line, '</Tabs> without <Tabs>');
    else {
      if (top.open) error(line, '</Tabs> closes a group whose <Tab> is still open');
      groups.pop();
    }
  } else if (!closing) {
    if (!top) error(line, '<Tab> outside <Tabs>');
    else {
      if (top.open) error(line, '<Tab> opens before the previous <Tab> closes');
      const t = attrs.match(TITLE);
      top.title = t ? t.slice(1).find((v) => v !== undefined).trim() : null;
      top.open = true;
    }
  } else if (!top || !top.open) {
    error(line, '</Tab> without <Tab>');
  } else {
    top.title = null;
    top.open = false;
  }
}

/**
 * Read one prose line in source order: inline code spans and comments ({/* *\/}, <!-- -->) are skipped, and
 * <Tabs>/<Tab> tags outside them are applied. A tag still open at the end of the line continues on the next.
 */
function scanLine(line, lineNo, state, groups, error) {
  let pos = 0;
  if (state.tag) {
    const text = `${state.tag.text}\n${line}`;
    const end = tagEnd(text, state.tag.attrsStart);
    if (end === -1) {
      state.tag.text = text;
      return;
    }
    applyTag(state.tag, text.slice(state.tag.attrsStart, end), groups, error);
    pos = end + 1 - (state.tag.text.length + 1);
    state.tag = null;
  }
  while (pos < line.length) {
    if (state.comment) {
      const end = line.indexOf(state.comment.close, pos);
      if (end === -1) return;
      pos = end + state.comment.close.length;
      state.comment = null;
      continue;
    }
    const m = line.slice(pos).match(TOKEN);
    if (!m) return;
    const at = pos + m.index;
    const [token, closing, name] = m;
    if (token[0] === '`') {
      // A span closes at the next run of exactly the same length; an unmatched run is literal text.
      const closer = new RegExp(`(?<!\`)${token}(?!\`)`, 'g');
      closer.lastIndex = at + token.length;
      const c = closer.exec(line);
      pos = c ? c.index + token.length : at + token.length;
    } else if (token === '{/*' || token === '<!--') {
      state.comment = { close: token === '{/*' ? '*/}' : '-->', line: lineNo };
      pos = at + token.length;
    } else {
      const tag = { closing: Boolean(closing), name, line: lineNo, text: line.slice(at), attrsStart: token.length };
      const end = tagEnd(tag.text, tag.attrsStart);
      if (end === -1) {
        state.tag = tag;
        return;
      }
      applyTag(tag, tag.text.slice(tag.attrsStart, end), groups, error);
      pos = at + end + 1;
    }
  }
}

function fixtureOf(lines, error, firstLineNo) {
  let first = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (first === -1 && trimmed) first = i;
    if (i !== first && MARKER.test(trimmed)) {
      error(firstLineNo + i, 'a fixture marker must be the first nonblank line of the block');
    }
  }
  if (first === -1) return null;
  const trimmed = lines[first].trim();
  if (!MARKER.test(trimmed)) return null;
  const m = trimmed.match(VALID_MARKER);
  if (!m) {
    error(firstLineNo + first, `invalid fixture marker "${trimmed}": use // fixture: <identifier>`);
    return null;
  }
  return m[1];
}

/**
 * Every fenced code block of one page.
 * Returns { blocks, folded, errors }; lines are 1-based page lines. No I/O.
 */
export function extractSnippets(text, pagePath = '') {
  const lines = String(text).split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const blocks = [];
  const folded = [];
  const errors = [];
  const error = (line, message) => errors.push({ pagePath, line, message });
  const groups = [];
  const state = { comment: null, tag: null };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    // A tag may span lines, but not a blank line or a fence: report it and read the line normally.
    if (state.tag && (!lines[i].trim() || OPENING.test(lines[i]))) {
      error(state.tag.line, 'tag never closes');
      state.tag = null;
    }
    const open = state.comment || state.tag ? null : lines[i].match(OPENING);
    if (!open) {
      scanLine(lines[i], lineNo, state, groups, error);
      continue;
    }
    const [, indentText, ticks, info] = open;
    const language = info.trimStart().match(LANGUAGE)[0].toLowerCase();
    const rest = info.trimStart().slice(language.length).trim();
    const header = classifyHeader(rest);

    if (header === 'folded') {
      // Inline code runs from the opening line to the first line that ends with a backtick run.
      let j = i;
      const endsWithTicks = (line, from) => /`{3,}\s*$/.test(from === i ? line.slice(indentText.length + ticks.length) : line);
      while (j < lines.length && !endsWithTicks(lines[j], j)) j++;
      if (j === lines.length) {
        error(lineNo, `folded \`\`\`${language} fence never closes`);
        j = lines.length - 1;
      }
      folded.push({ pagePath, line: lineNo, endLine: j + 1, language });
      i = j;
      continue;
    }

    const close = new RegExp(`^\\s*\`{${ticks.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    const body = lines.slice(i + 1, j);

    if (j === lines.length) {
      error(lineNo, `\`\`\`${language} fence never closes`);
      break;
    }
    if (header === 'ambiguous') error(lineNo, `ambiguous fence options "${rest}": a quote or brace is not closed`);

    const indent = indentText.length;
    const code = body.map((l) => l.slice(Math.min(indent, leadingSpace(l))));
    const fixture = CHECK_LANGUAGES.has(language) ? fixtureOf(code, error, lineNo + 1) : null;
    blocks.push({
      pagePath,
      startLine: lineNo,
      codeStartLine: lineNo + 1,
      endLine: j + 1,
      language,
      metadata: rest,
      code: code.join('\n'),
      tabs: groups.map(({ groupStartLine, title }) => ({ groupStartLine, title })),
      fragment: fixture !== null,
      fixture,
    });
    i = j;
  }

  if (state.comment) error(state.comment.line, 'comment never closes');
  if (state.tag) error(state.tag.line, 'tag never closes');
  for (const g of groups) error(g.groupStartLine, g.open ? '<Tab> never closes' : '<Tabs> never closes');
  return { blocks, folded, errors };
}

/** The blocks the snippet check compiles: JS/TS languages, fragments included. */
export function selectCheckBlocks(blocks) {
  return blocks.filter((b) => CHECK_LANGUAGES.has(b.language));
}

async function main(argv) {
  const { readFileSync } = await import('node:fs');
  const json = argv.includes('--json');
  const pages = argv.filter((a) => a !== '--json');
  if (!pages.length) {
    console.error('usage: node scripts/llms/extract-snippets.mjs [--json] <page.mdx>...');
    return 64;
  }
  const totals = { pages: 0, blocks: 0, check: 0, fragments: 0, folded: 0, checkFolded: 0, errors: 0 };
  const records = [];
  for (const page of pages) {
    const r = extractSnippets(readFileSync(page, 'utf8'), page);
    const check = selectCheckBlocks(r.blocks);
    totals.pages += 1;
    totals.blocks += r.blocks.length;
    totals.check += check.length;
    totals.fragments += check.filter((b) => b.fragment).length;
    totals.folded += r.folded.length;
    totals.checkFolded += r.folded.filter((f) => CHECK_LANGUAGES.has(f.language)).length;
    totals.errors += r.errors.length;
    for (const e of r.errors) console.error(`${e.pagePath}:${e.line}: ${e.message}`);
    if (json) records.push(r);
  }
  console.log(JSON.stringify(json ? { totals, pages: records } : totals, null, json ? 2 : 0));
  return totals.errors ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
