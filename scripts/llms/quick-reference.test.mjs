// npm ci --prefix scripts/llms && node --test scripts/llms/quick-reference.test.mjs
//
// The Quick Reference check end to end. In-process tests cover discovery, names, facts, the server label,
// versions and the signature reader; throwaway Git repositories stand in for `main`, pull request 717 and GitHub's
// test merge, and check-quick-reference.mjs runs as a subprocess for both trust paths, the three merge methods,
// the two anchors side by side and the output rules. Synthetic pages only. Seeded SENSITIVE / SECRET markers in
// paths, names and prose must never reach the output.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256, loadConfig, SafeError } from './check-snippets.mjs';
import { trustFor, trustPath, ANCHOR_PATH as SNIPPET_ANCHOR, BOOTSTRAP_PR } from './run-docs-snippets.mjs';
import { compareBaselines } from './snippet-baseline.mjs';
import {
  ANCHOR_PATH, BASELINE_PATH, ALLOWLIST_PATH, META_PATH, SETS, findBlocks, checkPages, parseAllowlistText,
  parseBaselineText, serializeAllowlist, serializeBaseline, trustedSets, allowlistId, parseArgs,
} from './check-quick-reference.mjs';
import { loadTypings, parseTypings, typescript } from './read-typings.mjs';
import { signatureTable, cell } from './print-signatures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const CLI = path.join(HERE, 'check-quick-reference.mjs');
const SIG_CLI = path.join(HERE, 'print-signatures.mjs');
const T = '```';
const page = (...lines) => `${lines.join('\n')}\n`;
const config = loadConfig();
const facts = JSON.parse(fs.readFileSync(path.join(ROOT, config.sdk.factsFile), 'utf8'));
const { typings, package: sdkPackage } = loadTypings({ config });
const ts = typescript();
const accordion = (...rows) => page('---', 'title: "T"', '---', '', '<Accordion title="AI Integration Quick Reference">', '', '| Field | Value |', '| --- | --- |', ...rows, '', '</Accordion>', '', 'Body.');
const check = (pages) => checkPages(Object.entries(pages).map(([p, text]) => ({ path: p, text })), { typings, facts, sdkPackage, ts });
const rules = (pages) => check(pages).failures.map((f) => `${f.rule} ${f.texts[0]}`).sort();
const one = (...rows) => rules({ 'sdk/javascript/p.mdx': accordion(...rows) });
const numbers = (...rows) => check({ 'sdk/javascript/p.mdx': accordion(...rows) }).numbers.map((n) => n.literal);
const fact = (key) => facts.facts[key].value;

// ------------------------------------------------------------------------------------------------- discovery [CB1]

describe('discovery', () => {
  it('finds both titles in both forms, and nothing inside a fence or an MDX comment', () => {
    const text = page(
      '<Accordion title="AI Integration Quick Reference">', 'a', '</Accordion>',
      '<Accordion title={"Quick reference"}>', 'b', '</Accordion>',
      '## Quick reference', 'c', '### Sub', 'still c', '## Next', 'not c',
      '# AI Integration Quick Reference', 'd',
      `${T}mdx`, '<Accordion title="Quick reference">', 'sample', '</Accordion>', '## Quick reference', T,
      '{/* <Accordion title="Quick reference"> */}', '<!-- ## Quick reference -->',
    );
    const { blocks, malformed } = findBlocks(text, 'p');
    assert.deepEqual(malformed, []);
    assert.deepEqual(blocks.map((b) => [b.form, b.startLine, b.endLine]), [
      ['accordion', 1, 3], ['accordion', 4, 6], ['heading', 7, 10], ['heading', 13, 23],
    ]);
    assert.deepEqual(blocks[2].lines.map((l) => l.text), ['c', '### Sub', 'still c']);
  });
  it('an unclosed accordion, a block inside a block and a fence that never closes are malformed', () => {
    assert.deepEqual(findBlocks(page('<Accordion title="Quick reference">', 'x'), 'p').malformed.map((m) => m.line), [1]);
    assert.equal(findBlocks(page('<Accordion title="Quick reference">', '## Quick reference', '</Accordion>'), 'p').malformed.length, 1);
    assert.equal(findBlocks(page('## Quick reference', `${T}js`, 'x'), 'p').malformed.length, 1);
    assert.deepEqual(rules({ 'sdk/javascript/p.mdx': page('<Accordion title="Quick reference">', 'x') }), ['malformed_block accordion']);
  });
  it('finds an accordion whose opening tag runs over several lines, and checks its block', () => {
    const text = page(
      '<Accordion', '  title="Quick reference"', '  defaultOpen>', '| A | `CometChat.doesNotExist()` |', '</Accordion>',
      '<Accordion', '  title="Other">', 'not a block', '</Accordion>',
    );
    const { blocks, malformed } = findBlocks(text, 'p');
    assert.deepEqual(malformed, []);
    assert.deepEqual(blocks.map((b) => [b.form, b.startLine, b.endLine, b.lines.map((l) => l.text)]),
      [['accordion', 1, 5, ['| A | `CometChat.doesNotExist()` |']]]);
    assert.deepEqual(rules({ 'sdk/javascript/p.mdx': text }), ['unknown_name CometChat.doesNotExist']);
    // The same content in a heading block gives the same result.
    assert.deepEqual(rules({ 'sdk/javascript/p.mdx': page('## Quick reference', '| A | `CometChat.doesNotExist()` |') }), ['unknown_name CometChat.doesNotExist']);
  });
  it('keeps source lines in memory, and old-version folders are not corpus pages', () => {
    const r = check({ 'sdk/javascript/p.mdx': accordion('| A | `CometChat.notAMethodHere()` |', '| B | `CometChat.alsoMissing()` |') });
    assert.deepEqual(r.failures.map((f) => f.line), [9, 10]);
    assert.equal(r.blocks, 1);
  });
});

// ------------------------------------------------------------------------------------------------- names [CB2]

