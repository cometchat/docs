// npm ci --prefix scripts/llms && node --test scripts/llms/check-listener-keys.test.mjs
//
// Synthetic blocks only, checked against the installed SDK typings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadConfig, checkBlocks } from './check-snippets.mjs';
import { LISTENER_KEY, LISTENER_DYNAMIC } from './check-listener-keys.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SDK = '@cometchat/chat-sdk-javascript';
const IMPORT = `import { CometChat } from "${SDK}";\n`;
const config = loadConfig();
const ts = createRequire(import.meta.url)('typescript');

const check = (language, code, fixture = null) => checkBlocks([{ language, code, fixture }], { config })[0].diagnostics;
const listener = (diagnostics) => diagnostics.filter((d) => d.code.startsWith('SNIPPET-LISTENER-'));
const keys = (diagnostics) => listener(diagnostics).map((d) => `${d.code} ${d.message}`);

// The SDK's own declaration of ConnectionListener's members, read from the typings: the tests name no member.
function sdkClasses() {
  const file = path.join(HERE, 'node_modules', SDK, 'CometChat.d.ts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const classes = new Map();
  const visit = (node) => {
    if (ts.isClassDeclaration(node) && node.name) classes.set(node.name.text, node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return classes;
}
const CLASSES = sdkClasses();
const members = (name) => CLASSES.get(name).members.filter((m) => ts.isPropertyDeclaration(m)).map((m) => m.name.text);
const CONNECTION = members('ConnectionListener');
const VALID = CONNECTION[0];
// A near miss of a real member: the shape a typo takes.
const TYPO = `${VALID.slice(0, 2)}X${VALID.slice(2)}`;

test('every SDK class with an untyped constructor and a Listener name declares only function-typed properties', () => {
  const untyped = [...CLASSES.values()].filter((c) => /Listener$/.test(c.name.text) && c.members.some((m) => ts.isConstructorDeclaration(m)
    && m.parameters.length === 1 && m.parameters[0].dotDotDotToken && /^any\[\]$/.test(m.parameters[0].type?.getText() ?? '')));
  assert.ok(untyped.length >= 10);
  for (const c of untyped) {
    for (const m of c.members.filter((x) => ts.isPropertyDeclaration(x))) {
      const type = m.type?.getText() ?? '';
      assert.ok(type === 'Function' || ts.isFunctionTypeNode(m.type), `${c.name.text}.${m.name.text}`);
    }
  }
});

test('the validator names no listener member', () => {
  const source = fs.readFileSync(path.join(HERE, 'check-listener-keys.mjs'), 'utf8');
  const names = new Set([...CLASSES.values()].filter((c) => /Listener$/.test(c.name.text))
    .flatMap((c) => c.members.filter((m) => ts.isPropertyDeclaration(m) || ts.isMethodDeclaration(m)).map((m) => m.name.getText())));
  for (const name of names) assert.ok(!new RegExp(`\\b${name}\\b`).test(source), name);
});

test('untyped constructor: every declared member passes, in TS and JS, with an import, the fixture and no import', () => {
  const handlers = CONNECTION.map((k) => `${k}: () => {}`).join(', ');
  for (const language of ['ts', 'js']) {
    assert.deepEqual(keys(check(language, `${IMPORT}new CometChat.ConnectionListener({ ${handlers} });`)), []);
    assert.deepEqual(keys(check(language, `// fixture: loggedIn\nnew CometChat.ConnectionListener({ ${handlers} });`, 'loggedIn')), []);
    assert.deepEqual(check(language, `// fixture: loggedIn\nnew CometChat.ConnectionListener({ ${handlers} });`, 'loggedIn'), []);
    assert.deepEqual(keys(check(language, `new CometChat.ConnectionListener({ ${handlers} });`)), []);
  }
});

test('untyped constructor: a misspelled key fails in every form, in TS and JS', () => {
  const expected = [`${LISTENER_KEY} ConnectionListener ${TYPO}`];
  const forms = {
    literal: `new CometChat.ConnectionListener({ ${VALID}: () => {}, ${TYPO}: () => {} });`,
    quoted: `new CometChat.ConnectionListener({ "${VALID}": () => {}, "${TYPO}": () => {} });`,
    shorthand: `const ${VALID} = () => {};\nconst ${TYPO} = () => {};\nnew CometChat.ConnectionListener({ ${VALID}, ${TYPO} });`,
    method: `new CometChat.ConnectionListener({ ${VALID}() {}, ${TYPO}() {} });`,
    variable: `const handlers = { ${VALID}: () => {}, ${TYPO}: () => {} };\nnew CometChat.ConnectionListener(handlers);`,
    spread: `const extra = { ${TYPO}: () => {} };\nnew CometChat.ConnectionListener({ ${VALID}: () => {}, ...extra });`,
  };
  for (const language of ['ts', 'js']) {
    for (const [form, body] of Object.entries(forms)) {
      assert.deepEqual(keys(check(language, `${IMPORT}${body}`)), expected, `${language} ${form} import`);
      assert.deepEqual(keys(check(language, `// fixture: loggedIn\n${body}`, 'loggedIn')), expected, `${language} ${form} fixture`);
      assert.deepEqual(keys(check(language, body)), expected, `${language} ${form} fallback`);
    }
    const aliased = `import { ConnectionListener as Watch } from "${SDK}";\nnew Watch({ ${VALID}: () => {}, ${TYPO}: () => {} });`;
    assert.deepEqual(keys(check(language, aliased)), expected, `${language} aliased`);
    const bare = `new ConnectionListener({ ${TYPO}: () => {} });`;
    assert.deepEqual(keys(check(language, bare)), expected, `${language} bare export fallback`);
  }
});

test('a handler that can hold several objects has every one checked, in TS and JS', () => {
  const other = CONNECTION[1];
  const forms = {
    conditional: `const h = Math.random() > 0.5 ? { ${VALID}: () => {} } : { ${TYPO}: () => {} };\nnew CometChat.ConnectionListener(h);`,
    inline: `new CometChat.ConnectionListener(Math.random() > 0.5 ? { ${VALID}: () => {} } : { ${TYPO}: () => {} });`,
    logical: `const base = Math.random() > 0.5 ? undefined : { ${TYPO}: () => {} };\nnew CometChat.ConnectionListener(base || { ${VALID}: () => {} });`,
    intersection: `const a = { ${VALID}: () => {} };\nconst b = { ${TYPO}: () => {} };\nnew CometChat.ConnectionListener(Object.assign({}, a, b));`,
  };
  const valid = `const h = Math.random() > 0.5 ? { ${VALID}: () => {} } : { ${other}: () => {} };\nnew CometChat.ConnectionListener(h);`;
  for (const language of ['ts', 'js']) {
    for (const [form, body] of Object.entries(forms)) {
      const expected = [`${LISTENER_KEY} ConnectionListener ${TYPO}`];
      assert.deepEqual(keys(check(language, `${IMPORT}${body}`)), expected, `${language} ${form} import`);
      assert.deepEqual(keys(check(language, `// fixture: loggedIn\n${body}`, 'loggedIn')), expected, `${language} ${form} fixture`);
      assert.deepEqual(keys(check(language, body)), expected, `${language} ${form} fallback`);
    }
    assert.deepEqual(keys(check(language, `${IMPORT}${valid}`)), [], `${language} valid import`);
    assert.deepEqual(check(language, `// fixture: loggedIn\n${valid}`, 'loggedIn'), [], `${language} valid fixture`);
  }
  // The misspelled key is reported where it is written, once per place.
  const two = check('ts', `${IMPORT}const h = Math.random() > 0.5\n  ? { ${TYPO}: () => {} }\n  : { ${VALID}: () => {}, ${TYPO}: () => {} };\nnew CometChat.ConnectionListener(h);`);
  assert.deepEqual(listener(two).map((d) => [d.code, d.line]), [[LISTENER_KEY, 2], [LISTENER_KEY, 3]]);
  // A typed position: the compiler sees no excess key in a variable, so the validator reports it.
  const typed = check('ts', `import { WSConnectionListener } from "${SDK}";\nconst h = Math.random() > 0.5 ? { ${VALID}: () => {} } : { ${TYPO}: () => {} };\nnew WSConnectionListener("x", h);`);
  assert.deepEqual(keys(typed), [`${LISTENER_KEY} WSConnectionListener ${TYPO}`]);
  // A member that may be any value cannot be listed.
  const maybeAny = `${IMPORT}const h: { ${VALID}: () => void } | any = {};\nnew CometChat.ConnectionListener(h);`;
  assert.deepEqual(keys(check('ts', maybeAny)), [`${LISTENER_DYNAMIC} ConnectionListener`]);
});

test('the diagnostic sits on the key, block-relative, with the class and key as its message', () => {
  const [d] = listener(check('ts', `${IMPORT}new CometChat.ConnectionListener({\n  ${TYPO}: () => {},\n});`));
  assert.deepEqual(d, { code: LISTENER_KEY, line: 2, character: 2, message: `ConnectionListener ${TYPO}` });
});

test('typed constructor: valid keys pass, a literal typo fails once by the compiler, a variable typo by the validator', () => {
  const head = `import { WSConnectionListener } from "${SDK}";\n`;
  assert.deepEqual(check('ts', `${head}const ${VALID} = () => {};\nnew WSConnectionListener("x", { ${VALID} });`), []);
  const literal = check('ts', `${head}new WSConnectionListener("x", { ${VALID}: () => {}, ${TYPO}: () => {} });`);
  assert.equal(literal.length, 1);
  assert.match(literal[0].code, /^TS(2353|2561)$/);
  const variable = check('ts', `${head}const h = { ${VALID}: () => {}, ${TYPO}: () => {} };\nnew WSConnectionListener("x", h);`);
  assert.deepEqual(keys(variable), [`${LISTENER_KEY} WSConnectionListener ${TYPO}`]);
  assert.equal(variable.filter((d) => d.code.startsWith('TS')).length, 0);
});

test('typed constructor: the parameter type decides, not the class members', () => {
  const handlers = CLASSES.get('BannedMemberFetchListener').members.find((m) => ts.isConstructorDeclaration(m)).parameters[0].type.getText();
  const iface = (() => {
    const file = path.join(HERE, 'node_modules', SDK, 'CometChat.d.ts');
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    let found = null;
    const visit = (n) => {
      if (ts.isInterfaceDeclaration(n) && n.name.text === handlers) found = n;
      ts.forEachChild(n, visit);
    };
    visit(source);
    return found.members.map((m) => m.name.text);
  })();
  assert.ok(iface.length > members('BannedMemberFetchListener').length, 'the parameter type has more keys than the class');
  const all = iface.map((k) => `${k}: () => {}`).join(', ');
  for (const language of ['ts', 'js']) {
    assert.deepEqual(keys(check(language, `${IMPORT}const h = { ${all} };\nnew CometChat.BannedMemberFetchListener(h);`)), []);
    assert.deepEqual(keys(check(language, `const h = { ${all} };\nnew CometChat.BannedMemberFetchListener(h);`)), []);
  }
  const upload = members('UploadFileListener')[0];
  const wrong = `${upload.slice(0, 3)}X${upload.slice(3)}`;
  const r = check('ts', `${IMPORT}const h = { ${upload}: () => {}, ${wrong}: () => {} };\nnew CometChat.UploadFileListener(h);`);
  assert.deepEqual(keys(r), [`${LISTENER_KEY} UploadFileListener ${wrong}`]);
  const fallback = check('js', `const h = { ${wrong}: () => {} };\nnew CometChat.UploadFileListener(h);`);
  assert.deepEqual(keys(fallback), [`${LISTENER_KEY} UploadFileListener ${wrong}`]);
});

test('not checked: a class or CometChat object the block declares, a namesake from another module, an unknown name', () => {
  const blocks = {
    declaredClass: `class ConnectionListener { constructor(h: object) {} }\nnew ConnectionListener({ ${TYPO}: 1 });`,
    declaredObject: `const CometChat = { ConnectionListener: class { constructor(h: object) {} } };\nnew CometChat.ConnectionListener({ ${TYPO}: 1 });`,
    imported: `import { ConnectionListener } from "./elsewhere";\nnew ConnectionListener({ ${TYPO}: 1 });`,
    unknown: `new CometChat.NotARealSdkListener({ ${TYPO}: 1 });`,
    unknownBare: `new NotARealSdkListener({ ${TYPO}: 1 });`,
    notAListener: `${IMPORT}new CometChat.TextMessage("uid", "text", "user");`,
  };
  for (const [name, code] of Object.entries(blocks)) {
    assert.deepEqual(listener(check('ts', code)), [], name);
    assert.deepEqual(listener(check('js', code.replace(/\(h: object\)/g, '(h)'))), [], `${name} js`);
  }
  // The block's own declarations pass the compiler too.
  assert.deepEqual(check('ts', blocks.declaredClass), []);
  assert.deepEqual(check('ts', blocks.declaredObject), []);
});

test('a key the validator cannot list fails as dynamic, unless the compiler already reports that argument', () => {
  const computed = `${IMPORT}const name: string = "${VALID}";\nnew CometChat.ConnectionListener({ [name]: () => {} });`;
  assert.deepEqual(keys(check('ts', computed)), [`${LISTENER_DYNAMIC} ConnectionListener`]);
  const anyValue = `${IMPORT}const h: any = {};\nnew CometChat.ConnectionListener(h);`;
  assert.deepEqual(keys(check('ts', anyValue)), [`${LISTENER_DYNAMIC} ConnectionListener`]);
  const unresolved = `${IMPORT}new CometChat.ConnectionListener(handlersFromNowhere);`;
  assert.deepEqual(keys(check('ts', unresolved)), []);
  assert.deepEqual(check('ts', unresolved).map((d) => d.code), ['TS2304']);
});

test('a listener finding never hides a compiler diagnostic, and the fixture adds only its two names', () => {
  const r = check('ts', `// fixture: loggedIn\nnew CometChat.ConnectionListener({ ${TYPO}: () => {} });\nundeclaredName;`, 'loggedIn');
  assert.deepEqual(r.map((d) => d.code), ['TS2304', LISTENER_KEY]);
});
