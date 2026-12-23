// node --test scripts/llms/check-doc-links.test.mjs
//
// Synthetic pages, navigation, redirects and indexes in throwaway Git repositories. No install needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gitSource, checkLinks, checkIndex, headingsOf, linksOf, resolveTarget, slugOf, eligiblePages,
} from './check-doc-links.mjs';
import { identifyFailures } from './snippet-baseline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T = '```';
const page = (...lines) => lines.join('\n');
const POLICY = JSON.parse(fs.readFileSync(path.join(HERE, 'snippet-check.config.json'), 'utf8'));
const INDEX = POLICY.index;

/** A throwaway repository holding `files`; returns its gitSource at the one commit. */
function repoWith(files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-links-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'files');
  return gitSource(repo, 'HEAD');
}

const DOCS = {
  navigation: { products: [{ product: 'Chat & Messaging', tabs: [{ tab: 'SDKs', dropdowns: [{ dropdown: 'JavaScript', versions: [
    { version: 'v4', default: true, groups: [{ group: 'Start', pages: ['sdk/javascript/a', 'sdk/javascript/b', 'sdk/javascript/hidden', 'sdk/javascript/noindex', 'sdk/javascript/elsewhere', 'sdk/reference/shared'] }] },
    { version: 'v3', groups: [{ group: 'Old', pages: ['sdk/javascript/3.0/old'] }] },
  ] }] }] }] },
  redirects: [{ source: '/sdk/javascript/moved', destination: '/sdk/javascript/a' }, { source: '/legacy/:slug*', destination: '/sdk/javascript/a' }],
};

const PAGES = {
  'docs.json': JSON.stringify(DOCS),
  'sdk/javascript/a.mdx': page('---', 'title: A', '---', '', '## Getting started', '', '## Repeat', '', '## Repeat', '', '## Pagination & Caching',
    '', '<a id="explicit-one"></a>', ''),
  'sdk/javascript/b.mdx': page('---', 'title: B', '---', '', '## Only heading', ''),
  'sdk/javascript/hidden.mdx': page('---', 'title: H', 'hidden: true', '---', ''),
  'sdk/javascript/noindex.mdx': page('---', 'title: N', 'noindex: true', '---', ''),
  'sdk/javascript/elsewhere.mdx': page('---', 'title: E', 'url: "https://example.com/elsewhere"', '---', ''),
  'sdk/javascript/3.0/old.mdx': page('# Old', ''),
  'sdk/reference/shared.mdx': page('---', 'title: Shared', '---', '', '## Entities', ''),
  'images/real.png': 'png',
};

const linkCheck = (text, extra = {}) => {
  const source = repoWith({ ...PAGES, ...extra, 'sdk/javascript/page.mdx': text });
  return checkLinks([{ path: 'sdk/javascript/page.mdx', text }], source);
};
const reasons = (failures) => failures.map((f) => `${f.reason} ${f.target}`);

// ------------------------------------------------------------------------------------------------- slugs

test('heading ids follow the rendered rule: case, punctuation, inline code, duplicates', () => {
  const cases = {
    'Getting started / integration': 'getting-started-/-integration',
    'AI, campaigns & webhooks': 'ai-campaigns-&-webhooks',
    'Hot path — usually no fetch needed': 'hot-path-—-usually-no-fetch-needed',
    'Action Messages (`action` Category)': 'action-messages-action-category',
    'Step 1 - Ingest documentation': 'step-1-ingest-documentation',
    'Pattern 1: Gate Access': 'pattern-1-gate-access',
    '1. Lifecycle Events': '1-lifecycle-events',
    'UI Kit Builder › Next.js': 'ui-kit-builder-›-next-js',
    "What's in the pack": 'what’s-in-the-pack',
    '**RUN\\_STARTED**': 'run_started',
    '`getHTML(editor: RichTextEditor): string`': 'gethtml-editor-richtexteditor--string',
    'Copy this into `<head>`': 'copy-this-into-<head>',
  };
  for (const [heading, id] of Object.entries(cases)) assert.equal(slugOf(heading), id, heading);
  const ids = headingsOf(page('## Repeat', '## Repeat', '## Repeat', '### Other')).map((h) => h.id);
  assert.deepEqual(ids, ['repeat', 'repeat-2', 'repeat-3', 'other']);
});

test('headings and links inside code, inline code, comments and frontmatter are ignored', () => {
  const text = page('---', 'title: "[x](/nowhere-front)"', '---', '## Real', `${T}md`, '## In code', '[x](/nowhere-fence)', T,
    'Inline `[x](/nowhere-inline)` code.', '{/* [x](/nowhere-comment) */}', '<!-- [x](/nowhere-html) -->',
    `${T}javascript const folded = "[x](/nowhere-folded)"; ${T}`, '[real](/sdk/javascript/b)');
  assert.deepEqual(headingsOf(text).map((h) => h.id), ['real']);
  assert.deepEqual(linksOf(text).map((l) => l.target), ['/sdk/javascript/b']);
});

// ------------------------------------------------------------------------------------------------- links

test('valid pages, anchors, encoded fragments, explicit ids and second duplicates pass', () => {
  const text = page('## Here', '', '[p](/sdk/javascript/a)', '[d](/docs/sdk/javascript/a#getting-started)', '[e](/sdk/javascript/a#pagination-%26-caching)',
    '[x](/sdk/javascript/a#explicit-one)', '[dup](/sdk/javascript/a#repeat-2)', '[self](#here)', '[rel](./b#only-heading)', '[sib](b)',
    '[ref][r]', '', '[r]: /sdk/reference/shared#entities', '<Card href="/sdk/javascript/b">x</Card>', "<Card href={'/sdk/javascript/a'}>x</Card>",
    '![img](/images/real.png)', '[ext](https://example.com/missing)', '[mail](mailto:someone@example.com)', '[q](/sdk/javascript/a?tab=1#repeat)');
  assert.deepEqual(reasons(linkCheck(text)), []);
});

test('a missing page, missing anchor, redirect source and missing asset each fail with their reason', () => {
  const text = page('# P', '[a](/sdk/javascript/nope)', '[b](/sdk/javascript/a#nope)', '[c](/sdk/javascript/moved)',
    '[d](/legacy/deep/path)', '![e](/images/missing.png)', '<Card href="/sdk/javascript/also-nope">x</Card>', '[f](#not-here)', '[g](/sdk/javascript/a#repeat-3)');
  assert.deepEqual(reasons(linkCheck(text)), [
    'missing_page /sdk/javascript/nope',
    'missing_anchor /sdk/javascript/a#nope',
    'redirect_source /sdk/javascript/moved',
    'redirect_source /legacy/deep/path',
    'missing_asset /images/missing.png',
    'missing_page /sdk/javascript/also-nope',
    'missing_anchor /sdk/javascript/page#not-here',
    'missing_anchor /sdk/javascript/a#repeat-3',
  ]);
});

test('a static template-string target gives the same result as the same target quoted', () => {
  const targets = ['/sdk/javascript/b', '/sdk/javascript/a#repeat-2', '/sdk/javascript/a#explicit-two', '/sdk/javascript/nope',
    '/sdk/javascript/a#nope', '/sdk/javascript/moved', '/images/missing.png'];
  const extra = { 'sdk/javascript/a.mdx': `${PAGES['sdk/javascript/a.mdx']}<div id={\`explicit-two\`}></div>\n` };
  const quoted = reasons(linkCheck(page('# P', ...targets.map((t) => `<Card href="${t}">x</Card>`)), extra));
  assert.deepEqual(quoted, ['missing_page /sdk/javascript/nope', 'missing_anchor /sdk/javascript/a#nope',
    'redirect_source /sdk/javascript/moved', 'missing_asset /images/missing.png']);
  assert.deepEqual(reasons(linkCheck(page('# P', ...targets.map((t) => `<Card href={\`${t}\`}>x</Card>`)), extra)), quoted);
  assert.deepEqual(reasons(linkCheck(page('# P', ...targets.map((t) => `<Card href={ \`${t}\` }>x</Card>`)), extra)), quoted);
  // A template with a substitution is not static; a template in inline code, a fence or a comment is not rendered.
  const ignored = page('# P', '<Card href={`/sdk/javascript/${name}`}>x</Card>', 'Inline `<Card href={`/nowhere-inline`}>` code.',
    `${T}jsx`, '<Card href={`/nowhere-fence`}>x</Card>', T, '{/* <Card href={`/nowhere-comment`}>x</Card> */}');
  assert.deepEqual(linksOf(ignored), []);
});