describe('SDK names', () => {
  it('accepts declared facade members, aliases, chains, instances and builder returns', () => {
    assert.deepEqual(one(
      '| Methods | `CometChat.getConversation(conversationWith, conversationType)` · `CometChat.CometChatHelper.getConversationFromMessage(message)` |',
      '| Builder | `CometChat.ConversationsRequestBuilder` — configure with `.setLimit()` · `.setUnread()`; then `.build()` → `.fetchNext()` |',
      '| Instance | `conversationsRequest.fetchNext()` · `new CometChat.UsersRequestBuilder().setLimit(30).build().fetchNext()` |',
      '| Classes | `CometChat.Conversation` (peer via `getConversationWith()`); `CometChat.USER_STATUS.ONLINE` / `.OFFLINE` |',
      '| Output | `Promise<CometChat.Conversation[]>`; `BannedMembersRequest.fetchNext()` |',
    ), []);
  });
  it('rejects unknown facade, class and builder names, and names that exist only on another owner', () => {
    assert.deepEqual(one(
      '| A | `CometChat.notAMethodHere()` · `CometChat.NotAClass` · `CometChat.UsersRequestBuilder` then `.noSuchSetter()` |',
      '| B | `new CometChat.ConversationsRequestBuilder().setUIDs([])` |',
      '| C | `NotAnSdkType` |',
    ), ['unknown_name CometChat.NotAClass', 'unknown_name CometChat.notAMethodHere', 'unknown_name NotAnSdkType', 'unknown_name noSuchSetter',
      'wrong_owner ConversationsRequestBuilder.setUIDs']);
  });
  it('an unqualified name resolves through the row, then the block; two owners or none fail', () => {
    // fetchNext with no request in context; getTags on both User and Group in the block, neither in the row.
    assert.deepEqual(one('| A | `CometChat.User` · `CometChat.Group` |', '| B | `getTags()` |', '| C | `fetchPrevious()` |'),
      ['ambiguous_owner getTags', 'unresolved_owner fetchPrevious']);
    assert.deepEqual(one('| A | `CometChat.User` (tags via `getTags()`) · `CometChat.Group` |'), []);
  });
  it('owners that declare a member word for word stay apart when their facts differ', () => {
    const conversations = 'ConversationsRequestBuilder';
    const users = 'UsersRequestBuilder';
    // Both declare setLimit with the same text; the conversations and users rows differ.
    assert.equal(typings.member(conversations, 'setLimit', 'instance')[0].signature, typings.member(users, 'setLimit', 'instance')[0].signature);
    assert.notEqual(fact('conversations.setLimit').maximum, fact('entities.setLimit').users.maximum);
    const both = (claim) => check({ 'sdk/javascript/p.mdx': page('## Quick reference', `\`CometChat.${conversations}\` and \`CometChat.${users}\``, '', claim) });
    const users100 = both(`\`setLimit()\` maximum ${fact('entities.setLimit').users.maximum}`);
    assert.deepEqual(users100.failures.map((f) => `${f.rule} ${f.texts[0]}`), ['ambiguous_owner setLimit']);
    assert.deepEqual(users100.numbers.map((n) => n.literal), [String(fact('entities.setLimit').users.maximum)]);
    assert.deepEqual(both(`\`setLimit()\` maximum ${fact('conversations.setLimit').maximum}`).failures.map((f) => f.rule), ['ambiguous_owner']);
    // Without a fact row to tell them apart, the same declaration on two owners is one answer.
    assert.equal(typings.member('TextMessage', 'getType', 'instance')[0].signature, typings.member('MessagesRequest', 'getType', 'instance')[0].signature);
    assert.deepEqual(one('| A | `CometChat.TextMessage` · `CometChat.MessagesRequest` |', '| B | `getType()` |'), []);
  });
  it('prose that calls a name absent still reports it; application and standard names are skipped', () => {
    assert.deepEqual(one('| A | `CometChat.removedMethod()` does not exist in this SDK |'), ['unknown_name CometChat.removedMethod']);
    const text = `${accordion('| Helpers | `isLimited(error: unknown): boolean` · `console.log(x)` · `JSON.stringify(v)` |')}\n${T}ts\nfunction isLimited(error: unknown) { return Boolean(error); }\n${T}\n`;
    assert.deepEqual(rules({ 'sdk/javascript/p.mdx': text }), []);
  });
});

// ------------------------------------------------------------------------------------------------- facts [CB3, CB4, CB5]

describe('limits and defaults', () => {
  const conv = fact('conversations.setLimit');
  it('binds each claim to its row and owner; owners that share setLimit are told apart', () => {
    assert.deepEqual(one(`| Constraints | \`CometChat.ConversationsRequestBuilder\` \`setLimit(limit: number)\` is required; maximum ${conv.maximum} |`), []);
    assert.deepEqual(one(`| Constraints | \`CometChat.UsersRequestBuilder\` \`setLimit()\` is required, maximum ${fact('entities.setLimit').users.maximum} |`), []);
    // The users maximum on the conversations builder is a wrong-owner number.
    assert.deepEqual(one(`| Constraints | \`CometChat.ConversationsRequestBuilder\` \`setLimit()\` maximum ${fact('entities.setLimit').users.maximum} |`),
      [`fact_mismatch conversations.setLimit.maximum=${fact('entities.setLimit').users.maximum}`]);
    assert.deepEqual(one(`| Constraints | \`CometChat.MessagesRequestBuilder\` \`setLimit()\` maximum ${fact('messages.setLimit').maximum} |`), []);
  });
  it('checks several claims on one line separately, and wrong properties, required and no-default claims', () => {
    assert.deepEqual(one(`| C | \`CometChat.ConversationsRequestBuilder\` \`setLimit()\` maximum ${conv.maximum}; default 30; minimum 1 |`),
      ['fact_mismatch conversations.setLimit.default=30', 'wrong_property conversations.setLimit.minimum=1']);
    assert.deepEqual(one('| C | `CometChat.ConversationsRequestBuilder` `setLimit()` has no default |'), []);
    assert.deepEqual(one('| C | `CometChat.MessagesRequestBuilder` `setLimit()` is required |'), ['wrong_property messages.setLimit.required']);
  });
  it('a negated required claim is checked against the same row', () => {
    const conv = '`CometChat.ConversationsRequestBuilder` `setLimit()`';
    assert.equal(fact('conversations.setLimit').required, true);
    assert.deepEqual(one(`| C | ${conv} is required |`), []);
    assert.deepEqual(one(`| C | ${conv} is not required |`), ['fact_mismatch conversations.setLimit.required=false']);
    assert.deepEqual(one(`| C | ${conv} isn't strictly required |`), ['fact_mismatch conversations.setLimit.required=false']);
  });
  it('reads a limit or default through inline formatting', () => {
    const conv = '`CometChat.ConversationsRequestBuilder` `setLimit()`';
    const wrong = ['fact_mismatch conversations.setLimit.maximum=thirty'];
    assert.deepEqual(one(`| C | ${conv} maximum thirty |`), wrong);
    assert.deepEqual(one(`| C | ${conv} maximum **thirty** |`), wrong);
    assert.deepEqual(one(`| C | ${conv} _maximum_ <strong>thirty</strong> |`), wrong);
    assert.deepEqual(one(`| C | ${conv} **maximum 30** |`), ['fact_mismatch conversations.setLimit.maximum=30']);
    assert.deepEqual(one(`| C | ${conv} maximum **${fact('conversations.setLimit').maximum}** |`), []);
    assert.deepEqual(numbers(`| C | ${conv} maximum **${fact('conversations.setLimit').maximum}** |`), []);
  });
  it('normalizes units against the row, and fails a default without a row', () => {
    const size = fact('media.fileSize');
    const mb = size.defaultBytes / 1024 / 1024;
    assert.deepEqual(one(`| C | Per-file limit \`${size.setting}\` (default ${mb} MB) |`), []);
    assert.deepEqual(one(`| C | Per-file limit \`${size.setting}\` (default ${mb / 2} MB) |`), [`fact_mismatch media.fileSize.default=${mb / 2}MB`]);
    assert.deepEqual(one(`| C | \`${fact('media.attachments').setting}\` (default ${fact('media.attachments').default}) |`), []);
    assert.deepEqual(one('| C | `CometChat.UsersRequestBuilder` `searchIn()` defaults to both `uid` and `name` |').map((r) => r.split(' ')[0]), ['unmapped_default']);
  });
  it('every other number, example argument, arithmetic or comment needs an allowlist record', () => {
    assert.deepEqual(numbers('| Example | `setLimit(30)`; three retries with 1/2/4-second delays |'), ['30', '1', '2', '4']);
    const text = page('## Quick reference', '', `${T}js`, 'const size = 500 * 1024; // 0 = unlimited', T);
    assert.deepEqual(check({ 'sdk/javascript/p.mdx': text }).numbers.map((n) => n.literal), ['500', '1024', '0']);
    // A number word used as a limit binds too.
    assert.deepEqual(one('| C | `CometChat.ConversationsRequestBuilder` `setLimit()` up to fifty |'), []);
    assert.deepEqual(one('| C | `CometChat.ConversationsRequestBuilder` `setLimit()` up to thirty |'), ['fact_mismatch conversations.setLimit.maximum=thirty']);
  });
  it('a server-side fact needs its own adjacent label [CB4]', () => {
    const uids = fact('users.setUIDs').maximum;
    const users = '`CometChat.UsersRequestBuilder`';
    assert.ok(facts.facts['users.setUIDs'].serverSide);
    assert.deepEqual(one(`| C | ${users} \`setUIDs()\` fetches a maximum of ${uids} users per request |`), ['server_label_missing users.setUIDs.maximum']);
    assert.deepEqual(one(`| C | ${users} \`setUIDs()\` fetches a maximum of ${uids} users per request (enforced by the server) |`), []);
    // Another row's label doesn't count, and a client-side row needs none.
    assert.deepEqual(one(`| C | ${users} \`setUIDs()\` maximum ${uids} |`, '| D | (enforced by the server) |'), ['server_label_missing users.setUIDs.maximum']);
    // Nor does a label in the same clause that follows another subject or claim.
    assert.deepEqual(one(`| C | ${users} \`setUIDs()\` maximum ${uids} users, whereas \`setLimit()\` is required (enforced by the server) |`),
      ['server_label_missing users.setUIDs.maximum']);
    assert.deepEqual(one(`| C | ${users} \`setUIDs()\` maximum ${uids} users (enforced by the server), whereas \`setLimit()\` is required |`), []);
    assert.equal(facts.facts['conversations.setLimit'].serverSide, false);
    assert.deepEqual(one(`| C | \`CometChat.ConversationsRequestBuilder\` \`setLimit()\` maximum ${conv.maximum} |`), []);
  });
  it('main\'s default-30 conversation claim fails; the corrected block passes [CB5]', () => {
    const builder = '| Request builder | `CometChat.ConversationsRequestBuilder` — configure with `.setLimit()`; then `.build()` → `.fetchNext()` |';
    assert.deepEqual(one(builder, '| Constraints | `setLimit()` default is 30; maximum 50 |'), ['fact_mismatch conversations.setLimit.default=30']);
    assert.deepEqual(one(builder, '| Constraints | `setLimit(limit: number)` is required; maximum 50 |'), []);
  });
});

