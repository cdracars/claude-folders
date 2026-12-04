// Offline acceptance gate. Reads immutable objects, never mutable chats/ or browser state.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
function requireThat(value, reason) { if (!value) throw new Error(reason); }
async function verifyCollection(root, receiptPath, { accountKey, after, now = Date.now(), requireFullBackup = false }) {
  const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
  requireThat(receipt.schemaVersion === 1 && receipt.state === 'collected' && receipt.issues?.length === 0, 'No completed collection receipt');
  requireThat(typeof accountKey === 'string' && accountKey && receipt.accountKey === accountKey, 'Wrong or unconfigured account');
  const started = Date.parse(receipt.startedAt), completed = Date.parse(receipt.completedAt), cutoff = Date.parse(after);
  requireThat(Number.isFinite(cutoff) && started >= cutoff && completed >= started && completed <= now + 60000, 'Stale or invalid collection time');
  requireThat(receipt.listing?.source === 'api' && receipt.listing.stoppedEarly === false && receipt.listing.libraryWritten === true, 'Incomplete source listing');
  requireThat(receipt.listing.orgs?.length > 0 && receipt.listing.orgs.every(o => !o.error && o.reachedEnd === true && Number.isInteger(o.accountTotal) && o.collected === o.accountTotal), 'Unreconciled organization coverage');
  if (requireFullBackup) requireThat(receipt.attachmentsVerified === true && receipt.projectKnowledgeVerified === true, 'Attachments and project knowledge unverified');
  async function object(record) {
    requireThat(/^[a-f0-9]{64}$/.test(record?.sha256 || '') && Number.isInteger(record.bytes) && record.bytes >= 0, 'Invalid object reference');
    const raw = await fs.readFile(path.join(root, '.collector', 'objects', record.sha256));
    requireThat(raw.length === record.bytes && createHash('sha256').update(raw).digest('hex') === record.sha256, 'Snapshot object missing or corrupted');
    return raw;
  }
  const data = JSON.parse(await object(receipt.data));
  requireThat(data.metadata?.account?.key === accountKey, 'Snapshot metadata belongs to another account');
  const indexed = new Set();
  for (const folder of data.folders) for (const chat of folder.chats || []) {
    requireThat(chat.id && !indexed.has(String(chat.id)), 'Missing or duplicate indexed source ID');
    indexed.add(String(chat.id));
  }
  const represented = new Set();
  requireThat(Array.isArray(receipt.listing.ids) && new Set(receipt.listing.ids).size === receipt.listing.ids.length &&
    JSON.stringify([...receipt.listing.ids].sort()) === JSON.stringify([...indexed].sort()), 'Listed source IDs not reconciled');
  for (const file of receipt.files) {
    requireThat(typeof file.filename === 'string' && /^[^\\/]+\.md$/.test(file.filename), 'Unsafe snapshot filename');
    requireThat(indexed.has(file.sourceId) && !represented.has(file.sourceId), 'Unexpected or duplicate transcript ID');
    represented.add(file.sourceId);
    await object(file);
  }
  requireThat(JSON.stringify([...receipt.missingIds].sort()) === JSON.stringify([...receipt.emptyIds].sort()), 'Missing records not explicitly empty');
  for (const id of receipt.emptyIds) {
    requireThat(indexed.has(id) && !represented.has(id), 'Unexpected or duplicate empty source ID');
    represented.add(id);
  }
  requireThat(represented.size === indexed.size, 'Source coverage mismatch');
  return { state: 'verified', runId: receipt.runId, scope: receipt.scope,
    transcripts: receipt.files.length, empty: receipt.emptyIds.length,
    attachmentsVerified: receipt.attachmentsVerified, projectKnowledgeVerified: receipt.projectKnowledgeVerified };
}
module.exports = { verifyCollection };
if (require.main === module) {
  const [root, receipt, configPath] = process.argv.slice(2);
  Promise.resolve().then(async () => {
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    console.log(JSON.stringify(await verifyCollection(root, receipt, config)));
  }).catch(error => { console.error('Collection blocked: ' + error.message); process.exitCode = 1; });
}