test('a static template-string attribute whose expression runs over several lines is read like the quoted form', () => {
  // The round 2 example: the expression's braces and the template are on separate lines.
  const example = page('# P', '<Card href={', '  `/missing`', '}>x</Card>');
  assert.deepEqual(reasons(linkCheck(example)), ['missing_page /missing']);
  assert.deepEqual(reasons(linkCheck(page('# P', '<Card href={', '  "/missing"', '}>x</Card>'))), ['missing_page /missing']);
  assert.deepEqual(linksOf(example).map((l) => [l.target, l.line]), [['/missing', 2]]);

  const targets = ['/sdk/javascript/b', '/sdk/javascript/a#repeat-2', '/sdk/javascript/a#explicit-two', '/sdk/javascript/a#explicit-three',
    '/sdk/javascript/nope', '/sdk/javascript/a#nope', '/sdk/javascript/moved', '/images/missing.png'];
  const ids = (q) => `<div id={${q}explicit-two${q}}></div>\n<div\n  id={\n    ${q}explicit-three${q}\n  }\n></div>\n`;
  const expected = ['missing_page /sdk/javascript/nope', 'missing_anchor /sdk/javascript/a#nope',
    'redirect_source /sdk/javascript/moved', 'missing_asset /images/missing.png'];
  for (const q of ['"', '`']) {
    const extra = { 'sdk/javascript/a.mdx': `${PAGES['sdk/javascript/a.mdx']}${ids(q)}` };
    const forms = [
      (t) => `<Card href={\n  ${q}${t}${q}\n}>x</Card>`,
      (t) => `<Card\n  href={${q}${t}${q}}\n>x</Card>`,
      (t) => `<Card\n  href =\n  {\n\t${q}${t}${q}\n  }\n>x</Card>`,
    ];
    for (const form of forms) assert.deepEqual(reasons(linkCheck(page('# P', ...targets.map(form)), extra)), expected, `${q} ${form('/t')}`);
  }

  // Over several lines, a substitution, a fence, a comment or a non-attribute context still keeps a template out.
  const ignored = page('# P', '<Card href={', '  `/sdk/javascript/${name}`', '}>x</Card>',
    `${T}jsx`, '<Card href={', '  `/nowhere-fence`', '}>x</Card>', T,
    '{/* <Card href={', '  `/nowhere-comment`', '}>x</Card> */}',
    'Write it as {', '`/nowhere-inline`', '} in prose.', 'A sum a +', '`/nowhere-sum`', '} here.');
  assert.deepEqual(linksOf(ignored), []);
});

