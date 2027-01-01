# Snippet extractor

`extract-snippets.mjs` is the only code-fence parser in `scripts/`. The snippet check and the `llms-full.txt`
generator both import it, so they see the same code. Neither may parse fences on its own.

It is one dependency-free ES module for Node 20. It does no I/O when imported. It uses line rules only, not an
MDX parser.

## API

```js
import { extractSnippets, selectCheckBlocks, CHECK_LANGUAGES } from './extract-snippets.mjs';

const { blocks, folded, errors } = extractSnippets(pageText, 'sdk/javascript/send-message.mdx');
const toCheck = selectCheckBlocks(blocks);
```

`extractSnippets(text, pagePath)` returns every fenced block of one page. All line numbers are 1-based page lines.

| `blocks[]` field | Meaning |
|---|---|
| `pagePath` | The `pagePath` argument |
| `startLine` | The opening fence line |
| `codeStartLine` | The first code line (`startLine + 1`) |
| `endLine` | The closing fence line. `startLine`–`endLine` is the range to replace when rewriting a block |
| `language` | The first word of the opening line, lower case (`javascript`, `ts`, `bash` …); `''` when none |
| `metadata` | The rest of the opening line, trimmed, as written (`lines`, `title="Send"`, `index.ts` …) |
| `code` | The block body. Container indentation is removed; indentation inside the code is kept |
| `tabs` | Enclosing `<Tabs>` groups, outer to inner: `{ groupStartLine, title }`. `title` is the trimmed `<Tab title>`, or `null` outside a `<Tab>`. `[]` outside tabs |
| `fragment` | `true` when the block starts with a fixture marker |
| `fixture` | The marker's fixture name, or `null` |

`folded[]` entries are `{ pagePath, line, endLine, language }`. `errors[]` entries are `{ pagePath, line, message }`.

`selectCheckBlocks(blocks)` returns the blocks the snippet check compiles: languages in `CHECK_LANGUAGES`, which
are `js`, `javascript`, `jsx`, `ts`, `typescript` and `tsx`. Fragments are included. Every other language
(`bash`, `json` …) stays in `blocks` for the generator and never reaches the check.

## Rules

- **Fences.** An opening line is three or more backticks, after any indentation. The block ends at the first line
  holding only backticks, at least as many as the opening. A shorter run is code. A fence inside `<Tab>`,
  `<Accordion>` or a list item works the same way: the opening line's indentation is removed from each code line.
- **Opening options.** After the language, Mintlify options are a normal fence: a title (`index.ts`,
  `"Send message"`, `title="Send"`), `lines`, `wrap`, `expandable`, `highlight={1,3-4}`, `focus={…}`,
  `theme={null}`, `{1,3-4}`. Punctuation inside quotes or `{…}` is part of an option. A quote starts a value at
  the start of the options or after a space or `=`; an apostrophe inside a word (`Don't`) is text. The body of a
  normal fence runs to its own closer: a code line ending in backticks, or a shorter backtick run, is code.
- **Folded fences.** Code written on the opening line renders as one line of inline code. The extractor reports it
  in `folded`, with its first and last line, and never as a block. A fence is folded when its opening line holds
  a backtick, or `;`, ` = ` or `=>` outside quotes and `{…}`. The folded text runs to the first line that ends in
  backticks.
- **Tabs.** `<Tabs>`, `</Tabs>`, `<Tab title="…">` and `</Tab>` are tracked outside code, inline code spans,
  `{/* … */}` and `<!-- … -->`. A prose line is read left to right, so a comment opener or tag inside an inline
  code span is text. A tag ends at the first `>` outside its quoted and `{…}` values, so `title="A > B"` and
  ``title={`TypeScript`}`` keep their title. A tag may continue over several lines. Tags written inside code never
  change `tabs`.
- **Errors.** An unclosed fence, folded fence, comment, tag or tab group is an error at its opening line. So is a
  misplaced `</Tab>` or `</Tabs>`, an option with an unclosed quote or brace, and a bad fixture marker. An
  unclosed fence yields no block; an unclosed option quote still yields its block.

## Fixture marker

A JS or TS block that is not complete on its own starts with one marker line:

```typescript
// fixture: loggedIn
console.log(currentUser);
```

- The marker is the first nonblank line, written exactly `// fixture: <name>`. `<name>` matches
  `[A-Za-z_][A-Za-z0-9_]*`.
- The block is returned with `fragment: true` and `fixture: 'loggedIn'`. The marker line stays in `code`.
- Without a marker, `fragment` is `false` and `fixture` is `null`.
- Any other spelling (`// Fixture: x`, `// fixture: 1x`), or a marker below the first line, is an error.
- The extractor only reads the marker. The snippet check defines each fixture (here, a logged-in user in
  `currentUser`), resolves the name and rejects an unknown one. A marker never hides a diagnostic.
- Other languages ignore the marker.

## Tests and counts

```bash
node --test scripts/llms/extract-snippets.test.mjs
```

The `llms` workflow runs these tests. `fixtures/extractor-campaigns.txt` is lines 562–592 of
`sdk/javascript/campaigns.mdx` at `f059edc7`, unchanged; the test maps its block back to line 564.

The CLI prints totals for the pages it is given, and every error on stderr. It exits 1 when a page has an error.
Add `--json` for every record.

```bash
node scripts/llms/extract-snippets.mjs sdk/javascript/*.mdx
```

`check` counts the JS/TS blocks and `checkFolded` the folded JS/TS fences. On the 71 pages directly under
`sdk/javascript/` at `f059edc76802439f60a8db03606f65cbafea4240` the extractor finds 706 JS/TS blocks and 17
folded fences.

