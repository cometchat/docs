// node --test scripts/llms/generate-llms.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, collectSections, collectPlatformPages, oneLine, withoutPhrases, build, fullFileState, registeredOutputs } from './generate-llms.mjs';
import { checkCorpus, checkServedFile } from './check-full-corpus.mjs';
import { validateFacts, formatFact } from './facts.mjs';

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
    startHere: 'Home > AI', splitProducts: ['Home'], hiddenSections: { 'Home > AI': 'include' },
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

test('keeps legacy maintenance links out of the current product sections', () => {
  const { root, page, config } = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs.push({ tab: 'Dashboard', pages: [
    'dashboard/webhooks-legacy', 'dashboard/webhooks', 'dashboard/widgets-legacy',
  ] });
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  page('dashboard/webhooks-legacy.mdx', 'title: Legacy webhooks');
  page('dashboard/webhooks.mdx', 'title: Current webhooks');
  page('dashboard/widgets-legacy.mdx', 'title: Legacy widgets');
  const maintenancePages = ['dashboard/webhooks-legacy', 'dashboard/widgets-legacy'];
  const { llms, full, errors } = build(root, { ...config, maintenancePages });
  assert.deepEqual(errors, []);
  const [current, maintenance] = full.split('## Legacy maintenance');
  assert.match(current, /Current webhooks/);
  assert.match(llms, /dashboard\/webhooks\.md/);
  for (const p of maintenancePages) {
    assert.ok(!llms.includes(p), p);
    assert.ok(!current.includes(p), p);
    assert.ok(maintenance.includes(p + '.md'), p);
  }
  assert.ok(build(root, { ...config, maintenancePages: ['dashboard/missing'] })
    .errors.some((error) => error.includes('maintenancePages: /dashboard/missing')));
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
  assert.equal(run('--check'), 2, 'missing files are reported as stale (exit 2)');
  assert.equal(run(), 0);
  assert.equal(run('--check'), 0);
  fs.writeFileSync(path.join(root, 'kit/a.mdx'), '---\ntitle: Kit A renamed\n---\n');
  assert.equal(run('--check'), 2, 'a title change makes the files stale (exit 2), not broken');
  assert.equal(run(), 0);
  assert.equal(run('--check'), 0);
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.redirects = [...(docs.redirects ?? []), { source: '/api/create-user', destination: '/kit/a' }];
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  assert.equal(run('--check'), 1, 'a structural error exits 1, even when the files are also stale');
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
  const { full, errors, warnings } = build(root, { ...config, redirectedNavAllowed: ['/api/moved', '/api/broken'] });
  assert.deepEqual(errors, []);
  assert.doesNotMatch(full, /github|auth-link|api\/moved|api\/broken/, 'link-only, redirected and dead entries are not listed as pages');
  assert.equal(full.match(/docs\/kit\/a\.md\)/g).length, 1, 'a page reached twice is listed once');
  assert.ok(warnings.some((w) => /\/api\/moved is in the navigation but docs\.json redirects it/.test(w)), 'an allowed redirected nav page only warns');
  assert.ok(warnings.some((w) => /\/api\/broken resolves to \/api\/nowhere, which has no page/.test(w)));

  const strict = build(root, config).errors;
  assert.equal(strict.filter((e) => /\/api\/moved is in the navigation but docs\.json redirects it to \/kit\/a#anchor, so readers never see it/.test(e)).length, 1, 'a redirected nav page is an error, reported once');
  const stale = build(root, { ...config, redirectedNavAllowed: ['/api/moved', '/api/broken', 'kit/a'] }).errors;
  assert.ok(stale.some((e) => /redirectedNavAllowed: \/kit\/a is not redirected in docs\.json: remove it/.test(e)), stale.join('\n'));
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
  assert.match(full, /^---\ntitle: "X Docs: every page"\ndescription: "Docs for every X product\."\n---\n/);
  assert.match(llms, /\[Agent skills\]\(https:\/\/x\.test\/docs\/agents\.md\): Run `npx x add`\.\n/, 'the note replaces the page description and is not capped');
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
  assert.match(llms, /## Older versions \(legacy\)\n\n- \[Older and beta versions\]\(https:\/\/x\.test\/docs\/llms-pages\.md\): Older versi…/);
});

test('llms-full.txt is left to Mintlify and never linked: a committed one fails the check', () => {
  const { root, config } = fixture();
  let r = build(root, config);
  assert.deepEqual(r.errors, []);
  assert.equal(r.pagesFile, 'llms-pages.mdx');
  assert.match(r.llms, /\[Every page, current versions \(llms-pages\.md\)\]\(https:\/\/x\.test\/docs\/llms-pages\.md\)/);
  assert.doesNotMatch(r.llms, /llms-full/, 'llms.txt does not point agents at the 10 MB+ corpus');
  assert.doesNotMatch(r.full, /llms-full/, 'llms-pages does not mention it either');
  fs.writeFileSync(path.join(root, 'llms-full.txt'), 'an index');
  r = build(root, config);
  assert.ok(r.errors.some((e) => /llms-full\.txt at the repo root overrides Mintlify's full-text corpus/.test(e)), r.errors.join('\n'));
});

test('the main script writes llms-pages.mdx (an MDX page) and never llms-full.txt', () => {
  const { root, config } = fixture();
  const cfg = path.join(root, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify(config));
  execFileSync('node', [SCRIPT, '--root', root, '--config', cfg], { stdio: 'pipe' });
  const page = fs.readFileSync(path.join(root, 'llms-pages.mdx'), 'utf8');
  assert.match(page, /^---\ntitle: ".+: every page"\ndescription: ".+"\n---\n/);
  assert.doesNotMatch(page, /^# /m, 'Mintlify adds the H1 itself');
  assert.ok(!fs.existsSync(path.join(root, 'llms-full.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'llms-pages.txt')));
  // the page is not mistaken for a product index on the next run
  execFileSync('node', [SCRIPT, '--root', root, '--config', cfg, '--check'], { stdio: 'pipe' });
});

test('fullCorpus samples must stay true to their pages', () => {
  const { root, config } = fixture();
  const ok = { ...config, fullCorpus: { samples: [{ page: 'kit/a', text: 'kit body line' }] } };
  fs.writeFileSync(path.join(root, 'kit/a.mdx'), '---\ntitle: Kit A\n---\nkit body line\n');
  assert.deepEqual(build(root, ok).errors, []);
  fs.writeFileSync(path.join(root, 'kit/a.mdx'), '---\ntitle: Kit A\n---\nrewritten\n');
  assert.ok(build(root, ok).errors.some((e) => /sample text is no longer on \/kit\/a/.test(e)));
  const gone = { ...config, fullCorpus: { samples: [{ page: 'kit/gone', text: 'x' }] } };
  assert.ok(build(root, gone).errors.some((e) => /sample page \/kit\/gone has no page/.test(e)));
});

test('checkCorpus accepts the full text and rejects a page index', () => {
  const fc = { minBytes: 100, samples: [{ page: 'a', text: 'const x = sendMessage(msg);' }, { page: 'b', text: 'Select App Router.' }] };
  const full = 'x'.repeat(200) + '\nconst x = sendMessage(msg);\nSelect App Router.\n';
  assert.deepEqual(checkCorpus(full, fc), []);
  const index = '- [A](https://x/a.md): A page.\n';
  const problems = checkCorpus(index, fc);
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems[0], /below 100/);
  assert.match(problems[1], /lacks the body of \/a/);
});

test('check-full-corpus.mjs exits 1 on an index and 0 on a full corpus', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-'));
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ baseUrl: 'https://x.test', fullCorpus: { minBytes: 50, samples: [{ page: 'a', text: 'body line A' }] } }));
  const CHECK = fileURLToPath(new URL('./check-full-corpus.mjs', import.meta.url));
  const run = (file) => { try { execFileSync('node', [CHECK, '--config', cfg, '--file', file], { stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
  fs.writeFileSync(path.join(dir, 'full.txt'), 'y'.repeat(60) + '\nbody line A\n');
  fs.writeFileSync(path.join(dir, 'index.txt'), '- [A](https://x/a.md)\n');
  assert.equal(run(path.join(dir, 'full.txt')), 0);
  assert.equal(run(path.join(dir, 'index.txt')), 1);
});

test('a brace or angle bracket in a description fails the check (it would break the MDX page)', () => {
  const { root, config } = fixture();
  fs.writeFileSync(path.join(root, 'kit/a.mdx'), '---\ntitle: Kit A\ndescription: "Use <Chat/> with {props}"\n---\nbody\n');
  assert.ok(build(root, config).errors.some((e) => /breaks MDX/.test(e)));
});

test('every hidden section is listed in hiddenSections: include keeps it, exclude drops it, unlisted or stale fails', () => {
  const { root, config } = fixture();
  const { errors: unlisted } = build(root, { ...config, hiddenSections: {} });
  assert.ok(unlisted.some((e) => /"Home > AI" is hidden in docs\.json: add it to hiddenSections/.test(e)));
  const { errors: stale } = build(root, { ...config, hiddenSections: { 'Home > AI': 'include', 'Chat > APIs': 'include' } });
  assert.ok(stale.some((e) => /hiddenSections: "Chat > APIs" is not a hidden section/.test(e)));
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs[1].hidden = true;
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  const { full, errors } = build(root, { ...config, hiddenSections: { 'Home > AI': 'include', 'Chat > APIs': 'exclude' } });
  assert.deepEqual(errors, []);
  assert.doesNotMatch(full, /api\/create-user\.md/, 'an excluded hidden section is left out');
  assert.match(full, /agents\.md/, 'an included hidden section is kept');
});

test('a page outside any group after a group gets its own heading, not the group above it', () => {
  const { root, page, config } = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs[1].groups.push('api/faq');
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  page('api/faq.mdx', 'title: FAQ\ndescription: Answers.');
  const { full, errors } = build(root, config);
  assert.deepEqual(errors, []);
  assert.match(full, /#### Users\n\n- \[Create user\][^\n]*\n\n#### Other pages\n\n- \[FAQ\]/);
});

test('pages outside any group after a group share one "Other pages" heading, in nav order', () => {
  const { root, page, config } = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  const groups = docs.navigation.products[1].tabs[1].groups;
  groups.unshift('api/intro');
  groups.push('api/faq', { group: 'Groups', pages: ['api/create-group'] }, 'api/limits');
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  page('api/intro.mdx', 'title: Intro');
  page('api/faq.mdx', 'title: FAQ');
  page('api/create-group.mdx', 'title: Create group');
  page('api/limits.mdx', 'title: Limits');
  const { full, errors } = build(root, config);
  assert.deepEqual(errors, []);
  const section = full.split('### APIs')[1].split('\n## ')[0];
  assert.equal(section.match(/#### Other pages/g).length, 1, section);
  assert.match(section, /^\n\n- \[Intro\][^\n]*\n\n#### Users\n/, 'a page before the first group stays first, under no heading');
  assert.match(section, /#### Users\n[\s\S]*#### Groups\n\n- \[Create group\][^\n]*\n\n#### Other pages\n\n- \[FAQ\][^\n]*\n- \[Limits\]/);
});

test('a group split by its subgroups gets one heading, with its pages in nav order', () => {
  const { root, page, config } = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  docs.navigation.products[1].tabs[1].groups.push({ group: 'Features', pages: ['api/f1', { group: 'Extensions', pages: ['api/e1'] }, 'api/f2', { group: 'Extensions', pages: ['api/e2'] }] });
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  for (const p of ['f1', 'f2', 'e1', 'e2']) page(`api/${p}.mdx`, `title: ${p.toUpperCase()}`);
  const { full, errors } = build(root, config);
  assert.deepEqual(errors, []);
  const section = full.split('### APIs')[1].split('\n## ')[0];
  assert.equal(section.match(/#### Features\n/g).length, 1, section);
  assert.equal(section.match(/#### Features › Extensions\n/g).length, 1, section);
  assert.match(section, /#### Features\n\n- \[F1\][^\n]*\n- \[F2\][^\n]*\n\n#### Features › Extensions\n\n- \[E1\][^\n]*\n- \[E2\]/);
});

const javascriptFacts = JSON.parse(fs.readFileSync(new URL('./facts/javascript-v5.json', import.meta.url), 'utf8'));

test('JavaScript facts have the agreed thirteen keys and versioned public references', () => {
  assert.equal(validateFacts(javascriptFacts), javascriptFacts);
  assert.equal(javascriptFacts.package, '@cometchat/chat-sdk-javascript');
  assert.match(javascriptFacts.version, /^\d+\.\d+\.\d+(-[\w.]+)?$/);
  assert.deepEqual(Object.keys(javascriptFacts.facts).sort(), [
    'messages.setLimit', 'conversations.setLimit', 'entities.setLimit', 'users.setUIDs',
    'media.attachments', 'media.fileSize', 'connection.handlers', 'session.loggedInUser',
    'receipts.receiver', 'groups.memberScopes', 'errors.rateLimit', 'listeners.beforeInit',
    'messages.updatedAfter',
  ].sort());
  for (const [key, row] of Object.entries(javascriptFacts.facts)) {
    if (key === 'users.setUIDs') {
      assert.equal(row.sourceRef, 'server');
      assert.equal(row.serverSide, true);
    } else {
      assert.equal(row.serverSide, false);
      assert.ok(row.sourceRef.startsWith(`${javascriptFacts.package}@${javascriptFacts.version} `), key);
      assert.match(row.sourceRef, /CometChat\.d\.ts:\d+|CometChat\.js:1 search \S+/, key);
    }
  }
});

test('every registered platform has valid facts that name the package version they come from', () => {
  const { platformFiles } = JSON.parse(fs.readFileSync(new URL('./llms.config.json', import.meta.url), 'utf8'));
  for (const spec of Object.values(platformFiles)) {
    const facts = validateFacts(JSON.parse(fs.readFileSync(new URL(`../../${spec.facts}`, import.meta.url), 'utf8')));
    for (const [key, row] of Object.entries(facts.facts)) {
      if (row.serverSide) assert.equal(row.sourceRef, 'server', `${spec.facts}: ${key}`);
      else assert.ok(row.sourceRef.startsWith(`${facts.package}@${facts.version} `), `${spec.facts}: ${key}`);
    }
  }
});

test('facts schema rejects malformed envelopes and every missing or extra row field', () => {
  for (const field of ['package', 'version', 'facts']) {
    const data = structuredClone(javascriptFacts);
    delete data[field];
    assert.throws(() => validateFacts(data), TypeError, `missing ${field}`);
  }
  for (const field of ['package', 'version']) {
    for (const value of ['', ' ', null, 1]) {
      assert.throws(() => validateFacts({ ...javascriptFacts, [field]: value }), TypeError);
    }
  }
  for (const data of [null, [], {}, { ...javascriptFacts, extra: true }]) {
    assert.throws(() => validateFacts(data), TypeError);
  }
  for (const facts of [null, [], {}, 'facts']) {
    assert.throws(() => validateFacts({ ...javascriptFacts, facts }), TypeError);
  }
  const row = javascriptFacts.facts['messages.setLimit'];
  const invalidRows = [null, [], 100, '100', { ...row, extra: true }];
  for (const field of ['value', 'sourceRef', 'serverSide']) {
    const missing = { ...row };
    delete missing[field];
    invalidRows.push(missing);
  }
  for (const sourceRef of ['', ' ', null, 1]) invalidRows.push({ ...row, sourceRef });
  for (const serverSide of [undefined, null, 'false', 0, 1]) invalidRows.push({ ...row, serverSide });
  for (const invalid of invalidRows) {
    assert.throws(() => validateFacts({ ...javascriptFacts, facts: { example: invalid } }), TypeError);
  }
  assert.throws(() => validateFacts({ ...javascriptFacts, facts: { ' ': row } }), TypeError);
});

test('JavaScript limit and upload facts retain numeric values and configurable defaults', () => {
  const value = (key) => javascriptFacts.facts[key].value;
  assert.deepEqual(value('messages.setLimit'), { maximum: 100 });
  assert.deepEqual(value('conversations.setLimit'), {
    required: true, maximum: 50, default: null,
    unsetErrorTemplate: 'METHOD_COMPULSORY', unsetErrorCode: 'SET_LIMIT_IS_COMPULSORY',
  });
  assert.deepEqual(value('entities.setLimit'), {
    users: { required: true, maximum: 100 },
    groups: { required: true, maximum: 100 },
    groupMembers: { required: true, maximum: 100 },
  });
  assert.deepEqual(value('users.setUIDs'), { maximum: 25 });
  assert.deepEqual(value('media.attachments'), { default: 10, setting: 'file.count.max' });
  assert.deepEqual(value('media.fileSize'), { defaultBytes: 104857600, display: '100 MB', setting: 'file.size.max' });
});

test('JavaScript contract facts preserve names, rejection branches and typing differences', () => {
  const value = (key) => javascriptFacts.facts[key].value;
  assert.deepEqual(value('connection.handlers'), ['inConnecting', 'onConnected', 'onDisconnected']);
  assert.deepEqual(value('session.loggedInUser'), {
    method: 'getLoggedinUser()', resolves: ['User', null], missingUser: { resolves: null },
    asynchronousStorageReadFailure: { resolves: null },
    synchronousStorageAccessException: { rejects: 'CometChatException' },
    inFlightOfflineStartChain: { forwardsRejection: true },
  });
  assert.deepEqual(value('receipts.receiver'), { model: 'MessageReceipt', getter: 'getReceiver()', absentGetter: 'getReceiverId()' });
  assert.deepEqual(value('groups.memberScopes'), { accepted: ['admin', 'moderator', 'participant', 'member'], treatedAs: { member: 'participant' } });
  assert.equal(value('errors.rateLimit'), 'ERR_TOO_MANY_REQUESTS');
  assert.deepEqual(value('listeners.beforeInit'), {
    registrationBeforeInit: true, operationalCallsRequireInit: true, operationalExamples: ['login', 'messaging'],
  });
  assert.deepEqual(value('messages.updatedAfter'), { parameterType: 'string', format: 'Unix timestamp' });
});

test('formatFact marks only server-enforced facts and renders compound values deterministically', () => {
  assert.equal(formatFact(javascriptFacts.facts['errors.rateLimit']), 'ERR_TOO_MANY_REQUESTS');
  assert.equal(formatFact(javascriptFacts.facts['users.setUIDs']), '{"maximum":25} (enforced by the server)');
  const row = {
    value: { z: [{ y: 2, a: null }, true], a: { z: 3, b: 'text' } },
    sourceRef: 'server', serverSide: false,
  };
  const original = structuredClone(row);
  const rendered = '{"a":{"b":"text","z":3},"z":[{"a":null,"y":2},true]}';
  assert.equal(formatFact(row), rendered);
  assert.equal(formatFact({ ...row, serverSide: true }), `${rendered} (enforced by the server)`);
  assert.equal(formatFact({ ...row, value: null }), 'null');
  assert.deepEqual(row, original);
  assert.throws(() => formatFact({ ...row, serverSide: 'true' }), TypeError);
});

// ---- registered platform index ----

function platformFixture() {
  const f = fixture();
  const docs = JSON.parse(fs.readFileSync(path.join(f.root, 'docs.json'), 'utf8'));
  const section = docs.navigation.products[1].tabs[0].dropdowns[0];
  section.versions.unshift({ version: 'vNext', groups: [{ group: 'Beta', pages: ['kit/beta'] }] });
  section.versions[1].groups = [{ group: 'Start', pages: [
    'kit/a', { group: 'Nested', pages: ['/shared/reference', 'kit/a'] }, 'kit/after',
    { group: 'Secret', hidden: true, pages: ['kit/hidden-group'] },
    { group: 'Unindexed', noindex: true, pages: ['kit/noindex-group'] },
    'kit/hidden-page', 'kit/b', 'kit/external', 'kit/internal', 'kit/absolute',
  ] }];
  for (const p of ['beta', 'after', 'hidden-group', 'noindex-group']) f.page(`kit/${p}.mdx`, `title: ${p}`, 'BODY MUST NOT APPEAR');
  f.page('kit/hidden-page.mdx', 'title: Hidden\nhidden: true');
  f.page('shared/reference.mdx', 'title: Shared\ndescription: A shared reference.');
  f.page('kit/external.mdx', 'title: External\nurl: https://example.test/releases');
  f.page('kit/internal.mdx', 'title: Internal\nurl: /kit/after#details');
  f.page('kit/absolute.mdx', 'title: Absolute\nurl: https://x.test/docs/shared/reference.md');
  f.page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/kit/llms-react-v2.md)\n- [Index](https://x.test/docs/platform/llms.txt)\n- [Full](https://x.test/docs/platform/llms-full.txt)');
  fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
  fs.writeFileSync(path.join(f.root, 'facts.json'), JSON.stringify(javascriptFacts));
  f.config.llmsDescriptionMax = 12;
  f.config.platformFiles = { 'Chat > Kits > React': {
    folder: 'platform/', facts: 'facts.json', title: 'Test SDK', summary: 'Test index.',
    rules: ['Use the installed typings.'],
  } };
  return { ...f, docs, section };
}

const platformText = (result) => result.platformFiles['platform/llms.txt'];
const block = (text, heading) => text.split(`## ${heading}\n\n`)[1].split('\n## ')[0].trim();
const pagePaths = (text, base) => [...block(text, 'Pages').matchAll(/\]\(([^)]+)\)/g)]
  .map((m) => m[1].slice(base.length + 1).replace(/\.md$/, ''));

test('platform pages preserve interleaved navigation, shared references and first occurrence', () => {
  const { root, config } = platformFixture();
  const result = build(root, config);
  assert.deepEqual(result.errors, []);
  const text = platformText(result);
  assert.deepEqual(pagePaths(text, config.baseUrl), ['kit/a', 'shared/reference', 'kit/after']);
  assert.equal(block(text, 'Elsewhere'), [
    '- [External](https://example.test/releases)',
    '- [Internal](https://x.test/docs/kit/after.md#details)',
    '- [Absolute](https://x.test/docs/shared/reference.md)',
  ].join('\n'));
  assert.match(text, /Shared\]\([^\n]+\): A shared…/);
  assert.doesNotMatch(text, /BODY MUST NOT APPEAR|```|kit\/beta|kit\/v1|hidden|noindex/);
});

test('platform selection propagates hidden ancestors and versions and handles absent trails', () => {
  for (const location of ['product', 'tab', 'dropdown', 'version']) {
    const { root, config, docs, section } = platformFixture();
    const target = { product: docs.navigation.products[1], tab: docs.navigation.products[1].tabs[0],
      dropdown: section, version: section.versions[1] }[location];
    target.hidden = true;
    config.hiddenSections['Chat > Kits > React'] = 'include';
    if (location === 'product') config.hiddenSections['Chat > APIs'] = 'include';
    fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
    assert.deepEqual(pagePaths(platformText(build(root, config)), config.baseUrl), [], location);
  }
  const { root, config, docs, section } = platformFixture();
  section.versions.shift(); // Without an explicit default the first version is current.
  delete section.versions[0].default;
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  assert.deepEqual(pagePaths(platformText(build(root, config)), config.baseUrl), ['kit/a', 'shared/reference', 'kit/after']);
  config.platformFiles = { 'Chat > Missing': config.platformFiles['Chat > Kits > React'] };
  assert.ok(build(root, config).errors.some((e) => /not a navigation trail/.test(e)));
});

test('platform headings, facts, version and server markers come from validated inputs', () => {
  const { root, config } = platformFixture();
  const data = structuredClone(javascriptFacts);
  data.package = '@example/sdk';
  data.version = '9.8.7';
  fs.writeFileSync(path.join(root, 'facts.json'), JSON.stringify(data));
  let result = build(root, config);
  assert.deepEqual(result.errors, []);
  const text = platformText(result);
  assert.match(text, /^# Test SDK — @example\/sdk 9\.8\.7\n\n> Test index\.\n\nGenerated by `node scripts\/llms\/generate-llms\.mjs`\. Do not edit by hand\./);
  assert.deepEqual([...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ['Rules', 'Facts', 'Pages', 'Elsewhere']);
  assert.deepEqual(block(text, 'Facts').split('\n'), Object.entries(data.facts).map(([key, row]) => `- ${key}: ${formatFact(row)}`));
  assert.equal(text.match(/\(enforced by the server\)/g).length, 1);
  delete data.facts['users.setUIDs'].serverSide;
  fs.writeFileSync(path.join(root, 'facts.json'), JSON.stringify(data));
  result = build(root, config);
  assert.ok(result.errors.some((e) => /Fact users.setUIDs/.test(e)));
  assert.equal(platformText(result), undefined);
});

test('platform CLI writes deterministic bytes and checks missing, stale and invalid links', () => {
  const { root, page, config, docs } = platformFixture();
  const cfg = path.join(root, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify(config));
  const run = (...args) => {
    try { return { status: 0, output: execFileSync('node', [SCRIPT, '--root', root, '--config', cfg, ...args], { encoding: 'utf8', stdio: 'pipe' }) }; }
    catch (e) { return { status: e.status, output: e.stderr.toString() }; }
  };
  assert.equal(run('--check').status, 2);
  assert.equal(run().status, 0);
  const file = path.join(root, 'platform/llms.txt');
  const bytes = fs.readFileSync(file);
  assert.equal(run().status, 0);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(run('--check').status, 0);
  fs.unlinkSync(file);
  let result = run('--check');
  assert.equal(result.status, 2);
  assert.match(result.output, /stale: platform\/llms.txt/);
  assert.equal(run().status, 0);
  fs.writeFileSync(file, 'stale');
  assert.equal(run('--check').status, 2);
  fs.unlinkSync(path.join(root, 'kit/after.mdx'));
  result = run('--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /platform\/llms.txt links \/kit\/after, which has no page/);
  assert.equal(run().status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'stale', 'failed builds do not write partial output');
  page('kit/after.mdx', 'title: After');
  docs.redirects.push({ source: '/kit/after', destination: '/kit/a' });
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  result = run('--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /platform\/llms.txt links \/kit\/after, which redirects/);
  docs.redirects.pop();
  fs.writeFileSync(path.join(root, 'docs.json'), JSON.stringify(docs));
  page('kit/internal.mdx', 'title: Broken link\nurl: /old');
  assert.match(run('--check').output, /platform\/llms.txt links \/old, which redirects/);
  page('kit/internal.mdx', 'title: Broken link\nurl: https://x.test/docs/missing.md');
  assert.match(run('--check').output, /platform\/llms.txt links \/missing, which has no page/);
});

test('oversized platform output fails without dropping pages or facts', () => {
  const { root, config } = platformFixture();
  config.platformFiles['Chat > Kits > React'].rules.push('x'.repeat(20_000));
  const result = build(root, config);
  assert.ok(result.errors.some((e) => /platform\/llms.txt exceeds the 20,000-byte index limit/.test(e)));
  assert.deepEqual(pagePaths(platformText(result), config.baseUrl), ['kit/a', 'shared/reference', 'kit/after']);
});

test('real JavaScript index matches an independent navigation fixture in exact order', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'scripts/llms/llms.config.json'), 'utf8'));
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  assert.ok(config.platformFiles['Chat & Messaging > SDKs > JavaScript']);
  const product = docs.navigation.products.find((p) => p.product === 'Chat & Messaging');
  const tab = product.tabs.find((t) => t.tab === 'SDKs');
  const section = tab.dropdowns.find((d) => d.dropdown === 'JavaScript');
  const expected = [];
  const links = [];
  const seen = new Set();
  // Independent test oracle: locate the named section directly, recurse through its page containers.
  const visit = (value) => {
    if (typeof value === 'string') {
      const p = value.replace(/^\//, '');
      if (seen.has(p)) return;
      seen.add(p);
      const file = ['.mdx', '.md'].map((ext) => path.join(root, p + ext)).find((f) => fs.existsSync(f));
      assert.ok(file, `Navigation page ${p} exists`);
      const fm = parseFrontmatter(fs.readFileSync(file, 'utf8'));
      if (/^true$/i.test(fm.noindex ?? '') || /^true$/i.test(fm.hidden ?? '')) return;
      if (fm.url) links.push(fm.url);
      else expected.push(p);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && !value.hidden && !value.noindex) {
      if (value.pages) visit(value.pages);
      if (value.groups) visit(value.groups);
      if (value.versions) visit(value.versions.find((v) => v.version.startsWith('v5')));
    }
  };
  if (!product.hidden && !tab.hidden) visit(section);
  const result = build(root, config);
  assert.deepEqual(result.errors, []);
  const text = result.platformFiles['sdk/javascript/v5/llms.txt'];
  assert.deepEqual(pagePaths(text, config.baseUrl), expected);
  for (const p of ['messages', 'entities', 'auxiliary', 'calls']) assert.ok(expected.includes(`sdk/javascript/v5/reference/${p}`));
  // The former PHP sample was replaced by the server-side token guide before this index was added.
  for (const p of ['server-side-auth-tokens', 'thread-subscription', 'pin-message', 'save-message', 'pin-conversation',
    'offline-overview', 'offline-enable', 'offline-cached-data', 'offline-send', 'offline-sync',
    'offline-media-caching', 'offline-encryption', 'offline-reference']) assert.ok(expected.includes(`sdk/javascript/v5/${p}`), p);
  assert.doesNotMatch(text, /sdk\/javascript\/(2\.0|3\.0)\//);
  assert.equal(block(text, 'Elsewhere').split('\n').length, links.length);
  for (const target of links) {
    const canonical = /^https?:/.test(target) ? target : `${config.baseUrl}${target}.md`;
    assert.ok(block(text, 'Elsewhere').includes(`](${canonical})`), target);
  }
  assert.ok(Buffer.byteLength(text) <= 20_000);
  assert.equal(block(text, 'Facts').split('\n').length, Object.keys(javascriptFacts.facts).length);
  const rules = block(text, 'Rules');
  for (const pattern of [/once at app startup/, /getLoggedinUser/, /Auth Tokens/, /REST API keys and Auth Keys/,
    /Remove listeners/, /node_modules\/@cometchat\/chat-sdk-javascript\/CometChat\.d\.ts/, /Never answer API questions from memory/]) assert.match(rules, pattern);
  for (const rule of config.platformFiles['Chat & Messaging > SDKs > JavaScript'].rules) assert.ok(rules.includes(rule));
  assert.match(rules, /When docs and installed typings disagree, check `node_modules\//);
  const jsRules = config.platformFiles['Chat & Messaging > SDKs > JavaScript'].rules;
  assert.equal(jsRules.filter((r) => /\.d\.ts/.test(r)).length, 1);
  // The hand-written index points to these rules instead of repeating them. Retired by a redirect, the page stays.
  const oldIndex = path.join(root, 'sdk/javascript/v5/llms-javascript-v5.mdx');
  if (fs.existsSync(oldIndex)) {
    const indexText = fs.readFileSync(oldIndex, 'utf8');
    assert.doesNotMatch(indexText, /never read a\s+package/i);
    assert.match(indexText, /never answer API(s| questions)\s+from memory/i);
    for (const p of expected) assert.ok(indexText.includes(`(/${p})`), `the hand-written index misses ${p}`);
  }
  assert.doesNotMatch(text, /```/);
  assertCurrentOrStale(root, 'sdk/javascript/v5/llms.txt', text);
});

test('omitFromDescriptions cuts a phrase only where a clause ends', () => {
  const phrases = ['with the X SDK'];
  assert.equal(withoutPhrases('Edit messages with the X SDK.', phrases), 'Edit messages.');
  assert.equal(withoutPhrases('Send with the X SDK, and wait.', phrases), 'Send, and wait.');
  assert.equal(withoutPhrases('Learn with the X SDK docs.', phrases), 'Learn with the X SDK docs.');
  assert.equal(withoutPhrases('Edit messages with the X SDK.'), 'Edit messages with the X SDK.');
});

// ---- registered platform full-text file ----

const FULL = 'platform/llms-full.txt';
const RECORD = 'scripts/llms/full-pages.json';

function fullFixture() {
  const f = platformFixture();
  f.page('kit/a.mdx', 'title: Kit A\ndescription: First page.', "import Note from '/snippets/note.mdx';\n\nKit A body.\n\n<Note />\n\n```js\nkitA();\n```");
  f.page('shared/reference.mdx', 'title: Shared\ndescription: A shared reference.', 'Shared body.');
  f.page('kit/after.mdx', 'title: After', 'After body.');
  fs.mkdirSync(path.join(f.root, 'snippets'), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'snippets/note.mdx'), 'Snippet body.');
  fs.mkdirSync(path.join(f.root, 'scripts/llms'), { recursive: true });
  const cfg = path.join(f.root, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify(f.config));
  const run = (...args) => {
    try {
      return { status: 0, output: execFileSync('node', [SCRIPT, '--root', f.root, '--config', cfg, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      return { status: e.status, output: `${e.stdout}${e.stderr}` };
    }
  };
  const list = (...pages) => {
    const file = path.join(f.root, '..', `${path.basename(f.root)}-list.txt`);
    fs.writeFileSync(file, pages.map((p) => `${p}\n`).join(''));
    return file;
  };
  const read = (name) => (fs.existsSync(path.join(f.root, name)) ? fs.readFileSync(path.join(f.root, name), 'utf8') : null);
  const sources = (text) => {
    // Source lines outside code.
    const inCode = new Set();
    const lines = text.split('\n');
    let open = false;
    lines.forEach((l, i) => { if (/^\s*```/.test(l)) open = !open; else if (open) inCode.add(i); });
    return lines.filter((l, i) => !inCode.has(i) && l.startsWith('Source: ')).map((l) => l.slice(`Source: ${f.config.baseUrl}/`.length));
  };
  return { ...f, cfg, run, list, read, sources };
}

test('without a record the full-text file has every eligible page in navigation order, each with its body', () => {
  const { run, read, sources } = fullFixture();
  assert.equal(run().status, 0);
  const text = read(FULL);
  assert.deepEqual(sources(text), ['kit/a', 'shared/reference', 'kit/after']);
  assert.match(text, /^Test SDK — @cometchat\/chat-sdk-javascript [\w.-]+: the full text of the documentation pages, in navigation order\.\n\nGenerated by `node scripts\/llms\/generate-llms\.mjs`\. Do not edit by hand\.\n\nThe index of every page: https:\/\/x\.test\/docs\/platform\/llms\.txt\n\nThis file has all 3 pages in the index\.\n\n---\n\n# Kit A\nSource: https:\/\/x\.test\/docs\/kit\/a\n\n> First page\.\n\nKit A body\.\n\nSnippet body\.\n\n```js\nkitA\(\);\n```\n\n---\n\n# Shared\n/);
  assert.equal(text.split('\n\n---\n\n').length, 4);
  // Link-only, hidden, noindex and other-version entries have no section.
  assert.doesNotMatch(text, /BODY MUST NOT APPEAR|kit\/beta|kit\/v1|example\.test\/releases|Source: .*kit\/(external|internal|absolute|hidden)/);
});

test('the nested full-text file does not trip the root llms-full.txt rule', () => {
  const { root, run } = fullFixture();
  assert.equal(run().status, 0);
  assert.ok(fs.existsSync(path.join(root, FULL)));
  assert.equal(run('--check').status, 0);
  fs.writeFileSync(path.join(root, 'llms-full.txt'), 'x');
  const r = run('--check');
  assert.equal(r.status, 1);
  assert.match(r.output, /llms-full\.txt at the repo root overrides/);
});

test('--full-pages records the included pages and writes only the record and that file', () => {
  const { root, run, list, read, sources } = fullFixture();
  const r = run('--full-pages', list('kit/after', 'kit/a'));
  assert.equal(r.status, 0, r.output);
  assert.equal(read('llms.txt'), null, 'llms.txt is not written');
  assert.equal(read('platform/llms.txt'), null, 'the platform index is not written');
  const text = read(FULL);
  assert.deepEqual(sources(text), ['kit/a', 'kit/after'], 'navigation order, not list order');
  assert.match(text, /\nThis file has 2 of the 3 pages in the index\. The other pages are not included here: read them from the index\.\n/);
  assert.match(text, /\nNot in this file:\n\n- Shared: https:\/\/x\.test\/docs\/[\w/.-]+\n/, 'the pages left out are named');
  const record = JSON.parse(read(RECORD));
  assert.deepEqual(Object.keys(record.outputs), [FULL]);
  assert.deepEqual(Object.keys(record.outputs[FULL].pages), ['kit/a', 'kit/after']);
  assert.match(record.outputs[FULL].eligible, /^sha256:[0-9a-f]{64}$/);
  assert.doesNotMatch(read(RECORD), /shared\/reference/, 'no page that is not included');
  // A plain run with a valid record writes exactly the recorded pages, and the result is stable.
  assert.equal(run().status, 0);
  const bytes = fs.readFileSync(path.join(root, FULL));
  assert.deepEqual(sources(bytes.toString()), ['kit/a', 'kit/after']);
  assert.equal(run().status, 0);
  assert.deepEqual(fs.readFileSync(path.join(root, FULL)), bytes, 'two runs write identical bytes');
  assert.equal(run('--check').status, 0);
  // Every recorded page has a section and every section is recorded.
  assert.deepEqual(sources(read(FULL)).sort(), Object.keys(JSON.parse(read(RECORD)).outputs[FULL].pages));
});

test('--full-pages fails without writing on a line that is not an eligible page, and does not print it', () => {
  const { run, list, read } = fullFixture();
  for (const bad of [['kit/a', 'kit/hidden-page'], ['kit/a', 'kit/external'], ['kit/a', 'kit/a'], ['kit/v1/a']]) {
    const r = run('--full-pages', list(...bad));
    assert.equal(r.status, 1, bad.join());
    assert.match(r.output, /--full-pages: line \d of the list/);
    assert.doesNotMatch(r.output, /hidden-page|kit\/external|kit\/v1/);
    assert.equal(read(RECORD), null);
    assert.equal(read(FULL), null);
  }
});

const STALE_RECORD = /stale: platform\/llms-full\.txt: .*select its pages again/;

test('--check reports the file stale after an included page, a shared page or an imported snippet changes', () => {
  for (const [what, file] of [['included page', 'kit/after.mdx'], ['shared page', 'shared/reference.mdx'], ['snippet', 'snippets/note.mdx']]) {
    const { root, run, list, read } = fullFixture();
    assert.equal(run('--full-pages', list('kit/a', 'kit/after', 'shared/reference')).status, 0);
    // Every eligible page listed: no record; select a subset that still covers the changed file.
    assert.equal(read(RECORD), null);
    assert.equal(run('--full-pages', list(...{ 'included page': ['kit/a', 'kit/after'], 'shared page': ['shared/reference', 'kit/a'], snippet: ['kit/a'] }[what])).status, 0);
    const before = read(FULL);
    fs.appendFileSync(path.join(root, file), '\nChanged.\n');
    const r = run('--check');
    assert.equal(r.status, 2, what);
    assert.match(r.output, STALE_RECORD, what);
    assert.doesNotMatch(r.output.split('\n').filter((l) => /llms-full/.test(l)).join('\n'), /kit\/a\b|kit\/after|shared\/reference|snippets/, `${what}: no page name`);
    const w = run();
    assert.equal(w.status, 2, what);
    assert.match(w.output, /the file is not rewritten until then/);
    assert.equal(read(FULL), before, `${what}: write mode leaves the file untouched`);
  }
});

test('--check reports the file stale when the eligible set changes: a page added, removed, or replaced', () => {
  const change = {
    added: (docs, f) => { f.page('kit/new.mdx', 'title: New', 'New body.'); docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0].pages.push('kit/new'); },
    removed: (docs) => { const g = docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0]; g.pages = g.pages.filter((p) => p !== 'kit/after'); },
    // shared/reference is not recorded; another unrecorded page takes its place, so the count stays the same.
    replaced: (docs, f) => {
      f.page('kit/other.mdx', 'title: Other', 'Other body.');
      const nested = docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0].pages[1];
      nested.pages = nested.pages.map((p) => (p === '/shared/reference' ? 'kit/other' : p));
    },
  };
  for (const [what, edit] of Object.entries(change)) {
    const f = fullFixture();
    assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
    const before = f.read(FULL);
    const docs = JSON.parse(f.read('docs.json'));
    edit(docs, f);
    fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
    const r = f.run('--check');
    assert.equal(r.status, 2, `${what}: ${r.output}`);
    assert.match(r.output, STALE_RECORD, what);
    assert.doesNotMatch(r.output.split('\n').filter((l) => /llms-full/.test(l)).join('\n'), /kit\/(new|other|after|a)\b|shared/, `${what}: no page name`);
    if (what !== 'removed') {
      f.run();
      assert.equal(f.read(FULL), before, `${what}: write mode leaves the file untouched`);
    }
  }
});

test('a pure reorder keeps the record valid: the bytes differ, and a plain run rewrites the new order', () => {
  const f = fullFixture();
  assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
  const record = f.read(RECORD);
  const docs = JSON.parse(f.read('docs.json'));
  const g = docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0];
  g.pages = ['kit/after', ...g.pages.filter((p) => p !== 'kit/after')];
  fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
  const r = f.run('--check');
  assert.equal(r.status, 2);
  assert.match(r.output, /stale: platform\/llms-full\.txt is out of date/);
  assert.doesNotMatch(r.output, STALE_RECORD);
  f.run();
  assert.deepEqual(f.sources(f.read(FULL)), ['kit/after', 'kit/a']);
  assert.equal(f.read(RECORD), record);
});

test('an invalid record is reported stale: changed content, a recorded page no longer eligible, a changed eligible digest', () => {
  const cases = {
    content: (rec) => { rec.outputs[FULL].pages['kit/a'] = `sha256:${'0'.repeat(64)}`; },
    'not eligible': (rec) => { rec.outputs[FULL].pages['kit/hidden-page'] = rec.outputs[FULL].pages['kit/a']; },
    'eligible digest': (rec) => { rec.outputs[FULL].eligible = `sha256:${'1'.repeat(64)}`; },
  };
  for (const [what, edit] of Object.entries(cases)) {
    const f = fullFixture();
    assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
    const before = f.read(FULL);
    const rec = JSON.parse(f.read(RECORD));
    edit(rec);
    fs.writeFileSync(path.join(f.root, RECORD), JSON.stringify(rec));
    const r = f.run('--check');
    assert.equal(r.status, 2, what);
    assert.match(r.output, STALE_RECORD, what);
    assert.doesNotMatch(r.output.split('\n').filter((l) => /llms-full/.test(l)).join('\n'), /kit\/|shared\//, what);
    f.run();
    assert.equal(f.read(FULL), before, `${what}: untouched`);
  }
});

test('when the list holds every eligible page the record goes, and plain runs then follow page edits', () => {
  const f = fullFixture();
  assert.equal(f.run('--full-pages', f.list('kit/a')).status, 0);
  assert.ok(f.read(RECORD));
  const r = f.run('--full-pages', f.list('kit/a', 'shared/reference', 'kit/after'));
  assert.equal(r.status, 0, r.output);
  assert.equal(f.read(RECORD), null, 'the record is removed');
  assert.match(f.read(FULL), /\nThis file has all 3 pages in the index\.\n/);
  assert.deepEqual(f.sources(f.read(FULL)), ['kit/a', 'shared/reference', 'kit/after'], 'the pages come back');
  f.page('shared/reference.mdx', 'title: Shared\ndescription: A shared reference.', 'Edited shared body.');
  assert.equal(f.run('--check').status, 2);
  assert.equal(f.run().status, 0);
  assert.match(f.read(FULL), /Edited shared body\./);
  assert.equal(f.run('--check').status, 0);
});

test('a conversion error in an included page fails the run with its file and line, and nothing is written', () => {
  const f = fullFixture();
  f.page('kit/after.mdx', 'title: After', 'Line one.\n<Badge>x</Badge>');
  const r = f.run();
  assert.equal(r.status, 1);
  assert.match(r.output, /error: platform\/llms-full\.txt: kit\/after\.mdx:5: unsupported component <Badge>/);
  assert.equal(f.read(FULL), null);
});

// ---- the committed generated files ----

/** The registered platforms, [trail, spec]: the tests of the real files run for each one. */
const realPlatforms = Object.entries(JSON.parse(fs.readFileSync(new URL('./llms.config.json', import.meta.url), 'utf8')).platformFiles);

/** A committed generated file equals what a run writes, or --check warns that it is out of date (exit 2). A page
 * edit moves the pages past the committed files, and that must never fail a pull request. */
function assertCurrentOrStale(root, name, text) {
  if (fs.readFileSync(path.join(root, name), 'utf8') === text) return;
  const r = spawnSync('node', [SCRIPT, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.split('\n').some((l) => l.startsWith(`stale: ${name}`)), r.stderr);
}

// ---- the real JavaScript full-text file ----

/** What the generator writes for the real file now. A committed file the pages have moved past only warns: that
 * path is checked here, and the tests then read what a run writes. null when the record is stale (nothing is written). */
function realFull(t, name) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'scripts/llms/llms.config.json'), 'utf8'));
  const state = fullFileState(root, config, name);
  if (state.state !== 'current') {
    let r = { status: 0, stderr: '' };
    try { execFileSync('node', [SCRIPT, '--check'], { stdio: 'pipe' }); } catch (e) { r = { status: e.status, stderr: e.stderr.toString() }; }
    assert.equal(r.status, state.errors.length ? 1 : 2, r.stderr);
    assert.ok(r.stderr.split('\n').some((l) => l.startsWith(`stale: ${name}`)), r.stderr);
    if (state.state === 'stale record') { t.skip('the record is stale: its pages must be selected again (--check warns)'); return null; }
  }
  const text = state.text;
  const recordFile = path.join(root, RECORD);
  const record = fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, 'utf8')).outputs[name] : null;
  // Outside code: Source and # lines (a fence opening or closing line is a run of backticks at the start).
  const outside = [];
  let fence = null;
  for (const l of text.split('\n')) {
    const bare = l.replace(/^(\s*>\s?)+/, '').replace(/^\s+/, '');
    const m = /^(`{3,})/.exec(bare);
    if (m && (!fence || (bare.trim() === m[1].replace(/./g, '`') && m[1].length >= fence))) { fence = fence ? null : m[1].length; continue; }
    if (!fence) outside.push(l);
  }
  return { root, config, name, text, record, outside };
}

for (const [trail, spec] of realPlatforms) test(`real full-text file of ${spec.folder}: the recorded pages in navigation order, matched by an independent traversal`, (t) => {
  const real = realFull(t, `${spec.folder}llms-full.txt`);
  if (!real) return;
  const { root, config, text, record, outside } = real;
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  const [productName, tabName, dropdownName] = trail.split(' > ');
  const product = docs.navigation.products.find((p) => p.product === productName);
  const section = product.tabs.find((t) => t.tab === tabName).dropdowns.find((d) => d.dropdown === dropdownName);
  const eligible = [];
  const seen = new Set();
  const visit = (value) => {
    if (typeof value === 'string') {
      const p = value.replace(/^\//, '');
      if (seen.has(p)) return;
      seen.add(p);
      const file = ['.mdx', '.md'].map((ext) => path.join(root, p + ext)).find((f) => fs.existsSync(f));
      const fm = parseFrontmatter(fs.readFileSync(file, 'utf8'));
      if (!fm.url && !/^true$/i.test(fm.noindex ?? '') && !/^true$/i.test(fm.hidden ?? '')) eligible.push(p);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && !value.hidden && !value.noindex) {
      if (value.pages) visit(value.pages);
      if (value.groups) visit(value.groups);
      if (value.versions) visit(value.versions.find((v) => v.version.startsWith(spec.version)));
    }
  };
  visit(section);
  const expected = record ? eligible.filter((p) => Object.hasOwn(record.pages, p)) : eligible;
  const sources = outside.filter((l) => l.startsWith('Source: ')).map((l) => l.slice(`Source: ${config.baseUrl}/`.length));
  assert.deepEqual(sources, expected);
  assert.equal(outside.filter((l) => l.startsWith('# ')).length, expected.length);
  if (record) {
    assert.deepEqual([...sources].sort(), Object.keys(record.pages), 'every recorded page has a section and every section is recorded');
    assert.match(text, new RegExp(`\\nThis file has ${expected.length} of the ${eligible.length} pages in the index\\. The other pages are not included here: read them from the index\\.\\n`));
  } else {
    assert.match(text, new RegExp(`\\nThis file has all ${eligible.length} pages in the index\\.\\n`));
  }
  const facts = JSON.parse(fs.readFileSync(path.join(root, spec.facts), 'utf8'));
  assert.ok(text.startsWith(`${spec.title} — ${facts.package} ${facts.version}: the full text`), text.slice(0, 200));
  assert.ok(text.includes(`\nThe index of every page: ${config.baseUrl}/${spec.folder}llms.txt\n`));
  // No page of another version and no link-only entry has a section.
  assert.ok(sources.every((p) => p.startsWith(spec.folder)), 'a page outside the folder');
  for (const p of seen) {
    const file = ['.mdx', '.md'].map((ext) => path.join(root, p + ext)).find((f) => fs.existsSync(f));
    if (parseFrontmatter(fs.readFileSync(file, 'utf8')).url) assert.ok(!sources.includes(p), p);
  }
  // A list of the pages that are not included appears nowhere: the only page list is the record of included pages.
  assert.deepEqual(Object.keys(config).filter((k) => /exclu|skip|omit|left/i.test(k)), []);
  assert.deepEqual(Object.keys(spec).filter((k) => k !== 'omitFromDescriptions').sort(), ['facts', 'folder', 'rules', 'summary', 'title', 'version']);
});

test('real JavaScript full-text file: known lines sit in their own page sections', (t) => {
  const real = realFull(t, 'sdk/javascript/v5/llms-full.txt');
  if (!real) return;
  const { config, text } = real;
  const sectionText = (page) => text.split('\n\n---\n\n').find((s) => s.split('\n')[1] === `Source: ${config.baseUrl}/${page}`);
  for (const [page, line] of [
    ['sdk/javascript/v5/send-message', 'file: File = (document.getElementById("img_file") as HTMLInputElement).files![0];'],
    ['sdk/javascript/v5/setup-sdk', 'it finds the right JavaScript Chat SDK APIs'],
    ['sdk/javascript/v5/upload-files', 'Call `request.uploadAttachments([{ fileId, file }], listener)`.'],
    ['sdk/javascript/v5/reference/entities', 'This page documents the entity classes used across all CometChat SDKs.'],
  ]) {
    const s = sectionText(page);
    assert.ok(s, `${page} has a section`);
    assert.ok(s.includes(line), `${page}: ${line}`);
  }
});

for (const [, spec] of realPlatforms) test(`real full-text file of ${spec.folder}: a run from a git export with the file deleted writes it back byte for byte`, (t) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const name = `${spec.folder}llms-full.txt`;
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try { git('ls-files', '--error-unmatch', name); } catch { return t.skip('the file is not committed'); }
  if (execFileSync('git', ['-C', root, 'status', '--porcelain', '--', name, 'scripts/llms', 'docs.json', 'sdk', 'snippets'], { encoding: 'utf8' }).trim()) return t.skip('uncommitted changes');
  // Real path: the main() guard compares argv[1] with the module path, and macOS's temp folder is behind a link.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'llms-export-')));
  const tar = path.join(dir, 'tree.tar');
  git('archive', '--format=tar', '-o', tar, 'HEAD');
  const tree = path.join(dir, 'tree');
  fs.mkdirSync(tree);
  execFileSync('tar', ['-xf', tar, '-C', tree]);
  // What a run writes for these pages: the committed file, unless the pages have moved past it.
  const expected = build(tree, JSON.parse(fs.readFileSync(path.join(tree, 'scripts/llms/llms.config.json'), 'utf8'))).fullFiles[name];
  fs.unlinkSync(path.join(tree, name));
  const script = path.join(tree, 'scripts/llms/generate-llms.mjs');
  let stderr = '';
  try {
    execFileSync('node', [script, '--root', tree], { cwd: tree, env: { PATH: process.env.PATH }, stdio: 'pipe' });
  } catch (e) {
    stderr = e.stderr?.toString() ?? '';
    assert.ok(e.status === 2, stderr);
  }
  if (!fs.existsSync(path.join(tree, name)) && stderr.split('\n').some((l) => l.startsWith(`stale: ${name}: `))) {
    fs.rmSync(dir, { recursive: true, force: true });
    return t.skip('the committed record is stale: the run warns and leaves the file to a new selection');
  }
  assert.equal(fs.readFileSync(path.join(tree, name), 'utf8'), expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a flag without its value, and --full-pages with --check, are errors that write nothing', () => {
  const f = fullFixture();
  for (const args of [['--full-pages'], ['--full-pages', '--check'], ['--check', '--full-pages', f.list('kit/a')], ['--full-pages', f.list('kit/a'), '--output']]) {
    const r = f.run(...args);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /^error: --(full-pages|output) /);
    assert.equal(f.read(FULL), null, args.join(' '));
  }
});

test('an unsupported component added to a recorded page is reported stale before any conversion', () => {
  const f = fullFixture();
  assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
  const before = f.read(FULL);
  f.page('kit/after.mdx', 'title: After', 'After body.\n<Badge>x</Badge>');
  for (const args of [['--check'], []]) {
    const r = f.run(...args);
    assert.equal(r.status, 2, r.output);
    assert.match(r.output, STALE_RECORD);
    assert.doesNotMatch(r.output, /^error:/m);
    assert.doesNotMatch(r.output, /kit\/after|Badge/, 'no page name and no page text');
  }
  assert.equal(f.read(FULL), before);
});

test('fullFileState: current, out of date (a run rewrites it), or a stale record (warns, and nothing is written)', () => {
  const f = fullFixture();
  f.page('kit/after.mdx', 'title: After', 'After body.\n\n```bash\nnpm i\n```');
  assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
  const config = JSON.parse(fs.readFileSync(f.cfg, 'utf8'));
  assert.equal(fullFileState(f.root, config, FULL).state, 'current');
  // A navigation reorder: the record still fits, a run writes other bytes.
  const docs = JSON.parse(f.read('docs.json'));
  const g = docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0];
  const order = g.pages;
  g.pages = ['kit/after', ...order.filter((p) => p !== 'kit/after')];
  fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
  let s = fullFileState(f.root, config, FULL);
  assert.equal(s.state, 'out of date');
  assert.notEqual(s.text, s.committed);
  g.pages = order;
  fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
  // A harmless comment in a recorded page's bash example: the record is stale, --check warns (exit 2), never fails.
  f.page('kit/after.mdx', 'title: After', 'After body.\n\n```bash\n# install\nnpm i\n```');
  s = fullFileState(f.root, config, FULL);
  assert.equal(s.state, 'stale record');
  assert.equal(s.text, null);
  const r = f.run('--check');
  assert.equal(r.status, 2, r.output);
  assert.match(r.output, STALE_RECORD);
  assert.doesNotMatch(r.output, /^error:/m);
});

// ---- registered llms files and the links in a full-text file ----

test('a nested llms.txt or llms-full.txt that no platformFiles entry produces fails the check; the registered ones pass', () => {
  for (const name of ['other/llms.txt', 'platform/sub/llms-full.txt']) {
    const f = fullFixture();
    assert.equal(f.run().status, 0);
    assert.equal(f.run('--check').status, 0, 'the root llms.txt and both registered files are accepted');
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true });
    fs.writeFileSync(path.join(f.root, name), 'x');
    const r = f.run('--check');
    assert.equal(r.status, 1, name);
    assert.match(r.output, new RegExp(`^error: ${name.replace(/[.]/g, '\\.')} is not produced by any platformFiles entry`, 'm'), name);
  }
  const { config } = fullFixture();
  assert.deepEqual(registeredOutputs(config), ['platform/llms.txt', 'platform/llms-full.txt']);
});

test('a link in the full-text file to a missing page or a redirect source fails the run; links in code do not count', () => {
  for (const [link, message] of [['/kit/nope', /error: platform\/llms-full\.txt links \/kit\/nope, which has no page/],
    ['/old', /error: platform\/llms-full\.txt links \/old, which redirects to \/kit\/a/]]) {
    const f = fullFixture();
    f.page('kit/after.mdx', 'title: After', `After body, see [the page](${link}).\n\n\`\`\`md\n[x](https://x.test/docs/kit/in-fence)\n\`\`\`\n\nInline \`[y](https://x.test/docs/kit/in-code)\`.`);
    const r = f.run('--check');
    assert.equal(r.status, 1, 'a broken link exits 1, even though every file is also missing (stale)');
    assert.match(r.output, message);
    assert.match(r.output, /^stale: /m);
    assert.doesNotMatch(r.output, /in-fence|in-code/);
    assert.equal(f.run().status, 1);
    assert.equal(f.read(FULL), null, 'nothing is written');
  }
});

test('a kept full-text file whose record is stale is still checked: a page removed, or moved behind a redirect', () => {
  const change = {
    removed: (docs, f) => { fs.unlinkSync(path.join(f.root, 'kit/after.mdx')); },
    redirected: (docs) => { docs.redirects.push({ source: '/kit/after', destination: '/kit/a' }); },
  };
  for (const [what, edit] of Object.entries(change)) {
    const f = fullFixture();
    assert.equal(f.run('--full-pages', f.list('kit/a', 'kit/after')).status, 0);
    const before = fs.readFileSync(path.join(f.root, FULL));
    assert.ok(f.sources(before.toString()).includes('kit/after'));
    const docs = JSON.parse(f.read('docs.json'));
    const g = docs.navigation.products[1].tabs[0].dropdowns[0].versions[1].groups[0];
    g.pages = g.pages.filter((p) => p !== 'kit/after');
    f.page('kit/internal.mdx', 'title: Internal\nurl: /kit/a'); // the index no longer reaches the page either
    edit(docs, f);
    fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
    for (const args of [['--check'], []]) {
      const r = f.run(...args);
      assert.equal(r.status, 1, `${what} ${args}: ${r.output}`);
      assert.match(r.output, what === 'removed'
        ? /^error: platform\/llms-full\.txt links \/kit\/after, which has no page$/m
        : /^error: platform\/llms-full\.txt links \/kit\/after, which redirects to \/kit\/a$/m, what);
      assert.match(r.output, STALE_RECORD, `${what}: the stale: line is still printed`);
      assert.equal(r.output.split('\n').filter((l) => /^error:/.test(l)).length, 1, `${what}: only the kept file's link`);
      assert.deepEqual(fs.readFileSync(path.join(f.root, FULL)), before, `${what}: the file is not rewritten`);
    }
  }
});

// ---- a platform llms.txt as its trail's index, and a retired index page ----

function platformIndexFixture() {
  const f = fullFixture();
  const docs = JSON.parse(f.read('docs.json'));
  docs.redirects.push({ source: '/kit/llms-react-v2', destination: '/platform/llms.txt' });
  fs.writeFileSync(path.join(f.root, 'docs.json'), JSON.stringify(docs));
  f.page('kit/v1/llms-react-v1.mdx', 'title: React v1 index', '- [Old](/kit/v1/a)');
  f.page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/platform/llms.txt)\n- [Full](https://x.test/docs/platform/llms-full.txt)\n- [React v1](https://x.test/docs/kit/v1/llms-react-v1.md)');
  const config = {
    ...f.config, indexes: {},
    extraIndexes: { 'Chat > Kits > React': [{ page: 'kit/v1/llms-react-v1', version: 'v1', label: 'legacy' }] },
  };
  return { ...f, docs, config };
}

test('a trail with only a platform file is indexed by its llms.txt, with its extraIndexes beside it', () => {
  const { root, config } = platformIndexFixture();
  const { llms, full, errors } = build(root, config);
  assert.deepEqual(errors, []);
  assert.match(llms, /\n- \[Kits › React v2 index\]\(https:\/\/x\.test\/docs\/platform\/llms\.txt\)[^\n]*\n- \[Kits › React v1 \(legacy\) index\]\(https:\/\/x\.test\/docs\/kit\/v1\/llms-react-v1\.md\)/);
  assert.match(full, /### Kits › React v2\n\n- \[Index for this section\]\(https:\/\/x\.test\/docs\/platform\/llms\.txt\)\n/);
  const indexes = full.split('## Product indexes')[1];
  assert.doesNotMatch(indexes, /llms-react-v2/, 'a retired index page is not listed');
  assert.match(indexes, /kit\/v1\/llms-react-v1\.md/);
  assert.doesNotMatch(llms + full, /kit\/llms-react-v2/, 'the retired page is not linked');
});

test('a trail in both maps keeps its indexes page and raises no error', () => {
  const { root, config } = platformFixture();
  assert.ok(config.indexes['Chat > Kits > React'] && config.platformFiles['Chat > Kits > React']);
  const { llms, errors } = build(root, config);
  assert.deepEqual(errors, []);
  assert.match(llms, /- \[Kits › React v2 index\]\(https:\/\/x\.test\/docs\/kit\/llms-react-v2\.md\)/);
  assert.doesNotMatch(llms, /- \[[^\]]*\]\(https:\/\/x\.test\/docs\/platform\/llms\.txt\)/, 'the platform file is not the line\'s own link');
});

test('a platform llms.txt that is its trail\'s index must be listed in llms-index.mdx', () => {
  const { root, page, config } = platformIndexFixture();
  page('llms-index.mdx', 'title: Indexes', '- [React v1](https://x.test/docs/kit/v1/llms-react-v1.md)\n- [Full](https://x.test/docs/platform/llms-full.txt)');
  const { errors } = build(root, config);
  assert.deepEqual(errors, ['platform/llms.txt is the index of "Chat > Kits > React" but is not listed in llms-index.mdx']);
});

test('a retired index page raises no "not wired" or "not listed" error; wiring or linking it still fails', () => {
  const { root, page, config } = platformIndexFixture();
  assert.deepEqual(build(root, config).errors, []);
  const wired = build(root, { ...config, indexes: { 'Chat > Kits > React': 'kit/llms-react-v2' } }).errors;
  assert.ok(wired.includes('llms.txt links /kit/llms-react-v2, which redirects to /platform/llms.txt'), wired.join('\n'));
  assert.ok(!wired.some((e) => /not wired|not listed/.test(e)), wired.join('\n'));
  page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/platform/llms.txt)\n- [Full](https://x.test/docs/platform/llms-full.txt)\n- [React v1](https://x.test/docs/kit/v1/llms-react-v1.md)\n- [Old](https://x.test/docs/kit/llms-react-v2.md)');
  assert.deepEqual(build(root, config).errors, ['llms-index.mdx links /kit/llms-react-v2.md, which redirects to /platform/llms.txt: link the destination']);
});

test('an index page or llms-index.mdx may link a nested llms file only when it is registered', () => {
  const { root, page, config } = platformFixture();
  page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/kit/llms-react-v2.md)\n- [Platform](https://x.test/docs/platform/llms.txt)\n- [Full](https://x.test/docs/platform/llms-full.txt)\n- [Other](https://x.test/docs/other/llms.txt)');
  page('kit/llms-react-v2.mdx', 'title: React v2 index\ndescription: idx', '- [A](/kit/a)\n- [Full](/platform/llms-full.txt)\n- [Other full](/other/llms-full.txt)');
  assert.deepEqual(build(root, config).errors.sort(), [
    'kit/llms-react-v2.mdx links /other/llms-full.txt, which is not a registered platform file',
    'llms-index.mdx links /other/llms.txt, which is not a registered platform file',
  ]);
});

// ---- a platform's files on its trail's line of the root llms.txt ----

const rootLine = (llms, label) => llms.split('\n').find((l) => l.startsWith(`- [${label}]`));
const INDEX_LINK = 'Generated index with rules and facts: [platform/llms.txt](https://x.test/docs/platform/llms.txt).';
const FULL_LINK = 'Page text in one file: [platform/llms-full.txt](https://x.test/docs/platform/llms-full.txt).';

test('a platform trail\'s root line ends with its llms.txt and llms-full.txt links; only the description is cut', () => {
  const { root, page, config } = platformFixture();
  page('kit/a.mdx', 'title: Kit A\ndescription: A description longer than twelve characters.');
  const { llms, errors } = build(root, config);
  assert.deepEqual(errors, []);
  assert.equal(rootLine(llms, 'Kits › React v2 index'),
    `- [Kits › React v2 index](https://x.test/docs/kit/llms-react-v2.md): A descripti… ${INDEX_LINK} ${FULL_LINK}`);
  for (const f of ['platform/llms.txt', 'platform/llms-full.txt']) {
    assert.equal(llms.split(`(https://x.test/docs/${f})`).length, 2, `${f} is linked once`);
  }
});

test('with no full-text file written and none committed, the line links only the index; a committed copy is linked', () => {
  const { root, config } = platformFixture();
  fs.mkdirSync(path.join(root, 'scripts/llms'), { recursive: true });
  fs.writeFileSync(path.join(root, RECORD), JSON.stringify({ outputs: { [FULL]: { eligible: 'sha256:0', pages: {} } } }));
  let r = build(root, config);
  assert.ok(r.fullStale.length && !(FULL in r.fullFiles));
  assert.deepEqual(r.errors, []);
  assert.match(rootLine(r.llms, 'Kits › React v2 index'), new RegExp(`: First page\\. ${INDEX_LINK.replace(/[.[\]()/]/g, '\\$&')}$`));
  assert.doesNotMatch(r.llms, /llms-full\.txt/);
  fs.mkdirSync(path.join(root, 'platform'), { recursive: true });
  fs.writeFileSync(path.join(root, FULL), 'Committed copy.\n');
  r = build(root, config);
  assert.ok(rootLine(r.llms, 'Kits › React v2 index').endsWith(`${INDEX_LINK} ${FULL_LINK}`));
});

test('the trail\'s extraIndexes line, every other line and llms-pages.mdx are unchanged by the platform links', () => {
  const { root, page, config } = platformFixture();
  page('kit/v1/llms-react-v1.mdx', 'title: React v1 index', '- [Old](/kit/v1/a)');
  page('llms-index.mdx', 'title: Indexes', '- [React](https://x.test/docs/kit/llms-react-v2.md)\n- [Index](https://x.test/docs/platform/llms.txt)\n- [Full](https://x.test/docs/platform/llms-full.txt)\n- [React v1](https://x.test/docs/kit/v1/llms-react-v1.md)');
  config.extraIndexes = { 'Chat > Kits > React': [{ page: 'kit/v1/llms-react-v1', version: 'v1', label: 'legacy' }] };
  const withFiles = build(root, config);
  const { platformFiles, ...rest } = config;
  const without = build(root, rest);
  assert.deepEqual(withFiles.errors, []);
  assert.equal(withFiles.full, without.full);
  const a = withFiles.llms.split('\n');
  const b = without.llms.split('\n');
  assert.equal(a.length, b.length);
  const changed = a.filter((l, i) => l !== b[i]);
  assert.deepEqual(changed, [rootLine(withFiles.llms, 'Kits › React v2 index')]);
  assert.equal(rootLine(withFiles.llms, 'Kits › React v1 (legacy) index'), '- [Kits › React v1 (legacy) index](https://x.test/docs/kit/v1/llms-react-v1.md)');
});

test('each linked platform file must be listed in llms-index.mdx: a missing one fails --check with its name', () => {
  const { page, run } = fullFixture();
  assert.equal(run().status, 0);
  assert.equal(run('--check').status, 0);
  const listing = { index: '- [Index](https://x.test/docs/platform/llms.txt)', full: '- [Full](https://x.test/docs/platform/llms-full.txt)' };
  for (const [missing, name] of [['index', 'platform/llms.txt'], ['full', 'platform/llms-full.txt']]) {
    const kept = Object.entries(listing).filter(([k]) => k !== missing).map(([, l]) => l);
    page('llms-index.mdx', 'title: Indexes', ['- [React](https://x.test/docs/kit/llms-react-v2.md)', ...kept].join('\n'));
    const r = run('--check');
    assert.equal(r.status, 1, name);
    assert.match(r.output, new RegExp(`error: ${name.replace(/[.]/g, '\\.')} is not listed in llms-index\\.mdx`));
    assert.equal((r.output.match(/is not listed in llms-index\.mdx/g) ?? []).length, 1);
  }
});

test('a platformFiles trail with no line of its own in the root index is an error', () => {
  const { root, config } = platformFixture();
  config.platformFiles = { 'Chat > Kits': config.platformFiles['Chat > Kits > React'] };
  const { llms, errors } = build(root, config);
  assert.ok(errors.includes('platformFiles "Chat > Kits" has no line of its own in llms.txt, so its files are not linked: register a navigation section that gets one'), errors.join('\n'));
  assert.doesNotMatch(llms, /platform\/llms/);
});

test('real llms.txt: each registered platform has one line, which links both of its files once', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'scripts/llms/llms.config.json'), 'utf8'));
  const { llms } = build(root, config);
  assertCurrentOrStale(root, 'llms.txt', llms);
  for (const [trail, spec] of realPlatforms) {
    const urls = ['llms.txt', 'llms-full.txt'].map((f) => `${config.baseUrl}/${spec.folder}${f}`);
    const lines = llms.split('\n').filter((l) => urls.some((u) => l.includes(`(${u})`)));
    assert.equal(lines.length, 1, trail);
    for (const u of urls) assert.equal(lines[0].split(`(${u})`).length, 2, u);
    assert.ok(lines[0].indexOf(urls[0]) < lines[0].indexOf(urls[1]), trail);
  }
});

