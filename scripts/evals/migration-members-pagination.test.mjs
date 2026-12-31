import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = vendor => readFileSync(new URL('../../fundamentals/migrating-from-' + vendor + '.mdx', import.meta.url), 'utf8');
const sendbird = read('sendbird');
const pusher = read('pusher');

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
    ownerOf: () => 'current', isDirect: false,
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

async function reconcile({ sourceOwner, current, destOwner, destMembers, failTransfer = false, staleReadback = false, foreignGroup = false }) {
  const changes = [], notRemoved = [];
  let locked = false, owner = destOwner;
  const members = new Set(destMembers);
  const db = {
    withRoomMembersLock: async (_, fn) => { locked = true; try { await fn(); } finally { locked = false; } },
    query: async (sql) => { assert.ok(locked); return sql.includes('SELECT owner_id') ? [{ owner_id: sourceOwner }] : current.map(user_id => ({ user_id })); },
  };
  const cometchat = async (method, path, body) => {
    assert.ok(locked);
    if (method === 'GET') return { owner: staleReadback ? destOwner : owner, metadata: { appRoomId: foreignGroup ? 'foreign' : 'room' } };
    if (method === 'PUT') {
      assert.ok(members.has(body.owner), 'new owner must be a member before transfer');
      changes.push(['transfer', body.owner]);
      if (failTransfer) throw new Error('transfer failed');
      owner = body.owner;
    } else if (method === 'DELETE') {
      const uid = path.split('/').at(-1);
      assert.notEqual(uid, owner, 'never remove the current destination owner');
      changes.push(['remove', uid]);
      members.delete(uid);
    }
  };
  const ctx = { db, SYSTEM_UID: 'chat-system', toCometChatId: id => id, cometchat, notRemoved,
    groupMembers: async () => { assert.ok(locked); return [...members].map(uid => ({ uid })); },
    importAll: async (kind, rows) => { assert.ok(locked); assert.equal(kind, 'members'); for (const row of rows) { changes.push(['add', row.uid]); members.add(row.uid); } },
  };
  const fn = runInNewContext(snippet(pusher, 'async function reconcileRoomMembers(', '\nfor (const r of [...rooms.filter') + '\nreconcileRoomMembers', ctx);
  try { await fn('room', 'guid'); } catch (error) { return { error, changes, owner, members: [...members] }; }
  return { changes, owner, members: [...members], notRemoved };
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
