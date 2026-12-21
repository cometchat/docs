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
