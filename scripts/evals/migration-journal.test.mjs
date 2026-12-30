import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const root = new URL('../../fundamentals/', import.meta.url);
const providerFiles = readdirSync(root).filter(name => /^migrating-from-.*\.mdx$/.test(name));
const sourceEnv = {
  ABLY_API_KEY: 'ablyApp.key:synthetic-secret',
  AGORA_APP_ID: 'agoraApp', CHIME_APP_INSTANCE_ARN: 'arn:example:chime:app-instance',
  MIRRORFLY_API: 'https://example.invalid', MIRRORFLY_LICENSE_KEY: 'synthetic-license',
  PUBNUB_SUBSCRIBE_KEY: 'sub-c-synthetic', SENDBIRD_APP_ID: 'sendbirdApp',
  STREAM_API_KEY: 'streamApp', TALKJS_APP_ID: 'talkjsApp', TENCENT_SDKAPPID: 123,
  TWILIO_CONVERSATIONS_SERVICE_SID: 'ISsynthetic',
};
function read(name) { return readFileSync(new URL(name, root), 'utf8'); }
function scopeCode(text) {
  return [...text.matchAll(/const sourceAppId =[^\n]*;\nif \(sourceAppId[^]*?\nconst journalScope =[^\n]+;/g)].map(m => m[0]);
}
function loader(text, name) {
  const re = new RegExp('function '+name+'\\(\\) \\{[\\s\\S]*?\\n\\}', 'g');
  return [...text.matchAll(re)].map(m => m[0]);
}
function evaluate(scope, body, env, journal, loaderName) {
  return runInNewContext(scope+'\n'+body+'\n'+loaderName+'()', { ...sourceEnv, COMETCHAT_APP_ID:'stage1', COMETCHAT_REGION:'us', ...env,
    createHash, existsSync: () => journal !== undefined, readFileSync: () => JSON.stringify(journal) });
}
function scopeOf(scope, env={}) {
  return runInNewContext(scope+'\njournalScope', {...sourceEnv, COMETCHAT_APP_ID:'stage1', COMETCHAT_REGION:'us', ...env, createHash});
}
test('all 14 guides use the same feature cutoff rather than online-member count', () => {
  assert.equal(providerFiles.length, 14);
  for (const name of providerFiles) {
    const text=read(name);
    assert.match(text, /300 or more non-banned members, regardless of online count/, name);
    assert.doesNotMatch(text, /(?:1,000|300) online members/, name);
  }
  const tencent=read('migrating-from-tencent.mdx');
  assert.match(tencent,/const MAX_MEMBERS = 100000; \/\/ group capacity/);
  assert.match(tencent,/known\(g\) >= 300/);
  assert.match(tencent,/known\(g\) > MAX_MEMBERS/);
});
const journals=providerFiles.filter(name=>read(name).includes('function loadRemovalJournal()'));
test('the ten provider removal journals refuse wrong source, destination and legacy scope', () => {
  assert.equal(journals.length,10);
  for(const name of journals) {
    const text=read(name),scope=scopeCode(text)[0],body=loader(text,'loadRemovalJournal')[0];
    assert.ok(scope && body,name);
    const expected=scopeOf(scope);
    const journal={...expected,entries:[{guid:'group',uid:'user',source:'original'}]};
    const valid=evaluate(scope,body,{},journal,'loadRemovalJournal');
    assert.equal((Array.isArray(valid)?valid:valid.entries).length,1,name);
    for(const altered of [{...journal,sourceAppId:'wrong'}, {...journal,appId:'prod1'}, {...journal,region:'eu'}, {...journal,sourceAppId:undefined}, []]) {
      assert.throws(()=>evaluate(scope,body,{},altered,'loadRemovalJournal'),/original provider|Verify the provider|separate folder/,name);
    }
    assert.throws(()=>evaluate(scope,body,{COMETCHAT_APP_ID:''},journal,'loadRemovalJournal'),/Set the source app ID/,name);
  }
});
for (const vendor of ['sendbird','stream']) test(vendor+' import and cleanup share scoped ban state',()=>{
  const text=read('migrating-from-'+vendor+'.mdx');
  const scopes=scopeCode(text), bodies=loader(text,'loadBanJournal');
  assert.equal(scopes.length,2);assert.equal(bodies.length,2); assert.equal(scopes[0],scopes[1]);assert.equal(bodies[0],bodies[1]);
  const scope=scopes[0],body=bodies[0],expected=scopeOf(scope);
  const journal={...expected,entries:[{guid:'group',uid:'user',endsAt:1,importedAt:1}]};
  assert.equal(evaluate(scope,body,{},journal,'loadBanJournal').length,1);
  assert.equal(evaluate(scope,body,{},undefined,'loadBanJournal').length,0);
  for(const altered of [{...journal,sourceAppId:'wrong'}, {...journal,appId:'prod1'}, {...journal,region:'eu'}, journal.entries]) {
    assert.throws(()=>evaluate(scope,body,{},altered,'loadBanJournal'),/Check the source app ID/);
  }
  // Both writers retain scope; the importer loads the scope under the lock before it begins writing.
  assert.match(text,/const savedBans = new Map\(loadBanJournal\(\).map/);
  assert.match(text,/savedBans = new Map\(loadBanJournal\(\).map[^\n]*\nwriteFileSync\('import-running'/);
  assert.match(text,/JSON.stringify\(\{ \.\.\.journalScope, entries: \[\.\.\.savedBans.values\(\)\] \}/);
  assert.match(text,/JSON.stringify\(\{ \.\.\.journalScope, entries: bans \}/);
});
