import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = vendor => readFileSync(new URL('../../fundamentals/migrating-from-' + vendor + '.mdx', import.meta.url), 'utf8');
const sendbird = read('sendbird');
const pusher = read('pusher');
const socketio = read('socketio');

function snippet(text, start, end) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  assert.ok(from >= 0 && to > from, 'snippet must exist in the guide');
  return text.slice(from, to);
}

test('Sendbird cleanup keeps only the bans sent to member import, even if time advances', async () => {
  let now = 100;
  const c = {
    channel_url: 'room', joined: [{ user_id: 'current', role: 'operator' }],
    banned: [{ user: { user_id: 'expired' }, end_at: 99 }, { user: { user_id: 'active' }, end_at: 101 }],
  };
  const imported = [], journal = [];
  const context = {
    c, groupChannels: [c], Date: { now: () => now }, toCometChatId: id => id, inactive: new Set(),
    saveBans: rows => journal.push(...rows),
    importAll: async (_, rows) => { imported.push(...rows); now = 102; },
    groupOwners: new Map([['room', 'current']]), isDirect: false,
  };
  await runInNewContext('(async () => {' + snippet(sendbird, 'const importedAt =', '// Importing a message') +
    snippet(sendbird, '  const keep = isDirect ? null', '  const senders = new Set();') +
    'return Array.from(keep); })()', context).then(keep => assert.deepEqual(Array.from(keep), ['current', 'active']));
  assert.deepEqual(imported.map(x => x.uid), ['current', 'active']);
  assert.deepEqual(journal.map(x => x.uid), ['active']);
});

function readPage(db, before = null) {
  return runInNewContext(snippet(pusher, 'const PAGE = 1000;', '// How many of a room') + '\n({ PAGE, messagePage })', {
    db, IMPORT_BEFORE: before, iso: ms => new Date(ms).toISOString(), Date,
  });
}

test('Pusher keyset pagination retains the next row after a deletion and uses the full timestamp and ID', async () => {
  const rows = Array.from({ length: 1002 }, (_, i) => ({
    id: String(i).padStart(4, '0'), cursor_created_at: i <= 1000 ? '2026-12-01 00:00:00.123456+00' : '2026-12-01 00:00:00.123457+00',
  }));
  const calls = [];
  const db = { query: async (sql, params) => {
    calls.push(params);
    assert.match(sql, /created_at::text AS cursor_created_at/);
    assert.match(sql, /\(created_at, id\) > \(\$4::timestamptz, \$5::text\)/);
    assert.doesNotMatch(sql, /OFFSET/i);
    assert.match(sql, /created_at < \$6/);
    const [, , size, time, id] = params;
    return rows.filter(r => !r.deleted && (time == null || r.cursor_created_at > time || (r.cursor_created_at === time && r.id > id))).slice(0, size);
  } };
  const { PAGE, messagePage } = readPage(db, '2026-12-02T00:00:00Z');
  const first = await messagePage('room', 0);
  assert.equal(first.length, PAGE);
  rows[0].deleted = true;
  const last = first.at(-1);
  const second = await messagePage('room', 0, { createdAt: last.cursor_created_at, id: last.id });
  assert.deepEqual(second.map(r => r.id), ['1000', '1001']);
  assert.equal(calls[1][3], '2026-12-01 00:00:00.123456+00');
  assert.equal(calls[1][4], '0999');
  assert.equal(calls[1][5], '2026-12-02T00:00:00.000Z');
  assert.match(pusher, /after = \{ createdAt: last\.cursor_created_at, id: last\.id \}/);
  const noMirror = readPage({ query: (sql, params) => { assert.doesNotMatch(sql, /created_at < \$6/); assert.equal(params.length, 5); } });
  await noMirror.messagePage('room', 0);
});

