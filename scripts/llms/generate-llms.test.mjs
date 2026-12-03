// node --test scripts/llms/generate-llms.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, collectSections, oneLine, build } from './generate-llms.mjs';

const SCRIPT = fileURLToPath(new URL('./generate-llms.mjs', import.meta.url));

test('parseFrontmatter reads quoted, plain and block values', () => {
  const fm = parseFrontmatter([
    '---',
    'title: "Say \\"hi\\""',
    "sidebarTitle: 'It''s here'",
    'description: >-',
    '  first line',
    '  second line',
    'openapi: post /users',
    'noindex: true',
    '---',
    'body',
  ].join('\n'));
  assert.equal(fm.title, 'Say "hi"');
  assert.equal(fm.sidebarTitle, "It's here");
  assert.equal(fm.description, 'first line second line');
  assert.equal(fm.openapi, 'post /users');
  assert.equal(fm.noindex, 'true');
  assert.deepEqual(parseFrontmatter('no frontmatter'), {});
});

test('oneLine collapses whitespace and truncates on a word', () => {
  assert.equal(oneLine('a\n  b'), 'a b');
  const long = oneLine('word '.repeat(100), 50);
  assert.ok(long.length <= 50 && long.endsWith('…'), long);
});

test('collectSections keeps the default version, strips U+200E and blank groups', () => {
  const nav = { products: [{ product: 'P', tabs: [{ tab: 'T', dropdowns: [{ dropdown: 'D', versions: [
    { version: 'v2‎', groups: [{ group: ' ', pages: ['d/v2/a'] }] },
    { version: 'v1‎', default: true, groups: [{ group: 'G', pages: ['d/a', { group: 'Sub', pages: ['d/b'] }] }] },
  ] }] }] }] };
  const [s] = collectSections(nav);
  assert.deepEqual(s.trail, ['P', 'T', 'D']);
  assert.equal(s.version, 'v1');
  assert.deepEqual(s.pages, [{ page: 'd/a', group: 'G' }, { page: 'd/b', group: 'G › Sub' }]);
  assert.deepEqual(s.older, [{ version: 'v2', pages: [{ page: 'd/v2/a', group: '' }] }]);
});

// ---- fixture repo ----

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llms-'));
  const page = (p, fm, body = '') => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), `---\n${fm}\n---\n${body}\n`);
  };
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify({
    name: 'X', description: 'Docs for X.',
    openapi: ['api.json'],
    redirects: [{ source: '/old', destination: '/kit/a' }],
    navigation: { products: [
      { product: 'Home', hidden: true, tabs: [{ tab: 'AI', pages: ['agents'] }] },
      { product: 'Chat', tabs: [
        { tab: 'Kits', dropdowns: [{ dropdown: 'React', versions: [
          { version: 'v2', default: true, groups: [{ group: 'Start', pages: ['kit/a', 'kit/b'] }] },
          { version: 'v1', groups: [{ group: 'Start', pages: ['kit/v1/a'] }] },
        ] }] },
        { tab: 'APIs', groups: [{ group: 'Users', pages: ['api/create-user'] }] },
      ] },
    ] },
  }));
  fs.writeFileSync(path.join(root, 'api.json'), JSON.stringify({ paths: { '/users': { post: { summary: 'Create user', description: 'Creates a user.' } } } }));
  page('agents.mdx', 'title: "Agent skills"\ndescription: "Install skills."');
  page('kit/a.mdx', 'title: Kit A\ndescription: First page.');
  page('kit/b.mdx', 'title: Kit B\nnoindex: true');
  page('kit/v1/a.mdx', 'title: Old kit');
  page('api/create-user.mdx', 'openapi: post /users');
  page('kit/llms-react-v2.mdx', 'title: React v2 index\ndescription: idx', '- [A](/kit/a)\n- [A md](https://x.test/docs/kit/a.md)');
  page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/kit/llms-react-v2.md)');
  const config = {
    baseUrl: 'https://x.test/docs', title: 'X Docs', intro: ['Intro.'],
    startHere: 'Home > AI', splitProducts: ['Home'],
    indexes: { 'Chat > Kits > React': 'kit/llms-react-v2' }, optional: ['llms-index'],
  };
  return { root, page, config };
}

