const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const root = path.resolve(__dirname, '..');
function load(files, globals = {}) {
  const ctx = vm.createContext({ console, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, ...globals });
  for (const file of files) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), ctx, { filename: file });
  return ctx;
}
test('a failed library write cannot report a complete sync', () => {
  const c = load(['content/cf-sync-summary.js']);
  assert.equal(c.cfSyncSummaryLines(0, 1, null, [], 0, false, 0).incomplete, true);
});
test('a DOM-only list cannot certify full collection', () => {
  const c = load(['lib/collection-receipt.js']);
  assert.equal(c.cfCollectionIssues({ source: 'dom', orgs: [], stoppedEarly: false }, {}).length > 0, true);
});

// File System Access fixture: create is visible immediately; writes commit on close.
// Every operation can fail once, while persistent bytes survive a fresh VM.
function diskFixture() {
  const disk = new Map();
  let failAt = 0, operations = 0;
  const hit = () => { if (++operations === failAt) throw new Error('injected interruption'); };
  const bytes = value => typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
  const directory = prefix => ({
    async getDirectoryHandle(name) { hit(); return directory(prefix + name + '/'); },
    async getFileHandle(name, options = {}) {
      hit();
      const key = prefix + name;
      if (!disk.has(key)) {
        if (!options.create) throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
        disk.set(key, Buffer.alloc(0));
      }
      return file(key, name);
    },
    async *values() {
      hit();
      for (const key of [...disk.keys()]) if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) yield file(key, key.slice(prefix.length));
    }
  });
  const file = (key, name) => ({
    kind: 'file', name,
    async getFile() {
      hit(); const raw = Buffer.from(disk.get(key));
      return { size: raw.length, async arrayBuffer() { hit(); return Uint8Array.from(raw).buffer; } };
    },
    async createWritable() {
      hit(); let pending;
      return { async write(value) { hit(); pending = bytes(value); }, async close() { hit(); disk.set(key, pending); } };
    }
  });
  return { disk, root: directory(''), inject(n) { operations = 0; failAt = n; }, count: () => operations };
}
function fixture() {
  const d = diskFixture();
  const data = { metadata: { account: { key: 'account' } }, folders: [{ chats: [{ id: 'chat-1' }, { id: 'empty-1' }] }] };
  d.disk.set('data.json', Buffer.from(JSON.stringify(data, null, 2)));
  d.disk.set('data.account.json', Buffer.from(JSON.stringify(data, null, 2)));
  d.disk.set('chats/one.md', Buffer.from('Chat ID: chat-1\nHuman: original\nAssistant: preserved'));
  const request = {
    runId: '11111111-1111-4111-8111-111111111111', accountKey: 'account', data,
    startedAt: '2026-12-04T01:00:00Z', completedAt: '2026-12-04T01:01:00Z',
    listing: { source: 'api', stoppedEarly: false, libraryWritten: true, ids: ['chat-1', 'empty-1'], orgs: [{ id: 'org', accountTotal: 2, collected: 2, reachedEnd: true }] },
    outcome: { empty: 1, emptyIds: ['empty-1'], failed: 0 }
  };
  const fresh = () => load(['lib/collection-receipt.js', 'lib/folder-ops.js'], {
    loadFolderHandle: async () => d.root, checkFolderAccess: async () => ({ hasHandle: true, permission: 'granted' }),
    accountFileName: () => 'data.account.json', exportSourceId: text => /^Chat ID: (\S+)/.exec(text)?.[1]
  });
  return { ...d, request, fresh, marker: '.collector/runs/' + request.runId + '.json' };
}

for (let trial = 1; trial <= 100; trial++) test(`snapshot recovery ${trial}/100: interruption at operation ${trial}`, async () => {
  const baseline = fixture();
  await baseline.fresh().cfWriteCollectionReceipt(baseline.request);
  const f = fixture();
  f.inject(1 + ((trial - 1) % baseline.count()));
  let interrupted = false;
  try { await f.fresh().runFolderOp({ action: 'folderCollectionReceipt', ...f.request }); }
  catch (e) { interrupted = true; assert.match(e.message, /injected interruption/); }
  assert.equal(interrupted, true, 'Every trial must actually inject an interruption');
  // A committed marker must already refer exclusively to verified objects.
  function verify() {
    const marker = f.disk.get(f.marker);
    if (!marker?.length) return;
    const receipt = JSON.parse(marker);
    assert.equal(receipt.state, 'collected');
    for (const record of [receipt.data, ...receipt.files]) {
      const raw = f.disk.get('.collector/objects/' + record.sha256);
      assert.ok(raw?.length);
      assert.equal(require('node:crypto').createHash('sha256').update(raw).digest('hex'), record.sha256);
    }
  }
  verify();
  f.inject(0);
  assert.equal((await f.fresh().runFolderOp({ action: 'folderCollectionReceipt', ...f.request })).state, 'collected');
  const before = Buffer.from(f.disk.get(f.marker));
  // Replay after another simulated process restart must not add or replace bytes.
  const count = f.disk.size;
  await f.fresh().cfWriteCollectionReceipt(f.request);
  assert.equal(f.disk.size, count);
  assert.deepEqual(f.disk.get(f.marker), before);
  verify();
  assert.match(f.disk.get('chats/one.md').toString(), /original/);
});