async function reconcile({ vendor = 'pusher', sourceOwner, current, destOwner, destMembers,
  failTransfer = false, staleReadback = false, foreignGroup = false, roles = {}, destScopes = {}, failScope = false,
  staleScope = false, failAdd = false, staleRemove = false, retryAfterScopeFailure = false, missingRoom = false }) {
  const changes = [], notRemoved = [];
  let locked = false, owner = destOwner, transferFailed = false, scopeFailed = false, readbacks = 0;
  const members = new Map(destMembers.map(uid => [uid, destScopes[uid] ?? (uid === destOwner ? 'admin' : 'participant')]));
  const lock = async (_, fn) => { locked = true; try { await fn(); } finally { locked = false; } };
  const db = {
    withRoomMembersLock: lock,
    query: async (sql) => { assert.ok(locked); return sql.includes('SELECT owner_id') ? (missingRoom ? [] : [{ owner_id: sourceOwner }]) : current.map(user_id => ({ user_id, role: roles[user_id] })); },
    rooms: {
      withMembersLock: lock,
      find: async () => { assert.ok(locked); return missingRoom ? null : { ownerId: sourceOwner, memberIds: current }; },
    },
  };
  const cometchat = async (method, path, body, onBehalfOf) => {
    assert.ok(locked);
    assert.equal(onBehalfOf, undefined, 'administrative REST key, not onBehalfOf');
    if (method === 'GET') return { owner: staleReadback ? destOwner : owner, metadata: { appRoomId: foreignGroup ? 'foreign' : 'room', roomId: foreignGroup ? 'foreign' : 'room' } };
    if (method === 'PUT' && path.includes('/members/')) {
      const uid = path.split('/').at(-1);
      assert.notEqual(uid, owner, 'never demote the current owner');
      changes.push(['scope', uid, body.scope]);
      if (failScope && !scopeFailed) { scopeFailed = true; throw new Error('scope failed'); }
      if (!staleScope) members.set(uid, body.scope);
    } else if (method === 'PUT') {
      assert.ok(members.has(body.owner), 'new owner must be a member before transfer');
      changes.push(['transfer', body.owner]);
      if (failTransfer) { transferFailed = true; throw new Error('transfer failed'); }
      owner = body.owner;
      members.set(owner, 'admin'); // real API promotes new owner, retains old scope
    } else if (method === 'DELETE') {
      const uid = path.split('/').at(-1);
      assert.notEqual(uid, owner, 'never remove the current destination owner');
      changes.push(['remove', uid]);
      if (!staleRemove) members.delete(uid);
    }
  };
  const system = vendor === 'pusher' ? 'chat-system' : 'socketio-migration-system';
  const ctx = { db, SYSTEM_UID: system, toCometChatId: id => id, cometchat, notRemoved,
    scopeOf: role => ['admin', 'moderator'].includes(role) ? role : 'participant',
    ownerOf: room => room.ownerId && room.memberIds.includes(room.ownerId) ? room.ownerId : system,
    ensureSystemOwner: async () => { assert.ok(locked); },
    groupMembers: async () => { assert.ok(locked); readbacks++; return [...members].map(([uid, scope]) => ({ uid, scope })); },
    importAll: async (kind, rows) => { assert.ok(locked); assert.equal(kind, 'members'); for (const row of rows) { changes.push(['add', row.uid]); if (failAdd) throw new Error('add failed'); members.set(row.uid, row.scope); } },
  };
  const text = vendor === 'pusher' ? pusher : socketio;
  const end = vendor === 'pusher' ? '\nfor (const r of [...rooms.filter' : '// Read the rooms again';
  const fn = runInNewContext(snippet(text, 'async function reconcileRoomMembers(', end) + '\nreconcileRoomMembers', ctx);
  const run = () => fn('room', 'guid');
  try {
    await run();
  } catch (error) {
    if (retryAfterScopeFailure && scopeFailed && !transferFailed) await run();
    else return { error, changes, owner, members: [...members.keys()], scopes: Object.fromEntries(members), readbacks };
  }
  return { changes, owner, members: [...members.keys()], scopes: Object.fromEntries(members), notRemoved, readbacks };
}

test('Pusher transfers a departed owner to a current owner before removal, including a new member', async () => {
  const actual = await reconcile({ sourceOwner: 'new', current: ['new', 'stay'], destOwner: 'old', destMembers: ['old', 'stay'] });
  assert.deepEqual(actual.changes, [['add', 'new'], ['transfer', 'new'], ['remove', 'old']]);
  assert.deepEqual(actual.members, ['stay', 'new']);
  assert.equal(actual.owner, 'new');
});

