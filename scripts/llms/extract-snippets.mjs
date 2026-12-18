// node scripts/llms/extract-snippets.mjs [--json] <page.mdx>...
//
// The one code-fence parser for scripts/: the snippet check and the llms-full.txt generator both import it, so
// they see the same code. Line rules only, no MDX parser and no dependencies. See README.md for the contract.
import { pathToFileURL } from 'node:url';

/** Languages the snippet check compiles. Every other fence is still extracted, for the generator. */
export const CHECK_LANGUAGES = new Set(['js', 'javascript', 'jsx', 'ts', 'typescript', 'tsx']);

const OPENING = /^(\s*)(`{3,})(.*)$/;
const LANGUAGE = /^[A-Za-z0-9_+#.-]*/;
const QUOTED_OR_BRACED = /"[^"]*"|'[^']*'|\{[^{}]*\}/g;
// Code on the opening line, outside quoted titles and {…} option values: `;`, ` = ` or `=>`. A bare `(` is not
// enough: titles such as `App.tsx (v4)` or `getTemplate()` are options.
const CODE_SIGNAL = /;|\s=\s|=>/;
const MARKER = /^\/\/\s*fixture\s*:/i;
const VALID_MARKER = /^\/\/ fixture: ([A-Za-z_][A-Za-z0-9_]*)$/;
const TAG = /<(\/?)(Tabs|Tab)(?=[\s/>]|$)([^>]*)(>?)/g;
const TITLE = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`]*)`\s*\})/;

const leadingSpace = (line) => line.length - line.trimStart().length;

/** Opening-line metadata with code on it, or a backtick in it, means the fence is folded into inline code. */
function classifyHeader(rest) {
  if (rest.includes('`')) return 'folded';
  const outside = rest.replace(QUOTED_OR_BRACED, '');
  if (CODE_SIGNAL.test(outside)) return 'folded';
  if (/["{}]/.test(outside)) return 'ambiguous';
  return 'normal';
}

/** Drop comments ({/* *\/}, <!-- -->) and inline code spans, so only real tags are left to scan. */
function visibleText(line, state) {
  let out = '';
  let rest = line;
  while (rest.length) {
    if (state.comment) {
      const end = rest.indexOf(state.comment.close);
      if (end === -1) return out;
      rest = rest.slice(end + state.comment.close.length);
      state.comment = null;
      continue;
    }
    const jsx = rest.indexOf('{/*');
    const html = rest.indexOf('<!--');
    const starts = [jsx, html].filter((i) => i !== -1);
    if (!starts.length) {
      out += rest;
      break;
    }
    const at = Math.min(...starts);
    out += rest.slice(0, at);
    state.comment = at === jsx ? { close: '*/}', line: state.line } : { close: '-->', line: state.line };
    rest = rest.slice(at + (at === jsx ? 3 : 4));
  }
  return out.replace(/(`+)[^`]*?\1/g, '');
}

/** Track <Tabs>/<Tab> on visible text. A tag left open at the end of the text is returned, to continue on the next line. */
function scanTags(text, lineNo, groups, error) {
  for (const m of text.matchAll(TAG)) {
    const [, closing, name, attrs, end] = m;
    if (!end) return { text: text.slice(m.index), line: lineNo };
    if (!closing && attrs.trimEnd().endsWith('/')) continue;
    const top = groups[groups.length - 1];
    if (name === 'Tabs' && !closing) {
      groups.push({ groupStartLine: lineNo, title: null, open: false });
    } else if (name === 'Tabs') {
      if (!top) error(lineNo, '</Tabs> without <Tabs>');
      else {
        if (top.open) error(lineNo, '</Tabs> closes a group whose <Tab> is still open');
        groups.pop();
      }
    } else if (!closing) {
      if (!top) error(lineNo, '<Tab> outside <Tabs>');
      else {
        if (top.open) error(lineNo, '<Tab> opens before the previous <Tab> closes');
        const t = attrs.match(TITLE);
        top.title = t ? t.slice(1).find((v) => v !== undefined).trim() : null;
        top.open = true;
      }
    } else if (!top || !top.open) {
      error(lineNo, '</Tab> without <Tab>');
    } else {
      top.title = null;
      top.open = false;
    }
  }
  return null;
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
  const state = { comment: null, tag: null, line: 0 };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    state.line = lineNo;
    // A tag may span lines, but not a blank line or a fence: report it and read the line normally.
    if (state.tag && (!lines[i].trim() || OPENING.test(lines[i]))) {
      error(state.tag.line, 'tag never closes');
      state.tag = null;
    }
    const open = state.comment || state.tag ? null : lines[i].match(OPENING);
    if (!open) {
      const visible = visibleText(lines[i], state);
      state.tag = state.tag
        ? scanTags(`${state.tag.text}\n${visible}`, state.tag.line, groups, error)
        : scanTags(visible, lineNo, groups, error);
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

    // Opening options with no code, but the text ends on a line closed by backticks: folded, not a block.
    if (rest && header === 'normal') {
      const early = body.findIndex((l) => /\S\s*`{3,}\s*$/.test(l));
      if (early !== -1) {
        folded.push({ pagePath, line: lineNo, endLine: i + early + 2, language });
        i += early + 1;
        continue;
      }
    }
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
