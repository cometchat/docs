// node scripts/llms/print-signatures.mjs --method <Owner.member> [--method …] [--out <file>]
//
// Full declared signature rows for named SDK methods, from the installed typings the facts file selects
// (read-typings.mjs). One Markdown table row per declared overload, in declaration order; requests sorted and
// deduplicated; `|` escaped the same way every time; a final newline. Two runs give the same bytes. A signature is
// printed as declared: a broad declaration is never replaced by inferred overloads, and a runtime caveat never
// changes a declared type, so pages keep caveats in their own text. Output is the table, or one fixed error code.
// Exit 0 written, 1 a request failed, 2 anything else. See README.md, "Signature rows".
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SafeError } from './check-snippets.mjs';
import { loadTypings } from './read-typings.mjs';

const TOOL = 'print-signatures';
const IDENTITY = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/;
const OUT = /^[A-Za-z0-9._/-]+$/;

/** One Markdown code span for a table cell: pipes escaped, and a longer fence when the text holds a backtick. */
export function cell(text) {
  const escaped = text.replaceAll('|', '\\|');
  if (!escaped.includes('`')) return `\`${escaped}\``;
  const longest = Math.max(...(escaped.match(/`+/g) ?? ['']).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence} ${escaped} ${fence}`;
}

/** The table for `methods` (identities `Owner.member`). Throws `method_not_found` or `method_ambiguous`. */
export function signatureTable(typings, methods) {
  const wanted = [...new Set(methods)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rows = ['| Method | Declared signature |', '| --- | --- |'];
  for (const identity of wanted) {
    for (const signature of typings.signatures(identity)) rows.push(`| ${cell(identity)} | ${cell(signature)} |`);
  }
  return `${rows.join('\n')}\n`;
}

export function parseArgs(argv) {
  const methods = [];
  let out = null;
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new SafeError('invalid_arguments');
    if (flag === '--method' && IDENTITY.test(value)) methods.push(value);
    else if (flag === '--out' && out === null && OUT.test(value)) out = value;
    else throw new SafeError('invalid_arguments');
  }
  if (!methods.length) throw new SafeError('invalid_arguments');
  return { methods, out };
}

export async function runCli(argv, out = process.stdout, err = process.stderr) {
  try {
    const options = parseArgs(argv);
    const table = signatureTable(loadTypings().typings, options.methods);
    if (options.out === null) out.write(table);
    else {
      try {
        writeFileSync(options.out, table);
      } catch {
        throw new SafeError('write_failed');
      }
    }
    err.write(`${TOOL}: ${new Set(options.methods).size} methods\n`);
    return 0;
  } catch (error) {
    const code = error instanceof SafeError ? error.code : 'internal_error';
    err.write(`${TOOL}: error ${code}\n`);
    return ['method_not_found', 'method_ambiguous', 'invalid_method'].includes(code) ? 1 : 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write(`${TOOL}: error internal_error\n`);
    process.exitCode = 2;
  });
}
