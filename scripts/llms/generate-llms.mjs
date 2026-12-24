#!/usr/bin/env node
// Builds the root indexes and registered platform llms.txt files from navigation and metadata.
// Mintlify serves a root llms.txt instead of the one it generates
// (https://www.mintlify.com/docs/ai/llmstxt#custom-files), so that file is what agents get.
// llms-full.txt is deliberately NOT committed: Mintlify keeps generating it with the full text and
// code of every page, and agents rely on that corpus. --check fails if a root llms-full.txt appears,
// and scripts/llms/check-full-corpus.mjs checks the deployed corpus still holds page bodies.
// llms-pages.mdx is our expanded index: every current-version page with its description. It is an
// unlisted page (not in docs.json navigation), served as Markdown at /llms-pages.md like the product
// indexes: Mintlify serves .txt files only at the llms.txt/llms-full.txt names on our plan
// (https://www.mintlify.com/docs/create/files#supported-file-types), so llms-pages.txt was a 404.
//
//   node scripts/llms/generate-llms.mjs           write every configured output
//   node scripts/llms/generate-llms.mjs --check   exit 2 if a file is only out of date; exit 1 if a link is broken,
//                                                 or something would override Mintlify's llms-full.txt
//   --root <dir> / --config <file>                 run against another checkout (used by the tests)
//
// Wiring (which product index page belongs to which nav section) lives in llms.config.json.
// No dependencies; Node 18+.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFacts, formatFact } from './facts.mjs';

const MARKS = /[​-‏⁠﻿]/g; // docs.json pads version labels with U+200E to keep them unique
const DESC_MAX = 300;

export const clean = (s) => String(s ?? '').replace(MARKS, '').trim();

// ---------- frontmatter ----------

function unquote(v) {
  v = v.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    return v.slice(1, -1).replace(/\\(["\\/])/g, '$1').replace(/\\n/g, ' ');
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** Top-level `key: value` pairs of a YAML frontmatter block; handles quotes and > / | block scalars. */
export function parseFrontmatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!m) return {};
  const out = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, raw] = kv;
    if (/^[>|][+-]?\s*$/.test(raw)) {
      const body = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) body.push(lines[++i].trim());
      out[key] = body.join(raw.startsWith('>') ? ' ' : '\n').trim();
    } else {
      out[key] = unquote(raw);
    }
  }
  return out;
}

// ---------- docs.json ----------

/**
 * Flattens the navigation into sections. A section is a nav node that owns pages directly
 * (a tab, a dropdown, or a product with bare pages). Versioned nodes keep only their current
 * version (default: true, else the first) in `pages`; the others go to `older`.
 */