// ------------------------------------------------------------------------------------------------- versions [CB9]

describe('SDK versions', () => {
  it('fails a visible version in a table, inline code and a fenced comment; a version-source link passes', () => {
    assert.deepEqual(one('| Package | `@cometchat/chat-sdk-javascript` 9.8.7 |'), ['sdk_version 9.8.7']);
    assert.deepEqual(one('| Package | `npm i @cometchat/chat-sdk-javascript@9.8.7` |'), ['sdk_version 9.8.7']);
    assert.deepEqual(rules({ 'sdk/javascript/p.mdx': page('## Quick reference', `${T}js`, '// needs v9.8 or later', 'const a = 1;', T) }), ['sdk_version v9.8']);
    assert.deepEqual(one('| Package | [Release notes](/sdk/javascript/changelog#9-8-7) and [tag](https://example.com/v9.8.7) |'), []);
  });
  it('a version is never a number, so no allowlist record can hide it', () => {
    const r = check({ 'sdk/javascript/p.mdx': accordion('| Package | 9.8.7 |') });
    assert.deepEqual(r.numbers, []);
    assert.equal(r.failures[0].rule, 'sdk_version');
  });
});

// ------------------------------------------------------------------------------------------------- signatures [CB8]

describe('typings reader and signature rows', () => {
  const synthetic = parseTypings(ts, [
    'export class Base { getId(): string; }',
    'export class Thing extends Base {',
    '  static make(): Thing;',
    '  find<T extends object>(key: string, value?: T | null): Promise<T[] | []>;',
    '  find(key: string, ...rest: number[]): this;',
    '  both(): void;',
    '  static both(): void;',
    '}',
  ].join('\n'));
  it('keeps every overload in declaration order with optional, rest, generic, union and return types', () => {
    assert.deepEqual(synthetic.signatures('Thing.find'), [
      'find<T extends object>(key: string, value?: T | null): Promise<T[] | []>', 'find(key: string, ...rest: number[]): this',
    ]);
    assert.deepEqual(synthetic.signatures('Thing.getId'), ['getId(): string']);
    assert.throws(() => synthetic.signatures('Thing.both'), { code: 'method_ambiguous' });
    assert.throws(() => synthetic.signatures('Thing.none'), { code: 'method_not_found' });
    assert.throws(() => synthetic.signatures('Nothing.find'), { code: 'method_not_found' });
  });
  it('prints the broad login declaration and the declared setUpdatedAfter type as declared', () => {
    const table = signatureTable(typings, ['MessagesRequestBuilder.setUpdatedAfter', 'CometChat.login', 'CometChat.login', 'CometChat.getLoggedinUser']);
    const rows = table.split('\n');
    assert.equal(rows[0], '| Method | Declared signature |');
    assert.deepEqual(rows.slice(2, -1).map((r) => r.split(' | ')[0].slice(2)), ['`CometChat.getLoggedinUser`', '`CometChat.login`', '`MessagesRequestBuilder.setUpdatedAfter`']);
    assert.match(table, /`static login\(\.\.\.args: any\): Promise<User>`/);
    assert.match(table, /`setUpdatedAfter\(updatedAt: string\): this`/);
    assert.match(table, /Promise<User \\\| null>/);
    assert.equal(cell('a `b` | c'), '`` a `b` \\| c ``');
  });
  it('the command gives the same bytes twice and rejects missing or malformed requests', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-sig-'));
    const run = (args, cwd = dir) => spawnSync(process.execPath, [SIG_CLI, ...args], { encoding: 'utf8', cwd });
    const args = ['--method', 'CometChat.login', '--method', 'ConversationsRequestBuilder.setLimit', '--method', 'MessagesRequestBuilder.setUpdatedAfter'];
    assert.equal(run([...args, '--out', 'a.md']).status, 0);
    assert.equal(run([...args.slice(2), ...args.slice(0, 2), '--out', 'b.md']).status, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'a.md'), 'utf8'), fs.readFileSync(path.join(dir, 'b.md'), 'utf8'));
    assert.equal(run(['--method', 'CometChat.notAMethodHere']).status, 1);
    for (const bad of [[], ['--method', 'login'], ['--method'], ['--anchor', 'x', '--method', 'CometChat.login']]) {
      const r = run(bad);
      assert.equal(r.status, 2);
      assert.equal(r.stderr, 'print-signatures: error invalid_arguments\n');
    }
  });
});

// ------------------------------------------------------------------------------------------------- records [CB6]

describe('records', () => {
  it('a line shift keeps an identity, a changed value is a new one, and repeats count', () => {
    const at = (rows) => check({ 'sdk/javascript/p.mdx': accordion(...rows) });
    const row = (name, n) => `| A | \`CometChat.UsersRequestBuilder\` \`CometChat.${name}()\` · \`setLimit(${n})\` |`;
    const a = at([row('missingOne', 30)]);
    const b = at(['| Z | other |', row('missingOne', 30)]);
    const c = at([row('missingTwo', 31)]);
    const d = at([row('missingOne', 30), row('missingOne', 30)]);
    assert.equal(a.failures.length, 1);
    assert.deepEqual(a.failures.map((f) => f.id), b.failures.map((f) => f.id));
    assert.deepEqual(a.numbers.map((n) => n.id), b.numbers.map((n) => n.id));
    assert.notEqual(a.failures[0].id, c.failures[0].id);
    assert.notEqual(a.numbers[0].id, c.numbers[0].id);
    assert.equal(new Set(d.failures.map((f) => f.id)).size, 2);
    assert.equal(new Set(d.numbers.map((n) => n.id)).size, 2);
  });
  it('an allowlist record whose stored id disagrees with its content is refused', () => {
    const r = { page: 'sdk/javascript/p.mdx', context: 'x 30', literal: '30', occurrence: 0 };
    const ok = { id: allowlistId(r), ...r, reason: 'Existing number without a fact row', owner: 'o', diagnostics: [] };
    assert.equal(parseAllowlistText(serializeAllowlist([ok])).size, 1);
    assert.throws(() => parseAllowlistText(serializeAllowlist([{ ...ok, literal: '31' }])), { code: 'allowlist_identity_mismatch' });
    assert.throws(() => parseAllowlistText(serializeAllowlist([{ ...ok, owner: '' }])), { code: 'malformed_allowlist' });
    assert.throws(() => parseBaselineText('{"id":"x"}\n'), { code: 'malformed_baseline' });
  });
});