test('unreconciled missing IDs, partial lists, and stale account counts remain incomplete', async () => {
  for (const alter of [
    r => { r.outcome.emptyIds = ['wrong-id']; },
    r => { r.listing.source = 'dom'; },
    r => { r.listing.orgs[0].reachedEnd = false; },
    r => { r.listing.orgs[0].accountTotal++; },
    r => { r.listing.libraryWritten = false; },
    r => { r.outcome.failed = 1; },
    r => { r.outcome.cancelled = true; },
    r => { r.listing.ids.push('silently-dropped-source'); }
  ]) {
    const f = fixture(); alter(f.request);
    assert.equal((await f.fresh().cfWriteCollectionReceipt(f.request)).state, 'incomplete');
  }
});

test('wrong account and conflicting snapshot bytes fail closed', async () => {
  const f = fixture();
  f.disk.set('data.account.json', Buffer.from('other-account'));
  await assert.rejects(f.fresh().cfWriteCollectionReceipt(f.request), /mismatched account/);
  assert.equal(f.disk.has(f.marker), false);
  f.disk.set('data.account.json', f.disk.get('data.json'));
  await f.fresh().cfWriteCollectionReceipt(f.request);
  const receipt = JSON.parse(f.disk.get(f.marker));
  const key = '.collector/objects/' + receipt.files[0].sha256;
  f.disk.set(key, Buffer.from('corrupted; retain for diagnosis'));
  await assert.rejects(f.fresh().cfWriteCollectionReceipt(f.request), /Snapshot conflict/);
  assert.match(f.disk.get(key).toString(), /retain/);
});

test('sync lock excludes a concurrent tab and releases after failure', async () => {
  let held = false, release;
  const locks = { async request(name, options, callback) {
    if (held) return callback(null);
    held = true;
    try { return await callback({ name }); } finally { held = false; }
  } };
  const globals = { navigator: { locks }, syncInProgress: false, cfAccountKey: 'account', cfAccountInfo: { uuid: 'login' }, cfRunFinish() {},
    AUTO_SYNC_LAST_KEY: 'last', chrome: { storage: { local: { set: async () => {} } } } };
  const a = load(['content/cf-sync.js'], globals);
  const b = load(['content/cf-sync.js'], globals);
  a.cfScrapeRecentsPage = () => new Promise((resolve, reject) => { release = () => reject(new Error('simulated network loss')); });
  const pending = a.scrapeRecentsPage(false, true);
  assert.equal((await b.scrapeRecentsPage(false, true)).reason, 'busy');
  release(); await pending;
  assert.equal(held, false);
  assert.equal(a.syncInProgress, false);
  b.cfScrapeRecentsPage = async full => { assert.equal(full, true); return { completed: true }; };
  assert.equal((await b.scrapeRecentsPage(false, true)).completed, true);
});

test('background receipt route freezes metadata and rejects an account switch during disk write', async () => {
  const source = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  const ast = require('acorn').parse(source, { ecmaVersion: 'latest' });
  const node = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'handleMessage');
  for (const switched of [false, true]) {
    let replied, sent;
    const context = vm.createContext({ console, structuredClone,
      currentAccountKey: 'expected', cachedData: { metadata: { account: { uuid: 'login' } }, folders: [] },
      async syncDataToDisk() {
        if (switched) context.currentAccountKey = 'other';
        context.cachedData.folders.push({ id: 'later-mutation' });
        return { success: true };
      },
      async askFolderWorker(request) { sent = request; return { success: true }; }
    });
    vm.runInContext(source.slice(node.start, node.end), context);
    await context.handleMessage({ action: 'collectionReceipt', expectedAccountKey: 'expected', expectedAccountId: 'login' }, {}, response => { replied = response; });
    assert.equal(replied.success === true, !switched);
    if (switched) { assert.equal(sent, undefined); assert.match(replied.error, /account changed/); }
    else { assert.equal(sent.accountKey, 'expected'); assert.equal(sent.data.folders.length, 0); }
  }
});