test('a platform file registered for a version takes that version\'s pages; an unknown version is not found', () => {
  const nav = { products: [{ product: 'P', versions: [{ version: 'v2', groups: [{ pages: ['new/a'] }] }, { version: 'v1', default: true, groups: [{ pages: ['old/a'] }] }] }] };
  assert.deepEqual(collectPlatformPages(nav, 'P'), { found: true, pages: ['old/a'] });
  assert.deepEqual(collectPlatformPages(nav, 'P', 'v2'), { found: true, pages: ['new/a'] });
  assert.equal(collectPlatformPages(nav, 'P', 'v9').found, false);
});

// ---- the deployed platform files (check-full-corpus.mjs) ----

const CHECK = fileURLToPath(new URL('./check-full-corpus.mjs', import.meta.url));

test('checkServedFile requires 200, text/plain and the repository bytes', () => {
  const body = Buffer.from('index\nline\n');
  const ok = { status: 200, contentType: 'text/plain; charset=utf-8', body };
  assert.deepEqual(checkServedFile('p/llms.txt', ok, body), []);
  assert.deepEqual(checkServedFile('p/llms.txt', { ...ok, contentType: 'text/html; charset=utf-8' }, body), ['p/llms.txt is served as text/html; charset=utf-8, not text/plain']);
  assert.deepEqual(checkServedFile('p/llms.txt', { ...ok, contentType: null }, body), ['p/llms.txt is served as no content type, not text/plain']);
  assert.deepEqual(checkServedFile('p/llms.txt', { ...ok, body: Buffer.from('index\nlinE\n') }, body), ['p/llms.txt differs from the repository file: 11 bytes served, 11 in the repository, first difference at byte 9']);
  assert.deepEqual(checkServedFile('p/llms.txt', { ...ok, body: Buffer.from('index\n') }, body), ['p/llms.txt differs from the repository file: 6 bytes served, 11 in the repository, first difference at byte 6']);
  assert.deepEqual(checkServedFile('p/llms.txt', { status: 404, contentType: 'text/html', body: Buffer.from('nope') }, body), ['p/llms.txt returned 404']);
  assert.match(checkServedFile('p/llms.txt', ok, null)[0], /registered but not in the repository/);
});