test('a missing or broken docs.json fails closed', () => {
  for (const docs of [null, '{ not json']) {
    const files = { ...PAGES };
    if (docs === null) delete files['docs.json'];
    else files['docs.json'] = docs;
    const source = repoWith(files);
    assert.throws(() => checkLinks([{ path: 'sdk/javascript/a.mdx', text: '[x](/a)' }], source), (e) => e.code === 'invalid_docs_json');
  }
});

test('targets normalize: /docs prefix, relative paths, trailing slash and percent-encoding', () => {
  assert.equal(resolveTarget('/docs/sdk/javascript/a/', 'sdk/javascript/x.mdx').normalized, '/sdk/javascript/a');
  assert.equal(resolveTarget('../reference/shared#Entities', 'sdk/javascript/x.mdx').normalized, '/sdk/reference/shared#Entities');
  assert.equal(resolveTarget('#a%20b', 'sdk/javascript/x.mdx').normalized, '/sdk/javascript/x#a b');
  assert.equal(resolveTarget('https://example.com', 'sdk/javascript/x.mdx'), null);
});

// ------------------------------------------------------------------------------------------------- link identities

const linkIds = (text, file = 'sdk/javascript/page.mdx') => identifyFailures({ blocks: [], folded: [], errors: [], links: linkCheck(text).map((l) => ({ ...l, file })) })
  .map((f) => f.id);

test('link identities ignore lines, keep multiplicity, and depend on page, reason and target', () => {
  const one = linkIds(page('[a](/sdk/javascript/nope)'));
  const moved = linkIds(page('# Title', '', 'New prose above.', '', 'Text [other text](/sdk/javascript/nope) here.'));
  assert.deepEqual(moved, one);
  const two = linkIds(page('[a](/sdk/javascript/nope)', '[b](/sdk/javascript/nope)'));
  assert.equal(new Set(two).size, 2);
  assert.ok(two.includes(one[0]));
  assert.notDeepEqual(linkIds(page('[a](/sdk/javascript/nope2)')), one);
  assert.notDeepEqual(linkIds(page('[a](/sdk/javascript/nope)'), 'sdk/javascript/other.mdx'), one);
});

// ------------------------------------------------------------------------------------------------- index