// ------------------------------------------------------------------------------------------------- repositories

const QR_PAGE = accordion(
  '| Methods | `CometChat.getConversation(conversationWith, conversationType)` · `CometChat.notAMethodHere()` |',
  '| Example | `setLimit(30)` |',
);
const QR_FIXED = accordion(
  '| Methods | `CometChat.getConversation(conversationWith, conversationType)` |',
  '| Example | `setLimit(30)` |',
);
const QR_NO_NUMBER = accordion(
  '| Methods | `CometChat.getConversation(conversationWith, conversationType)` · `CometChat.notAMethodHere()` |',
  '| Example | `setLimit(limit)` |',
);
const BASE_FILES = {
  'README.md': 'docs\n',
  'sdk/javascript/public-page.mdx': QR_PAGE,
  'sdk/javascript/hidden-area.mdx': accordion('| A | `CometChat.sensitiveSecretCall()` · SECRET 77 |'),
  'sdk/javascript/2.0/old.mdx': accordion('| A | `CometChat.sensitiveOldCall()` |'),
};

/** A repository whose commits are written through a private index, so the work tree never changes. */
function makeRepo(prefix = 'quick-reference-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const g = (args, extra = {}) => execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...env, ...extra.env }, input: extra.input }).trim();
  g(['init', '-q', '-b', 'main']);
  let n = 0;
  const commit = (parents, files, message = 'change') => {
    const index = path.join(root, `index-${n += 1}`);
    const ienv = { env: { GIT_INDEX_FILE: index } };
    if (parents.length) g(['read-tree', parents[0]], ienv);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) g(['update-index', '--force-remove', file], ienv);
      else g(['update-index', '--add', '--cacheinfo', `100644,${g(['hash-object', '-w', '--stdin'], { input: text })},${file}`], ienv);
    }
    return g(['commit-tree', g(['write-tree'], ienv), ...parents.flatMap((p) => ['-p', p]), '-m', message]);
  };
  const merge = (base, head) => {
    const tree = g(['merge-tree', '--write-tree', base, head]).split('\n')[0];
    return g(['commit-tree', tree, '-p', base, '-p', head, '-m', 'test merge']);
  };
  const show = (rev, file) => g(['show', `${rev}:${file}`]);
  const files = (rev) => Object.fromEntries(g(['ls-tree', '-r', '--name-only', rev]).split('\n').filter(Boolean).map((f) => [f, show(rev, f) + '\n']));
  return { root, repo, g, commit, merge, show, files };
}

const classifier = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-reference-classifier-'));
  const file = path.join(dir, 'classify');
  fs.writeFileSync(file, `#!${process.execPath}\nlet s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const {items}=JSON.parse(s);`
    + `process.stdout.write(JSON.stringify({opaque:items.filter(i=>i.path.includes('hidden-area')||i.texts.some(t=>/SECRET|sensitive/i.test(t))).map(i=>i.id)}));});\n`);
  fs.chmodSync(file, 0o755);
  return file;
})();

/** The three artifacts captured at `rev`, as the maintainers' capture writes them. */
function capture(t, rev, extra = []) {
  const out = path.join(t.root, `capture-${rev}`);
  const r = spawnSync(process.execPath, [CLI, 'capture', '--repo', t.repo, '--source-ref', rev, '--classifier', classifier, '--out-dir', out, ...extra], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const read = (f) => fs.readFileSync(path.join(out, f), 'utf8');
  return { [BASELINE_PATH]: read('quick-reference-baseline.jsonl'), [ALLOWLIST_PATH]: read('quick-reference-allowlist.json'), [META_PATH]: read('quick-reference-baseline.meta.json') };
}

/** An entry moved to another artifact, with digests that agree with it: only the entry check can catch it. */
const repath = (entry, artifact, files) => ({ ...entry, artifact, sha256: sha256(files[artifact]), bootstrap: { ...entry.bootstrap, sha256: sha256(files[artifact]) } });

/** This check's anchor for artifacts `set`, bootstrapped at `c` from `boot` (the captured bytes). */
function anchorFor(set, c, boot = set, edit = (a) => a) {
  const sets = {};
  for (const [name, artifact] of Object.entries(SETS)) sets[name] = { artifact, sha256: sha256(set[artifact]), bootstrap: { commit: c, sha256: sha256(boot[artifact]) } };
  return `${JSON.stringify(edit({ version: 1, sets }), null, 2)}\n`;
}

/**
 * The shared history. `main` is M0 (pages, no anchor) then M1 (an unrelated change). Pull request 717 is C (the
 * capture) then D (the anchor), on M0. `merged`, `squashed` and `rebased` are `main` after each merge method;
 * the squash and rebase repositories don't hold C at all.
 */
let history = null;
function qrHistory() {
  if (history) return history;
  const t = makeRepo();
  const m0 = t.commit([], BASE_FILES, 'pages');
  const set = capture(t, m0);
  const c = t.commit([m0], set, 'capture');
  const anchor = anchorFor(set, c);
  const d = t.commit([c], { [ANCHOR_PATH]: anchor }, 'anchor');
  const m1 = t.commit([m0], { 'README.md': 'docs, again\n' }, 'unrelated');
  const merged = t.merge(m1, d);
  // Squash and rebase land the same tree without C: separate repositories that never saw it.
  const others = ['squash', 'rebase'].map((kind) => {
    const u = makeRepo(`quick-reference-${kind}-`);
    const um0 = u.commit([], BASE_FILES, 'pages');
    const um1 = u.commit([um0], { 'README.md': 'docs, again\n' }, 'unrelated');
    const tip = kind === 'squash' ? u.commit([um1], { ...set, [ANCHOR_PATH]: anchor }, 'squash')
      : u.commit([u.commit([um1], set, 'capture (rebased)')], { [ANCHOR_PATH]: anchor }, 'anchor (rebased)');
    return [kind, { t: u, landed: tip }];
  });
  // The set once the public page's failure is fixed, as a removal would commit it.
  const baseline = parseBaselineText(set[BASELINE_PATH]);
  const failing = check({ 'sdk/javascript/public-page.mdx': QR_PAGE }).failures[0].id;
  const reduced = serializeBaseline([...baseline.values()].filter((r) => r.id !== failing));
  const allowlist = parseAllowlistText(set[ALLOWLIST_PATH]);
  const number = check({ 'sdk/javascript/public-page.mdx': QR_PAGE }).numbers[0].id;
  const reducedAllowlist = serializeAllowlist([...allowlist.values()].filter((r) => r.id !== number));
  history = { t, m0, m1, c, d, merged, set, anchor, landings: { merge: { t, landed: merged }, ...Object.fromEntries(others) }, reduced, reducedAllowlist };
  return history;
}

const STDOUT = /^(quick_reference_trust_path=(base|bootstrap)|anchor_digest_mismatch quick-reference-[a-z]+ [0-9a-f]{64}|(baseline|allowlist) (new_failure|new_diagnostic|stale_exception|added_exception|altered_exception) [0-9a-f]{64}( sdk\/javascript\/public-page\.mdx:\d+)?)$/;
const STDERR = /^quick-reference: (nothing relevant changed|ok, \d+ failures match the baseline, \d+ numbers match the allowlist|\d+ violations|error [a-z_]+)$/;
const SEEDED = ['SENSITIVE', 'SECRET', 'sensitive', 'hidden-area', 'notAMethodHere', 'setLimit', '/tmp', '/var/'];

/** No seeded text, path, message or stack in any output, and every line in a fixed form. */
function assertSafe(r) {
  for (const text of [r.stdout, r.stderr]) {
    for (const word of SEEDED) assert.ok(!text.includes(word), `output leaked ${word}`);
    assert.doesNotMatch(text, /at \S+ \(|Error:|\.mdx:\d+:\d+/);
  }
  for (const line of r.stdout.split('\n').filter(Boolean)) assert.match(line, STDOUT);
  for (const line of r.stderr.split('\n').filter(Boolean)) assert.match(line, STDERR);
}

function job(t, { base, head, prHead, repository = BOOTSTRAP_PR.repository, pr = BOOTSTRAP_PR.number, args = null }) {
  const argv = args ?? ['--base', base, '--head', head, '--pr-head', prHead, '--repository', repository, '--pull-request', String(pr)];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, '--repo', t.repo, ...argv], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const r = { status: error ? error.code : 0, stdout, stderr };
      assertSafe(r);
      resolve(r);
    });
  });
}