# Full-text file

Each registered platform file (`platformFiles` in `llms.config.json`) has a full-text companion,
`<folder>llms-full.txt` (`sdk/javascript/llms-full.txt`): the text and code of the pages its `llms.txt` lists, in
the same navigation order. `generate-llms.mjs` writes and checks it with the other outputs; `full-text.mjs` converts
each page from the MDX in the repository. Nothing is fetched, so the file is reproducible from a checkout alone.

The file opens with plain lines (what it is, how it is generated, the index URL, how many of the index's pages it
has), then one section per page, separated by a `---` line:

```text
# <title>
Source: https://www.cometchat.com/docs/<page>

> <description>

<body>
```

## Pages

The eligible pages are the pages of the platform's `llms.txt` "Pages" list: current version, not hidden, not
`noindex`, not a link-only `url:` entry (`fullEligiblePages(root, trail)`). Without a record the file has every
eligible page.

`scripts/llms/full-pages.json` records the pages a file includes. Per output it holds a SHA-256 of the eligible page
paths (sorted, one per line) and each included page with a SHA-256 of its source and of every snippet it imports. It
names no other page. It is written by:

```bash
node scripts/llms/generate-llms.mjs --full-pages <list> [--output sdk/javascript/llms-full.txt]
```

`<list>` holds one eligible page path per line, kept outside the repository. The command fails without writing when a
line is not an eligible page (it prints the line number only). Otherwise it writes the record and that one file, and
nothing else. When the list holds every eligible page, the file's record is removed and the file says it has all the
pages; plain runs then follow every page edit.

A plain run with a record writes exactly the recorded pages, in navigation order. The record is only valid for the
content and the eligible set it was made from. The digests are checked before any page is converted, so a changed
page is reported, never converted. When a recorded page or a snippet it imports changes, when a recorded
page is no longer eligible, or when the eligible set changes (a page added, removed or replaced), `--check` reports
the file as `stale:` (exit 2) and a plain run leaves it untouched and says so; the pages must be selected again.
`fullFileState(root, config, name)` says whether a committed file is current, out of date, or has a stale record. A
pure reorder of the navigation keeps the record valid: the file is rewritten in the new order. While a record exists,
CI can warn about the file but cannot refresh it. A file that is not rewritten is still served, so its links are still
checked as committed (see Links below): a page it holds that is removed, or moved behind a redirect, is an error
(exit 1) until its pages are selected again.

## Links

`generate-llms.mjs` checks every docs link of `<folder>llms-full.txt` outside code (fences, also inside a blockquote
or list, and inline code are skipped): each `Source:` line, the index line and every Markdown link target under
`baseUrl`. A target must be a page that `docs.json` does not redirect (a redirect source is an error even when it
still has a page file), a registered llms file, or a file in the repository. Nothing is followed through a
redirect. The error names the file and the target (`platform/llms-full.txt links /kit/after, which has no page`),
and exits 1, which wins over any `stale:` line. The scan runs on the text a run writes and, when the file's record
is stale and the file is kept, on the committed file; that file's bytes are not changed.

## Registered files and the root index

- Mintlify serves an `llms.txt` or `llms-full.txt` from any folder as `text/plain`. Below the root, only the files
  a `platformFiles` entry produces may be committed (`registeredOutputs(config)`: `<folder>llms.txt` and
  `<folder>llms-full.txt`); any other one is an error naming its path. The root `llms.txt` is generated; a root
  `llms-full.txt` is still refused.
- A link in `llms-index.mdx` or an index page to a nested `llms.txt` or `llms-full.txt` must name a registered file.
- A trail with a `platformFiles` entry and no `indexes` entry is indexed by its platform file: its line in the root
  `llms.txt` and the "Index for this section" link in `llms-pages.mdx` point to `<baseUrl>/<folder>llms.txt`, and
  its `extraIndexes` stay beside it. That URL must be listed in `llms-index.mdx`. A trail in both maps keeps its
  `indexes` page.
- The root `llms.txt` links a registered platform's files on its trail's own line, after the description, which
  `llmsDescriptionMax` cuts while the links stay whole: `<folder>llms.txt` unless it is already the line's link, then
  `<folder>llms-full.txt` when the run writes it or a copy is committed. `--check` requires each linked file in
  `llms-index.mdx`, and a `platformFiles` trail with no line of its own in the root index is an error.
- An `llms-*.mdx` index page that `docs.json` redirects is retired: it is not required in `indexes` or
  `llms-index.mdx` and not listed under "Product indexes", and its links are not checked. Wiring it in `indexes` or
  `extraIndexes`, or linking it from `llms-index.mdx`, is an error: link the destination.

## Deployed check

`check-full-corpus.mjs` checks Mintlify's root `/llms-full.txt` corpus, then every registered platform file on the
deployed site: status 200, a `content-type` starting `text/plain`, and bytes equal to the repository file. Each
failure is an `error:` naming the file and what differs (status, content type, or sizes and the first differing
byte); exit 1. A file that does not match yet is fetched again every 20 s until `--timeout` (seconds, default 900).

```bash
node scripts/llms/check-full-corpus.mjs --base <preview> --wait-for llms.txt --timeout 300   # pull request preview
node scripts/llms/check-full-corpus.mjs                                                       # production
```

`.github/workflows/llms-full-corpus.yml` runs it in one step: on the pull request's Mintlify preview, and nightly on
production. `--file <corpus.txt>` checks a local corpus only.

## Regeneration on main

