// node --test scripts/llms/full-text.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertPage, compareMarkdown, resolveTarget, sectionOf, stripPreamble, ConversionError } from './full-text.mjs';
import { extractSnippets } from './extract-snippets.mjs';
import { spawnSync } from 'node:child_process';
import { fullEligiblePages, fullFileState, pageFile, parseFrontmatter, readFullPages } from './generate-llms.mjs';

const BASE = 'https://x.test/docs';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const snippets = {
  'snippets/mcp.mdx': [
    '{/* Props: platform */}',
    'Connect it: it finds the right {platform} APIs. See [setup](#setup) and [MCP](/mcp-server).',
    '',
    '```bash',
    'claude mcp add cometchat',
    '```',
  ].join('\n'),
  'snippets/outer.mdx': [
    "import Inner from '/snippets/inner.mdx';",
    '',
    'Outer text for {name}.',
    '',
    '<Inner who={"the inner one"} />',
  ].join('\n'),
  'snippets/inner.mdx': 'Inner text from {who}.',
};
const readSnippet = (spec, importer) => {
  const file = spec.startsWith('/') ? spec.slice(1) : path.posix.join(path.posix.dirname(importer), spec);
  return Object.hasOwn(snippets, file) ? { file, text: snippets[file] } : null;
};
const convert = (body, page = 'sdk/js/page', extra = {}) => convertPage(`---\ntitle: T\ndescription: D\n---\n${body}`,
  { page, base: BASE, title: 'Page title', description: 'Page description.', readSnippet, ...extra });
const bodyOf = (md) => md.split('\n').slice(5).join('\n');

// ---- conversion rules ----

test('frontmatter becomes the title, Source line and description; the body follows', () => {
  const md = convert('Some text.');
  assert.equal(md, '# Page title\nSource: https://x.test/docs/sdk/js/page\n\n> Page description.\n\nSome text.');
  assert.equal(convertPage('---\ntitle: T\n---\nBody', { page: 'p', base: BASE, title: 'T', description: '' }), '# T\nSource: https://x.test/docs/p\n\nBody');
});

test('Tabs and Accordion become a bold title line, then their content and code', () => {
  const md = bodyOf(convert([
    '<Tabs>', '<Tab title="TypeScript">', '```typescript', 'const a: number = 1;', '```', '</Tab>',
    '<Tab title="JavaScript">', '```javascript', 'const a = 1;', '```', '</Tab>', '</Tabs>', '',
    '<Accordion title="More" defaultOpen>', '  Hidden text.', '', '  ```bash', '  npm i', '  ```', '</Accordion>',
  ].join('\n')));
  assert.equal(md, [
    '**TypeScript**', '', '```typescript', 'const a: number = 1;', '```', '', '**JavaScript**', '', '```javascript',
    'const a = 1;', '```', '', '**More**', '', 'Hidden text.', '', '```bash', 'npm i', '```',
  ].join('\n'));
});

test('Note, Warning, Tip and Info become blockquotes that open with their name, code included', () => {
  for (const name of ['Note', 'Warning', 'Tip', 'Info']) {
    const md = bodyOf(convert(`<${name}>\nFirst line.\n\nSecond line.\n\`\`\`js\nrun();\n\`\`\`\n</${name}>\n\nAfter.`));
    assert.equal(md, `> **${name}**\n>\n> First line.\n>\n> Second line.\n> \`\`\`js\n> run();\n> \`\`\`\n\nAfter.`, name);
  }
  assert.equal(bodyOf(convert('<Note>One line.</Note>')), '> **Note**\n>\n> One line.');
});

test('Steps become a numbered list with indented content; tabs and code inside a step keep their place', () => {
  const md = bodyOf(convert([
    '<Steps>', '  <Step title="Install">', '    Run this:', '    ```bash', '    npm i x', '    ```', '  </Step>',
    '  <Step title="Use">', '    <Tabs>', '    <Tab title="JS">', '    ```js', '    use();', '    ```', '    </Tab>', '    </Tabs>', '  </Step>',
    '</Steps>',
  ].join('\n')));
  assert.equal(md, [
    '1. **Install**', '', '   Run this:', '   ```bash', '   npm i x', '   ```', '', '2. **Use**', '', '   **JS**', '',
    '   ```js', '   use();', '   ```',
  ].join('\n'));
});