/** Run the job for `prHead` against `base` through GitHub's test merge. */
const pr = (t, base, prHead, extra = {}) => job(t, { base, head: t.merge(base, prHead), prHead, ...extra });
const code = (r) => r.stderr.match(/error ([a-z_]+)/)?.[1] ?? (r.status === 0 ? 'ok' : 'violations');

// ------------------------------------------------------------------------------------------------- the job [CB5, CB11, CB12]

describe('the job', () => {
  it('checks the test merge: two parents, the base first and the event head second', async () => {
    const { t, m1, d } = qrHistory();
    const head = t.merge(m1, d);
    assert.equal((await job(t, { base: m1, head, prHead: d })).status, 0);
    for (const bad of [{ base: m1, head: d, prHead: d }, { base: d, head, prHead: d }, { base: m1, head, prHead: m1 }]) {
      const r = await job(t, bad);
      assert.equal(code(r), 'checkout_mismatch');
    }
    for (const args of [['--base', m1], ['--base', 'HEAD', '--head', head, '--pr-head', d, '--repository', 'cometchat/docs', '--pull-request', '717'],
      ['--base', m1, '--head', head, '--pr-head', d, '--repository', 'cometchat/docs', '--pull-request', '717', '--anchor', ANCHOR_PATH]]) {
      assert.equal(code(await job(t, { args })), 'invalid_arguments');
    }
  });
  it('runs from inside the checkout without --repo, as the workflow does', () => {
    const { t, m1, d } = qrHistory();
    const head = t.merge(m1, d);
    const r = spawnSync(process.execPath, [CLI, '--base', m1, '--head', head, '--pr-head', d, '--repository', 'cometchat/docs', '--pull-request', '717'], { encoding: 'utf8', cwd: t.repo });
    assertSafe(r);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'quick_reference_trust_path=bootstrap\n');
  });
  it('a pull request that changes nothing relevant passes before any trust data or compiler is read', async () => {
    const t = makeRepo();
    const base = t.commit([], { 'README.md': 'x\n' });
    const head = t.commit([base], { 'README.md': 'y\n' });
    const r = await pr(t, base, head, { pr: 12 });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, 'quick-reference: nothing relevant changed\n');
  });
  it('the unknown-method and default-30 fixtures exit 1 with no exception; a correct block exits 0 [CB5]', async () => {
    const t = makeRepo();
    const empty = { [BASELINE_PATH]: '', [ALLOWLIST_PATH]: serializeAllowlist([]) };
    const meta = `${JSON.stringify({ digests: { baseline: sha256(''), allowlist: sha256(empty[ALLOWLIST_PATH]) } })}\n`;
    const set = { ...empty, [META_PATH]: meta };
    const m0 = t.commit([], { 'README.md': 'x\n' });
    const c = t.commit([m0], set);
    const d = t.commit([c], { [ANCHOR_PATH]: anchorFor(set, c) });
    const builder = '| Request builder | `CometChat.ConversationsRequestBuilder` — configure with `.setLimit()`; then `.build()` → `.fetchNext()` |';
    const at = (text) => pr(t, m0, t.commit([d], { 'sdk/javascript/p.mdx': text }));
    assert.equal(code(await at(accordion(builder, '| Constraints | `setLimit(limit: number)` is required; maximum 50 |'))), 'ok');
    assert.equal(code(await at(accordion(builder, '| Constraints | `setLimit()` default is 30; maximum 50 |'))), 'violations');
    assert.equal(code(await at(accordion(builder, '| Methods | `CometChat.notAMethodHere()` |'))), 'violations');
  });
  it('capture fails closed without a valid classifier', () => {
    const { t, m0 } = qrHistory();
    const bad = path.join(t.root, 'bad-classifier');
    fs.writeFileSync(bad, '#!/bin/sh\necho nope\n');
    fs.chmodSync(bad, 0o755);
    for (const c of [[], ['--classifier', bad], ['--classifier', path.join(t.root, 'missing')]]) {
      const r = spawnSync(process.execPath, [CLI, 'capture', '--repo', t.repo, '--source-ref', m0, '--out-dir', path.join(t.root, 'x'), ...c], { encoding: 'utf8' });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^quick-reference: error (invalid_arguments|classifier_failed)\n$/);
    }
  });
  it('a capture is deterministic, hides classified records, and omits old-version folders', () => {
    const { t, m0, set } = qrHistory();
    assert.deepEqual(capture(t, m0), set);
    const baseline = parseBaselineText(set[BASELINE_PATH]);
    assert.ok([...baseline.values()].every((r) => !JSON.stringify(r).includes('hidden') && !JSON.stringify(r).includes('2.0/')));
    assert.ok([...baseline.values()].some((r) => !Object.hasOwn(r, 'file')), 'an opaque record');
    assert.ok(![...parseAllowlistText(set[ALLOWLIST_PATH]).values()].some((r) => r.literal === '77' || r.context?.includes('SECRET')));
    const meta = JSON.parse(set[META_PATH]);
    assert.equal(meta.digests.baseline, sha256(set[BASELINE_PATH]));
    assert.equal(meta.digests.allowlist, sha256(set[ALLOWLIST_PATH]));
    assert.ok(!Object.hasOwn(meta, 'sdk') && !JSON.stringify(meta).includes(facts.version));
  });
});

// ------------------------------------------------------------------------------------------------- bootstrap path [CB14]