test('Pusher falls back to the system user when the source owner left or was deleted', async () => {
  const actual = await reconcile({ sourceOwner: 'old', current: ['stay'], destOwner: 'old', destMembers: ['old', 'stay'] });
  assert.deepEqual(actual.changes, [['add', 'chat-system'], ['transfer', 'chat-system'], ['remove', 'old']]);
  assert.equal(actual.owner, 'chat-system');
  const already = await reconcile({ sourceOwner: 'new', current: ['new'], destOwner: 'new', destMembers: ['new', 'old'] });
  assert.deepEqual(already.changes, [['remove', 'old']]);
});

test('Pusher refuses cleanup on failed transfer, stale read-back or mismatched group identity', async () => {
  for (const extra of [{ failTransfer: true }, { staleReadback: true }, { foreignGroup: true }]) {
    const actual = await reconcile({ sourceOwner: 'new', current: ['new'], destOwner: 'old', destMembers: ['new', 'old'], ...extra });
    assert.ok(actual.error);
    assert.ok(actual.members.includes('old'));
    assert.ok(!actual.changes.some(([op]) => op === 'remove'));
  }
});

for (const vendor of ['pusher', 'socketio']) {
  const fallback = vendor === 'pusher' ? 'chat-system' : 'socketio-migration-system';
  test(vendor + ': owner who remains is demoted to source scope after transfer', async () => {
    const actual = await reconcile({ vendor, sourceOwner: 'new', current: ['old', 'new', 'stay'], destOwner: 'old', destMembers: ['old', 'new', 'stay'],
      roles: { old: vendor === 'pusher' ? 'moderator' : undefined, stay: 'participant' } });
    assert.ifError(actual.error);
    assert.deepEqual(actual.changes, [['transfer', 'new'], ['scope', 'old', vendor === 'pusher' ? 'moderator' : 'participant']]);
    assert.equal(actual.scopes.new, 'admin');
    assert.equal(actual.scopes.old, vendor === 'pusher' ? 'moderator' : 'participant');
  });

  test(vendor + ': scope update interrupted after transfer converges on rerun without a second transfer', async () => {
    const actual = await reconcile({ vendor, sourceOwner: 'new', current: ['old', 'new'], destOwner: 'old', destMembers: ['old', 'new'],
      failScope: true, retryAfterScopeFailure: true });
    assert.ifError(actual.error);
    assert.deepEqual(actual.changes, [['transfer', 'new'], ['scope', 'old', 'participant'], ['scope', 'old', 'participant']]);
    assert.equal(actual.scopes.old, 'participant');
  });

  test(vendor + ': a stale scope read-back fails closed; a missing current member is restored or stops the import', async () => {
    const actual = await reconcile({ vendor, sourceOwner: 'new', current: ['old', 'new'], destOwner: 'new', destMembers: ['old', 'new'],
      destScopes: { old: 'admin' }, staleScope: true });
    assert.match(actual.error.message, /Scope of old/);
    const missing = await reconcile({ vendor, sourceOwner: 'new', current: ['new', 'stay'], destOwner: 'new', destMembers: ['new'] });
    assert.ifError(missing.error);
    assert.deepEqual(missing.changes, [['add', 'stay']]);
    const removeFailed = await reconcile({ vendor, sourceOwner: 'new', current: ['new'], destOwner: 'new', destMembers: ['new','old'], staleRemove: true });
    assert.match(removeFailed.error.message, /Former members are still/);
    const addFailed = await reconcile({ vendor, sourceOwner: 'new', current: ['new', 'stay'], destOwner: 'new', destMembers: ['new'], failAdd: true });
    assert.match(addFailed.error.message, /add failed/);
  });

  test(vendor + ': departed and empty owner fallbacks, foreign group and missing room fail safely', async () => {
    const empty = await reconcile({ vendor, sourceOwner: 'old', current: [], destOwner: 'old', destMembers: ['old'] });
    assert.ifError(empty.error);
    assert.deepEqual(empty.changes, [['add', fallback], ['transfer', fallback], ['remove', 'old']]);
    for (const flags of [{ foreignGroup: true }, { missingRoom: true }, { failTransfer: true }, { staleReadback: true }]) {
      const actual = await reconcile({ vendor, sourceOwner: 'new', current: ['new'], destOwner: 'old', destMembers: ['old', 'new'], ...flags });
      assert.ok(actual.error);
      assert.ok(actual.members.includes('old'));
      assert.ok(!actual.changes.some(([op]) => op === 'remove' || op === 'scope'));
    }
  });
}

