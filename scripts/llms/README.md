# Snippet extractor

`extract-snippets.mjs` is the only code-fence parser in `scripts/`. The `llms-full.txt` generator imports it. A snippet
check, which compiles the code blocks, is planned and isn't in this repository yet: it has to import it too, so that
both see the same code. Neither may parse fences on its own.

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

`selectCheckBlocks(blocks)` returns the blocks for the planned snippet check to compile: languages in `CHECK_LANGUAGES`, which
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
- The extractor only reads the marker. The planned snippet check defines each fixture (here, a logged-in user
  in `currentUser`), resolves the name and rejects an unknown one. A marker never hides a diagnostic.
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
node scripts/llms/extract-snippets.mjs sdk/javascript/v5/*.mdx
```

`check` counts the JS/TS blocks and `checkFolded` the folded JS/TS fences. On the 71 pages directly under
`sdk/javascript/` at `f059edc76802439f60a8db03606f65cbafea4240` the extractor finds 706 JS/TS blocks and 17
folded fences.

# Full-text file

Each registered platform file (`platformFiles` in `llms.config.json`) has a full-text companion,
`<folder>llms-full.txt` (`sdk/javascript/v5/llms-full.txt`): the text and code of the pages its `llms.txt` lists, in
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
node scripts/llms/generate-llms.mjs --full-pages <list> [--output sdk/javascript/v5/llms-full.txt]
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

When a file leaves pages out, its first lines name each one with a link ("Not in this file").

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
- An entry with a `version` holds that version's pages instead of the current one's, for a beta that isn't the default
  yet. Its files are linked on that version's `extraIndexes` line.
- `omitFromDescriptions` lists phrases that most of a platform's page descriptions repeat. Its `llms.txt` leaves them
  out, to stay under the 20,000-byte limit; the pages and every other file keep them.
- An `llms-*.mdx` index page that `docs.json` redirects is retired: it is not required in `indexes` or
  `llms-index.mdx` and not listed under "Product indexes", and its links are not checked. Wiring it in `indexes` or
  `extraIndexes`, or linking it from `llms-index.mdx`, is an error: link the destination.

## Deployed check

`check-full-corpus.mjs` checks Mintlify's root `/llms-full.txt` corpus, then every registered platform file on the
deployed site: status 200, a `content-type` starting `text/plain`, and bytes equal to the repository file. Each
failure is an `error:` naming the file and what differs (status, content type, or sizes and the first differing
byte); exit 1. With `--wait-for` (a preview), different bytes are only a `::warning::`, because Mintlify can keep the
files of the branch's first push. A file that does not match yet is fetched again every 20 s until `--timeout` (seconds, default 900).

```bash
node scripts/llms/check-full-corpus.mjs --base <preview> --wait-for llms.txt --timeout 300   # pull request preview
node scripts/llms/check-full-corpus.mjs                                                       # production
```

`.github/workflows/llms-full-corpus.yml` runs it in one step: on the pull request's Mintlify preview, and nightly on
production. `--file <corpus.txt>` checks a local corpus only.

## Regeneration on main

`.github/workflows/llms-regenerate.yml` runs `node scripts/llms/generate-llms.mjs` after a merge to `main` that
touches a page, `docs.json`, a JSON config, a generated llms file or `scripts/llms/`, and opens one pull request
from `docs/llms-regenerate` with `llms.txt`, `llms-pages.mdx` and each registered platform's `llms.txt` and
`llms-full.txt`. A platform's `llms.txt` is regenerated every time. Its `llms-full.txt` is regenerated when it has no record or its record is still valid; otherwise the run exits 2, the step warns and the other files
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
   content with `{prop}` filled in, recursively, inside code blocks too. There, other braces are code and stay.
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
node scripts/llms/full-text.mjs --compare --base <preview or site URL> [--file sdk/javascript/v5/llms-full.txt] <page>...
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