test('check-full-corpus.mjs compares every registered platform file served by a site with the repository', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'served-')));
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({
    baseUrl: 'https://x.test', fullCorpus: { minBytes: 20, samples: [{ page: 'a', text: 'body line A' }] },
    platformFiles: { 'Chat > Kits > React': { folder: 'platform/' } },
  }));
  fs.mkdirSync(path.join(dir, 'platform'));
  const files = { '/platform/llms.txt': 'index\n', '/platform/llms-full.txt': 'full text\n' };
  for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, p), text);
  let routes;
  const server = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('missing'); return; }
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/plain; charset=utf-8' });
    res.end(r.body);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = async (...args) => {
    try {
      const { stdout } = await promisify(execFile)('node', [CHECK, '--root', dir, '--config', cfg, '--base', base, '--timeout', '0', ...args]);
      return { status: 0, output: stdout };
    } catch (e) {
      return { status: e.code, output: `${e.stdout}${e.stderr}` };
    }
  };
  const served = () => ({
    '/llms-full.txt': { body: 'y'.repeat(30) + '\nbody line A\n' },
    ...Object.fromEntries(Object.entries(files).map(([p, body]) => [p, { body }])),
  });
  try {
    routes = served();
    let r = await run();
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.output, /warning|error/);
    routes = served();
    routes['/platform/llms.txt'].type = 'text/html; charset=utf-8';
    r = await run();
    assert.equal(r.status, 1);
    assert.match(r.output, /error: platform\/llms\.txt is served as text\/html; charset=utf-8, not text\/plain/);
    routes = served();
    routes['/platform/llms-full.txt'].body = 'full texT\n';
    r = await run();
    assert.equal(r.status, 1);
    assert.match(r.output, /error: platform\/llms-full\.txt differs from the repository file: 10 bytes served, 10 in the repository, first difference at byte 8/);
    // A preview can keep the files of the branch's first push: there, other bytes only warn.
    fs.writeFileSync(path.join(dir, 'llms.txt'), 'root index\n');
    routes['/llms.txt'] = { body: 'root index\n' };
    r = await run('--wait-for', 'llms.txt');
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /^::warning::platform\/llms-full\.txt differs from the repository file/m);
    routes['/platform/llms-full.txt'].type = 'text/html';
    r = await run('--wait-for', 'llms.txt');
    assert.equal(r.status, 1);
    assert.match(r.output, /error: platform\/llms-full\.txt is served as text\/html/);
    routes = served();
    delete routes['/platform/llms-full.txt'];
    r = await run();
    assert.equal(r.status, 1);
    assert.match(r.output, /error: platform\/llms-full\.txt returned 404/);
    assert.doesNotMatch(r.output, /error: platform\/llms\.txt/, 'only the failing file is named');
  } finally {
    server.close();
  }
});