for (const vendor of ['sendbird', 'stream', 'agora', 'amazon-chime']) {
  test(vendor + ': a former member banned in a previous run is inaccessible and does not deadlock retry', async () => {
    const text = read(vendor), calls = [];
    let state = 'banned';
    const cleanup = runInNewContext(snippet(text, 'async function removeFormerMembers(', '\n}') + '\n}\nremoveFormerMembers', {
      cometchat: async (method, path) => {
        calls.push([method, path]);
        const uid = path.split('/').at(-1);
        if (uid === 'previous' && state === 'banned') throw Object.assign(new Error('already banned'), { code: 'ERR_BANNED_GROUPMEMBER' });
        if (uid === 'failed') throw Object.assign(new Error('unavailable'), { code: 'ERR_PLAN_RESTRICTION' });
        if (uid === 'previous' && state === 'unbanned') throw Object.assign(new Error('not joined'), { code: 'ERR_NOT_A_MEMBER' });
      },
    });
    // Run 1 imported an active ban but was interrupted; the source expiry passed. Run 2 does not include it in keep.
    const run2 = await cleanup('room', new Set(['owner']), ['previous', 'owner', 'failed', 'previous']);
    assert.deepEqual(Array.from(run2, r => r.uid), ['failed']);
    assert.equal(calls.filter(([, path]) => path.endsWith('/previous')).length, 1);
    assert.ok(calls.every(([, path]) => path.includes('/members/')), 'cleanup must never unban');
    state = 'unbanned'; // a later scoped lifting job removed the membership row
    assert.equal((await cleanup('room', new Set(), ['previous'])).length, 0);
  });
}

for (const vendor of ['sendbird', 'stream']) {
  test(vendor + ': ban lifting retains a reused destination group or unknown source and retries failures', async () => {
    const text = read(vendor);
    const start = vendor === 'sendbird' ? 'let bans = loadBanJournal();' : 'const bans = loadBanJournal();';
    const key = vendor === 'sendbird' ? 'sendbirdChannelUrl' : 'streamCid';
    const journal = [
      { guid: 'right', uid: 'former', source: 'source-room', endsAt: 10, importedAt: 1 },
      { guid: 'reused', uid: 'foreign', source: 'old-room', endsAt: 10, importedAt: 1 },
      { guid: 'legacy', uid: 'legacy', endsAt: 10, importedAt: 1 },
      { guid: 'busy', uid: 'retry', source: 'source-room', endsAt: 10, importedAt: 1 },
      { guid: 'changed', uid: 'changed', source: 'source-room', endsAt: 10, importedAt: 1 },
      { guid: 'future', uid: 'active', source: 'source-room', endsAt: 1000, importedAt: 1 },
    ];
    const mutations = [], saved = [];
    const code = snippet(text, start, '\n```');
    const run = runInNewContext('(async () => {' + code + '})()', {
      loadBanJournal: () => journal.slice(), Date: { now: () => 100 }, journalScope: {},
      DONE: new Set(['ERR_NOT_A_BANNED_USER', 'ERR_NOT_A_MEMBER', 'ERR_UID_NOT_FOUND', 'ERR_GUID_NOT_FOUND']),
      cometchat: async (method, path) => {
        if (method === 'GET') return { metadata: { [key]: path.includes('reused') ? 'new-room' : 'source-room' } };
        mutations.push(path);
        if (path.includes('/busy/')) throw Object.assign(new Error('busy'), { code: 'ERR_OPERATION_FAILED' });
      },
      changedSinceImport: async b => b.guid === 'changed', writeFileSync: (_, raw) => saved.push(JSON.parse(raw).entries),
      renameSync: () => {}, console: { log() {}, error() {} },
    });
    await assert.rejects(run, /3 bans could not be lifted/);
    assert.deepEqual(mutations, ['/groups/right/bannedusers/former', '/groups/busy/bannedusers/retry']);
    assert.deepEqual(saved.at(-1).map(b => b.guid), ['reused', 'legacy', 'busy', 'future']);
  });
}