test('build writes an llms.txt with an H1, start-here, indexes and every current page in llms-full', () => {
  const { root, config } = fixture();
  const { llms, full, errors } = build(root, config);
  assert.deepEqual(errors, []);
  assert.match(llms, /^# X Docs\n\n> Docs for X\.\n/);
  assert.match(llms, /## Start here\n\n- \[Agent skills\]\(https:\/\/x\.test\/docs\/agents\.md\): Install skills\./);
  assert.match(llms, /- \[Kits › React v2 index\]\(https:\/\/x\.test\/docs\/kit\/llms-react-v2\.md\): First page\./);
  assert.match(llms, /OpenAPI spec: api\.json\]\(https:\/\/x\.test\/docs\/api\.json\)/);
  assert.match(full, /- \[Kit A\]\(https:\/\/x\.test\/docs\/kit\/a\.md\): First page\./);
  assert.match(full, /- \[Create user\]\(https:\/\/x\.test\/docs\/api\/create-user\.md\): Creates a user\./, 'OpenAPI pages take their title from the spec');
  assert.doesNotMatch(full, /kit\/b\.md/, 'noindex pages are left out');
  assert.match(full, /## Other versions[\s\S]*Chat › Kits › React v1\]\(https:\/\/x\.test\/docs\/kit\/v1\/a\.md\)/);
  assert.doesNotMatch(llms, /kit\/v1\//, 'llms.txt links current versions only');
});

test('build reports stale wiring and dead links', () => {
  const { root, page, config } = fixture();
  page('kit/llms-react-v2.mdx', 'title: idx', '- [gone](/kit/nope)\n- [moved](https://x.test/docs/old.md)\n- [shadowed](/kit/v1/a)');
  page('kit/llms-new-v1.mdx', 'title: new');
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs[0].dropdowns[0].versions.reverse().forEach((v) => { v.default = v.version === 'v1'; });
  docs.redirects.push({ source: '/kit/v1/a', destination: '/kit/a' });
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  const { errors } = build(root, { ...config, indexes: { ...config.indexes, 'Chat > Nope': 'kit/llms-react-v2' } });
  const has = (re) => assert.ok(errors.some((e) => re.test(e)), `${re} not in:\n${errors.join('\n')}`);
  has(/links \/kit\/nope, which has no page/);
  has(/links \/old\.md, which redirects to \/kit\/a/);
  has(/links \/kit\/v1\/a, which redirects to \/kit\/a/); // a redirect source that also has a page file
  has(/kit\/llms-new-v1 is not wired into llms\.txt/);
  has(/kit\/llms-new-v1 is not listed in llms-index\.mdx/);
  has(/kit\/llms-react-v2 indexes v2, but the current version of "Chat > Kits > React" is v1/);
  has(/"Chat > Nope" is not a section in docs\.json/);
});

test('--check fails when the committed files are stale and passes once regenerated', () => {
  const { root, config } = fixture();
  const cfg = path.join(root, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify(config));
  const run = (...a) => { try { execFileSync('node', [SCRIPT, '--root', root, '--config', cfg, ...a], { stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
  assert.equal(run('--check'), 1, 'missing files fail the check');
  assert.equal(run(), 0);
  assert.equal(run('--check'), 0);
  fs.writeFileSync(path.join(root, 'kit/a.mdx'), '---\ntitle: Kit A renamed\n---\n');
  assert.equal(run('--check'), 1, 'a title change makes the files stale');
  assert.equal(run(), 0);
  assert.equal(run('--check'), 0);
});

test('nav entries are listed as the page they serve: url frontmatter and redirects are followed', () => {
  const { root, page, config } = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs[1].groups[0].pages.push('api/github', 'api/auth-link', 'api/moved', 'api/broken');
  docs.redirects.push({ source: '/api/moved', destination: '/kit/a#anchor' }, { source: '/api/broken', destination: '/api/nowhere' });
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  page('api/github.mdx', 'title: GitHub\nurl: "https://github.com/x"');
  page('api/auth-link.mdx', 'title: Auth\nurl : "/kit/a"');
  page('api/moved.mdx', 'title: Moved');
  page('api/broken.mdx', 'title: Broken');
  const { full, errors, warnings } = build(root, config);
  assert.deepEqual(errors, []);
  assert.doesNotMatch(full, /github|auth-link|api\/moved|api\/broken/, 'link-only, redirected and dead entries are not listed as pages');
  assert.equal(full.match(/docs\/kit\/a\.md\)/g).length, 1, 'a page reached twice is listed once');
  assert.ok(warnings.some((w) => /\/api\/moved is in the navigation but docs\.json redirects it/.test(w)));
  assert.ok(warnings.some((w) => /\/api\/broken resolves to \/api\/nowhere, which has no page/.test(w)));
});

test('summary, start-here notes, section overrides, platform topics and the older-versions line', () => {
  const { root, config } = fixture();
  const { llms, full, errors } = build(root, {
    ...config,
    summary: 'Docs for every X product.',
    startHereNotes: { agents: 'Run `npx x add`.' },
    sectionAbout: { 'Chat > Kits > React': 'The React kit.' },
    platformTopics: ['kit/a', { page: 'old', label: 'Kit A again' }],
    llmsDescriptionMax: 12,
    olderVersions: 'Older versions are at the end of llms-full.txt.',
  });
  assert.deepEqual(errors, []);
  assert.match(llms, /^# X Docs\n\n> Docs for every X product\.\n/, 'the summary replaces docs.json description');
  assert.match(full, /^# X Docs: every page\n\n> Docs for every X product\.\n/);
  assert.match(llms, /\[Agent skills\]\(https:\/\/x\.test\/docs\/agents\.md\): Run `npx x…\n/, 'the note replaces the page description');
  assert.doesNotMatch(llms, /Install skills/);
  assert.match(llms, /React v2 index\]\(https:\/\/x\.test\/docs\/kit\/llms-react-v2\.md\): The React…/);
  const essentials = llms.split('## Platform essentials')[1]?.split('\n## ')[0] ?? '';
  assert.match(essentials, /\[Kit A\]\(https:\/\/x\.test\/docs\/kit\/a\.md\)/);
  assert.equal(essentials.match(/kit\/a\.md/g).length, 2, 'a redirected topic is listed as the page it serves');
  assert.match(essentials, /- \[Kit A again\]\(https:\/\/x\.test\/docs\/kit\/a\.md\)/, 'a topic label replaces the page title');
  assert.match(llms, /\[APIs\]\(https:\/\/x\.test\/docs\/api\/create-user\.md\): Creates a…/, 'llms.txt descriptions are capped');
  assert.match(full, /\[Create user\]\(https:\/\/x\.test\/docs\/api\/create-user\.md\): Creates a user\./, 'llms-full keeps full descriptions');
  assert.match(essentials, /OpenAPI spec: api\.json\]\(https:\/\/x\.test\/docs\/api\.json\)/, 'specs move into the essentials, with full URLs');
  assert.doesNotMatch(llms.split('## Optional')[1], /OpenAPI spec/);
  assert.match(llms, /## Older versions \(legacy\)\n\n- \[Older and beta versions\]\(https:\/\/x\.test\/docs\/llms-full\.txt\): Older versi…/);
});
