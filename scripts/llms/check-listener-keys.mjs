// The listener-key check of the snippet check. No CLI: check-snippets.mjs runs it on each block's own program.
//
// A key passed to an SDK listener constructor must be a member of that constructor's handler type, read from the
// installed typings on every run; no list of names is kept. The constructed class must be declared in the SDK
// typings and end in `Listener`; a class a block declares or imports from elsewhere is never checked. When the
// expression's leftmost name has no declaration at all, `CometChat.<Name>` is looked up as a static member of the
// SDK's `CometChat` class and a bare `<Name>` as an SDK export. Results are diagnostics in memory, never printed.
import { join, sep } from 'node:path';

export const LISTENER_KEY = 'SNIPPET-LISTENER-KEY';
export const LISTENER_DYNAMIC = 'SNIPPET-LISTENER-DYNAMIC';
// The compiler's own excess-property diagnostics on an object literal at a typed position.
const COMPILER_KEY_CODES = new Set([2353, 2561]);
const NAME = /Listener$/;

/** Is `fileName` inside the installed SDK package? */
export const sdkFileTest = (toolingDir, sdkPackage) => {
  const root = join(toolingDir, 'node_modules', ...sdkPackage.split('/')) + sep;
  return (fileName) => fileName.startsWith(root);
};

const resolveAlias = (ts, checker, symbol) => (symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);

/** The SDK listener class `symbol` stands for, or null: a class declared in the SDK typings whose name ends in Listener. */
function sdkListenerClass(ts, checker, symbol, isSdkFile) {
  const s = resolveAlias(ts, checker, symbol);
  if (!s || !(s.flags & ts.SymbolFlags.Class) || !NAME.test(s.name)) return null;
  return (s.declarations ?? []).some((d) => isSdkFile(d.getSourceFile().fileName)) ? s : null;
}

const isRestAny = (ts, checker, parameter) => {
  const decl = parameter.valueDeclaration;
  if (!decl || !ts.isParameter(decl) || !decl.dotDotDotToken) return false;
  const type = checker.getTypeOfSymbol(parameter);
  return checker.isArrayType(type) && Boolean(checker.getTypeArguments(type)[0]?.flags & ts.TypeFlags.Any);
};

/** A handler type: an object type with no call signature that is not the global `Function`. */
function handlerNames(ts, checker, type) {
  const t = checker.getNonNullableType(type);
  if (!(t.flags & ts.TypeFlags.Object) || checker.getSignaturesOfType(t, ts.SignatureKind.Call).length) return null;
  if (t.symbol?.name === 'Function' && !(t.symbol.flags & ts.SymbolFlags.Class)) return null;
  if (checker.getIndexInfosOfType(t).length) return null;
  return new Set(checker.getPropertiesOfType(t).map((p) => p.name));
}

/**
 * The handler rule for one SDK listener class in `checker`'s program: `{ name, at(index) }`, where `at` gives the
 * handler member names for the argument at that position, or null when it is not a handler position. A
 * constructor declared `(...args: any[])` takes the class's own and inherited members at every position; a typed
 * constructor takes its parameter's type at that position.
 */
export function listenerRule(ts, checker, classSymbol, signature) {
  const statics = checker.getTypeOfSymbol(classSymbol);
  const signatures = checker.getSignaturesOfType(statics, ts.SignatureKind.Construct);
  const untyped = signatures.length > 0 && signatures.every((s) => s.parameters.length === 1 && isRestAny(ts, checker, s.parameters[0]));
  if (untyped) {
    const names = new Set(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(classSymbol)).map((p) => p.name));
    return { name: classSymbol.name, untyped: true, at: () => names };
  }
  const sig = signature ?? (signatures.length === 1 ? signatures[0] : null);
  return {
    name: classSymbol.name,
    untyped: false,
    at(index) {
      if (!sig) return null;
      const params = sig.parameters;
      let type;
      if (index < params.length && !(params[index].valueDeclaration?.dotDotDotToken)) {
        type = checker.getTypeOfSymbol(params[index]);
      } else {
        const last = params[params.length - 1];
        if (!last?.valueDeclaration?.dotDotDotToken) return null;
        const rest = checker.getTypeOfSymbol(last);
        type = checker.isArrayType(rest) ? checker.getTypeArguments(rest)[0] : null;
      }
      return type ? handlerNames(ts, checker, type) : null;
    },
  };
}

/**
 * A program that holds only the SDK typings, for the name fallback: `{ statics(name), exported(name) }` give the
 * listener rule of `CometChat.<name>` and of the bare export `<name>`, or null.
 */