test('Socket.IO refuses a pre-existing foreign fallback account and never issues its auth token', async () => {
  const code = snippet(socketio, 'async function ensureSystemOwner()', 'const ownerOf');
  const SYSTEM_UID = 'socketio-migration-system';
  for (const foreign of [false, true]) {
    let account = foreign ? { metadata: {} } : null, imports = 0;
    const fn = runInNewContext(code + '\nensureSystemOwner', {
      SYSTEM_UID, cometchat: async () => {
        if (!account) throw Object.assign(new Error('not found'), { code: 'ERR_UID_NOT_FOUND' });
        return account;
      }, importAll: async (_, rows) => { imports++; account = rows[0]; },
    });
    if (foreign) { await assert.rejects(fn(), /another user/); assert.equal(imports, 0); }
    else { await fn(); await fn(); assert.equal(imports, 1); }
  }
  assert.match(socketio, /req.user.id.toLowerCase\(\) === SYSTEM_UID \|\|/);
});

test('Stream cleanup uses exact imported member and ban snapshot even when time advances', async () => {
  let now = 100;
  const c = { cid: 'room', members: [
    { user_id: 'owner', channel_role: 'channel_moderator' },
    { user_id: 'expired', banned: true, ban_expires: 99 },
    { user_id: 'active', banned: true, ban_expires: 101 },
    { user_id: 'inactive' }, { user_id: 'pending', invited: true },
  ] };
  const source = read('stream'), journal = [], imported = [];
  const context = {
    c, groupChannels: [c], Date: { now: () => now }, toCometChatId: id => id, inactive: new Set(['inactive']),
    nsToMs: n => n, isBanned: m => m.banned && (!m.ban_expires || m.ban_expires > now),
    isJoined: m => !(m.banned && (!m.ban_expires || m.ban_expires > now)) && !m.invited,
    saveBans: (rows) => journal.push(...rows), importAll: async (_, rows) => { imported.push(...rows); now = 102; },
    groupOwners: new Map([['room', 'owner']]), isDirect: false,
  };
  const keep = await runInNewContext('(async () => {' + snippet(source, 'const importedAt =', '// Importing a message') +
    snippet(source, '  const keep = isDirect ? null', '  if (keep) savePending') + 'return Array.from(keep); })()', context);
  assert.deepEqual(Array.from(keep), ['owner', 'expired', 'active']);
  assert.deepEqual(imported.map(m => m.uid), ['owner', 'expired', 'active']);
  assert.deepEqual(journal.map(m => [m.uid, m.source]), [['active', 'room']]);
});

for (const [vendor, marker] of [
  ['ably', 'ablyRoom'], ['pubnub', 'pubnubChannelId'], ['sendbird', 'sendbirdChannelUrl'],
  ['stream', 'streamCid'], ['twilio', 'twilioConversationSid'], ['firestore', 'roomId'], ['socketio', 'roomId'],
]) {
  test(vendor + ': duplicate group create must be checked before any dependent member or message writes', async () => {
    const text = read(vendor);
    const method = snippet(text, 'async function assertGroupsAreOurs(', '\n}') + '\n}\nassertGroupsAreOurs';
    const legacy = ['firestore', 'socketio'].includes(vendor);
    const groups = ['0', '01', '1', 'RoomA'];
    const expected = legacy ? groups : groups.map(id => [id.toLowerCase(), id]);
    const calls = [];
    let condition = 'match';
    const fn = runInNewContext(method, { SYSTEM_UID: 'twilio-system', cometchat: async (verb, path) => {
      assert.equal(verb, 'GET');
      const guids = new URL('https://example.invalid' + path).searchParams.get('guids').split(',');
      calls.push(guids);
      if (condition === 'missing') return [];
      return [...new Set(guids)].map(guid => ({
        guid, owner: 'twilio-system', type: 'private',
        metadata: { [marker]: condition === 'foreign' ? 'another-source' : groups.find(id => id.toLowerCase() === guid) },
      }));
    } });
    const check = required => legacy ? fn(expected, required) : fn(expected, marker, required);
    await check(true);
    assert.ok(!calls.some(ids => ids.includes('01') && ids.includes('1')));
    condition = 'foreign'; await assert.rejects(check(true), /didn't make/);
    condition = 'missing'; await assert.rejects(check(true), /missing after import/);
    await check(false); // preflight must allow creating missing groups
    const from = text.indexOf("await importAll('groups',");
    const post = text.indexOf('await assertGroupsAreOurs(', from);
    const nextMembers = text.indexOf("await importAll('members',", from);
    assert.ok(from >= 0 && post > from && nextMembers > post);
    assert.match(text.slice(post, text.indexOf('\n', post)), /, true\);$/);
  });
}