// ---- the workflows that check and regenerate the generated files ----

const workflow = (name) => fs.readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');
/** The `paths:` list under an event (`pull_request`, `push`) of a workflow. */
function eventPaths(text, event) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l === `  ${event}:`);
  assert.ok(at >= 0, `no ${event} event`);
  const start = lines.findIndex((l, i) => i > at && l === '    paths:');
  const out = [];
  for (let i = start + 1; i < lines.length && /^      - /.test(lines[i]); i++) out.push(lines[i].replace(/^      - /, '').replace(/^'(.*)'$/, '$1'));
  return out;
}
// GitHub's path filter globs: ** matches across folders (and **/ matches none), * and ? within one.
const globRe = (pattern) => new RegExp(`^${pattern.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[part]
  ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')}$`);
const realConfig = () => JSON.parse(fs.readFileSync(new URL('./llms.config.json', import.meta.url), 'utf8'));

test('the check and corpus workflows run when a registered platform file changes', () => {
  assert.ok(globRe('**/llms.txt').test('sdk/javascript/v5/llms.txt') && globRe('**/llms.txt').test('llms.txt'));
  assert.ok(!globRe('*.json').test('scripts/llms/llms.config.json') && !globRe('**/llms.txt').test('sdk/llms-full.txt'));
  const outputs = registeredOutputs(realConfig());
  for (const output of ['sdk/javascript/v5/llms.txt', 'sdk/javascript/v5/llms-full.txt']) assert.ok(outputs.includes(output), output);
  for (const name of ['llms-check.yml', 'llms-full-corpus.yml']) {
    const paths = eventPaths(workflow(name), 'pull_request');
    for (const pattern of ['**/llms.txt', '**/llms-full.txt']) assert.ok(paths.includes(pattern), `${name}: ${pattern}`);
    for (const output of outputs) assert.ok(paths.some((p) => globRe(p).test(output)), `${name} does not run when ${output} changes`);
  }
});