describe('bootstrap path (pull request 717 only)', () => {
  it('exact sets pass with nothing fetched; the path is logged', async () => {
    const { t, m1, d } = qrHistory();
    const r = await pr(t, m1, d);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^quick_reference_trust_path=bootstrap\n$/);
  });
  it('a resolved exception removed with its digest updated passes with C; without C it fails and asks for nothing else', async () => {
    const h = qrHistory();
    const { t, m1, d, c, set, reduced } = h;
    const files = { 'sdk/javascript/public-page.mdx': QR_FIXED.replace('`setLimit(30)`', '`setLimit(30)`'), [BASELINE_PATH]: reduced };
    const anchor = anchorFor({ ...set, [BASELINE_PATH]: reduced }, c, set);
    const head = t.commit([d], { ...files, [ANCHOR_PATH]: anchor });
    assert.equal(code(await pr(t, m1, head)), 'ok');
    // The same tree in a repository that never had C, with an origin that has other commits but not C.
    const u = makeRepo('quick-reference-lost-');
    const um0 = u.commit([], BASE_FILES);
    const origin = makeRepo('quick-reference-origin-');
    const elsewhere = origin.commit([], { 'other.txt': 'x\n' });
    origin.g(['update-ref', 'refs/heads/main', elsewhere]);
    u.g(['remote', 'add', 'origin', origin.repo]);
    const uhead = u.commit([um0], { ...set, ...files, [ANCHOR_PATH]: anchor });
    const r = await pr(u, um0, uhead);
    assert.equal(code(r), 'trusted_base_unavailable');
    // Nothing else came over: no other commit, no remote ref.
    assert.throws(() => u.g(['cat-file', '-e', `${elsewhere}^{commit}`]));
    assert.equal(u.g(['for-each-ref', 'refs/remotes']), '');
  });
  it('fails each broken anchor, artifact or identity', async () => {
    const { t, m0, m1, c, d, set } = qrHistory();
    const anchorEdit = (edit, boot = set, files = set) => t.commit([c], { ...files, [ANCHOR_PATH]: anchorFor(files, c, boot, edit) });
    const reducedSet = { ...set, [BASELINE_PATH]: qrHistory().reduced };
    // The allowlist at C differs from its bootstrap digest while the baseline needs C.
    const lyingC = t.commit([m0], { ...set, [ALLOWLIST_PATH]: serializeAllowlist([]) });
    const lying = t.commit([lyingC], { ...reducedSet, 'sdk/javascript/public-page.mdx': QR_FIXED, [ANCHOR_PATH]: anchorFor(reducedSet, lyingC, set) });
    const cases = {
      'artifact at C differs': [lying, 'trusted_anchor_mismatch'],
      'sha256 differs from the checked artifact': [anchorEdit((a) => ({ ...a, sets: { ...a.sets, 'quick-reference-baseline': { ...a.sets['quick-reference-baseline'], sha256: '0'.repeat(64) } } })), 'anchor_digest_mismatch'],
      'manifest digest differs from its bootstrap digest': [anchorEdit((a) => ({ ...a, sets: { ...a.sets, 'quick-reference-metadata': { ...a.sets['quick-reference-metadata'], bootstrap: { commit: c, sha256: '1'.repeat(64) } } } })), 'trusted_anchor_mismatch'],
      'manifest records other digests': [(() => {
        const meta = `${JSON.stringify({ digests: { baseline: '2'.repeat(64), allowlist: '3'.repeat(64) } })}\n`;
        const s = { ...set, [META_PATH]: meta };
        const cc = t.commit([m0], s);
        return t.commit([cc], { [ANCHOR_PATH]: anchorFor(s, cc) });
      })(), 'trusted_anchor_mismatch'],
      'two capture commits': [anchorEdit((a) => ({ ...a, sets: { ...a.sets, 'quick-reference-allowlist': { ...a.sets['quick-reference-allowlist'], bootstrap: { ...a.sets['quick-reference-allowlist'].bootstrap, commit: m0 } } } })), 'malformed_anchor'],
      'an extra entry': [anchorEdit((a) => ({ ...a, sets: { ...a.sets, extra: { ...a.sets['quick-reference-baseline'] } } })), 'malformed_anchor'],
      'a missing entry': [anchorEdit((a) => ({ ...a, sets: Object.fromEntries(Object.entries(a.sets).filter(([k]) => k !== 'quick-reference-allowlist')) })), 'trusted_anchor_missing'],
      're-pathed entry': [anchorEdit((a) => ({ ...a, sets: { ...a.sets, 'quick-reference-allowlist': repath(a.sets['quick-reference-allowlist'], BASELINE_PATH, set) } })), 'malformed_anchor'],
      'no anchor in the tree': [c, 'trusted_anchor_missing'],
    };
    const results = await Promise.all(Object.values(cases).map(([head]) => pr(t, m1, head)));
    Object.keys(cases).forEach((name, i) => assert.equal(code(results[i]), cases[name][1], name));
    // An added identity fails, with or without a matching new failure.
    const extra = { id: 'f'.repeat(64), kind: 'unknown_name', file: 'sdk/javascript/public-page.mdx', line: 1, reason: 'Existing Quick Reference name failure', owner: config.owner, diagnostics: [] };
    const grown = { ...set, [BASELINE_PATH]: serializeBaseline([...parseBaselineText(set[BASELINE_PATH]).values(), extra]) };
    const added = t.commit([d], { [BASELINE_PATH]: grown[BASELINE_PATH], [ANCHOR_PATH]: anchorFor(grown, c, set) });
    const r = await pr(t, m1, added);
    assert.equal(code(r), 'violations');
    assert.match(r.stdout, /^baseline added_exception f{64}$/m);
    const page2 = t.commit([d], { 'sdk/javascript/public-page.mdx': `${QR_PAGE}\n${accordion('| N | `CometChat.anotherMissing()` |')}` });
    assert.match((await pr(t, m1, page2)).stdout, /^baseline new_failure [0-9a-f]{64}$/m);
  });
  it('only pull request 717 of cometchat/docs may bootstrap', async () => {
    const { t, m1, d } = qrHistory();
    const [other, repo] = await Promise.all([pr(t, m1, d, { pr: 718 }), pr(t, m1, d, { repository: 'someone/docs' })]);
    assert.equal(code(other), 'trusted_anchor_missing');
    assert.equal(code(repo), 'trusted_anchor_missing');
  });
});

// ------------------------------------------------------------------------------------------------- base path [CB13]