`.github/workflows/llms-regenerate.yml` runs `node scripts/llms/generate-llms.mjs` after a merge to `main` that
touches a page, `docs.json`, a JSON config, a generated llms file or `scripts/llms/`, and opens one pull request
from `docs/llms-regenerate` with `llms.txt`, `llms-pages.mdx`, `sdk/javascript/llms.txt` and
`sdk/javascript/llms-full.txt`. The platform `llms.txt` is regenerated every time. The `llms-full.txt` is regenerated
when it has no record or its record is still valid; otherwise the run exits 2, the step warns and the other files
are still committed. Exit 1 (a structural error, including a broken link in a kept full-text file) fails the job.
`.github/workflows/llms-check.yml` and `llms-full-corpus.yml` run on pull requests that change any `llms.txt` or
`llms-full.txt`; the generator tests fail when a registered file is missing from those path filters or from
`add-paths`.

## Conversion rules

Every code block comes from `extractSnippets()` (`language`, `metadata`, `code`); `full-text.mjs` has no fence rule
of its own. A fence is re-written with its container's prefix and, when the code holds a backtick line, more ticks.

1. Frontmatter becomes `# <title>`, `Source: <URL>`, a blank line, then `> <description>`.
2. `Tabs` / `Tab` and `Accordion`: a `**<title>**` line, then the content. `Steps` / `Step`: a numbered list,
   `1. **<title>**`, content indented. `Note`, `Warning`, `Tip`, `Info`: a blockquote that opens with `> **<Name>**`.
   `CardGroup` / `Card`: one list item per card, `- [<title>](<href>): <text>` (`- **<title>**: <text>` without an
   href); `icon` and `cols` are dropped. `Frame` is dropped; `<img>` becomes a Markdown image. `<br/>` stays, in
   table cells only. An empty `<span id>` and `{/* */}` comments are dropped. The container's own indentation is
   removed; deeper indentation (a nested list) stays.
3. A snippet `import` line is removed and each `<Snippet prop="…" />` is replaced by the snippet's converted
   content with `{prop}` filled in, recursively.
4. Link, Card `href` and image targets become absolute URLs, resolved against the page the text is rendered on
   (for a snippet, the page that imports it): `/x#y` is `https://www.cometchat.com/docs/x#y`, `#y` is
   `https://www.cometchat.com/docs/<page>#y`, any other relative target is resolved against the page URL. A target
   with a scheme is kept. A body `---` is written `***`, so `---` outside code only separates pages.
5. Anything else outside code stops the run with the file and line: another component or HTML tag, an attribute
   that is not listed in `ATTRIBUTES`, a `{…}` expression, `export`, an H1 in a body, a missing snippet or prop.

## Comparison with the site

`compareMarkdown(ours, served, { base, page })` compares a page's section with the Markdown the site serves at
`<page>.md`. Both sides become a list of units: code blocks (read with `extractSnippets()`: language and code),
table rows (their cells, in order) and prose words, with each inline code span kept whole as written. It normalises
presentation only:

- the served preamble (agent frontmatter, "Documentation Index" and "Agent Instructions" blockquotes) and the
  hosting footer;
- whitespace between words, blockquote markers, bullet markers (`-`, `*`), `**`/`__` and `*`/`_` emphasis, table
  separator rows, `<br/>`, backslash escapes outside code, a lone `:` (a card is served as its link, then its text);
- in a code block, only the container's prefix on each line (the text before the opening fence's backticks: `> `,
  an indent), the fence options, line endings and one final newline; the code is otherwise compared byte for byte,
  indentation, blank lines and trailing space included, since whitespace in a template string or heredoc is a
  runtime value. Where the site renders a block differently, the MDX is the reference: the difference is recorded
  as a deviation when our output equals the source, and fixed in the converter when it does not;
- the served wrappers `[tab]`, `[accordion]`, `[card]`, and `[!NOTE]`, `[!WARNING]`, `[!TIP]` against our
  `**Note**`, `**Warning**`, `**Tip**` (`<Info>` is served as `[!NOTE]`); a step served as `**1. Title**` against
  `1. **Title**`; `theme={null}` on served fences (not compared: fence options);
- link targets: both sides are resolved against the page, a docs target loses its `.md`, and a served image on the
  CDN (`https://mintcdn.com/<project>/<hash>/<path>?…`) is `https://www.cometchat.com/docs/<path>`.

Anything else fails: a missing, changed or reordered word, inline code span, code line, table cell, link label or
target.

```bash
node scripts/llms/full-text.mjs --compare --base <preview or site URL> [--file sdk/javascript/llms-full.txt] <page>...
```

It fetches `<base>/<page>.md` for each page and exits 1 on a difference, with the first differing unit.

## Tests

```bash
node --test scripts/llms/full-text.test.mjs scripts/llms/generate-llms.test.mjs
```

The `llms` workflow runs both. `full-text.test.mjs` covers every conversion rule, each unsupported construct, the
comparison (one deletion fixture per content class) and every eligible page of the repository, and checks that the
committed file holds exactly the code of its pages. `generate-llms.test.mjs` covers the record, `--full-pages`,
every stale case, the page set and order of the committed file, and a run from a `git archive` export. The tests on
the committed file follow the generator: when the file is out of date or its record is stale they check that
`--check` warns (exit 2), then read what a run writes now, or skip when nothing is written.

# Snippet check and baseline

`check-snippets.mjs` compiles every JS and TS block of the pages directly under `sdk/javascript/` (never `2.0/` or
`3.0/`) against the published SDK typings, checks the keys passed to SDK listeners (`check-listener-keys.mjs`), and
checks the pages' links and the platform index (`check-doc-links.mjs`). `snippet-baseline.jsonl` lists every
failure that exists today, so a check can refuse new failures while the list shrinks. `snippet-baseline.mjs`
captures and verifies that list. All of them read pages, `docs.json` and the index from a Git revision; none
switches or edits the checkout.