export function collectSections(nav) {
  const sections = [];
  const pagesOf = (node, groupTrail, acc) => {
    if (typeof node === 'string') { acc.push({ page: node.replace(/^\//, ''), group: groupTrail.join(' › ') }); return acc; }
    if (Array.isArray(node)) { node.forEach((n) => pagesOf(n, groupTrail, acc)); return acc; }
    const g = clean(node.group) ? [...groupTrail, clean(node.group)] : groupTrail; // Mintlify uses group " " for an unnamed group
    if (node.pages) pagesOf(node.pages, g, acc);
    if (node.groups) pagesOf(node.groups, g, acc);
    return acc;
  };
  const walk = (node, trail, hidden) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, trail, hidden));
    if (!node || typeof node !== 'object') return;
    const label = clean(node.product ?? node.tab ?? node.dropdown ?? node.anchor ?? '');
    const t = label ? [...trail, label] : trail;
    const h = hidden || node.hidden === true;
    const own = [];
    if (node.pages) pagesOf(node.pages, [], own);
    if (node.groups) pagesOf(node.groups, [], own);
    if (node.versions) {
      const versions = node.versions;
      const current = versions.find((v) => v.default === true) ?? versions[0];
      sections.push({
        trail: t, hidden: h, version: clean(current.version),
        versions: versions.map((v) => clean(v.version)),
        pages: [...own, ...pagesOf(current, [], [])],
        older: versions.filter((v) => v !== current).map((v) => ({ version: clean(v.version), pages: pagesOf(v, [], []) })),
      });
    } else if (own.length) {
      sections.push({ trail: t, hidden: h, version: null, versions: [], pages: own, older: [] });
    }
    for (const k of ['products', 'tabs', 'dropdowns', 'anchors']) if (node[k]) walk(node[k], t, h);
  };
  walk(nav, [], false);
  return sections;
}

// Platform files follow the raw navigation order, independently of the root index's grouping.
export function collectPlatformPages(nav, trail) {
  const pages = [];
  let found = false;
  const walk = (node, labels, selected, hidden) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, labels, selected, hidden));
    if (typeof node === 'string') {
      if (selected && !hidden) pages.push(node.replace(/^\//, ''));
      return;
    }
    if (!node || typeof node !== 'object') return;
    const label = clean(node.product ?? node.tab ?? node.dropdown ?? node.anchor ?? '');
    const nextLabels = label ? [...labels, label] : labels;
    const matches = nextLabels.join(' > ') === trail;
    if (matches) found = true;
    const blocked = hidden || node.hidden === true || node.noindex === true;
    for (const [field, value] of Object.entries(node)) {
      if (field === 'versions') {
        const current = value.find((v) => v.default === true) ?? value[0];
        walk(current, nextLabels, selected || matches, blocked);
      } else if (['products', 'tabs', 'dropdowns', 'anchors', 'groups', 'pages'].includes(field)) {
        walk(value, nextLabels, selected || matches, blocked);
      }
    }
  };
  walk(nav, [], false, false);
  return { found, pages: [...new Set(pages)] };
}

// ---------- page metadata ----------

function loadOpenApi(root, specs) {
  const byKey = new Map();
  for (const spec of [].concat(specs ?? [])) {
    const file = typeof spec === 'string' ? spec : spec?.source;
    if (!file || /^https?:/.test(file)) continue;
    const p = path.join(root, file.replace(/^\//, ''));
    if (!fs.existsSync(p)) continue;
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const [route, ops] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(ops ?? {})) {
        if (!op || typeof op !== 'object' || !op.summary) continue;
        const key = `${method.toLowerCase()} ${route}`;
        const val = { summary: op.summary, description: op.description ?? '' };
        if (!byKey.has(key)) byKey.set(key, val);
        byKey.set(`${path.basename(file)} ${key}`, val);
      }
    }
  }
  return byKey;
}