describe('base path (after pull request 717 merges)', () => {
  for (const method of ['merge', 'squash', 'rebase']) {
    it(`after a ${method}: baseline-only failures pass, without the bootstrap commit`, async () => {
      const { t, landed } = qrHistory().landings[method];
      const head = t.commit([landed], { 'README.md': 'docs, third\n', 'sdk/javascript/new-page.mdx': '# New\n' });
      const r = await pr(t, landed, head, { pr: 900 });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^quick_reference_trust_path=base\n$/);
      if (method !== 'merge') assert.throws(() => t.g(['cat-file', '-e', `${qrHistory().c}^{commit}`]));
    });
  }
  it('fails each broken base anchor, branch copy or ratchet, for the baseline and the allowlist', async () => {
    const h = qrHistory();
    const { t, landed } = h.landings.squash;
    const set = h.set;
    const c = h.c;
    const anchorAt = (files, edit) => anchorFor(files, c, set, edit);
    const on = (base, files) => t.commit([base], files);
    const reducedSet = { ...set, [BASELINE_PATH]: h.reduced };
    const reducedAllowSet = { ...set, [ALLOWLIST_PATH]: h.reducedAllowlist };
    const removal = on(landed, { 'sdk/javascript/public-page.mdx': QR_FIXED, [BASELINE_PATH]: h.reduced, [ANCHOR_PATH]: anchorAt(reducedSet) });
    const allowRemoval = on(landed, { 'sdk/javascript/public-page.mdx': QR_NO_NUMBER, [ALLOWLIST_PATH]: h.reducedAllowlist, [ANCHOR_PATH]: anchorAt(reducedAllowSet) });
    const grownWith = (path, record) => (path === BASELINE_PATH
      ? serializeBaseline([...parseBaselineText(set[path]).values(), record])
      : serializeAllowlist([...parseAllowlistText(set[path]).values(), record]));
    const grownNames = `${QR_PAGE}${accordion('| N | `CometChat.anotherMissing()` |')}`;
    const newFailure = check({ 'sdk/javascript/public-page.mdx': grownNames }).failures.find((f) => f.texts[0] === 'CometChat.anotherMissing');
    const newBaseline = grownWith(BASELINE_PATH, {
      id: newFailure.id, kind: 'unknown_name', file: newFailure.file, line: newFailure.line, reason: 'Existing Quick Reference name failure', owner: config.owner, diagnostics: [],
    });
    const grownPage = `${QR_PAGE}${accordion('| N | `CometChat.anotherMissing()` · `setLimit(99)` |')}`;
    const newNumber = check({ 'sdk/javascript/public-page.mdx': grownPage }).numbers.find((n) => n.literal === '99');
    const newAllow = grownWith(ALLOWLIST_PATH, { id: newNumber.id, page: newNumber.page, context: newNumber.context, literal: '99', occurrence: newNumber.occurrence, reason: 'Existing number without a fact row', owner: config.owner, diagnostics: [] });
    const badBase = (files) => on(landed, files);
    const cases = {
      'malformed base anchor': [badBase({ [ANCHOR_PATH]: '{' }), 'malformed_anchor'],
      'base anchor with an extra entry': [badBase({ [ANCHOR_PATH]: anchorAt(set, (a) => ({ ...a, sets: { ...a.sets, extra: a.sets['quick-reference-baseline'] } })) }), 'malformed_anchor'],
      'base anchor re-pathed': [badBase({ [ANCHOR_PATH]: anchorAt(set, (a) => ({ ...a, sets: { ...a.sets, 'quick-reference-allowlist': repath(a.sets['quick-reference-allowlist'], META_PATH, set) } })) }), 'malformed_anchor'],
      'base artifact differs from its entry': [badBase({ [BASELINE_PATH]: h.reduced }), 'trusted_anchor_mismatch'],
      'base without one artifact': [badBase({ [ALLOWLIST_PATH]: null }), 'trusted_anchor_missing'],
    };
    const prCases = {
      'PR deletes the anchor': [{ [ANCHOR_PATH]: null }, 'anchor_changed'],
      'PR adds an entry': [{ [ANCHOR_PATH]: anchorAt(set, (a) => ({ ...a, sets: { ...a.sets, extra: a.sets['quick-reference-baseline'] } })) }, 'anchor_changed'],
      'PR changes an artifact path': [{ [ANCHOR_PATH]: anchorAt(set, (a) => ({ ...a, sets: { ...a.sets, 'quick-reference-baseline': { ...a.sets['quick-reference-baseline'], artifact: 'scripts/llms/x.jsonl' } } })) }, 'anchor_changed'],
      'PR changes a bootstrap record': [{ [ANCHOR_PATH]: anchorAt(set, (a) => ({ ...a, sets: { ...a.sets, 'quick-reference-allowlist': { ...a.sets['quick-reference-allowlist'], bootstrap: { ...a.sets['quick-reference-allowlist'].bootstrap, sha256: '4'.repeat(64) } } } })) }, 'anchor_changed'],
      'PR changes a sha256 alone': [{ [ANCHOR_PATH]: anchorAt(reducedSet) }, 'anchor_digest_mismatch'],
      'PR changes the manifest and its entry': [{ [META_PATH]: '{"digests":{}}\n', [ANCHOR_PATH]: anchorAt({ ...set, [META_PATH]: '{"digests":{}}\n' }) }, 'trusted_anchor_mismatch'],
      'removal without the digest update': [{ 'sdk/javascript/public-page.mdx': QR_FIXED, [BASELINE_PATH]: h.reduced }, 'anchor_digest_mismatch'],
      'new violation, new exception, new digest (baseline)': [{ 'sdk/javascript/public-page.mdx': grownNames, [BASELINE_PATH]: newBaseline, [ANCHOR_PATH]: anchorAt({ ...set, [BASELINE_PATH]: newBaseline }) }, 'violations'],
      'new number, new record, new digest (allowlist)': [{ 'sdk/javascript/public-page.mdx': grownPage, [ALLOWLIST_PATH]: newAllow, [ANCHOR_PATH]: anchorAt({ ...set, [ALLOWLIST_PATH]: newAllow }) }, 'violations'],
    };
    const runs = [
      // The branch restores the set, so only the base can be at fault.
      ...Object.values(cases).map(([base]) => pr(t, base, on(base, { ...set, 'sdk/javascript/new-page.mdx': '# New\n' }), { pr: 901 })),
      ...Object.values(prCases).map(([files]) => pr(t, landed, on(landed, files), { pr: 902 })),
      // A base with an artifact but no anchor, for any number, 717 included.
      ...[717, 903].map((n) => {
        const u = makeRepo('quick-reference-noanchor-');
        const b = u.commit([], { ...BASE_FILES, [BASELINE_PATH]: set[BASELINE_PATH] });
        return pr(u, b, u.commit([b], { ...set, [ANCHOR_PATH]: h.anchor }), { pr: n });
      }),
      pr(t, landed, removal, { pr: 904 }),
      pr(t, landed, allowRemoval, { pr: 905 }),
    ];
    const results = await Promise.all(runs);
    const names = [...Object.keys(cases), ...Object.keys(prCases), 'artifact without anchor (717)', 'artifact without anchor (903)', 'baseline removal', 'allowlist removal'];
    const want = [...Object.values(cases).map((x) => x[1]), ...Object.values(prCases).map((x) => x[1]), 'trusted_anchor_missing', 'trusted_anchor_missing', 'ok', 'ok'];
    names.forEach((name, i) => assert.equal(code(results[i]), want[i], `${name}: ${results[i].stderr}${results[i].stdout}`));
    // Removed on the base, added back by a later pull request.
    const back = on(removal, { 'sdk/javascript/public-page.mdx': QR_PAGE, [BASELINE_PATH]: set[BASELINE_PATH], [ANCHOR_PATH]: anchorAt(set) });
    const r = await pr(t, removal, back, { pr: 906 });
    assert.equal(code(r), 'violations');
    assert.match(r.stdout, /^baseline added_exception [0-9a-f]{64}$/m);
  });
});

// ------------------------------------------------------------------------------------------------- the two anchors [CB16]

