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

# Snippet check and baseline

`check-snippets.mjs` compiles every JS and TS block of the pages directly under `sdk/javascript/` (never `2.0/` or
`3.0/`) against the published SDK typings. `snippet-baseline.jsonl` lists every block that fails today, so a check
can refuse new failures while the list shrinks. `snippet-baseline.mjs` captures and verifies that list. Both read
pages from a Git revision; neither switches or edits the checkout.

## Install

```bash
npm ci --prefix scripts/llms
```

`package.json` pins TypeScript 5.6.3 and `@cometchat/chat-sdk-javascript` 4.3.1; `package-lock.json` locks them.
The SDK version must equal `version` in `facts/javascript.json`, the lock and the installed package, or every
command stops with `sdk_version_mismatch`. The extractor and generator tests need no install.

## Policy

`snippet-check.config.json` holds the whole policy. Changing it changes `digests.config` in the metadata, and
`verify` then stops with `policy_mismatch` until a maintainer captures a new baseline.

- **Typings.** SDK types come only from the installed package, through its `exports`. Module resolution sees only
  `scripts/llms/node_modules`; a `node_modules` folder elsewhere on the machine is never read.
- **Compiler.** Both languages: `target` ES2022, `module` ESNext, `moduleResolution` Bundler, `lib` ES2022, DOM and
  DOM.Iterable, `jsx` preserve, `types` none, `noEmit`. TS blocks add `strict`. JS blocks add `allowJs` and
  `checkJs`, with `strict` and `noImplicitAny` off.
- **`skipLibCheck`.** On. It skips errors inside the SDK's and TypeScript's own declaration files. It never hides a
  diagnostic in a block. Compiler trace and file-output callbacks are silent; only the safe renderer prints output.
- **One compiler program per block.** `moduleDetection: force` makes each block its own module. Each program
  contains one block and its explicit fixture, so global augmentations and imports cannot affect other blocks.
  A block sees only its own code: no injected import, no `declare module` stub, no global catch-all.
  A name the block doesn't declare or import fails. So does a module that isn't installed.
- **Diagnostics.** Every syntax and semantic diagnostic of a block counts. `excludedDiagnostics` lists the codes the
  check drops, each with a reason. It is empty: no code is excluded.
- **Fixtures.** A block marked `// fixture: <name>` (see above) gets that fixture's declarations, a global `.d.ts`
  script compiled separately with each marked block. `fixtures` maps names to `{ "declarations": "…" }`. It is empty,
  so every marker fails with `SNIPPET-FIXTURE-UNKNOWN`. A fixture that doesn't parse fails its blocks with
  `SNIPPET-FIXTURE-INVALID`.
- **Folded fences and fence errors** are failures. They are never compiled.

## Identity

Hashes are SHA-256, lower-case hex, of a JSON array that starts with `snippet-identity/v1`.

- **Block:** page path, language (`javascript` → `js`, `typescript` → `ts`), kind (`block`, `folded` or `error`),
  fixture name, code with LF endings, and its occurrence among identical tuples on that page. A folded fence's code is
  its trimmed lines; a fence error's is the message and the trimmed line. No line number, tab or prose is hashed, so
  editing text above a block keeps its identity. Two identical blocks on a page are two identities.
- **Diagnostic:** block identity, code (`TS2304`, `SNIPPET-…`), line and character within the block, and the message
  with machine paths replaced. The same block gaining a diagnostic gets a new key.

## Baseline format

One JSON record per line, sorted by `id`, LF, final newline. Two forms:

```json
{"id":"<block hash>","kind":"block","file":"sdk/javascript/<page>.mdx","line":12,"language":"ts","reason":"Existing snippet diagnostic","owner":"raj-dubey1","diagnostics":[{"key":"<diagnostic hash>","code":"TS2304","line":13}]}
{"id":"<block hash>","diagnostics":["<diagnostic hash>"],"reason":"Existing snippet diagnostic","owner":"raj-dubey1"}
```

- **Located record.** `line` is the opening fence; each diagnostic's `line` is its page line. Lines are for reading
  only and may move. No message text is stored. `kind` `folded` uses the reason `Existing folded fence`, `error`
  uses `Existing fence error`; both have no diagnostics.
