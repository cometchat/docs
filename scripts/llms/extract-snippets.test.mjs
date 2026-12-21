// node --test scripts/llms/extract-snippets.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractSnippets, selectCheckBlocks, CHECK_LANGUAGES } from './extract-snippets.mjs';

const MODULE = fileURLToPath(new URL('./extract-snippets.mjs', import.meta.url));
const CAMPAIGNS = fileURLToPath(new URL('./fixtures/extractor-campaigns.txt', import.meta.url));
const page = (...lines) => lines.join('\n');
const T = '```';

test('a block outside tabs returns every field', () => {
  const r = extractSnippets(page('# Send', '', `${T}javascript`, 'const a = 1;', '  a;', T, ''), 'sdk/x.mdx');
  assert.deepEqual(r, {
    blocks: [{
      pagePath: 'sdk/x.mdx',
      startLine: 3,
      codeStartLine: 4,
      endLine: 6,
      language: 'javascript',
      metadata: '',
      code: 'const a = 1;\n  a;',
      tabs: [],
      fragment: false,
      fixture: null,
    }],
    folded: [],
    errors: [],
  });
});

test('tab groups, titles, nesting, repeated titles and several blocks per tab', () => {
  const r = extractSnippets(page(
    '<Tabs>', //                      1
    '<Tab title="TypeScript">', //    2
    `${T}typescript`, 'one;', T, //   3-5
    `${T}typescript`, 'two;', T, //   6-8
    '</Tab>', //                      9
    "<Tab title='JavaScript'>", //    10
    '<Tabs>', //                      11
    '<Tab title={"npm"}>', //         12
    `${T}bash`, 'npm i x', T, //      13-15
    '</Tab>', //                      16
    '</Tabs>', //                     17
    `${T}javascript`, 'three;', T, // 18-20
    '</Tab>', //                      21
    '</Tabs>', //                     22
    '<Tabs>', //                      23
    '<Tab title="TypeScript">', //    24
    `${T}ts`, 'four;', T, //          25-27
    '</Tab>', '</Tabs>', //           28-29
    `${T}js`, 'five;', T, //          30-32
    '<Tabs>', '<Tab', '  title="Set Tags', '">', // 33-36: one tag over several lines
    `${T}javascript`, 'six;', T, //   37-39
    '</Tab>', '</Tabs>',
  ));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => [b.startLine, b.code, b.tabs]), [
    [3, 'one;', [{ groupStartLine: 1, title: 'TypeScript' }]],
    [6, 'two;', [{ groupStartLine: 1, title: 'TypeScript' }]],
    [13, 'npm i x', [{ groupStartLine: 1, title: 'JavaScript' }, { groupStartLine: 11, title: 'npm' }]],
    [18, 'three;', [{ groupStartLine: 1, title: 'JavaScript' }]],
    [25, 'four;', [{ groupStartLine: 23, title: 'TypeScript' }]],
    [30, 'five;', []],
    [37, 'six;', [{ groupStartLine: 33, title: 'Set Tags' }]],
  ]);
});

test('container indentation is removed and code-relative indentation kept', () => {
  const r = extractSnippets(page(
    '<Tabs>',
    '  <Tab title="JavaScript">',
    `    ${T}javascript`,
    '    if (a) {',
    '      b();',
    '    }',
    `    ${T}`,
    '  </Tab>',
    '</Tabs>',
    '<Accordion title="More">',
    `  ${T}typescript`,
    '  let x = 1;',
    '',
    '      x++;',
    `  ${T}`,
    '</Accordion>',
    '1. Install:',
    `   ${T}bash`,
    '   npm i x',
    `   ${T}`,
  ));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => b.code), ['if (a) {\n  b();\n}', 'let x = 1;\n\n    x++;', 'npm i x']);
  assert.deepEqual(r.blocks.map((b) => b.tabs.length), [1, 0, 0]);
});

test('three, four and longer backtick runs; a closer may be longer; a shorter run stays in the code', () => {
  const r = extractSnippets(page(
    `${T}typescript`, 'a;', '````', //               1-3: three opens, four closes
    '````md', `${T}js`, 'b;', T, '````', //         4-8: inner fence is code
    '`````js', 'c;', '````', 'd;', '``````', //     9-13
  ));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => [b.language, b.startLine, b.endLine, b.code]), [
    ['typescript', 1, 3, 'a;'],
    ['md', 4, 8, '```js\nb;\n```'],
    ['js', 9, 13, 'c;\n````\nd;'],
  ]);
});