describe('the shared trust functions with two anchors', () => {
  const snippetAnchor = (artifact, text, commit, extra = {}) => `${JSON.stringify({ version: 1, sets: { snippets: { artifact, sha256: sha256(text), bootstrap: { commit, sha256: sha256(text) } }, ...extra } }, null, 2)}\n`;
  const SNIP = 'scripts/llms/snippet-baseline.jsonl';
  const SNIP_META = 'scripts/llms/snippet-baseline.meta.json';
  const setup = () => {
    const h = qrHistory();
    const t = makeRepo('quick-reference-two-');
    const m0 = t.commit([], BASE_FILES);
    const c = t.commit([m0], { ...h.set, [SNIP]: '', [SNIP_META]: '{}\n' });
    const both = { [ANCHOR_PATH]: anchorFor(h.set, c), [SNIPPET_ANCHOR]: snippetAnchor(SNIP, '', c) };
    const d = t.commit([c], both);
    return { h, t, m0, c, d, both };
  };
  const args = (t, base, prHead, pullRequest = 717) => ({ repo: t.repo, base, head: t.merge(base, prHead), repository: 'cometchat/docs', pullRequest });
  const snippets = (a) => trustFor({ ...a, set: 'snippets', trustFiles: [SNIP, SNIP_META] });
  const quick = (a) => trustedSets(a);
  const outcome = (f) => {
    try {
      return f().path;
    } catch (error) {
      return error instanceof SafeError ? error.code : 'internal_error';
    }
  };

  it('a call without an anchor path reads only snippet-bootstrap.json; with this path, only this file', () => {
    const { t, m0, d } = setup();
    const a = args(t, m0, d);
    assert.equal(trustPath(t.repo, m0), 'bootstrap');
    assert.equal(snippets(a).artifact, SNIP);
    assert.equal(quick(a).path, 'bootstrap');
    // Without this check's anchor, only this check fails.
    const noQuick = t.commit([d], { [ANCHOR_PATH]: null });
    assert.equal(outcome(() => snippets(args(t, m0, noQuick))), 'bootstrap');
    assert.equal(outcome(() => quick(args(t, m0, noQuick))), 'trusted_anchor_missing');
  });
  it('with a base that has neither, only one, or both anchors, each check takes the path its own file decides', () => {
    const { h, t, m0, c, d, both } = setup();
    const onlySnippets = t.commit([m0], { [SNIP]: '', [SNIP_META]: '{}\n', [SNIPPET_ANCHOR]: both[SNIPPET_ANCHOR] });
    const onlyQuick = t.commit([m0], { ...h.set, [ANCHOR_PATH]: both[ANCHOR_PATH] });
    const bothBase = t.merge(onlySnippets, onlyQuick);
    const branch = (base) => t.commit([base], { ...h.set, [SNIP]: '', [SNIP_META]: '{}\n', ...both, 'sdk/javascript/x.mdx': '# x\n' });
    const table = [[m0, 'bootstrap', 'bootstrap'], [onlySnippets, 'base', 'bootstrap'], [onlyQuick, 'bootstrap', 'base'], [bothBase, 'base', 'base']];
    for (const [base, snip, qr] of table) {
      const head = branch(base);
      assert.equal(outcome(() => snippets(args(t, base, head))), snip, `snippets on ${base}`);
      assert.equal(outcome(() => quick(args(t, base, head))), qr, `quick on ${base}`);
    }
    // Under another number, the check whose anchor the base lacks fails; the other is unaffected.
    const h1 = branch(onlySnippets);
    assert.equal(outcome(() => snippets(args(t, onlySnippets, h1, 12))), 'base');
    assert.equal(outcome(() => quick(args(t, onlySnippets, h1, 12))), 'trusted_anchor_missing');
    const h2 = branch(onlyQuick);
    assert.equal(outcome(() => quick(args(t, onlyQuick, h2, 12))), 'base');
    assert.equal(outcome(() => snippets(args(t, onlyQuick, h2, 12))), 'trusted_anchor_missing');
    assert.ok(c && d);
  });
  it('a missing or malformed anchor of this check fails it on both paths and in the base; C2.1 is unchanged', () => {
    const { h, t, m0, d, both } = setup();
    const onQuickBase = t.commit([m0], { ...h.set, [ANCHOR_PATH]: both[ANCHOR_PATH] });
    for (const [base, from] of [[m0, d], [onQuickBase, onQuickBase]]) {
      for (const text of [null, '{']) {
        const head = t.commit([from], { [ANCHOR_PATH]: text, [SNIP]: '', [SNIP_META]: '{}\n', [SNIPPET_ANCHOR]: both[SNIPPET_ANCHOR] });
        const got = outcome(() => quick(args(t, base, head)));
        assert.ok(['trusted_anchor_missing', 'malformed_anchor', 'anchor_changed'].includes(got), got);
        assert.equal(outcome(() => snippets(args(t, base, head))), 'bootstrap');
      }
    }
    const malformedBase = t.commit([m0], { ...h.set, [ANCHOR_PATH]: '{' });
    assert.equal(outcome(() => quick(args(t, malformedBase, t.commit([malformedBase], { 'sdk/javascript/x.mdx': '# x\n' }), 12))), 'malformed_anchor');
  });
  it('entries in the other file grant nothing: C2.1\'s anchor naming these sets, or this anchor naming `snippets`', () => {
    const { h, t, m0, c } = setup();
    const quickEntries = JSON.parse(anchorFor(h.set, c)).sets;
    const crossed = t.commit([c], { [SNIPPET_ANCHOR]: snippetAnchor(SNIP, '', c, quickEntries) });
    assert.equal(outcome(() => quick(args(t, m0, crossed))), 'trusted_anchor_missing');
    const withSnippets = t.commit([c], {
      [ANCHOR_PATH]: anchorFor(h.set, c, h.set, (a) => ({ ...a, sets: { ...a.sets, snippets: { artifact: SNIP, sha256: sha256(''), bootstrap: { commit: c, sha256: sha256('') } } } })),
    });
    assert.equal(outcome(() => quick(args(t, m0, withSnippets))), 'malformed_anchor');
    assert.equal(outcome(() => snippets(args(t, m0, withSnippets))), 'trusted_anchor_missing');
  });
});

// ------------------------------------------------------------------------------------------------- the workflow and the code [CB7, CB11, CB14, CB16]

describe('workflow and code', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/docs-snippets.yml'), 'utf8');
  const sources = ['check-quick-reference.mjs', 'read-typings.mjs', 'print-signatures.mjs'].map((f) => [f, fs.readFileSync(path.join(HERE, f), 'utf8')]);
  it('the second step follows Check with the same five values, and the tooling tests include this file', () => {
    const steps = workflow.split('      - name: ');
    const names = steps.slice(1).map((s) => s.split('\n')[0]);
    assert.deepEqual(names.slice(-2), ['Check', 'Quick Reference check']);
    const step = steps.at(-1);
    assert.doesNotMatch(step, /\bif:|\$\{\{/);
    assert.match(step, /node scripts\/llms\/check-quick-reference\.mjs --base "\$\(git rev-parse HEAD\^1\)" --head "\$\(git rev-parse HEAD\)" \\\n {12}--pr-head "\$PR_HEAD" --repository "\$REPOSITORY" --pull-request "\$PR_NUMBER"\n/);
    assert.ok(steps.find((s) => s.startsWith('Tooling tests')).includes('scripts/llms/quick-reference.test.mjs'));
  });
  it('no secret, variable, default SHA, digest, SDK version or second PR identity in the workflow or the scripts', () => {
    for (const [name, text] of [['workflow', workflow], ...sources]) {
      assert.doesNotMatch(text, /\b[0-9a-f]{40}\b|\b[0-9a-f]{64}\b/, name);
      assert.doesNotMatch(text, /secrets\.|vars\./, name);
      assert.ok(!text.includes(facts.version), `${name} names the SDK version`);
      assert.ok(!/\b717\b/.test(text), `${name} repeats the PR identity`);
    }
    assert.match(sources[0][1], /import \{[^}]*\btrustFor\b[^}]*\} from '\.\/run-docs-snippets\.mjs'/s);
    assert.doesNotMatch(sources[0][1], /function (trustFor|trustPath|ensureCommit|checkBranchAnchor)\b/);
  });
  it('neither CLI accepts a flag that selects an anchor; the anchor path is a constant', () => {
    assert.throws(() => parseArgs(['--anchor', 'x']), { code: 'invalid_arguments' });
    assert.equal(ANCHOR_PATH, 'scripts/llms/quick-reference-bootstrap.json');
  });
  it('the shared runner\'s own calls still pass no anchor path', () => {
    const runner = fs.readFileSync(path.join(HERE, 'run-docs-snippets.mjs'), 'utf8');
    assert.match(runner, /out\.write\(`trust_path=\$\{trustPath\(repo, options\.base\)\}\\n`\);/);
    assert.match(runner, /const trust = trustFor\(\{ \.\.\.options, repo, set: SNIPPETS_SET, trustFiles: \[BASELINE_PATH, META_PATH\] \}\);/);
  });
  it('the committed artifacts agree with the committed anchor, when they exist', () => {
    const anchorFile = path.join(ROOT, ANCHOR_PATH);
    if (!fs.existsSync(anchorFile)) return;
    const anchor = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
    assert.deepEqual(Object.keys(anchor.sets).sort(), Object.keys(SETS).sort());
    for (const [name, artifact] of Object.entries(SETS)) assert.equal(anchor.sets[name].sha256, sha256(fs.readFileSync(path.join(ROOT, artifact))), name);
    assert.equal(anchor.sets['quick-reference-metadata'].sha256, anchor.sets['quick-reference-metadata'].bootstrap.sha256);
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, META_PATH), 'utf8'));
    assert.equal(meta.digests.baseline, anchor.sets['quick-reference-baseline'].bootstrap.sha256);
    assert.equal(meta.digests.allowlist, anchor.sets['quick-reference-allowlist'].bootstrap.sha256);
    parseBaselineText(fs.readFileSync(path.join(ROOT, BASELINE_PATH), 'utf8'));
    parseAllowlistText(fs.readFileSync(path.join(ROOT, ALLOWLIST_PATH), 'utf8'));
    assert.ok(compareBaselines);
  });
});