## Install

```bash
npm ci --prefix scripts/llms
```

`package.json` pins exact versions of TypeScript 5.6.3, `@cometchat/chat-sdk-javascript` 4.3.1, `@types/react`
18.3.12 and `@types/node` 22.10.2, and nothing else; `package-lock.json` locks them and their dependencies, all from
the npm registry. The SDK version must equal `version` in `facts/javascript.json`. Every pin must agree across
`package.json`, the lock and the installed packages, or every command stops with `sdk_version_mismatch`. The
extractor, generator and link tests need no install.

## Policy

`snippet-check.config.json` holds the whole policy (`policyVersion` 2). Changing it changes `digests.config` in
the metadata, and `verify` then stops with `policy_mismatch` until a maintainer captures a new baseline.

- **Typings.** SDK types come only from the installed package, through its `exports`. Module resolution sees only
  `scripts/llms/node_modules`, and there only TypeScript, the SDK, the packages in `typePackages` and the packages
  the lock says they depend on. A `node_modules` folder elsewhere on the machine is never read.
- **Framework types.** `typePackages` lists `@types/node` and `@types/react`. Node's declarations are in every
  program (`types: ["node"]`, from `typeRoots`). React's reach a block only through the block's own
  `import … from "react"`; the `react` package itself is not installed and isn't needed. Other packages a page
  imports (`@cometchat/calls-sdk-javascript`, `@cometchat/cards-react`) are not installed, so those imports fail.
- **Compiler.** Both languages: `target` ES2022, `module` ESNext, `moduleResolution` Bundler, `lib` ES2022, DOM and
  DOM.Iterable, `jsx` preserve, `noEmit`. TS blocks add `strict`. JS blocks add `allowJs` and `checkJs`, with
  `strict` and `noImplicitAny` off: JS gets syntax and every `checkJs` diagnostic.
- **`skipLibCheck`.** On. It skips errors inside the installed packages' and TypeScript's own declaration files.
  It never hides a diagnostic in a block. Compiler trace and file-output callbacks are silent; only the safe
  renderer prints output.
- **One compiler program per block.** `moduleDetection: force` makes each block its own module. Each program
  contains one block and its explicit fixture, so global augmentations and imports cannot affect other blocks.
  A block sees only its own code: no injected import, no `declare module` stub, no global catch-all.
  A name the block doesn't declare or import fails. So does a module that isn't installed. The declaration files
  of the installed packages and the default library are parsed once per process and shared by the programs; that
  changes no result.
- **Diagnostics.** Every syntax and semantic diagnostic of a block counts. `excludedDiagnostics` lists the codes the
  check drops, each with a reason. It is empty: no code is excluded.
- **Fixtures.** A block marked `// fixture: <name>` (see above) gets that fixture's declarations, a global `.d.ts`
  script compiled separately with each marked block. `fixtures` maps names to `{ "declarations": "…" }`. There is
  one, `loggedIn`: the SDK's `CometChat` class and a `currentUser` of the SDK's `User` type, and nothing else. The
  block's own text is compiled unchanged, so its lines stay page lines. Any other marker fails with
  `SNIPPET-FIXTURE-UNKNOWN`; a fixture that doesn't parse fails its blocks with `SNIPPET-FIXTURE-INVALID`.
- **Folded fences and fence errors** are failures. They are never compiled.
- **`checks`** turns the three families below on; all are on.

### Listener keys

For each `new` expression in a block, the constructed class is resolved by the compiler, through import aliases.
It is checked only when it is declared in the SDK typings and its name ends in `Listener`; a class the block
declares or imports from anywhere else is never checked. When the expression's leftmost name has no declaration
at all, `CometChat.<Name>` is looked up as a static member of the SDK's `CometChat` class, and a bare `<Name>` as an
SDK export; anything else is not checked.

- A constructor declared `(...args: any[])` takes the class's own and inherited members, at every argument. A typed
  constructor takes the type of its parameter at that position, when that is an object type with no call
  signature (not a string, a number or `Function`).
- The keys are the properties of the argument's type: a literal, quoted or shorthand key, a variable that holds
  the object and a spread follow one rule. Each must be a member of the handler type. The member lists are read
  from the typings on every run; none is kept in this repository.
- A key that isn't a member fails with `SNIPPET-LISTENER-KEY`, at the key (or at the argument when the key isn't
  written in the block). When the compiler already reports that key (TS2353 or TS2561 on a typed literal), the
  check adds nothing. An argument whose keys can't be listed (a computed key, an `any` value, a spread argument)
  fails with `SNIPPET-LISTENER-DYNAMIC`, unless the compiler already reports that argument.
- These are diagnostics of their block, stored and compared like compiler diagnostics.

### Links

Every Markdown link, reference definition and MDX `href` in the prose of the pages (not in a code fence, inline
code, a comment or the frontmatter) is checked against the same revision. `/docs/`-prefixed, root-relative and
relative paths, same-page `#fragment`s and percent-encoded fragments resolve as the site serves them. External
links (any scheme, or `//`) are not fetched. Content imported from `snippets/` is not link-checked.

| Reason | When |
|---|---|
| `redirect_source` | The target is a `source` in `docs.json` `redirects` (exact, `:name` or `:name*`) |
| `missing_asset` | A target with a file extension other than `.md` or `.mdx` that the revision doesn't have |
| `missing_page` | No `<path>.mdx`, `<path>.md` or `<path>/index.mdx` |
| `missing_anchor` | The page has no heading or `id` attribute with that id |

