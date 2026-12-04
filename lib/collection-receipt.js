// lib/collection-receipt.js
// Private, content-addressed reading-copy snapshots. No network or permission prompts.
// Globals: cfCollectionIssues, cfReceiptHash, cfReceiptBytes, cfReceiptPut, cfWriteCollectionReceipt
// Depends on: lib/handle-storage.js, lib/data-file.js, lib/chat-markdown.js
// Notes: docs/notes/lib/collection-receipt.js.md
// The receipt is the commit marker: a crash before it closes leaves no accepted run.
function cfCollectionIssues(listing, outcome) {
  const issues = [];
  if (listing.source !== 'api') issues.push('listing-not-authoritative');
  if (listing.stoppedEarly) issues.push('listing-not-exhaustive');
  if (!listing.orgs?.length) issues.push('organizations-unverified');
  for (const org of listing.orgs || []) {
    if (org.error || !org.reachedEnd) issues.push('organization-incomplete');
    if (!Number.isInteger(org.accountTotal) || org.collected !== org.accountTotal) issues.push('account-count-mismatch');
  }
  if (!outcome || outcome.aborted || outcome.cancelled || outcome.failed || outcome.unavailable || outcome.knownMissing || outcome.otherOrgs) issues.push('exports-incomplete');
  if (listing.libraryWritten !== true) issues.push('library-write-unverified');
  return [...new Set(issues)];
}

async function cfReceiptHash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

async function cfReceiptBytes(handle, name) {
  return new Uint8Array(await (await (await handle.getFileHandle(name)).getFile()).arrayBuffer());
}

// Existing nonempty bytes are immutable. Empty files left by an interrupted create
// can be completed; a conflicting object is retained and blocks publication.
async function cfReceiptPut(handle, name, bytes) {
  const file = await handle.getFileHandle(name, { create: true });
  const before = new Uint8Array(await (await file.getFile()).arrayBuffer());
  if (before.length) {
    if (await cfReceiptHash(before) !== await cfReceiptHash(bytes)) throw new Error('Snapshot conflict: ' + name);
    return;
  }
  const writer = await file.createWritable();
  await writer.write(bytes);
  await writer.close();
  if (await cfReceiptHash(await cfReceiptBytes(handle, name)) !== await cfReceiptHash(bytes)) throw new Error('Snapshot readback failed: ' + name);
}

async function cfWriteCollectionReceipt(request) {
  if (!/^[a-f0-9-]{36}$/i.test(request.runId || '')) throw new Error('Invalid collection run ID');
  if (!request.accountKey || !request.data?.folders) throw new Error('Collection account unresolved');
  if (request.data.metadata?.account?.key !== request.accountKey) throw new Error('Snapshot account metadata mismatch');
  const access = await checkFolderAccess();
  if (!access.hasHandle || access.permission !== 'granted') throw new Error('Collection folder access unavailable');
  const root = await loadFolderHandle();
  const expected = new TextEncoder().encode(JSON.stringify(request.data, null, 2));
  const data = await cfReceiptBytes(root, 'data.json');
  const account = await cfReceiptBytes(root, accountFileName(request.accountKey));
  const dataHash = await cfReceiptHash(data);
  if (dataHash !== await cfReceiptHash(expected) || dataHash !== await cfReceiptHash(account)) throw new Error('Concurrent or mismatched account metadata');
  const store = await root.getDirectoryHandle('.collector', { create: true });
  const objects = await store.getDirectoryHandle('objects', { create: true });
  const runs = await store.getDirectoryHandle('runs', { create: true });
  await cfReceiptPut(objects, dataHash, data);
  const indexed = new Set();
  for (const folder of request.data.folders) for (const chat of folder.chats || []) {
    if (!chat.id || indexed.has(String(chat.id))) throw new Error('Missing or duplicate indexed source ID');
    indexed.add(String(chat.id));
  }
  const files = [];
  const seen = new Set();
  let chats;
  try { chats = await root.getDirectoryHandle('chats'); }
  catch (e) { if (e.name !== 'NotFoundError' || indexed.size) throw e; }
  if (chats) for await (const entry of chats.values()) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.md')) continue;
    const raw = new Uint8Array(await (await entry.getFile()).arrayBuffer());
    const id = exportSourceId(new TextDecoder().decode(raw.slice(0, 4096)));
    if (!indexed.has(id)) continue; // Another account's bytes never enter this snapshot.
    if (seen.has(id)) throw new Error('Duplicate transcript source ID');
    seen.add(id);
    const sha256 = await cfReceiptHash(raw);
    await cfReceiptPut(objects, sha256, raw);
    files.push({ sourceId: id, filename: entry.name, sha256, bytes: raw.length });
    if (await cfReceiptHash(await cfReceiptBytes(chats, entry.name)) !== sha256) throw new Error('Concurrent transcript change');
  }
  files.sort((a, b) => a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0);
  const missing = [...indexed].filter(id => !seen.has(id)).sort();
  const empty = [...new Set(request.outcome?.emptyIds || [])].sort();
  const issues = cfCollectionIssues(request.listing, request.outcome);
  const listed = request.listing.ids;
  if (!Array.isArray(listed) || new Set(listed).size !== listed.length ||
      JSON.stringify([...listed].sort()) !== JSON.stringify([...indexed].sort())) issues.push('listed-source-ids-unreconciled');
  if (JSON.stringify(missing) !== JSON.stringify(empty) || empty.length !== request.outcome?.empty) issues.push('missing-transcripts-unreconciled');
  if (await cfReceiptHash(await cfReceiptBytes(root, 'data.json')) !== dataHash) throw new Error('Concurrent metadata change');
  const receipt = {
    schemaVersion: 1, runId: request.runId, accountKey: request.accountKey,
    startedAt: request.startedAt, completedAt: request.completedAt,
    state: issues.length ? 'incomplete' : 'collected', issues,
    scope: 'conversation-reading-copies', attachmentsVerified: false, projectKnowledgeVerified: false,
    listing: request.listing, data: { sha256: dataHash, bytes: data.length },
    files, missingIds: missing, emptyIds: empty
  };
  await cfReceiptPut(runs, request.runId + '.json', new TextEncoder().encode(JSON.stringify(receipt, null, 2) + '\n'));
  return { success: true, state: receipt.state, issues, runId: request.runId, path: '.collector/runs/' + request.runId + '.json' };
}