const entry = (p, title = p) => `- [${title}](${INDEX.baseUrl}/${p}.md): about ${title}`;
const ELIGIBLE = ['sdk/javascript/a', 'sdk/javascript/b', 'sdk/reference/shared'];
const fullIndex = (pages = ELIGIBLE, extra = []) => page('# JavaScript SDK', '', 'Summary.', '', '## Rules', '', '- rule', '', '## Facts', '', '- fact', '',
  '## Pages', '', '### Start', ...pages.map((p) => entry(p)), '', ...extra, '## Elsewhere', '', entry('ui-kit/react/overview'), '');
const indexCheck = (text) => checkIndex(repoWith({ ...PAGES, [INDEX.path]: text }), INDEX);

test('the policy URL base is the generator base URL', () => {
  const generator = JSON.parse(fs.readFileSync(path.join(HERE, 'llms.config.json'), 'utf8'));
  assert.equal(INDEX.baseUrl, generator.baseUrl);
});

test('no index: not applicable, no failure', () => {
  assert.deepEqual(checkIndex(repoWith(PAGES), INDEX), { applicable: false, failures: [] });
});

test('eligible pages: current version, minus hidden, noindex and link-only; shared references included', () => {
  assert.deepEqual(eligiblePages(DOCS, repoWith(PAGES), INDEX), ELIGIBLE);
  const hiddenDocs = JSON.parse(JSON.stringify(DOCS));
  hiddenDocs.navigation.products[0].tabs[0].dropdowns[0].hidden = true;
  assert.deepEqual(eligiblePages(hiddenDocs, repoWith(PAGES), INDEX), []);
});

test('a complete index passes, with titles holding escaped brackets', () => {
  assert.deepEqual(indexCheck(fullIndex()), { applicable: true, failures: [] });
  const escaped = fullIndex().replace(`[sdk/javascript/b]`, '[B \\[beta\\]]');
  assert.deepEqual(indexCheck(escaped).failures, []);
});

test('a missing eligible page fails, also a shared reference and also when listed under another section', () => {
  const r = indexCheck(fullIndex(['sdk/javascript/a', 'sdk/javascript/b']));
  assert.deepEqual(r.failures.map((f) => `${f.reason} ${f.subject}`), ['index_missing_page sdk/reference/shared']);
  const elsewhere = fullIndex(['sdk/javascript/a', 'sdk/reference/shared']).replace('## Elsewhere\n', `## Elsewhere\n${entry('sdk/javascript/b')}\n`);
  assert.deepEqual(indexCheck(elsewhere).failures.map((f) => f.subject), ['sdk/javascript/b']);
});

test('each malformed form fails once with index_malformed', () => {
  const good = fullIndex();
  const forms = {
    noPages: good.replace('## Pages', '## Contents'),
    twoPages: `${good}\n## Pages\n${entry('sdk/javascript/a')}\n`,
    prose: good.replace('### Start\n', '### Start\nSome prose in the section.\n'),
    noMd: good.replace(`${INDEX.baseUrl}/sdk/javascript/a.md`, `${INDEX.baseUrl}/sdk/javascript/a`),
    otherHost: good.replace(`${INDEX.baseUrl}/sdk/javascript/a.md`, 'https://elsewhere.example.com/docs/sdk/javascript/a.md'),
    twice: good.replace('### Start\n', `### Start\n${entry('sdk/javascript/a')}\n`),
    notUtf8: Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]),
  };
  for (const [name, text] of Object.entries(forms)) {
    const r = indexCheck(text);
    assert.equal(r.failures.length, 1, name);
    assert.equal(r.failures[0].reason, 'index_malformed', name);
  }
});

test('index identities: one per missing page, stable across order and titles; one per malformed file', () => {
  const ids = (text) => identifyFailures({ blocks: [], folded: [], errors: [], index: indexCheck(text).failures }).map((f) => f.id);
  const missing = ids(fullIndex(['sdk/javascript/a', 'sdk/javascript/b']));
  assert.equal(missing.length, 1);
  assert.deepEqual(ids(page('Intro line', '', fullIndex(['sdk/javascript/b', 'sdk/javascript/a']).replace('about', 'all about'))), missing);
  const good = fullIndex();
  const malformed = [good.replace('## Pages', '## Contents'), good.replace('### Start\n', '### Start\nprose\n'), `${good}\n## Pages\n`].map(ids);
  assert.equal(new Set(malformed.flat()).size, 1);
  assert.notEqual(malformed[0][0], missing[0]);
});