A heading's id is the one the site renders: the text is lower-cased; `,`, `:`, `;`, `?`, `!`, quotes, `*`, `#`,
brackets, braces and pictographic symbols (Unicode `Extended_Pictographic`, and U+FE0F) are dropped; `(`, `)`, `.` and
each space become `-`, and in prose the spaces around a `-` go with it; inline code keeps `<`, `>`, `$` and `|`;
trailing `-` go. A repeated id gets `-2`, `-3`, … in page order. Headings of imported snippets are not seen. A broken
or missing `docs.json` stops with `invalid_docs_json`.

### Index

The platform index is `index.path` (`sdk/javascript/llms.txt`). While it doesn't exist, the check prints
`index not applicable` and passes. Once it exists:

- it is UTF-8 text with exactly one heading `Pages` (any level). The section runs to the next heading of the same
  or a higher level. Every nonblank line in it is a lower-level heading or an entry
  `- [Title](https://www.cometchat.com/docs/<path>.md)`, optionally followed by `: description`, and no path is
  listed twice. Anything else is one `index_malformed` failure, and membership is not checked;
- every eligible page has an entry in that section, or fails with `index_missing_page`. Eligible: the pages of the
  `index.trail` navigation section (`Chat & Messaging > SDKs > JavaScript`), current version only, that have a page
  file, minus pages whose frontmatter has `url:`, `noindex: true` or `hidden: true`; none when the section is
  hidden. The shared `sdk/reference/*` pages are in it. A link elsewhere in the file doesn't count.

Order, titles, descriptions, other entries and other sections are the generator's to check, not this check's. An
index whose navigation section doesn't exist stops with `index_section_missing`.

## Identity

Hashes are SHA-256, lower-case hex, of a JSON array that starts with `snippet-identity/v1`.

- **Block:** page path, language (`javascript` → `js`, `typescript` → `ts`), kind (`block`, `folded` or `error`),
  fixture name, code with LF endings, and its occurrence among identical tuples on that page. A folded fence's code is
  its trimmed lines; a fence error's is the message and the trimmed line. No line number, tab or prose is hashed, so
  editing text above a block keeps its identity. Two identical blocks on a page are two identities.
- **Diagnostic:** block identity, code (`TS2304`, `SNIPPET-…`), line and character within the block, and the message
  with machine paths replaced. Listener diagnostics use the same recipe; their message is the class and the key.
  The same block gaining a diagnostic gets a new key.
- **Link:** page path, kind `link`, the reason and the normalized target (`/<path>[#<fragment>]`), and its
  occurrence among identical failures on that page. Two identical broken links on a page are two identities.
- **Index:** the index path, kind `index`, the reason and its subject: the missing page's path, or nothing for a
  malformed file. One identity per missing page and one per malformed file, whatever the order, titles or lines.

## Baseline format

One JSON record per line, sorted by `id`, LF, final newline. Two forms:

```json
{"id":"<block hash>","kind":"block","file":"sdk/javascript/<page>.mdx","line":12,"language":"ts","reason":"Existing snippet diagnostic","owner":"raj-dubey1","diagnostics":[{"key":"<diagnostic hash>","code":"TS2304","line":13}]}
{"id":"<block hash>","diagnostics":["<diagnostic hash>"],"reason":"Existing snippet diagnostic","owner":"raj-dubey1"}
```

- **Located record.** `line` is the opening fence, the link's line, or the index's `Pages` heading (the first
  offending line of a malformed index); each diagnostic's `line` is its page line. Lines are for reading only and
  may move. No message, target or link text is stored. `kind` `folded` uses the reason `Existing folded fence`,
  `error` `Existing fence error`, `link` `Existing link failure` and `index` `Existing index failure`; those have no
  diagnostics and an empty `language`.
- **Hash-only record.** Only hashes, a fixed reason and the owner: no kind, page, line, code, language or text. The
  diagnostic keys are sorted and keep repeats. At capture, a classifier decides which failures are stored this way,
  for every kind. It reads `{"items":[{"id","path","texts"}]}` on stdin and prints `{"opaque":[<id>…]}`; a link's
  texts are its reason, target and link text, an index failure's its reason and subject. The maintainers keep it
  outside this repository. Capture has no default: without a working classifier it stops with `classifier_failed`.

`owner` is the code owner of `sdk/javascript/`. `snippet-baseline.meta.json` (schema `snippet-baseline-meta/v2`)
records the captured revision, the SDK, every pinned version, the config, lock and baseline digests, and counts
that depend only on the exception set: records by kind, hash-only records, and diagnostics by family. It has no
time or machine path. Page, block and passing totals go to stderr only, so adding or removing a passing block or
page needs no baseline or metadata edit.

## Verify

```bash
node scripts/llms/snippet-baseline.mjs verify --source-ref HEAD --base-ref origin/main
```

`verify` needs no classifier. It checks the pages at `--source-ref` and compares three sets:

- the **trusted** baseline: the file at `--base-ref`. When that revision has no baseline and its history never had
  one, the file at `--bootstrap-ref`, accepted only if its SHA-256 equals `--bootstrap-digest`. Neither:
  `trusted_base_unavailable`. A base whose history had the baseline or its metadata but lost them stops with
  `baseline_removed`. The trusted metadata must match the trusted baseline, the metadata schema, the installed
  versions, the config and the lock;
- the **proposed** baseline: the file at `--proposed-ref` (default `--source-ref`). It must exist: with no
  exceptions left it is an empty file. A missing file stops with `baseline_removed`;
- the **current** failures.