test('an opening line with only Mintlify options is a normal fence', () => {
  const headers = [
    ['tsx lines', 'lines'],
    ['javascript title="Send (async); x = 1"', 'title="Send (async); x = 1"'],
    ['typescript "index.ts"', '"index.ts"'],
    ['javascript index.js', 'index.js'],
    ['ts Add Listener lines', 'Add Listener lines'],
    ['js lines highlight={3}', 'lines highlight={3}'],
    ['ts {1,3-4}', '{1,3-4}'],
    ['javascript expandable', 'expandable'],
    ['javascript theme={null}', 'theme={null}'],
    ['JavaScript wrap', 'wrap'],
    ['tsx App.tsx (v4)', 'App.tsx (v4)'],
    ['dart getTemplate()', 'getTemplate()'],
    ["js Don't block the UI", "Don't block the UI"],
  ];
  for (const [info, metadata] of headers) {
    const r = extractSnippets(page(`${T}${info}`, 'x;', T));
    assert.deepEqual(r.folded, [], info);
    assert.deepEqual(r.errors, [], info);
    assert.equal(r.blocks.length, 1, info);
    assert.equal(r.blocks[0].metadata, metadata, info);
    assert.equal(r.blocks[0].language, info.split(' ')[0].toLowerCase(), info);
  }
});

test('a folded fence is reported with its lines and never as a block', () => {
  const r = extractSnippets(page(
    '<Tabs>',
    '<Tab title="TypeScript">',
    `  ${T}typescript mediaMessage.setCaption("Check out this photo!"); ${T}`, // 3: one line
    '</Tab>',
    '<Tab title="JavaScript">',
    `    ${T}javascript CometChat.getUnreadMessageCountForUser(UID, true);`, // 6: ends with code and ticks
    '    CometChat.getUnreadMessageCount(true); ```',
    '</Tab>',
    '<Tab title="Retrieve">',
    `  ${T}javascript let limit = 30; let groupsRequest = new`, // 10: ends on its own closing line
    '  CometChat.GroupsRequestBuilder() .setLimit(limit) .build();',
    `  ${T}`,
    '</Tab>',
    '</Tabs>',
    `${T}typescript`, // 15: the next block is still found
    'let limit = 30;',
    T,
  ), 'p.mdx');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.folded, [
    { pagePath: 'p.mdx', line: 3, endLine: 3, language: 'typescript' },
    { pagePath: 'p.mdx', line: 6, endLine: 7, language: 'javascript' },
    { pagePath: 'p.mdx', line: 10, endLine: 12, language: 'javascript' },
  ]);
  assert.deepEqual(r.blocks.map((b) => [b.startLine, b.code, b.tabs]), [[15, 'let limit = 30;', []]]);
});

test('an options-only fence keeps body lines that end in backticks until its own closer', () => {
  const r = extractSnippets(page(
    `${T}js lines`, '// ```', 'console.log(1);', T, //           1-4: a comment ending in ticks is code
    '`````md title="Example"', '````', 'example', '`````', // 5-8: a shorter run is code
    `${T}ts title="Send"`, 'send(); ```', T, //                  9-11
  ), 'p.mdx');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.folded, []);
  assert.deepEqual(r.blocks.map((b) => [b.startLine, b.endLine, b.metadata, b.code]), [
    [1, 4, 'lines', '// ```\nconsole.log(1);'],
    [5, 8, 'title="Example"', '````\nexample'],
    [9, 11, 'title="Send"', 'send(); ```'],
  ]);
});

test('comment openers and tags inside inline code are text', () => {
  const r = extractSnippets(page(
    'Use `{/*` for an MDX comment and `<!--` in HTML.', //        1
    'Write ``<Tabs>`` or `` ` {/* `` as code.', //                2
    `${T}js`, 'one;', T, //                                        3-5
    '<Tabs>', //                                                   6
    '<Tab title="A">', //                                          7
    'An `</Tab>` and a `<Tab title="X">` in a sentence.', //       8
    `${T}js`, 'two;', T, //                                        9-11
    '</Tab>', '</Tabs>',
  ), 'p.mdx');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => [b.startLine, b.code, b.tabs]), [
    [3, 'one;', []],
    [9, 'two;', [{ groupStartLine: 6, title: 'A' }]],
  ]);
});