test('the regenerate workflow regenerates and commits every registered platform file; exit 2 only warns', () => {
  const text = workflow('llms-regenerate.yml');
  const outputs = registeredOutputs(realConfig());
  for (const output of outputs) assert.ok(eventPaths(text, 'push').some((p) => globRe(p).test(output)), `push.paths misses ${output}`);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^\s+add-paths: \|$/.test(l));
  const indent = lines[at].search(/\S/);
  const addPaths = [];
  for (let i = at + 1; i < lines.length && lines[i].search(/\S/) > indent; i++) addPaths.push(lines[i].trim());
  // Patterns, so a newly registered platform needs no change here.
  assert.deepEqual(addPaths, ['llms.txt', 'llms-pages.mdx', '**/llms.txt', '**/llms-full.txt']);
  for (const output of outputs) assert.ok(addPaths.some((p) => globRe(p).test(output)), `add-paths misses ${output}`);
  // The tests read the committed files, so they run on the regenerated ones.
  assert.ok(text.indexOf('- name: Regenerate the generated llms files') < text.indexOf('- name: Generator tests'));
  const step = text.split('- name: Regenerate the generated llms files')[1].split('- name:')[0];
  assert.match(step, /node scripts\/llms\/generate-llms\.mjs\n\s+code=\$\?\n\s+if \[ "\$code" = 2 \]; then\n\s+echo "::warning::[^\n]+"\n\s+exit 0\n\s+fi\n\s+exit "\$code"/);
});