test('cards become one list item each; icon and cols are dropped; a card without href keeps its title', () => {
  const md = bodyOf(convert([
    '<CardGroup cols={2}>', '  <Card', '    title="Send [fast]"', '    icon="paper-plane"', '    href="/sdk/js/send#text"', '  >',
    '    Send your first `message`', '  </Card>', '  <Card title="External" href="https://example.test/x" />',
    '  <Card title="No link">Just text</Card>', '</CardGroup>',
  ].join('\n')));
  assert.equal(md, [
    '- [Send \\[fast\\]](https://x.test/docs/sdk/js/send#text): Send your first `message`',
    '- [External](https://example.test/x)',
    '- **No link**: Just text',
  ].join('\n'));
});

test('Frame is dropped and img becomes a Markdown image; <br/> stays in a table cell; empty anchors and comments go', () => {
  const md = bodyOf(convert([
    '<Frame>', '  <img src="/images/a.png" alt="Diagram" />', '</Frame>', '',
    '<span id="anchor"></span>', '', '{/* a comment', 'over lines */}', 'Text {/* inline */} here.', '',
    '| A | B |', '| --- | --- |', '| one<br/>two | [x](/y) |', '', '- item', '  - nested item', '1. first', '2. second',
  ].join('\n')));
  assert.equal(md, [
    '![Diagram](https://x.test/docs/images/a.png)', '', 'Text  here.', '',
    '| A | B |', '| --- | --- |', '| one<br/>two | [x](https://x.test/docs/y) |', '', '- item', '  - nested item', '1. first', '2. second',
  ].join('\n'));
});

test('an image inside a sentence or a table row keeps its line in one piece', () => {
  const source = 'Press <img src="/i.png" alt="plus" /> to add.\n\n| A | B |\n| --- | --- |\n| <img src="/i.png" alt="i" /> | two |\n\n<img src="/i.png" alt="alone" />\nNext line.';
  assert.equal(bodyOf(convert(source)), [
    'Press ![plus](https://x.test/docs/i.png) to add.', '', '| A | B |', '| --- | --- |', '| ![i](https://x.test/docs/i.png) | two |', '',
    '![alone](https://x.test/docs/i.png)', 'Next line.',
  ].join('\n'));
});

test('a body --- is written *** so that --- outside code only separates pages', () => {
  assert.equal(bodyOf(convert('Above.\n\n---\n\nBelow.\n\n```yaml\n---\nkey: 1\n```')), 'Above.\n\n***\n\nBelow.\n\n```yaml\n---\nkey: 1\n```');
});