export function pageFile(root, page) {
  for (const ext of ['.mdx', '.md']) {
    const f = path.join(root, page + ext);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

const humanize = (page) => path.basename(page).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export function oneLine(s, max = DESC_MAX) {
  s = clean(s).replace(/\s+/g, ' ');
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return cut.slice(0, cut.lastIndexOf(' ') > max * 0.6 ? cut.lastIndexOf(' ') : cut.length).replace(/[\s,;:.]+$/, '') + '…';
}

function makeMeta(root, openapi) {
  const cache = new Map();
  return (page) => {
    if (cache.has(page)) return cache.get(page);
    const file = pageFile(root, page);
    const fm = file ? parseFrontmatter(fs.readFileSync(file, 'utf8')) : {};
    let api = null;
    if (fm.openapi) {
      const parts = fm.openapi.trim().split(/\s+/);
      const key = parts.length >= 3
        ? `${path.basename(parts[0])} ${parts[1].toLowerCase()} ${parts.slice(2).join(' ')}`
        : `${(parts[0] ?? '').toLowerCase()} ${parts.slice(1).join(' ')}`;
      api = openapi.get(key) ?? null;
    }
    const meta = {
      file,
      title: oneLine(fm.title || api?.summary || fm.sidebarTitle || humanize(page), 200),
      description: oneLine(fm.description || api?.description || ''),
      noindex: /^true$/i.test(fm.noindex ?? ''),
      hidden: /^true$/i.test(fm.hidden ?? ''),
      url: fm.url || null, // a nav entry that only links somewhere else
    };
    cache.set(page, meta);
    return meta;
  };
}

// ---------- rendering ----------

const esc = (s) => s.replace(/([\[\]])/g, '\\$1');
const md = (base, page) => `${base}/${page}.md`;
const item = (label, url, desc) => `- [${esc(label)}](${url})${desc ? `: ${desc}` : ''}`;
const startsWith = (trail, prefix) => prefix.every((p, i) => trail[i] === p);
const key = (trail) => trail.join(' > ');

export function build(root, config) {
  const docs = JSON.parse(fs.readFileSync(path.join(root, 'docs.json'), 'utf8'));
  const base = config.baseUrl.replace(/\/$/, '');
  const pagesFile = config.pagesFile ?? 'llms-pages.mdx';
  const pagesPage = pagesFile.replace(/\.mdx?$/, '');
  const pagesName = `${pagesPage}.md`;
  const pagesUrl = `${base}/${pagesName}`;
  const meta = makeMeta(root, loadOpenApi(root, docs.openapi));
  const errors = [];
  const warnings = [];
  // A hidden section (hidden in docs.json, or inside a hidden product) is out of the navigation but its
  // pages are still served. llms.config.json hiddenSections says for each one whether it is indexed
  // ("include") or left out ("exclude"), so a newly hidden section is decided, not silently indexed.
  const hiddenSections = config.hiddenSections ?? {};
  const navSections = collectSections(docs.navigation);
  for (const s of navSections.filter((x) => x.hidden)) {
    const k = key(s.trail);
    if (!['include', 'exclude'].includes(hiddenSections[k])) errors.push(`"${k}" is hidden in docs.json: add it to hiddenSections in llms.config.json as "include" or "exclude"`);
  }
  for (const k of Object.keys(hiddenSections)) {
    if (!navSections.some((s) => s.hidden && key(s.trail) === k)) errors.push(`llms.config.json hiddenSections: "${k}" is not a hidden section in docs.json: remove it`);
  }
  const indexedSections = navSections.filter((s) => !s.hidden || hiddenSections[key(s.trail)] === 'include');
  const linked = new Set(); // every page either file links to
  const strip = (u) => u.replace(/^\//, '').split('#')[0].replace(/\/$/, '');
  const redirects = new Map((docs.redirects ?? []).map((r) => [strip(r.source), r.destination]));
  // A nav page that docs.json also redirects is never shown: the reader who clicks it lands elsewhere.
  // That is an error unless llms.config.json redirectedNavAllowed lists the page on purpose.
  const redirectedNavAllowed = new Set((config.redirectedNavAllowed ?? []).map(strip));
  for (const p of redirectedNavAllowed) {
    if (!redirects.has(p)) errors.push(`llms.config.json redirectedNavAllowed: /${p} is not redirected in docs.json: remove it`);
  }
  const fail = (m) => { if (!errors.includes(m)) errors.push(m); };

  // The page a nav entry actually serves: follows `url:` frontmatter and docs.json redirects
  // (Mintlify applies a redirect even when the source is also a page). null = leaves the docs site.
  const served = (page) => {
    let p = page;
    for (let hop = 0; hop < 5; hop++) {
      const next = meta(p).url ?? redirects.get(p);
      if (!next) {
        if (pageFile(root, p)) return p;
        warnings.push(`/${page} resolves to /${p}, which has no page: left out`);
        return null;
      }
      if (/^https?:/.test(next)) return null;
      if (redirects.has(p) && pageFile(root, p) && !meta(p).url) {
        const m = `/${p} is in the navigation but docs.json redirects it to ${next}`;
        if (redirectedNavAllowed.has(p)) warnings.push(m);
        else fail(`${m}, so readers never see it: remove the redirect or the nav entry, or list it in llms.config.json redirectedNavAllowed`);
      }
      p = strip(next);
    }
    return p;
  };
  const isPage = (p) => { const t = served(p.page); return t && !meta(t).noindex; };
  // Keep explicitly named maintenance pages available for lookup without treating them as current setup.
  const maintenance = new Set(config.maintenancePages ?? []);
  for (const p of maintenance) {
    if (!indexedSections.some((s) => s.pages.some((x) => x.page === p)) || served(p) !== p || meta(p).noindex) {
      fail(`llms.config.json maintenancePages: /${p} must be a served page in an indexed navigation section`);
    }
  }
  const sections = indexedSections.map((s) => ({
    ...s,
    pages: s.pages.filter((p) => !maintenance.has(p.page) && (!maintenance.size || !maintenance.has(served(p.page)))),
  })).filter((s) => s.pages.length);

  const link = (page) => { linked.add(page); return md(base, page); };
  const indexFor = (trail) => config.indexes[key(trail)];
  const startHere = config.startHere.split(' > ');

  // Top-level groups (H2): products, except products listed in splitProducts, whose tabs become H2s.
  const topOf = (s) => (config.splitProducts.includes(s.trail[0]) && s.trail.length > 1 ? s.trail.slice(0, 2) : s.trail.slice(0, 1));
  const tops = [];
  for (const s of sections) {
    const k = key(topOf(s));
    let t = tops.find((x) => x.key === k);
    if (!t) tops.push((t = { key: k, trail: topOf(s), name: topOf(s).at(-1), sections: [] }));
    t.sections.push(s);
  }
  // Core products first, in nav order; the tabs of split products (on-premise, card builder, ...) after them.
  const isSplit = (t) => config.splitProducts.includes(t.trail[0]);
  tops.sort((a, b) => isSplit(a) - isSplit(b));
  const sectionLabel = (s, top) => {
    const rest = s.trail.slice(top.trail.length);
    if (rest.length === 1 && rest[0] === top.name) return 'Overview';
    return rest.join(' › ') || 'Overview';
  };

  // ---- llms.txt ----
  // Descriptions in llms.txt are cut to llmsDescriptionMax characters to keep the entry point small.
  const short = (d) => (config.llmsDescriptionMax ? oneLine(d, config.llmsDescriptionMax) : d);
  const entry = (label, url, desc) => item(label, url, short(desc));
  const platformFiles = {};
  for (const [trail, spec] of Object.entries(config.platformFiles ?? {})) {
    const name = path.posix.join(spec.folder, 'llms.txt');
    try {
      const facts = validateFacts(JSON.parse(fs.readFileSync(path.join(root, spec.facts), 'utf8')));
      const selected = collectPlatformPages(docs.navigation, trail.split(' > ').map(clean).join(' > '));
      if (!selected.found) fail(`${name}: "${trail}" is not a navigation trail in docs.json`);
      const P = [
        `# ${spec.title} — ${facts.package} ${facts.version}`, '', `> ${oneLine(spec.summary)}`, '',
        'Generated by `node scripts/llms/generate-llms.mjs`. Do not edit by hand.', '',
        '## Rules', '', ...spec.rules.map((rule) => `- ${rule}`), '', '## Facts', '',
        ...Object.entries(facts.facts).map(([label, row]) => `- ${label}: ${formatFact(row)}`), '',
        '## Pages', '',
      ];
      const elsewhere = [];
      // Internal targets must already be canonical. Never conceal a broken link by following redirects.
      const targetUrl = (url) => {
        const parsed = new URL(url, `${base}/`);
        const docsBase = new URL(`${base}/`);
        if (parsed.origin !== docsBase.origin || !parsed.pathname.startsWith(docsBase.pathname)) {
          if (/^https?:\/\//.test(url)) return url;
        }
        const p = decodeURI(parsed.pathname.startsWith(docsBase.pathname)
          ? parsed.pathname.slice(docsBase.pathname.length) : parsed.pathname.replace(/^\//, ''))
          .replace(/\/$/, '').replace(/\.mdx?$/, '');
        if (redirects.has(p)) fail(`${name} links /${p}, which redirects to ${redirects.get(p)}`);
        else if (!pageFile(root, p)) fail(`${name} links /${p}, which has no page`);
        return md(base, p) + parsed.search + parsed.hash;
      };
      for (const p of selected.pages) {
        const m = meta(p);
        if (m.noindex || m.hidden) continue;
        if (m.url) {
          elsewhere.push(entry(m.title, targetUrl(m.url), m.description));
        } else {
          if (redirects.has(p)) fail(`${name} links /${p}, which redirects to ${redirects.get(p)}`);
          else if (!m.file) fail(`${name} links /${p}, which has no page`);
          P.push(entry(m.title, md(base, p), m.description));
        }
      }
      P.push('', '## Elsewhere', '', ...elsewhere);
      const content = P.join('\n') + '\n';
      if (Buffer.byteLength(content, 'utf8') > 20_000) fail(`${name} exceeds the 20,000-byte index limit`);
      platformFiles[name] = content;
    } catch (e) {
      fail(`${name}: ${e.message}`);
    }
  }
  // The summary names every product; docs.json's description (also the home page's) only names chat and calling.
  const summary = oneLine(config.summary || docs.description);
  const L = [`# ${config.title}`, '', `> ${summary}`, '', ...config.intro.flatMap((p) => [p, '']), '## Start here', ''];
  for (const s of sections.filter((x) => startsWith(x.trail, startHere))) {
    for (const p of s.pages.filter(isPage)) {
      const t = served(p.page);
      // A note from the config replaces the page's own description (e.g. to give the install command).
      // The config is author-controlled, so a note is kept whole; only page descriptions are capped.
      const note = config.startHereNotes?.[t];
      L.push(note != null ? item(meta(t).title, link(t), oneLine(note, Infinity)) : entry(meta(t).title, link(t), meta(t).description));
    }
  }
  for (const top of tops) {
    const lines = [];
    const topIndex = indexFor(top.trail);
    const firstOf = (s) => served((s.pages.find(isPage) ?? s.pages[0]).page) ?? s.pages[0].page;
    // What a section is about: a config override, else its first page's description.
    const about = (s) => config.sectionAbout?.[key(s.trail)] ?? meta(firstOf(s)).description;
    if (topIndex) lines.push(entry(`${top.name} index (all pages, current version)`, link(topIndex), about(top.sections[0])));
    const covered = []; // trails below the top level that have a tab-level index
    for (const s of top.sections) {
      if (startsWith(s.trail, startHere) || s.pages.every((p) => p.page === 'index')) continue;
      if (covered.some((c) => startsWith(s.trail, c) && s.trail.length > c.length)) continue;
      const own = indexFor(s.trail);
      const label = sectionLabel(s, top) + (s.version ? ` ${s.version}` : '');
      if (own && own !== topIndex) {
        covered.push(s.trail);
        lines.push(entry(`${label} index`, link(own), about(s)));
      } else {
        const first = firstOf(s);
        lines.push(entry(label, link(first), meta(first).description));
      }
      for (const extra of config.extraIndexes?.[key(s.trail)] ?? []) {
        const v = s.older.find((o) => o.version === extra.version);
        const d = v?.pages[0] ? meta(v.pages[0].page).description : '';
        lines.push(entry(`${sectionLabel(s, top)} ${extra.version} (${extra.label}) index`, link(extra.page), d));
      }
    }
    if (lines.length) L.push('', `## ${top.name}`, '', ...lines);
  }
  // Platform topics every integration needs, then the OpenAPI specs (full URLs, so an agent has a host).
  if (config.platformTopics?.length) {
    L.push('', `## ${config.platformTopicsHeading ?? 'Platform essentials'}`, '');
    // An entry is a page path, or { page, label } when the page's own title is too generic ("Overview").
    for (const topic of config.platformTopics) {
      const p = typeof topic === 'string' ? topic : topic.page;
      const t = served(p) ?? p;
      L.push(entry((typeof topic === 'object' && topic.label) || meta(t).title, link(t), meta(t).description));
    }
    for (const spec of [].concat(docs.openapi ?? [])) {
      if (typeof spec === 'string' && !/^https?:/.test(spec)) L.push(entry(`OpenAPI spec: ${spec}`, `${base}/${spec.replace(/^\//, '')}`, ''));
    }
  }
  if (config.olderVersions) {
    L.push('', '## Older versions (legacy)', '');
    L.push(entry('Older and beta versions', pagesUrl, config.olderVersions));
  }
  L.push('', '## Optional', '');
  L.push(entry(`Every page, current versions (${pagesName})`, pagesUrl, 'Every current-version docs page with its description, grouped like the docs navigation, plus links to older versions and legacy maintenance guides.'));
  for (const p of config.optional) L.push(entry(meta(p).title, link(p), meta(p).description));
  if (!config.platformTopics?.length) {
    for (const spec of [].concat(docs.openapi ?? [])) {
      if (typeof spec === 'string' && !/^https?:/.test(spec)) L.push(entry(`OpenAPI spec: ${spec}`, `${base}/${spec.replace(/^\//, '')}`, ''));
    }
  }

  // ---- llms-pages.mdx (served as llms-pages.md; Mintlify adds the title and description) ----
  const F = ['---', `title: ${JSON.stringify(`${config.title}: every page`)}`, `description: ${JSON.stringify(summary)}`, '---', '',
    '{/*',
    '  GENERATED by scripts/llms/generate-llms.mjs: do not edit by hand. UNLISTED, not hidden, like',
    '  llms-index.mdx: omitted from docs.json navigation, served at /docs/llms-pages.md for agents.',
    '*/}', '',
    'Every page of the current version of each CometChat product, grouped like the docs navigation. Every link is the Markdown version of the page. For a shorter entry point use llms.txt; older versions and legacy maintenance guides are listed separately.', ''];
  const seen = new Set();
  for (const top of tops) {
    F.push(`## ${top.name}`, '');
    const topIndex = indexFor(top.trail);
    if (topIndex) F.push(item(`${top.name} index`, link(topIndex), ''), '');
    for (const s of top.sections) {
      const pages = s.pages.filter(isPage).map((p) => ({ ...p, page: served(p.page) })).filter((p, i, a) => !seen.has(p.page) && a.findIndex((q) => q.page === p.page) === i);
      if (!pages.length) continue;
      const label = sectionLabel(s, top) + (s.version ? ` ${s.version}` : '');
      F.push(`### ${label}`, '');
      const own = indexFor(s.trail);
      if (own && own !== topIndex) F.push(item('Index for this section', link(own), ''), '');
      // One heading per group. The nav interleaves a group's own pages with its subgroups, and
      // standalone pages with groups, so following it page by page repeated headings (up to four
      // "Other pages", three "Features › Extensions"). Each group's pages are gathered, in nav
      // order, under its first appearance. Pages outside any group that come before the first
      // group stay first, under no heading; the ones after a group go under one "Other pages"
      // heading at the end, since under no heading they would read as part of the group above.
      const firstGrouped = pages.findIndex((p) => p.group);
      const byGroup = new Map();
      for (const p of firstGrouped < 0 ? [] : pages.slice(firstGrouped).filter((x) => x.group)) {
        if (!byGroup.has(p.group)) byGroup.set(p.group, []);
        byGroup.get(p.group).push(p);
      }
      const ordered = firstGrouped < 0 ? pages : [
        ...pages.slice(0, firstGrouped),
        ...[...byGroup.values()].flat(),
        ...pages.slice(firstGrouped).filter((p) => !p.group),
      ];
      let group = '';
      for (const p of ordered) {
        seen.add(p.page);
        if (p.group !== group) {
          F.push('', `#### ${p.group || 'Other pages'}`, '');
          group = p.group;
        }
        F.push(item(meta(p.page).title, link(p.page), meta(p.page).description));
      }
      F.push('');
    }
  }
  if (maintenance.size) {
    F.push('## Legacy maintenance', '', 'Use these guides only for integrations already using these legacy features. For new integrations, start in the current product sections above.', '');
    for (const p of maintenance) F.push(item(meta(p).title, link(p), meta(p).description));
    F.push('');
  }
  F.push('## Other versions', '', 'Versions other than the current one: earlier majors, for apps pinned to them, and betas.', '');
  for (const top of tops) {
    for (const s of top.sections) {
      for (const o of s.older) {
        const first = o.pages.find(isPage) && { page: served(o.pages.find(isPage).page) };
        const tag = (config.extraIndexes?.[key(s.trail)] ?? []).find((e) => e.version === o.version)?.label;
        if (first) F.push(item(`${top.name} › ${sectionLabel(s, top)} ${o.version}${tag ? ` (${tag})` : ''}`, link(first.page), `${o.pages.filter(isPage).length} pages.`));
      }
    }
  }
  const indexFiles = findIndexPages(root, ['llms-index.mdx', pagesFile]);
  F.push('', '## Product indexes', '');
  for (const p of indexFiles) F.push(item(meta(p).title, link(p), meta(p).description));

  // ---- validation ----
  // The index is an MDX page: a brace or angle bracket in a title or description would break its build.
  const bodyStart = F.indexOf('*/}') + 1;
  F.slice(bodyStart).forEach((line) => {
    if (/[{}<]/.test(line.replace(/^> /, ''))) errors.push(`${pagesFile}: "${line.slice(0, 120)}" has { } or <, which breaks MDX: reword that page's title or description`);
  });
  // A committed llms-full.txt would replace Mintlify's generated full-text corpus with our file.
  for (const f of ['llms-full.txt', 'llms-full.md']) {
    if (fs.existsSync(path.join(root, f))) errors.push(`${f} at the repo root overrides Mintlify's full-text corpus (page bodies and code that agents fetch in one request): delete it; the page index is ${pagesFile} (served as ${pagesName})`);
  }
  // The deployed-corpus check (check-full-corpus.mjs) looks for these lines; keep them true to the pages.
  for (const smp of config.fullCorpus?.samples ?? []) {
    const f = pageFile(root, smp.page);
    if (!f) errors.push(`fullCorpus sample page /${smp.page} has no page: pick another sample in llms.config.json`);
    else if (!fs.readFileSync(f, 'utf8').includes(smp.text)) errors.push(`fullCorpus sample text is no longer on /${smp.page}: update it in llms.config.json ("${smp.text}")`);
  }
  const allTrails = new Set();
  for (const s of sections) for (let i = 1; i <= s.trail.length; i++) allTrails.add(key(s.trail.slice(0, i)));
  if (![...allTrails].includes(config.startHere)) errors.push(`startHere "${config.startHere}" is not a section in docs.json`);
  const wired = new Set();
  for (const [k, page] of Object.entries(config.indexes)) {
    wired.add(page);
    if (!allTrails.has(k)) errors.push(`llms.config.json indexes: "${k}" is not a section in docs.json`);
    const sec = sections.find((s) => key(s.trail) === k);
    const v = /-(v\d+)$/.exec(page)?.[1];
    if (sec?.version && v && v !== sec.version) errors.push(`${page} indexes ${v}, but the current version of "${k}" is ${sec.version}`);
  }
  for (const [k, list] of Object.entries(config.extraIndexes ?? {})) {
    const sec = sections.find((s) => key(s.trail) === k);
    for (const e of list) {
      wired.add(e.page);
      if (!sec) errors.push(`llms.config.json extraIndexes: "${k}" is not a section in docs.json`);
      else if (!sec.versions.includes(e.version)) errors.push(`extraIndexes ${e.page}: "${k}" has no version ${e.version}`);
    }
  }
  for (const p of indexFiles) if (!wired.has(p)) errors.push(`${p} is not wired into llms.txt: add it to scripts/llms/llms.config.json`);
  for (const p of linked) {
    // A redirect wins over a page file on Mintlify, so a redirect source is never a valid target.
    if (redirects.has(p)) errors.push(`llms.txt links /${p}, which redirects to ${redirects.get(p)}`);
    else if (!pageFile(root, p)) errors.push(`llms.txt links /${p}, which has no page`);
  }
  // Links inside the hand-written index pages, which llms.txt sends agents to (relative, or absolute to baseUrl).
  const directory = pageFile(root, 'llms-index');
  const directoryText = directory ? fs.readFileSync(directory, 'utf8') : '';
  for (const p of indexFiles) {
    if (directory && !directoryText.includes(`${base}/${p}.md`)) errors.push(`${p} is not listed in llms-index.mdx`);
  }
  const linkRe = new RegExp(`\\]\\((?:${base.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')})?(\\/[^)\\s#?]*)`, 'g');
  for (const p of [...indexFiles, 'llms-index']) {
    const f = pageFile(root, p);
    if (!f) continue;
    for (const m of fs.readFileSync(f, 'utf8').matchAll(linkRe)) {
      const target = m[1].replace(/^\//, '').replace(/^docs\//, '').replace(/\.md$/, '').replace(/\/$/, '');
      if (!target || /\.(txt|json|png|svg|jpe?g|gif)$/.test(target)) continue;
      if (pageFile(root, target) && !redirects.has(target)) continue;
      errors.push(redirects.has(target)
        ? `${path.relative(root, f)} links ${m[1]}, which redirects to ${redirects.get(target)}: link the destination`
        : `${path.relative(root, f)} links ${m[1]}, which has no page`);
    }
  }

  return { pagesFile, pagesName, platformFiles, warnings: [...new Set(warnings)], llms: L.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', full: F.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', errors };
}

export function findIndexPages(root, skip = ['llms-index.mdx', 'llms-pages.mdx']) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^llms-.+\.mdx?$/.test(e.name) && !(dir === root && skip.includes(e.name))) out.push(path.relative(root, p).replace(/\.mdx?$/, '').split(path.sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

// ---------- CLI ----------

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const root = path.resolve(arg('--root') ?? path.join(here, '..', '..'));
  const config = JSON.parse(fs.readFileSync(arg('--config') ?? path.join(root, 'scripts', 'llms', 'llms.config.json'), 'utf8'));
  const check = process.argv.includes('--check');
  const { llms, full, errors, warnings, pagesFile, platformFiles } = build(root, config);
  const targets = [['llms.txt', llms], [pagesFile, full], ...Object.entries(platformFiles)];
  const stale = [];
  if (check) {
    for (const [name, content] of targets) {
      const p = path.join(root, name);
      const disk = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      if (disk !== content) stale.push(`${name} is out of date: run node scripts/llms/generate-llms.mjs and commit the result`);
    }
  } else if (!errors.length) {
    for (const [name, content] of targets) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
  }
  for (const w of warnings) console.error(`warning: ${w}`);
  for (const e of errors) console.error(`error: ${e}`);
  for (const s of stale) console.error(`stale: ${s}`);
  const pages = (full.match(/^- \[/gm) ?? []).length;
  const platforms = Object.entries(platformFiles).map(([name, content]) => `, ${name} (${Buffer.byteLength(content)} bytes)`).join('');
  console.log(`${check ? 'checked' : errors.length ? 'not written:' : 'wrote'} llms.txt (${llms.length} chars) and ${pagesFile} (${full.length} chars, ${pages} links)${platforms}; ${errors.length} error(s), ${stale.length} stale file(s)`);
  // 1: a structural error (broken link, redirected nav page, undecided hidden section, ...).
  // 2: only out of date. The PR check warns on 2; the push-to-main job regenerates and opens a PR.
  process.exit(errors.length ? 1 : stale.length ? 2 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
