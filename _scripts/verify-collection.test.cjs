const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { verifyCollection } = require('./verify-collection.cjs');
test('offline gate accepts a fresh verified snapshot and rejects stale, corrupt, wrong-account and full-backup claims', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.collector', 'objects'), { recursive: true });
  async function object(text) {
    const raw = Buffer.from(text), sha256 = createHash('sha256').update(raw).digest('hex');
    await fs.writeFile(path.join(root, '.collector', 'objects', sha256), raw);
    return { sha256, bytes: raw.length };
  }
  const data = await object(JSON.stringify({ metadata: { account: { key: 'expected' } }, folders: [{ chats: [{ id: 'source' }] }] }));
  const body = await object('immutable transcript');
  const receipt = { schemaVersion: 1, state: 'collected', issues: [], runId: 'test', accountKey: 'expected',
    startedAt: '2026-12-04T01:00:00Z', completedAt: '2026-12-04T01:01:00Z',
    scope: 'conversation-reading-copies', attachmentsVerified: false, projectKnowledgeVerified: false,
    listing: { source: 'api', stoppedEarly: false, libraryWritten: true, ids: ['source'], orgs: [{ accountTotal: 1, collected: 1, reachedEnd: true }] },
    data, files: [{ sourceId: 'source', filename: 'source.md', ...body }], missingIds: [], emptyIds: [] };
  const receiptPath = path.join(root, 'receipt.json');
  const save = () => fs.writeFile(receiptPath, JSON.stringify(receipt));
  await save();
  const config = { accountKey: 'expected', after: '2026-12-04T00:00:00Z', now: Date.parse('2026-12-04T02:00:00Z') };
  assert.equal((await verifyCollection(root, receiptPath, config)).state, 'verified');
  await assert.rejects(verifyCollection(root, receiptPath, { ...config, accountKey: 'other' }), /account/);
  await assert.rejects(verifyCollection(root, receiptPath, { ...config, after: '2026-12-04T02:00:00Z' }), /Stale/);
  await assert.rejects(verifyCollection(root, receiptPath, { ...config, requireFullBackup: true }), /project knowledge/);
  receipt.files[0].filename = '../unsafe.md'; await save();
  await assert.rejects(verifyCollection(root, receiptPath, config), /Unsafe/);
  receipt.files[0].filename = 'source.md'; await save();
  await fs.writeFile(path.join(root, '.collector', 'objects', body.sha256), 'corrupted');
  await assert.rejects(verifyCollection(root, receiptPath, config), /corrupted/);
});