| Output | When |
|---|---|
| `added_exception <id> [<key>]` | The proposed file lists a record or diagnostic the trusted one lacks |
| `altered_exception <id>` | A trusted record changed form, kind, file, language, reason or owner |
| `new_failure <id>` | A failure the proposed file doesn't list |
| `new_diagnostic <id> <key>` | A listed block has a diagnostic the proposed file doesn't list |
| `stale_exception <id> [<key>]` | A proposed record or diagnostic that no longer fails: delete it |

Before accepting a proposal, `verify` checks its metadata: schema, source-commit form, corpus, versions, policy
and lock digests, baseline digest and the exception-set counts. A mismatch stops with
`proposed_metadata_mismatch`. When removing resolved exceptions, update the metadata as well so the revision works
as the next trusted base.

Removing a record or a diagnostic passes only when it no longer fails. Every kind, hash-only or located, follows
the same rules. A line prints hashes and a fixed reason. A location is added only from a located record in the
trusted baseline, never from the pages, `docs.json`, the index, the proposed file or a message. Errors print one
fixed code, such as `git_error`, `malformed_baseline`, `invalid_docs_json` or `invalid_arguments`, and nothing
they were given. Exit codes: 0 clean, 1 violations, 2 error. `node scripts/llms/check-snippets.mjs [--source-ref
<ref>]` prints the counts and the failure hashes the same way.

## Capture and reproduce

```bash
node scripts/llms/snippet-baseline.mjs capture --source-ref 56c63e69557b18ac5e93a1f77e366072e4c31374 \
  --classifier <classifier> --output - [--meta <file>]
```

The committed baseline was captured at `56c63e69557b18ac5e93a1f77e366072e4c31374` under policy version 2, with
the listener, link and index checks, the framework types and the `loggedIn` fixture (SHA-256
`24b3f59041296ad039029eda6e15dd26f4e8edc84d0fb461cb375f82fc6ae8a5`, metadata schema `snippet-baseline-meta/v2`).
It replaces the earlier capture taken at `5000052358ffba819d425727f193eb52f7efcd1e` under policy version 1 (SHA-256
`e752117e2acc85bf015546725de4f3670a8cf656fada4c2c176e74511d740ac9`), which stays in the history but is no longer a
valid bootstrap. From this capture on, the set can only shrink.

At that revision: 78 pages, 745 JS/TS blocks, 25 passing, 720 failing with 1938 diagnostics (1934 compiler, 4
listener), 0 folded fences, 0 fence errors, 0 link failures and 0 index failures. 11 of the 720 records are
hash-only.

## Bootstrap

The bootstrap revision is the commit that added the capture above, and the digest is its SHA-256
`24b3f59041296ad039029eda6e15dd26f4e8edc84d0fb461cb375f82fc6ae8a5`; the earlier artifact is rejected. Use the exact
bootstrap revision recorded with the baseline digest in the maintainer handoff. Select both from
trusted configuration, never from the branch under review. A check of a branch whose base has no baseline passes
that revision as `--bootstrap-ref` and the digest as `--bootstrap-digest`. Without a trusted base or that exact
bootstrap artifact, verification fails. Once initialized, the set can only shrink: no later change adds a record
or diagnostic, even while a branch's base predates the bootstrap revision. When the last exception goes,
`snippet-baseline.jsonl` stays as an empty file with its metadata. Deleting it is rejected, and a base that lost it
never falls back to the bootstrap set.

## The docs-snippets job

`.github/workflows/docs-snippets.yml` runs one job, `docs-snippets`, on every pull request. It has no path
filter, so a required check of that name always gets a result. It uses a read-only token, no secret and no
repository variable, and fork pull requests run it the same way.

```bash
node scripts/llms/run-docs-snippets.mjs [--route] --base <sha> --head <sha> --pr-head <sha> \
  --repository <owner/name> --pull-request <number> [--repo <dir>]
```

The job checks out GitHub's test merge of the pull request with its two parents. `--head` is that merge, `--base`
its first parent (the current tip of the base branch) and `--pr-head` the event's head SHA, which must be its
second parent. Anything else stops with `checkout_mismatch`, and malformed values with `invalid_arguments`. The
pull request's recorded base SHA is never used: it can lag the base branch.

**Routing.** The job reads the diff between `--base` and `--head`; a rename counts as both paths. It is relevant
when it touches `sdk/javascript/` (any depth), `scripts/llms/`, `docs.json`, one of the four shared reference
pages (`sdk/reference/messages.mdx`, `entities.mdx`, `auxiliary.mdx`, `calls.mdx`), the workflow, or a
`snippets/` file that a corpus page imports. A pull request that changes nothing relevant passes with `nothing
relevant changed`, without installing or reading any trust data. `--route` prints `relevant=` and `tests=` for
the workflow. The five tooling test files (this file's Tests list, without the extractor and generator tests,
which `llms-check.yml` runs) run only when `scripts/llms/` or the workflow changed. A relevant pull request then
installs the lock and runs `verify` for the corpus at the test merge, then the Quick Reference check (below).
The log prints counts, never path lists.

**The anchor.** `snippet-bootstrap.json` names the trusted digest of each exception set:

```json
{
  "version": 1,
  "sets": {
    "snippets": {
      "artifact": "scripts/llms/snippet-baseline.jsonl",
      "sha256": "<SHA-256 of the artifact in this same tree>",
      "bootstrap": { "commit": "<capture commit>", "sha256": "<SHA-256 of the artifact at that commit>" }
    }
  }
}
```

`sha256` is the current digest: in every commit it equals the SHA-256 of the artifact's Git blob in that tree.
`bootstrap` records the one capture the set started from and never changes. The digest is the authority; the
commit only says where the bytes are. The job prints `trust_path=base` or `trust_path=bootstrap`.

