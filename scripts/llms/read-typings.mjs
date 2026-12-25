// The published SDK's declarations as a model: classes, interfaces, enums, functions and constants, with their
// members, overloads, `extends` chains and `static X: typeof X` aliases. Parsed with the locked TypeScript from the
// installed package the facts file selects (scripts/llms/facts/javascript.json); the pin check refuses an installed
// package, lock or package.json that disagrees with it. No version is named here. Used by check-quick-reference.mjs
// and print-signatures.mjs. See README.md, "Quick Reference check".
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOLING_DIR, SafeError, loadConfig } from './check-snippets.mjs';
import { checkPins } from './snippet-baseline.mjs';

const require = createRequire(import.meta.url);

/** The locked TypeScript compiler, or `tooling_not_installed`. */
export function typescript() {
  try {
    return require('typescript');
  } catch {
    throw new SafeError('tooling_not_installed');
  }
}

const squash = (text) => text.replace(/\s+/g, ' ').trim();
const nameOf = (ts, node) => (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : null);
const isStatic = (ts, node) => Boolean(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static);

/** The declared text of a member or function, as printed: one line, no JSDoc, no trailing semicolon. */
function declaredText(ts, node, sourceFile) {
  return squash(node.getText(sourceFile)).replace(/;$/, '');
}

/** A type's single referenced name (`Foo`, `Foo[]` is not one), `this`, or null. */
function referencedName(ts, type) {
  if (!type) return null;
  if (type.kind === ts.SyntaxKind.ThisType) return 'this';
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) return type.typeName.text;
  return null;
}

function memberOf(ts, node, sourceFile, owner) {
  const base = { static: isStatic(ts, node), signature: declaredText(ts, node, sourceFile), owner };
  if (ts.isConstructorDeclaration(node) || ts.isConstructSignatureDeclaration(node)) {
    return { ...base, name: 'constructor', kind: 'constructor', returns: owner };
  }
  const name = nameOf(ts, node);
  if (name === null) return null;
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
    return { ...base, name, kind: 'method', returns: referencedName(ts, node.type) };
  }
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return { ...base, name, kind: 'accessor', returns: referencedName(ts, node.type) };
  }
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
    const type = node.type;
    const alias = type && ts.isTypeQueryNode(type) && ts.isIdentifier(type.exprName) ? type.exprName.text : null;
    const keys = type && ts.isTypeLiteralNode(type)
      ? type.members.map((m) => nameOf(ts, m)).filter((n) => n !== null) : null;
    return { ...base, name, kind: 'property', aliasOf: alias, keys, returns: alias ? null : referencedName(ts, type) };
  }
  return null;
}

/**
 * The declarations of one bundled `.d.ts` file. Every top-level name maps to `{ name, kind, heritage, members }`,
 * where `members` is a Map of member name to its declarations in source order (each overload is one entry).
 */
export function parseTypings(ts, text, fileName = 'typings.d.ts') {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = new Map();
  const add = (name, decl) => {
    if (declarations.has(name)) throw new SafeError('typings_ambiguous');
    declarations.set(name, decl);
  };
  for (const statement of sourceFile.statements) {
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      const name = statement.name?.text;
      if (!name) continue;
      const kind = ts.isClassDeclaration(statement) ? 'class' : 'interface';
      const heritage = (statement.heritageClauses ?? [])
        .filter((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
        .flatMap((h) => h.types.map((t) => (ts.isIdentifier(t.expression) ? t.expression.text : null)).filter(Boolean));
      const members = new Map();
      for (const node of statement.members) {
        const member = memberOf(ts, node, sourceFile, name);
        if (!member) continue;
        if (!members.has(member.name)) members.set(member.name, []);
        members.get(member.name).push(member);
      }
      if (declarations.has(name) && declarations.get(name).kind === 'interface' && kind === 'interface') {
        // Declaration merging: one interface declared twice.
        for (const [k, v] of members) declarations.get(name).members.set(k, [...(declarations.get(name).members.get(k) ?? []), ...v]);
        continue;
      }
      add(name, { name, kind, heritage, members });
    } else if (ts.isEnumDeclaration(statement)) {
      const name = statement.name.text;
      const members = new Map(statement.members.map((m) => [m.name.getText(sourceFile), [{
        name: m.name.getText(sourceFile), kind: 'enumMember', static: true, signature: squash(m.getText(sourceFile)), owner: name, returns: null,
      }]]));
      add(name, { name, kind: 'enum', heritage: [], members });
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      const name = statement.name.text;
      const entry = { name, kind: 'function', static: true, signature: declaredText(ts, statement, sourceFile), owner: null, returns: referencedName(ts, statement.type) };
      if (declarations.has(name) && declarations.get(name).kind === 'function') declarations.get(name).overloads.push(entry);
      else add(name, { name, kind: 'function', heritage: [], members: new Map(), overloads: [entry] });
    } else if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) add(d.name.text, { name: d.name.text, kind: 'const', heritage: [], members: new Map() });
      }
    } else if (ts.isTypeAliasDeclaration(statement)) {
      add(statement.name.text, { name: statement.name.text, kind: 'type', heritage: [], members: new Map() });
    }
  }
  return new Typings(declarations);
}