test('a snippet is replaced by its converted content with props filled in, recursively; its import goes', () => {
  const md = bodyOf(convert("import Mcp from '/snippets/mcp.mdx';\nimport Outer from '/snippets/outer.mdx';\n\n## Build\n\n<Mcp platform=\"JavaScript SDK\" />\n\n<Outer name=\"X\" />"));
  assert.equal(md, [
    '## Build', '',
    'Connect it: it finds the right JavaScript SDK APIs. See [setup](https://x.test/docs/sdk/js/page#setup) and [MCP](https://x.test/docs/mcp-server).',
    '', '```bash', 'claude mcp add cometchat', '```', '', 'Outer text for X.', '', 'Inner text from the inner one.',
  ].join('\n'));
  assert.doesNotMatch(md, /import|\{|<Mcp/);
});

test('a passed prop is filled in inside a snippet\'s code; other braces there, and a page\'s own code, stay', () => {
  const snippet = '```bash\n{command}\nawk \'{print}\' {other}\n```';
  const page = "---\ntitle: P\n---\nimport Build from '/snippets/build.mdx';\n\n<Build command=\"npx add --family x\" />\n\n```js\nconst a = {command};\n```";
  const md = convertPage(page, { file: 'a.mdx', page: 'a', base: BASE, readSnippet: () => ({ file: 'snippets/build.mdx', text: snippet }) });
  assert.ok(md.includes('```bash\nnpx add --family x\nawk \'{print}\' {other}\n```'), md);
  assert.ok(md.includes('const a = {command};'), md);
});

test('every link form resolves against the page the text is rendered on', () => {
  assert.equal(resolveTarget('#y', BASE, 'a/b'), 'https://x.test/docs/a/b#y');
  assert.equal(resolveTarget('/x', BASE, 'a/b'), 'https://x.test/docs/x');
  assert.equal(resolveTarget('/x#y', BASE, 'a/b'), 'https://x.test/docs/x#y');
  assert.equal(resolveTarget('c#y', BASE, 'a/b'), 'https://x.test/docs/a/c#y');
  assert.equal(resolveTarget('../c', BASE, 'a/b'), 'https://x.test/docs/c');
  assert.equal(resolveTarget('https://example.test/z?q=1#f', BASE, 'a/b'), 'https://example.test/z?q=1#f');
  assert.equal(resolveTarget('mailto:x@example.test', BASE, 'a/b'), 'mailto:x@example.test');
  const md = bodyOf(convert([
    'A [frag](#y), [root](/x), [root frag](/x#y), [rel](c#y), [ext](https://example.test/z "t") and `[code](#not-a-link)`.',
    '<Card title="Card" href="#card" />', '<img src="pic.png" />',
  ].join('\n'), 'a/b'));
  assert.equal(md, [
    'A [frag](https://x.test/docs/a/b#y), [root](https://x.test/docs/x), [root frag](https://x.test/docs/x#y), [rel](https://x.test/docs/a/c#y), [ext](https://example.test/z "t") and `[code](#not-a-link)`.',
    '', '- [Card](https://x.test/docs/a/b#card)', '', '![](https://x.test/docs/a/pic.png)',
  ].join('\n'));
  // The same fragment-only link in one snippet resolves to each page that imports it.
  const use = "import Mcp from '/snippets/mcp.mdx';\n\n<Mcp platform=\"P\" />";
  assert.match(convert(use, 'first/page'), /\[setup\]\(https:\/\/x\.test\/docs\/first\/page#setup\)/);
  assert.match(convert(use, 'second/page'), /\[setup\]\(https:\/\/x\.test\/docs\/second\/page#setup\)/);
});

test('nestings found in the pages: a fence in a callout, in a step and in an accordion; tabs in a step', () => {
  const md = bodyOf(convert([
    '<Warning>', '```js', 'a();', '```', '</Warning>', '<Accordion title="A">', '```js', 'b();', '```', '</Accordion>',
    '<Steps>', '<Step title="S">', '<Note>', '```js', 'c();', '```', '</Note>', '<Tabs>', '<Tab title="T">', '```js', 'd();', '```', '</Tab>', '</Tabs>', '</Step>', '</Steps>',
  ].join('\n')));
  assert.equal(md, [
    '> **Warning**', '>', '> ```js', '> a();', '> ```', '', '**A**', '', '```js', 'b();', '```', '', '1. **S**', '',
    '   > **Note**', '   >', '   > ```js', '   > c();', '   > ```', '', '   **T**', '', '   ```js', '   d();', '   ```',
  ].join('\n'));
});

test('code comes from the extractor: language, options and code are kept, and a longer fence wraps backtick lines', () => {
  const md = bodyOf(convert('```JavaScript title="Send" lines\nx();\n```\n\n````md\n```\ninner\n```\n````'));
  assert.equal(md, '```javascript title="Send" lines\nx();\n```\n\n````md\n```\ninner\n```\n````');
  assert.deepEqual(extractSnippets(md).blocks.map((b) => [b.language, b.metadata, b.code]), [
    ['javascript', 'title="Send" lines', 'x();'], ['md', '', '```\ninner\n```'],
  ]);
});

test('anything else outside code stops the run with its file and line', () => {
  const cases = [
    ['another component', 'Text\n<Badge>new</Badge>', 2, /unsupported component <Badge>/],
    ['an unknown HTML tag', '<div>x</div>', 1, /unsupported component <div>/],
    ['an unknown attribute', '<Tabs>\n<Tab title="x" icon="y">\nx\n</Tab>\n</Tabs>', 2, /attribute "icon" is not supported/],
    ['a {…} expression', 'Total: {count} items', 1, /unsupported \{…\} expression/],
    ['export', 'export const x = 1;', 1, /`export` is not supported/],
    ['an H1 in the body', 'Intro\n\n# Second title', 3, /H1 heading/],
    ['a missing snippet', "import Gone from '/snippets/gone.mdx';\n\n<Gone />", 3, /snippet \/snippets\/gone\.mdx not found/],
    ['a missing prop', "import Mcp from '/snippets/mcp.mdx';\n\n<Mcp />", 2, /snippet prop \{platform\} is not passed/],
    ['<br/> outside a table', 'one<br/>two', 1, /<br\/> outside a table cell/],
    ['a tag that never closes', '<Note>\ntext', 1, /<Note> never closes/],
    ['a closing tag that does not match', '<Note>\ntext\n</Warning>', 3, /does not close/],
    ['a folded fence', '```js const a = 1;```', 1, /folded/],
  ];
  for (const [name, body, line, message] of cases) {
    assert.throws(() => convert(body), (e) => {
      assert.ok(e instanceof ConversionError, name);
      const file = /snippet prop/.test(String(message)) ? 'snippets/mcp.mdx' : 'sdk/js/page.mdx';
      assert.equal(e.file, file, name);
      assert.equal(e.line, /snippet prop/.test(String(message)) ? line : line + 4, name);
      assert.match(e.message, message, name);
      return true;
    }, name);
  }
});

test('every eligible page of the real repository converts, including pages outside the record', () => {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/llms/llms.config.json'), 'utf8'));
  for (const [trail, spec] of Object.entries(config.platformFiles)) {
    const pages = fullEligiblePages(ROOT, trail, spec.version);
    assert.ok(pages.length > 0);
    for (const page of pages) {
      const file = pageFile(ROOT, page);
      const text = fs.readFileSync(file, 'utf8');
      const fm = parseFrontmatter(text);
      const read = (spec, importer) => {
        const rel = spec.startsWith('/') ? spec.slice(1) : path.posix.join(path.posix.dirname(importer), spec);
        return fs.existsSync(path.join(ROOT, rel)) ? { file: rel, text: fs.readFileSync(path.join(ROOT, rel), 'utf8') } : null;
      };
      const md = convertPage(text, { page, file: path.relative(ROOT, file), base: config.baseUrl, title: fm.title, description: fm.description, readSnippet: read });
      assert.ok(md.startsWith(`# ${fm.title}\nSource: ${config.baseUrl}/${page}\n`), page);
    }
  }
});

// ---- the committed file ----

const lines = (t) => t.split('\n');
/** The file with one blockquote marker removed from every line outside a top-level fence. */
function unquoted(text) {
  const inTop = new Set();
  for (const b of extractSnippets(text).blocks) for (let l = b.startLine; l <= b.endLine; l++) inTop.add(l);
  return lines(text).map((l, i) => (inTop.has(i + 1) ? l : l.replace(/^(\s*)> ?/, '$1'))).join('\n');
}

test('the committed file holds exactly the code of its recorded pages and their snippets, in order, none folded', (t) => {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/llms/llms.config.json'), 'utf8'));
  const record = readFullPages(ROOT);
  for (const [trail, spec] of Object.entries(config.platformFiles)) {
    const name = `${spec.folder}llms-full.txt`;
    const file = path.join(ROOT, name);
    if (!fs.existsSync(file)) continue;
    // A committed file the pages have moved past is a warning (--check exits 2), not a failure: check that path,
    // then check what a run writes now; with a stale record nothing is written, so there is nothing to compare.
    const state = fullFileState(ROOT, config, name);
    if (state.state !== 'current') {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('./generate-llms.mjs', import.meta.url)), '--check'], { encoding: 'utf8' });
      assert.equal(r.status, state.errors.length ? 1 : 2, r.stderr);
      assert.match(r.stderr, new RegExp(`^stale: ${name.replace(/[.]/g, '\\.')}[ :]`, 'm'));
      if (state.state === 'stale record') { t.diagnostic(`${name}: the record is stale; its pages must be selected again`); continue; }
    }
    const full = state.text;
    const recorded = record.outputs[name] ? Object.keys(record.outputs[name].pages) : null;
    const pages = fullEligiblePages(ROOT, trail, spec.version).filter((p) => !recorded || recorded.includes(p));
    const expected = [];
    for (const page of pages) {
      const src = fs.readFileSync(pageFile(ROOT, page), 'utf8');
      const own = extractSnippets(src).blocks;
      // Snippet blocks sit where the snippet is used. Independent of full-text.mjs: imports and uses by line.
      const uses = [];
      lines(src).forEach((l, i) => {
        const m = /^\s*import\s+(\w+)\s+from\s+['"]\/([^'"]+)['"]/.exec(l);
        if (m) uses.push({ name: m[1], file: m[2] });
      });
      const at = uses.map((u) => ({ ...u, line: lines(src).findIndex((l) => new RegExp(`<${u.name}[\\s/>]`).test(l)) + 1 }));
      // Its code with the props of the use filled in: the tag from its name to the first />.
      const snippetBlocks = (u) => {
        const tag = src.slice(src.search(new RegExp(`<${u.name}[\\s/>]`))).split('/>')[0];
        const props = [...tag.matchAll(/(\w+)="([^"]*)"/g)];
        return extractSnippets(fs.readFileSync(path.join(ROOT, u.file), 'utf8')).blocks
          .map((b) => ({ ...b, code: props.reduce((code, [, k, v]) => code.split(`{${k}}`).join(v), b.code) }));
      };
      const blocks = [];
      for (const b of own) {
        for (const u of at.filter((x) => x.line && x.line < b.startLine && !x.done)) {
          blocks.push(...snippetBlocks(u));
          u.done = true;
        }
        blocks.push(b);
      }
      for (const u of at.filter((x) => x.line && !x.done)) blocks.push(...snippetBlocks(u));
      expected.push(...blocks.map((b) => [b.language, b.code]));
    }
    const got = extractSnippets(unquoted(full));
    assert.equal(got.folded.length, 0);
    assert.deepEqual(got.errors, []);
    assert.equal(got.blocks.length, expected.length);
    assert.deepEqual(got.blocks.map((b) => [b.language, b.code]), expected);
    // Outside code: no component tag, no import line, no {…}; the only tag left is <br/> in table cells.
    const inCode = new Set();
    for (const b of got.blocks) for (let l = b.startLine; l <= b.endLine; l++) inCode.add(l);
    lines(unquoted(full)).forEach((l, i) => {
      if (inCode.has(i + 1)) return;
      const prose = l.replace(/(`+)[\s\S]*?\1/g, '');
      assert.doesNotMatch(prose, /<\/?(Tabs|Tab|Accordion|Note|Warning|Tip|Info|Steps|Step|CardGroup|Card|Frame)\b/, `line ${i + 1}`);
      assert.doesNotMatch(prose, /^\s*import\s/, `line ${i + 1}`);
      assert.doesNotMatch(prose, /(^|[^\\])[{}]/, `line ${i + 1}`);
      for (const tag of prose.match(/<\/?[A-Za-z][^>]*>/g) ?? []) {
        assert.equal(tag, '<br/>', `line ${i + 1}`);
        assert.match(prose, /^\s*\|/, `line ${i + 1}: <br/> in a table cell`);
      }
    });
  }
});

// ---- comparison with the served Markdown ----

const PAGE = 'sdk/js/guide';
const mdx = [
  "import Mcp from '/snippets/mcp.mdx';",
  '',
  '## Install',
  '',
  'Read the [setup guide](/sdk/js/setup#keys) or the [section below](#usage).',
  '',
  '<Mcp platform="JavaScript SDK" />',
  '',
  '- First item',
  '- Second item',
  '',
  '| Name | Value |',
  '| --- | --- |',
  '| `uid` | One<br/>two |',
  '',
  '<Note>',
  'Callout text.',
  '</Note>',
  '',
  '<Tabs>',
  '<Tab title="TypeScript">',
  '```typescript',
  'let a: number = 1;',
  '```',
  '</Tab>',
  '</Tabs>',
  '',
  '<Accordion title="Details">',
  'Accordion text.',
  '</Accordion>',
  '',
  '<Steps>',
  '<Step title="Create">',
  'Step text.',
  '</Step>',
  '</Steps>',
  '',
  '<Frame>',
  '<img src="/images/a.png" />',
  '</Frame>',
  '',
  '## Usage',
  '',
  '<CardGroup cols={2}>',
  '<Card title="Next" icon="arrow" href="/sdk/js/next">',
  'Card text',
  '</Card>',
  '</CardGroup>',
].join('\n');
const served = [
  '---', 'agent:', '  instructions: Use this search API.', '---', '',
  '> ## Documentation Index', '> Fetch the complete documentation index at: /llms.txt', '',
  '> ## Agent Instructions', '> Read https://example.test/skill.md first.', '',
  '# Page title', '', '> Page description.', '',
  '## Install', '',
  'Read the [setup guide](/sdk/js/setup.md#keys) or the [section below](#usage).', '',
  'Connect it: it finds the right JavaScript SDK APIs. See [setup](#setup) and [MCP](/mcp-server.md).', '',
  '```bash theme={null}', 'claude mcp add cometchat', '```', '',
  '* First item', '* Second item', '',
  '| Name | Value |', '| - | - |', '| `uid` | One two |', '',
  '> [!NOTE]', '>', '> Callout text.', '',
  '> [tab] TypeScript', '>', '> ```typescript theme={null}', '> let a: number = 1;', '> ```', '',
  '> [accordion] Details', '>', '> Accordion text.', '',
  '**1. Create**', '', 'Step text.', '',
  '![](https://mintcdn.com/project/abc123/images/a.png?fit=max\\&auto=format)', '',
  '## Usage', '',
  '> [card] [Next](/sdk/js/next.md)', '>', '> Card text', '', '',
  'This documentation is built and hosted on [Mintlify](https://mintlify.com), a developer documentation platform.', '',
].join('\n');
const ours = () => sectionOf(convert(mdx, PAGE), `${BASE}/${PAGE}`);

test('the served preamble and footer are removed, and a section is found by its Source line', () => {
  assert.match(stripPreamble(served), /^# Page title\n/);
  assert.doesNotMatch(stripPreamble(served), /Mintlify|Documentation Index|Agent Instructions/);
  const file = ['Header.', '# A\nSource: https://x.test/docs/a\n\nA body.', '# B\nSource: https://x.test/docs/b\n\nB body.'].join('\n\n---\n\n');
  assert.equal(sectionOf(file, 'https://x.test/docs/b'), '# B\n\nB body.');
  assert.equal(sectionOf(file, 'https://x.test/docs/c'), null);
});

test('compareMarkdown normalises presentation only: wrappers, markers, tables, links, images, escapes', () => {
  const r = compareMarkdown(ours(), served, { base: BASE, page: PAGE });
  assert.ok(r.equal, JSON.stringify(r));
  // Relative and absolute forms of a fragment-only link are the same target.
  const a = compareMarkdown('# T\n\nSee [x](#y).', '# T\n\nSee [x](https://x.test/docs/sdk/js/guide#y).', { base: BASE, page: PAGE });
  assert.ok(a.equal);
  assert.ok(!compareMarkdown('# T\n\nSee [x](#y).', '# T\n\nSee [x](https://x.test/docs/sdk/js/other#y).', { base: BASE, page: PAGE }).equal, 'another page');
  assert.ok(!compareMarkdown('# T\n\nSee [x](#y).', '# T\n\nSee [x](#z).', { base: BASE, page: PAGE }).equal, 'another fragment');
  assert.ok(compareMarkdown('# T\n\n- a\n\n  b   c', '# T\n\n* a\n\nb c', { base: BASE, page: PAGE }).equal, 'whitespace and list markers');
  assert.ok(compareMarkdown('# T\n\n**bold** and *em*', '# T\n\n__bold__ and _em_', { base: BASE, page: PAGE }).equal, 'emphasis');
});

test('compareMarkdown fails on a missing, changed or reordered unit of every content class', () => {
  const base = ours();
  const deletions = {
    heading: ['## Usage\n', ''],
    paragraph: ['Read the [setup guide]', 'Read [setup guide]'],
    'list item': ['- Second item\n', ''],
    'table row': ['| `uid` | One<br/>two |\n', ''],
    'callout text': ['> Callout text.', '>'],
    'link label': ['[section below]', '[below]'],
    'link target': ['#usage)', '#install)'],
    'tab title': ['**TypeScript**', '**JavaScript**'],
    'tab code': ['let a: number = 1;', 'let a = 1;'],
    'accordion title': ['**Details**', ''],
    'step title': ['1. **Create**', '1.'],
    card: ['- [Next](https://x.test/docs/sdk/js/next): Card text', ''],
    image: ['![](https://x.test/docs/images/a.png)', ''],
    'snippet text': ['it finds the right JavaScript SDK APIs', 'it finds the APIs'],
    description: ['> Page description.', '>'],
    'callout kind': ['> **Note**', '> **Warning**'],
  };
  for (const [kind, [from, to]] of Object.entries(deletions)) {
    assert.ok(base.includes(from), `${kind}: fixture has "${from}"`);
    const r = compareMarkdown(base.replace(from, to), served, { base: BASE, page: PAGE });
    assert.equal(r.equal, false, kind);
  }
  const reordered = base.replace('- First item\n- Second item', '- Second item\n- First item');
  assert.equal(compareMarkdown(reordered, served, { base: BASE, page: PAGE }).equal, false, 'reordered');
});

test('compareMarkdown keeps inline code, spaces inside code and table cells as content', () => {
  const cmp = (a, b) => compareMarkdown(`# T\n\n${a}`, `# T\n\n${b}`, { base: BASE, page: PAGE }).equal;
  // Inline code is compared whole: an operator, a pipe or a space inside it is content.
  assert.equal(cmp('Use `a || b` here.', 'Use `a b` here.'), false, 'inline ||');
  assert.equal(cmp('Use `a || b` here.', 'Use `a || b` here.'), true);
  assert.equal(cmp('Use `"a  b"` here.', 'Use `"a b"` here.'), false, 'inline spacing');
  assert.equal(cmp('| `a || b` | x |', '| `a b` | x |'), false, 'inline code in a cell');
  // Inside a block every character is content.
  assert.equal(cmp('```js\nconst s = "a  b";\n```', '```js\nconst s = "a b";\n```'), false, 'code string spacing');
  assert.equal(cmp('```js\nif (a || b) {}\n```', '```js\nif (a b) {}\n```'), false, 'code operator');
  assert.equal(cmp('```js\nf({\n  a: 1,\n});\n```', '```js theme={null}\nf({\na: 1,\n});\n```'), false, 'indentation');
  assert.equal(cmp('```js\nf({\n  a: 1,\n});\n```', '```js theme={null}\nf({\n  a: 1,\n});\n```'), true, 'fence options only');
  // Table cells keep their boundaries.
  assert.equal(cmp('| A | B |\n| --- | --- |\n| one two | three |', '| A | B |\n| - | - |\n| one | two three |'), false, 'moved between cells');
  assert.equal(cmp('| A | B |\n| --- | --- |\n| one | two |', '| A | B | C |\n| - | - | - |\n| one | two | |'), false, 'an added column');
  assert.equal(cmp('| A | B |\n| --- | --- |\n| one<br/>two | `x` |', '| A | B |\n| - | - |\n| one two | `x` |'), true, '<br/> and separators');
  assert.equal(cmp('| A |\n| --- |\n| [x](/a) |', '| A |\n| - |\n| [x](/a.md) |'), true, 'a link in a cell');
});

test('compareMarkdown keeps whitespace inside template strings and heredocs', () => {
  const cmp = (a, b) => compareMarkdown(`# T\n\n${a}`, `# T\n\n${b}`, { base: BASE, page: PAGE }).equal;
  const tpl = (body) => `\`\`\`js\nconst text = \`\n${body}\n\`;\n\`\`\``;
  assert.equal(cmp(tpl('  A\n  B'), tpl('  A\n  B')), true);
  assert.equal(cmp(tpl('  A\n  B'), tpl('A\nB')), false, 'template string indentation');
  assert.equal(cmp(tpl('A\n\nB'), tpl('A\nB')), false, 'a blank line inside a template string');
  assert.equal(cmp(tpl('A  '), tpl('A')), false, 'trailing space inside a template string');
  // Only line endings and one final newline are normalised.
  assert.equal(cmp('```js\r\nconst s = `\r\n  A\r\n`;\r\n```', '```js\nconst s = `\n  A\n`;\n```'), true, 'line endings');
  assert.equal(cmp('```js\na();\n\n```', '```js\na();\n```'), true, 'one final newline');
  assert.equal(cmp('```js\na();\n\n\n```', '```js\na();\n```'), false, 'two final newlines');
  const heredoc = (body) => `\`\`\`bash\ncat <<EOF > notes.txt\n${body}\nEOF\n\`\`\``;
  assert.equal(cmp(heredoc('    indented\nline'), heredoc('indented\nline')), false, 'heredoc indentation');
  assert.equal(cmp(heredoc('one\n\ntwo'), heredoc('one\ntwo')), false, 'a blank line inside a heredoc');
  assert.equal(cmp(heredoc('\tTab'), heredoc('Tab')), false, 'a tab inside a heredoc');
  // A code line loses only its container's prefix: a callout's or tab's `> `, or a step's indent.
  assert.equal(cmp('> **Note**\n>\n> ```js\n> const s = `\n>   A\n>\n> `;\n> ```', '> [!NOTE]\n>\n> ```js theme={null}\n> const s = `\n>   A\n>\n> `;\n> ```'), true, 'in a callout');
  assert.equal(cmp('> **Note**\n>\n> ```js\n> const s = `\n>   A\n> `;\n> ```', '> [!NOTE]\n>\n> ```js theme={null}\n> const s = `\n> A\n> `;\n> ```'), false, 'indentation in a callout');
  assert.equal(cmp('1. **S**\n\n   ```bash\n   cat <<EOF\n     two\n   EOF\n   ```', '**1. S**\n\n```bash theme={null}\ncat <<EOF\n  two\nEOF\n```'), true, 'in a step');
  assert.equal(cmp('**T**\n\n```bash\necho\n> out.txt\n```', '> [tab] T\n>\n> ```bash theme={null}\n> echo\n> out.txt\n> ```'), false, 'a > of the code itself');
  assert.equal(cmp('**T**\n\n```bash\necho\n> out.txt\n```', '> [tab] T\n>\n> ```bash theme={null}\n> echo\n> > out.txt\n> ```'), true, 'a > of the code inside a served tab');
});