test('tab titles keep a quoted > and a constant template literal', () => {
  const r = extractSnippets(page(
    '<Tabs>',
    '<Tab title="A > B">', `${T}js`, 'one;', T, '</Tab>', //            2-6
    '<Tab title={`TypeScript`}>', `${T}ts`, 'two;', T, '</Tab>', //     7-11
    '<Tab', '  title="C > D"', '>', `${T}js`, 'three;', T, '</Tab>', // 12-18: over several lines
    '</Tabs>',
  ));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => b.tabs), [
    [{ groupStartLine: 1, title: 'A > B' }],
    [{ groupStartLine: 1, title: 'TypeScript' }],
    [{ groupStartLine: 1, title: 'C > D' }],
  ]);
});

test('component-looking and fence-looking code does not change tab context or add blocks', () => {
  const r = extractSnippets(page(
    '<Tabs>',
    '<Tab title="React">',
    '````tsx',
    '<Tabs>',
    '  <Tab title="Inner">x</Tab>',
    '</Tabs>',
    '```js',
    'not a block',
    '```',
    '````',
    `${T}jsx`,
    '</Tab>',
    T,
    '</Tab>',
    'Use the `<Tab>` component.',
    '{/* <Tab title="Hidden"> */}',
    '<!--',
    '</Tabs>',
    '-->',
    '</Tabs>',
  ));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.blocks.map((b) => [b.language, b.tabs]), [
    ['tsx', [{ groupStartLine: 1, title: 'React' }]],
    ['jsx', [{ groupStartLine: 1, title: 'React' }]],
  ]);
});

test('real page: campaigns.mdx options-only header is one TSX block at its original line', () => {
  // scripts/llms/fixtures/extractor-campaigns.txt is sdk/javascript/campaigns.mdx lines 562-592 at main f059edc7.
  const OFFSET = 561;
  const r = extractSnippets(fs.readFileSync(CAMPAIGNS, 'utf8'), 'sdk/javascript/campaigns.mdx');
  assert.deepEqual(r.folded, []);
  assert.deepEqual(r.errors, []);
  assert.equal(r.blocks.length, 1);
  const [b] = r.blocks;
  assert.equal(b.language, 'tsx');
  assert.equal(b.metadata, 'lines');
  assert.equal(b.startLine + OFFSET, 564);
  assert.equal(b.endLine + OFFSET, 592);
  assert.ok(b.code.startsWith('import { CometChatCardView } from "@cometchat/cards-react";'));
  assert.deepEqual(selectCheckBlocks(r.blocks), [b]);
});

test('fixture marker: marked, unmarked and invalid blocks', () => {
  const r = extractSnippets(page(
    `${T}typescript`, '', '// fixture: loggedIn', 'console.log(currentUser);', T, //  1-5
    `${T}typescript`, 'console.log(1);', T, //                                         6-8
    `${T}javascript`, '// fixture: 1user', 'x;', T, //                                   9-12
    `${T}javascript`, '// Fixture: loggedIn', T, //                                      13-15
    `${T}ts`, 'a;', '// fixture: loggedIn', T, //                                        16-19
    `${T}bash`, '// fixture: loggedIn', T, //                                            20-22
  ), 'p.mdx');
  assert.deepEqual(r.blocks.map((b) => [b.startLine, b.fragment, b.fixture]), [
    [1, true, 'loggedIn'],
    [6, false, null],
    [9, false, null],
    [13, false, null],
    [16, false, null],
    [20, false, null],
  ]);
  assert.equal(r.blocks[0].code, '\n// fixture: loggedIn\nconsole.log(currentUser);');
  assert.deepEqual(r.errors.map((e) => [e.pagePath, e.line]), [['p.mdx', 10], ['p.mdx', 14], ['p.mdx', 18]]);
  assert.match(r.errors[0].message, /invalid fixture marker/);
  assert.match(r.errors[2].message, /first nonblank line/);
});