- **Base path**, when the base commit has the anchor. The trusted set is the base's artifact, and its SHA-256 must
  equal the base anchor's `sha256`. A missing entry or artifact stops with `trusted_anchor_missing`, a different
  digest with `trusted_anchor_mismatch`, and an unreadable anchor with `malformed_anchor`. The branch's copy is
  checked and never trusted. Every base entry must stay with the same `artifact` and `bootstrap`
  (`anchor_changed`). Its `sha256` must equal the artifact in the checked tree: `anchor_digest_mismatch <set>
  <digest>` prints the digest it needs. An entry the branch adds grants nothing until it is on the base.
- **Bootstrap path**, when the base has no anchor. It is allowed only for pull request 717 of `cometchat/docs` (a
  constant in the CLI, not a field of the anchor), with a base that has neither the anchor's artifacts nor the
  baseline files. Anything else stops with `trusted_anchor_missing`. The branch's anchor is trusted here, so its
  reviewer checks it. While `sha256` equals `bootstrap.sha256`, the checked artifact is the bootstrap set and
  nothing is fetched. Otherwise the job fetches exactly `bootstrap.commit`, which must hash to `bootstrap.sha256`.
  If the commit can't be fetched, the job stops with `trusted_base_unavailable`; if the digest differs, with
  `trusted_anchor_mismatch`.

Once pull request 717 is merged, by merge commit, squash or rebase, the base branch holds the anchor and the
artifact and they agree by digest. Every later pull request takes the base path, and the bootstrap commit is
never read again.

**Removing a resolved exception** changes three files in one pull request: the record leaves
`snippet-baseline.jsonl`, the metadata gets the new baseline digest and counts, and the anchor's `sha256` gets the
new digest (the job prints it). Two such pull requests open together conflict; the second updates after the first
merges. Adding a record or a diagnostic always fails, even with a matching new failure.

**Recovery.** If the base branch ever holds an anchor and an artifact that disagree (a merge over a failing check,
or a direct push), every relevant pull request fails, including the one that repairs it. The repair restores the
agreeing pair in a reviewed pull request merged over the failing check. Once the check is required, that needs a
repository admin's bypass.

**Making it required.** Requiring `docs-snippets` before merge is a branch-protection setting, which only a
repository admin can change. Confirm one live result from an unrelated pull request and one from a fork pull
request after pull request 717 merges, then ask an admin to require the check named exactly `docs-snippets`.
Nothing in the trust model depends on that setting.

## Quick Reference check

`check-quick-reference.mjs` is the job's second step. It reads every Quick Reference block of the immediate
`sdk/javascript/*.mdx` pages (old-version folders are not read): an `<Accordion>` titled "AI Integration Quick
Reference" or "Quick reference", or a heading with either title, which runs to the next heading of the same or a
higher level. An opening tag may run over several lines. A title inside a fence or an MDX comment is not a block. An unclosed accordion, a block inside a
block, or a fence or comment that never closes inside one is `malformed_block`.

```bash
node scripts/llms/check-quick-reference.mjs --base <sha> --head <sha> --pr-head <sha> \
  --repository <owner/name> --pull-request <number> [--repo <dir>]
```

The arguments, the test-merge check (`checkout_mismatch`) and the routing are the first step's: a pull request
that changes nothing relevant passes with `nothing relevant changed` before any trust data, compiler or typings is
read. Exit 0 clean, 1 anything else.

**What it checks.** Table cells, prose lines, inline code and fences in each block, against the SDK the facts file
selects (`scripts/llms/facts/javascript.json`, through the pin check: a package, lock or install that disagrees
stops with `sdk_version_mismatch`). Typings come from `read-typings.mjs`.

- **Names.** `CometChat.x`, class aliases (`CometChat.ConversationsRequestBuilder`), constructors, builder chains
  through `build()`'s declared return type, instances named after their class (`conversationsRequest`), and
  `Owner.method()` shorthand for an instance method. A name with no receiver (`.setLimit()`, `fetchNext()`)
  resolves through the class the same cell names last, then the cell, then the block, then the `CometChat`
  facade; a `.x()` span continues the previous span's chain (`.build()` → `.fetchNext()`). Failures:
  `unknown_name` (declared nowhere), `wrong_owner` (only on another class), `ambiguous_owner` (two classes in
  context declare it differently, or word for word when their facts rows differ), `unresolved_owner` (no class in context has it). Names the page declares in its
  own JS/TS fences, standard JavaScript names, label spans of plain words and key paths with no call
  (`file.size.max`) are not SDK names. Prose that says a name is absent doesn't exempt it.
- **Limits and defaults.** A claim (`maximum 50`, `up to fifty`, `default 100 MB`, `is required`, `no default`)
  binds to the facts row of its subject: the owner and method it names, or a setting the row names
  (`value.setting`). `BINDINGS` in the script holds keys and property names only, never values. A value that
  differs is `fact_mismatch`; a property the row doesn't have is `wrong_property`; a non-numeric default with no
  row is `unmapped_default`. Units are converted (`MB` against `defaultBytes`). Emphasis (`**fifty**`) is read
  through, and a negated claim (`is not required`) is checked as the opposite value. Every other number, including
  example arguments, arithmetic and comments, needs an allowlist record.
- **Server label.** A claim bound to a `serverSide: true` row needs `(enforced by the server)` after it in the same
  clause, before the next subject or claim: `server_label_missing`. Another cell's or another claim's label doesn't
  count.