/** Lookups over the parsed declarations. `side` is `static` (the class itself) or `instance`. */
export class Typings {
  constructor(declarations) {
    this.declarations = declarations;
    this.memberIndex = null;
  }

  has(name) {
    return this.declarations.has(name);
  }

  decl(name) {
    return this.declarations.get(name) ?? null;
  }

  /** Is this a class whose instances or statics can be addressed (class, interface, enum)? */
  isOwner(name) {
    return ['class', 'interface', 'enum'].includes(this.decl(name)?.kind);
  }

  /** The declarations of `owner.name` on `side`, own first, then along `extends`; null when none. */
  member(owner, name, side) {
    const seen = new Set();
    const walk = (n) => {
      const d = this.decl(n);
      if (!d || seen.has(n)) return null;
      seen.add(n);
      const own = (d.members.get(name) ?? []).filter((m) => (d.kind === 'enum' ? side === 'static'
        : m.kind === 'constructor' ? side === 'static' : (side === 'static') === m.static));
      if (own.length) return own;
      for (const parent of d.heritage) {
        const found = walk(parent);
        if (found) return found;
      }
      return null;
    };
    return walk(owner);
  }

  /** Every owner (class, interface or enum) that declares a member `name` on `side`, sorted. */
  ownersOf(name, side) {
    if (!this.memberIndex) {
      this.memberIndex = new Map();
      for (const d of this.declarations.values()) {
        if (!this.isOwner(d.name)) continue;
        for (const [n, entries] of d.members) {
          for (const e of entries) {
            const s = d.kind === 'enum' || e.kind === 'constructor' || e.static ? 'static' : 'instance';
            const key = `${s}\0${n}`;
            if (!this.memberIndex.has(key)) this.memberIndex.set(key, new Set());
            this.memberIndex.get(key).add(d.name);
          }
        }
      }
    }
    return [...(this.memberIndex.get(`${side}\0${name}`) ?? [])].sort();
  }

  /**
   * The full declared signatures of `Owner.member`, in declaration order. A member declared both static and on
   * instances is ambiguous; a missing owner or member is not found. Inherited members print as declared.
   */
  signatures(identity) {
    const m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(identity);
    if (!m) throw new SafeError('invalid_method');
    const [, owner, name] = m;
    if (!this.isOwner(owner)) throw new SafeError('method_not_found');
    const found = ['static', 'instance'].map((side) => this.member(owner, name, side)).filter(Boolean);
    if (found.length === 0) throw new SafeError('method_not_found');
    if (found.length > 1) throw new SafeError('method_ambiguous');
    return found[0].map((e) => e.signature);
  }
}

/** The SDK package's declaration entry, from its own package.json (`types`, else `typings`). */
function declarationEntry(packageDir) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  } catch {
    throw new SafeError('tooling_not_installed');
  }
  const entry = pkg.types ?? pkg.typings;
  if (typeof entry !== 'string' || !/^(\.\/)?[A-Za-z0-9._/-]+\.d\.ts$/.test(entry) || entry.includes('..')) throw new SafeError('typings_not_found');
  return join(packageDir, entry);
}

let loaded = null;

/**
 * The installed SDK's typings. The package and version come from the facts file through the pin check, which also
 * requires package.json, the lock and the installed package to agree with it (`sdk_version_mismatch`).
 * Returns `{ package, version, typings }`.
 */
export function loadTypings({ config = loadConfig() } = {}) {
  if (loaded) return loaded;
  const pins = checkPins(config);
  const ts = typescript();
  const packageDir = join(TOOLING_DIR, 'node_modules', ...pins.sdk.package.split('/'));
  let text;
  try {
    text = readFileSync(declarationEntry(packageDir), 'utf8');
  } catch (error) {
    throw error instanceof SafeError ? error : new SafeError('typings_not_found');
  }
  loaded = { package: pins.sdk.package, version: pins.sdk.version, typings: parseTypings(ts, text) };
  return loaded;
}