export function createSdkIndex(ts, { sdkPackage, options, createHost, isSdkFile, fileName }) {
  const virtual = new Map([[fileName, `import * as sdk from ${JSON.stringify(sdkPackage)};\nexport { sdk };\n`]]);
  const program = ts.createProgram([fileName], options, createHost(ts, options, virtual));
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(fileName);
  const specifier = source.statements.find(ts.isImportDeclaration)?.moduleSpecifier;
  const moduleSymbol = specifier ? checker.getSymbolAtLocation(specifier) : undefined;
  const exports = new Map((moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []).map((s) => [s.name, s]));
  const rule = (symbol) => {
    const cls = symbol ? sdkListenerClass(ts, checker, checker.getTypeOfSymbol(resolveAlias(ts, checker, symbol)).symbol, isSdkFile)
      ?? sdkListenerClass(ts, checker, symbol, isSdkFile) : null;
    return cls ? listenerRule(ts, checker, cls) : null;
  };
  const cometChat = resolveAlias(ts, checker, exports.get('CometChat'));
  const statics = cometChat && cometChat.flags & ts.SymbolFlags.Class
    ? new Map(checker.getPropertiesOfType(checker.getTypeOfSymbol(cometChat)).map((p) => [p.name, p])) : new Map();
  return { statics: (name) => rule(statics.get(name)), exported: (name) => rule(exports.get(name)) };
}

const leftmost = (ts, expression) => {
  let e = expression;
  while (ts.isPropertyAccessExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e : null;
};

/**
 * Listener diagnostics for one block: `{ code, line, character, message }`, block-relative and 0-based, as
 * check-snippets.mjs reports compiler diagnostics. `compilerDiagnostics` are the block's own syntax and semantic
 * diagnostics; `sdkIndex()` returns the fallback index (created on first use).
 */
export function listenerDiagnostics(ts, { program, sourceFile, compilerDiagnostics, isSdkFile, sdkIndex }) {
  const checker = program.getTypeChecker();
  const reported = compilerDiagnostics.filter((d) => d.file === sourceFile && d.start != null);
  const reportedIn = (node) => reported.some((d) => d.start >= node.getStart(sourceFile) && d.start < node.end);
  const keyReported = (node) => reported.some((d) => COMPILER_KEY_CODES.has(d.code)
    && d.start >= node.getStart(sourceFile) && d.start < node.end);
  const out = [];
  const add = (code, node, message) => {
    const at = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    out.push({ code, line: at.line, character: at.character, message });
  };

  const ruleFor = (node) => {
    const left = leftmost(ts, node.expression);
    if (left && checker.getSymbolAtLocation(left) === undefined) {
      if (ts.isIdentifier(node.expression)) return sdkIndex().exported(node.expression.text);
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression === left && left.text === 'CometChat') {
        return sdkIndex().statics(node.expression.name.text);
      }
      return null;
    }
    const cls = sdkListenerClass(ts, checker, checker.getTypeAtLocation(node.expression).symbol, isSdkFile);
    return cls ? listenerRule(ts, checker, cls, checker.getResolvedSignature(node)) : null;
  };

  const visit = (node) => {
    if (ts.isNewExpression(node)) {
      const rule = ruleFor(node);
      (node.arguments ?? []).forEach((arg, index) => {
        if (!rule) return;
        const names = rule.at(index);
        if (ts.isSpreadElement(arg)) {
          if ((rule.untyped || names) && !reportedIn(arg)) add(LISTENER_DYNAMIC, arg, rule.name);
          return;
        }
        if (!names) return;
        // Every type the argument can hold: each member of a union, an intersection as one object.
        const type = checker.getTypeAtLocation(arg);
        const parts = type.isUnion() ? type.types : [type];
        if (parts.some((t) => t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || checker.getIndexInfosOfType(t).length)) {
          if (!reportedIn(arg)) add(LISTENER_DYNAMIC, arg, rule.name);
          return;
        }
        // An unknown key once per place it is written in the block; a key with no such place (one the compiler adds
        // to a union member) once, on the argument.
        const unknown = new Map();
        for (const part of parts) {
          if (!(part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))
            || checker.getSignaturesOfType(part, ts.SignatureKind.Call).length || checker.isArrayType(part)) continue;
          for (const property of checker.getPropertiesOfType(part)) {
            if (names.has(property.name)) continue;
            if (!unknown.has(property.name)) unknown.set(property.name, new Set());
            for (const d of property.declarations ?? []) if (d.getSourceFile() === sourceFile) unknown.get(property.name).add(d.name ?? d);
          }
        }
        const found = [];
        for (const [name, places] of unknown) {
          if (places.size === 0) found.push({ at: arg, name });
          for (const at of places) if (!keyReported(at)) found.push({ at, name });
        }
        found.sort((a, b) => a.at.getStart(sourceFile) - b.at.getStart(sourceFile) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const { at, name } of found) add(LISTENER_KEY, at, `${rule.name} ${name}`);
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}