test('JS and TS go to the check, bash and JSON do not, and fragments stay eligible', () => {
  assert.deepEqual([...CHECK_LANGUAGES].sort(), ['javascript', 'js', 'jsx', 'ts', 'tsx', 'typescript']);
  const r = extractSnippets(page(
    `${T}bash`, 'npm install @cometchat/chat-sdk-javascript', T,
    `${T}json`, '{ "appId": "APP_ID", "region": "us" }', T,
    ...['js', 'javascript', 'jsx', 'ts', 'typescript', 'tsx'].flatMap((l) => [`${T}${l}`, 'const ok = 1;', T]),
    `${T}typescript`, '// fixture: loggedIn', 'console.log(currentUser);', T,
  ));
  assert.equal(r.blocks.length, 9);
  const check = selectCheckBlocks(r.blocks);
  assert.deepEqual(check.map((b) => b.language), ['js', 'javascript', 'jsx', 'ts', 'typescript', 'tsx', 'typescript']);
  assert.equal(check.at(-1).fragment, true);

  // A consumer that reports a diagnostic for code that does not parse: it gets nothing from bash or JSON.
  const diagnostics = (blocks) => blocks.flatMap((b) => {
    try {
      new vm.Script(b.code);
      return [];
    } catch (e) {
      return [`${b.language}:${b.startLine}: ${e.message}`];
    }
  });
  assert.deepEqual(diagnostics(check), []);
  assert.equal(diagnostics(r.blocks).length, 2, 'the consumer does report bash and JSON when given them');
});

test('malformed input gives located errors', () => {
  const unclosed = extractSnippets(page('text', `${T}javascript`, 'a;'), 'p.mdx');
  assert.deepEqual(unclosed.blocks, []);
  assert.deepEqual(unclosed.errors, [{ pagePath: 'p.mdx', line: 2, message: '```javascript fence never closes' }]);

  const folded = extractSnippets(page(`${T}js foo();`, 'bar();'));
  assert.deepEqual(folded.blocks, []);
  assert.deepEqual(folded.errors.map((e) => e.line), [1]);
  assert.deepEqual(folded.folded.map((f) => [f.line, f.endLine]), [[1, 2]]);

  for (const info of ['js title="Send', "js title='Unclosed", "js Don't title='Unclosed", 'js highlight={1,3']) {
    const ambiguous = extractSnippets(page(`${T}${info}`, 'a;', T), 'p.mdx');
    assert.equal(ambiguous.blocks.length, 1, info);
    assert.deepEqual(ambiguous.errors.map((e) => e.line), [1], info);
    assert.match(ambiguous.errors[0].message, /ambiguous fence options/, info);
  }

  const tabs = extractSnippets(page('<Tab title="A">', '</Tab>', '</Tabs>', '<Tabs>', '<Tab title="B">', '{/* open'));
  assert.deepEqual(tabs.errors.map((e) => [e.line, e.message]), [
    [1, '<Tab> outside <Tabs>'],
    [2, '</Tab> without <Tab>'],
    [3, '</Tabs> without <Tabs>'],
    [6, 'comment never closes'],
    [4, '<Tab> never closes'],
  ]);
  const tag = extractSnippets(page('<Tabs>', '<Tab', `${T}js`, 'a;', T));
  assert.deepEqual(tag.blocks.map((b) => [b.startLine, b.tabs]), [[3, [{ groupStartLine: 1, title: null }]]]);
  assert.deepEqual(tag.errors.map((e) => [e.line, e.message]), [[2, 'tag never closes'], [1, '<Tabs> never closes']]);
});

test('CRLF pages parse like LF pages', () => {
  const lf = page('<Tabs>', '<Tab title="A">', `${T}js`, 'a;', T, '</Tab>', '</Tabs>');
  assert.deepEqual(extractSnippets(lf.replaceAll('\n', '\r\n')), extractSnippets(lf));
});

test('the module does no I/O on import and the CLI prints totals', () => {
  const source = fs.readFileSync(MODULE, 'utf8');
  assert.deepEqual([...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]), ['node:url']);
  const out = JSON.parse(execFileSync(process.execPath, [MODULE, CAMPAIGNS], { encoding: 'utf8' }));
  assert.deepEqual(out, { pages: 1, blocks: 1, check: 1, fragments: 0, folded: 0, checkFolded: 0, errors: 0 });
});