test('Sendbird treats active bans as authoritative even when a provider lists the same UID as a member', async () => {
  const c = {
    channel_url: 'room', created_by: { user_id: 'banned' },
    joined: [{ user_id: 'banned', role: 'operator' }, { user_id: 'inactive', role: 'operator' }, { user_id: 'eligible', role: 'operator' }],
    banned: [{ user: { user_id: 'banned' }, end_at: 1001 }],
  };
  const context = {
    c, groupChannels: [c], toCometChatId: id => id, listedIds: new Set(['banned', 'inactive', 'eligible']),
    inactive: new Set(['inactive']), SYSTEM_UID: 'system',
    Date: { now: () => 1000 }, saveBans: () => {},
    importAll: async (_, entries) => { context.entries = entries; },
  };
  const ownerOf = runInNewContext(snippet(sendbird, 'function ownerOf(c)', '\n}') + '\n}\nownerOf', context);
  assert.equal(ownerOf(c), 'eligible');
  await runInNewContext('(async () => {' + snippet(sendbird, 'const importedAt =', '// Importing a message') + '})()', context);
  assert.deepEqual(Array.from(context.entries, m => [m.uid, !!m.isBanned]), [['eligible', false], ['banned', true]]);
});

test('Sendbird: interrupted run preserves imported expiry; rerun drains removal journal, then lifting job can finish', async () => {
  const files = new Map(), calls = [];
  const journalScope = { provider: 'sendbird', sourceAppId: 'source', appId: 'stage', region: 'us' };
  const writeFileSync = (path, data) => files.set(path, data);
  const renameSync = (from, to) => { files.set(to, files.get(from)); files.delete(from); };
  const scopeCheck = b => b.guid + ' ' + b.uid;
  const source = 'Room';
  let state = null, now = 100;
  const c = {
    channel_url: source, joined: [{ user_id: 'owner', role: 'operator' }],
    banned: [{ user: { user_id: 'former' }, end_at: 101 }],
  };
  const start = snippet(sendbird, 'function saveBans(', '// Importing a message');
  const cleanup = snippet(sendbird, 'async function removeFormerMembers(', 'const leftOut =');
  const ctx = () => ({
    Date: { now: () => now }, groupChannels: [c], toCometChatId: id => id.toLowerCase(), inactive: new Set(),
    savedBans: new Map((files.has('temporary-bans.json') ? JSON.parse(files.get('temporary-bans.json')).entries : []).map(b => [scopeCheck(b), b])),
    banKey: scopeCheck, journalScope, writeFileSync, renameSync, toRetry: new Map(), console: { log() {}, error() {} },
    importAll: async (_, rows) => { if (rows.some(m => m.uid === 'former' && m.isBanned)) state = 'banned'; },
    cometchat: async (method, path) => {
      if (method === 'GET') return { metadata: { sendbirdChannelUrl: source } };
      calls.push(path);
      if (path.includes('/bannedusers/')) { assert.equal(state, 'banned'); state = null; }
      else if (state === 'banned') throw Object.assign(new Error('banned'), { code: 'ERR_BANNED_GROUPMEMBER' });
    },
  });
  files.set('import-running', '');
  // First run dies after the member import, before importing or cleaning up history.
  await runInNewContext('(async () => {' + start + '})()', ctx());
  assert.equal(state, 'banned');
  assert.equal(JSON.parse(files.get('temporary-bans.json')).entries[0].endsAt, 101);
  now = 102;
  const second = ctx();
  const remaining = await runInNewContext('(async () => {' + start + cleanup +
    'savePending("room", "Room", new Set(["owner"]), ["former"]); await removeAndSave("room", "Room", new Set(["owner"]), ["former"]); return notRemoved.length; })()', second);
  assert.equal(remaining, 0);
  assert.equal(JSON.parse(files.get('not-removed.json')).entries.length, 0);
  assert.equal(JSON.parse(files.get('temporary-bans.json')).entries.length, 1);
  assert.equal(state, 'banned');
  files.delete('import-running'); // the documented success path no longer deadlocks on the already-banned UID
  const job = snippet(sendbird, 'let bans = loadBanJournal();', '\n```');
  await runInNewContext('(async () => {' + job + '})()', {
    ...ctx(), loadBanJournal: () => JSON.parse(files.get('temporary-bans.json')).entries,
    changedSinceImport: async () => false,
  });
  assert.equal(state, null);
  assert.equal(JSON.parse(files.get('temporary-bans.json')).entries.length, 0);
  assert.deepEqual(calls, ['/groups/room/members/former', '/groups/room/bannedusers/former']);
});