- **Versions.** A version literal (`1.2.3`, `v1.2`) in text, a table, code or a comment is `sdk_version`. Link
  targets aren't read, so a versioned link target that prints no version passes. A version is never a number, so
  no allowlist record can cover it.

**Exceptions.** Two sets, each removal-only, compared on its own by `compareBaselines` and printed by
`renderViolations` (snippet-baseline.mjs):

- `quick-reference-baseline.jsonl`, one record per failure: `{ id, kind, file, line, reason, owner, diagnostics }`,
  or `{ id, diagnostics, reason, owner }` when the capture's classifier makes it hash-only. The id hashes the
  rule, the page, the subject (owner and name, or fact property and value) and its occurrence among identical
  failures on that page, never a line: a line shift keeps it, a changed value is a new one.
- `quick-reference-allowlist.json`, one record per number with no fact row: `{ id, page, context, literal,
  occurrence, reason, owner, diagnostics }` or the hash-only form. The id is recomputed from `page`, `context`,
  `literal` and `occurrence` when the file is read; a stored id that disagrees stops with
  `allowlist_identity_mismatch`. Allowlist records have no `file`, so their content never reaches the output.

An added identity fails (`added_exception`), with or without a matching new failure; a record whose failure is
gone fails (`stale_exception`) until it is deleted; a new failure fails (`new_failure`). Output lines start with
the set: `baseline new_failure <id>`. A location is printed only from a trusted record.

**The anchor.** `quick-reference-bootstrap.json` has the first step's schema and exactly three entries:
`quick-reference-baseline`, `quick-reference-allowlist` and `quick-reference-metadata`, for the two sets and
`quick-reference-baseline.meta.json`, all with one `bootstrap.commit`. The script calls the shared `trustFor` of
run-docs-snippets.mjs once per entry with this file's path (a constant; no flag, variable or input selects an
anchor), then requires: the same trust path for all three; exactly these entries and artifacts in the trusted copy
and, on the base path, in the branch's copy (`malformed_anchor`, `anchor_changed`); one capture commit; the
manifest's `sha256` equal to its `bootstrap.sha256`, and the manifest's recorded baseline and allowlist digests
equal to those entries' `bootstrap.sha256` (`trusted_anchor_mismatch`); and, when any set needed the capture
commit, all three artifacts there hashing to their `bootstrap.sha256`. It prints
`quick_reference_trust_path=base` or `quick_reference_trust_path=bootstrap`. The two anchors are independent:
each file decides its own check's path, and neither is ever read for the other.

`bootstrap` is the one-time record of the capture and is never edited: not on either path, not before pull
request 717 merges and not after. On the bootstrap path the job can't tell a repointed `bootstrap.commit` that
holds the same bytes from the recorded one, so review keeps it fixed: the reviewer recomputes the three digests at
the recorded commit and checks that the anchor's commit changes no other file, and the owner repeats that on pull
request 717's final head before marking it ready. If the capture commit is unavailable before the merge, the check
fails with `trusted_base_unavailable`: stop, and return the ticket for a reviewed recovery revision. Never point
`bootstrap.commit` somewhere else.

**Removing a resolved exception** changes two files in one pull request: the record leaves its set, and that
set's anchor entry gets the new `sha256` (the job prints `anchor_digest_mismatch <set> <digest>`). The manifest and
its entry never change. Recovery when `main`'s trust data disagrees is the first step's.

**Capture** (once, by a maintainer, at a recorded commit):

```bash
node scripts/llms/check-quick-reference.mjs capture --source-ref <commit> --classifier <executable> --out-dir <dir>
```

The classifier is the first step's contract (`{"items":[{id, path, texts}]}` in, `{"opaque":[ids]}` out) and
stays private; without a valid one the capture stops. The manifest records the source commit, the identity
version, the corpus, the digests of the checker, the reader, the facts file and both sets, and counts. It holds no
time and no SDK version, and selects nothing.

## Signature rows

```bash
node scripts/llms/print-signatures.mjs --method CometChat.login --method ConversationsRequestBuilder.setLimit \
  --method MessagesRequestBuilder.setUpdatedAfter --out <file.md>
```

One Markdown table row per declared overload, from the typings the facts file selects: the method as a code
span, then its declared signature as a code span. Requests are sorted and deduplicated, overloads keep declaration order, `|` is escaped as `\|`, and
the file ends with one newline, so a second run changes no bytes. A missing member is `method_not_found` and a
member declared both static and on instances `method_ambiguous` (exit 1). A signature is printed as declared: a
broad declaration (`static login(...args: any): Promise<User>`) is never replaced by inferred overloads, and a
runtime caveat never changes a declared type (`setUpdatedAfter(updatedAt: string): this`); a page states caveats
in its own words, beside the row.

## Tests

```bash
npm ci --prefix scripts/llms
node --test scripts/llms/docs-snippets.test.mjs scripts/llms/check-listener-keys.test.mjs \
  scripts/llms/check-doc-links.test.mjs scripts/llms/snippet-baseline.test.mjs \
  scripts/llms/quick-reference.test.mjs scripts/llms/extract-snippets.test.mjs scripts/llms/generate-llms.test.mjs
```

Synthetic pages only. The link and CLI tests build throwaway Git repositories and run the CLIs as subprocesses.
`docs-snippets.test.mjs` stands in for `main`, the pull request and GitHub's test merge with throwaway repositories
and runs the job's CLI. It covers routing, both trust paths, the three merge methods, the ratchet for any set,
the checker policy and the output rules. `quick-reference.test.mjs` does the same for the Quick Reference check:
discovery, names, facts, the server label, versions, signature rows, both trust paths, the three merge methods,
the two anchors side by side, and the output rules.