- **Hash-only record.** Only hashes, a fixed reason and the owner: no page, line, code, language or text. The
  diagnostic keys are sorted and keep repeats. At capture, a classifier decides which failures are stored this way.
  It reads `{"items":[{"id","path","texts"}]}` on stdin and prints `{"opaque":[<id>…]}`. The maintainers keep it
  outside this repository. Capture has no default: without a working classifier it stops with `classifier_failed`.

`owner` is the code owner of `sdk/javascript/`. `snippet-baseline.meta.json` records the captured revision, SDK
and TypeScript versions, the config, lock and baseline digests, and the counts. It has no time or machine path.

## Verify

```bash
node scripts/llms/snippet-baseline.mjs verify --source-ref HEAD --base-ref origin/main
```

`verify` needs no classifier. It checks the pages at `--source-ref` and compares three sets:

- the **trusted** baseline: the file at `--base-ref`. When that revision has no baseline and its history never had
  one, the file at `--bootstrap-ref`, accepted only if its SHA-256 equals `--bootstrap-digest`. Neither:
  `trusted_base_unavailable`. A base whose history had the baseline or its metadata but lost them stops with
  `baseline_removed`. The trusted metadata must match the trusted baseline, the installed versions, the config and
  the lock;
- the **proposed** baseline: the file at `--proposed-ref` (default `--source-ref`). It must exist: with no
  exceptions left it is an empty file. A missing file stops with `baseline_removed`;
- the **current** failures.

| Output | When |
|---|---|
| `added_exception <id> [<key>]` | The proposed file lists a record or diagnostic the trusted one lacks |
| `altered_exception <id>` | A trusted record changed form, kind, file, language, reason or owner |
| `new_failure <id>` | A failing block the proposed file doesn't list |
| `new_diagnostic <id> <key>` | A listed block has a diagnostic the proposed file doesn't list |
| `stale_exception <id> [<key>]` | A proposed record or diagnostic that no longer fails: delete it |

Before accepting a proposal, `verify` checks its metadata schema, source-commit form, corpus, versions, policy
and lock digests, baseline digest and current counts. A mismatch stops with `proposed_metadata_mismatch`.
When removing resolved exceptions, update the metadata as well so the revision works as the next trusted base.

Removing a record or a diagnostic passes only when it no longer fails. Hash-only and located records follow the
same rules. A line prints hashes and a fixed reason. A location is added only from a located record in the trusted
baseline, never from the pages, the proposed file or a message. Errors print one fixed code, such as
`git_error`, `malformed_baseline` or `invalid_arguments`, and nothing they were given. Exit codes: 0 clean, 1
violations, 2 error. `node scripts/llms/check-snippets.mjs [--source-ref <ref>]` prints the counts and the
failing block hashes the same way.

## Capture and reproduce

```bash
node scripts/llms/snippet-baseline.mjs capture --source-ref 5000052358ffba819d425727f193eb52f7efcd1e \
  --classifier <classifier> --output - [--meta <file>]
```

The baseline was captured at `5000052358ffba819d425727f193eb52f7efcd1e`, the commit containing the isolated checker. Run at
the commit that added the baseline, this prints `snippet-baseline.jsonl` byte for byte (SHA-256
`e752117e2acc85bf015546725de4f3670a8cf656fada4c2c176e74511d740ac9`). Two runs give the same bytes. Counts go to
stderr.

At that revision: 78 pages, 751 JS/TS blocks, 16 passing, 735 failing with 1974 diagnostics, 0 folded fences and
0 fence errors. Earlier estimates used a different corpus and checking policy. Each block now needs its own
imports and declarations; unknown names count, JS uses `checkJs` and TS uses strict checking. Prior page splits
changed the corpus, and earlier fence repairs removed the folded fences.

## Bootstrap

Use the exact bootstrap revision recorded with the baseline digest in the maintainer handoff. Select both from
trusted configuration, never from the branch under review. A check of a branch whose base has no baseline passes
that revision as `--bootstrap-ref` and the digest above as `--bootstrap-digest`. Without a trusted base or that
exact bootstrap artifact, verification fails. Once initialized, the set can only shrink: no later change adds a
record or diagnostic, even while a branch's base predates the bootstrap revision. When the last exception goes,
`snippet-baseline.jsonl` stays as an empty file with its metadata. Deleting it is rejected, and a base that lost it
never falls back to the bootstrap set.

## Tests

```bash
npm ci --prefix scripts/llms
node --test scripts/llms/snippet-baseline.test.mjs
```

Synthetic pages only. The CLI tests build throwaway Git repositories and run both CLIs as subprocesses.