test('Firestore cleanup lock rejects a second importer and never releases another token', async () => {
  const text = read('firestore');
  const DELETE = Symbol('delete'), calls = [];
  let lock = null, token = 0;
  const db = { runTransaction: async fn => fn({
    get: async () => ({ exists: true, get: () => lock }),
    update: (_, fields) => { calls.push(fields.membersLocked); lock = fields.membersLocked === DELETE ? null : fields.membersLocked; },
  }) };
  const fn = runInNewContext(snippet(text, 'async function withMembersLock(', '\n}') + '\n}\nwithMembersLock', {
    getFirestore: () => db, randomUUID: () => 'token-' + ++token, FieldValue: { delete: () => DELETE },
  });
  await fn({}, async () => {
    assert.equal(lock, 'token-1');
    await assert.rejects(fn({}, () => assert.fail('no second cleanup')), /already locked/);
    assert.equal(lock, 'token-1');
  });
  assert.equal(lock, null);
  await fn({}, async () => { lock = 'replacement-token'; });
  assert.equal(lock, 'replacement-token');
  assert.equal(calls.filter(value => value === DELETE).length, 1);
});

test('Agora member/ban overlap emits one banned row, never an active membership', async () => {
  const text = read('agora');
  const g = { id: 'room', members: ['banned', 'normal'], admins: ['banned'], banned: ['banned'] };
  const code = snippet(text, 'for (const g of groups) {\n  const guid = toCometChatId(g.id);\n  const owner = ownerOf(g);', 'const notImported =');
  await runInNewContext('(async () => { ' + code + '})()', {
    groups: [g], toCometChatId: id => id, ownerOf: () => 'system', inactive: new Set(),
    importAll: async (_, rows) => { assert.deepEqual(Array.from(rows, r => [r.uid, !!r.isBanned]), [['normal', false], ['banned', true]]); },
  });
});

test('Amazon Chime member/ban overlap cannot create an active banned member or banned owner', async () => {
  const text = read('amazon-chime');
  const member = Arn => ({ Member: { Arn } });
  const c = { ChannelArn: 'room', details: { CreatedBy: { Arn: 'banned' } },
    members: [member('banned'), member('normal')], moderators: [{ Moderator: { Arn: 'banned' } }], hidden: [], bans: [member('banned')] };
  const code = snippet(text, 'const isListed =', "await importAll('groups',") +
    snippet(text, 'const hiddenLeftOut =', 'const DATA_LIMIT =');
  const ctx = { groupChannels: [c], cometId: id => id, inactive: new Set(), HIDDEN_AS_MEMBERS: false, SYSTEM_UID: 'system',
    importAll: async (_, rows) => assert.deepEqual(Array.from(rows, r => [r.uid, !!r.isBanned]), [['normal', false], ['banned', true]]) };
  const owner = await runInNewContext('(async () => {' + code + 'return ownerOf(groupChannels[0]); })()', ctx);
  assert.equal(owner, 'system');
});
