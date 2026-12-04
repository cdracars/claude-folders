// Standalone Node collector. No browser/profile/cookie-store access or browser runtime.
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { createHash, randomUUID } = require('node:crypto');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const check = (condition, reason) => { if (!condition) throw new Error(reason); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class Store {
  constructor(root, fault = async () => {}) { this.root = path.resolve(root); this.fault = fault; }
  async read(name) { return JSON.parse(await fs.readFile(path.join(this.root, name), 'utf8')); }
  async write(name, bytes, immutable = false) {
    const dest = path.join(this.root, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const temp = dest + '.' + randomUUID() + '.tmp';
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await this.fault('before-write'); await handle.writeFile(bytes); await handle.sync();
      await this.fault('after-write');
    } finally { await handle.close(); }
    try {
      await this.fault('before-commit');
      if (immutable) {
        try { await fs.link(temp, dest); }
        catch (error) { if (error.code !== 'EEXIST') throw error; check(hash(await fs.readFile(dest)) === hash(bytes), 'Immutable object conflict'); }
      } else await fs.rename(temp, dest);
      await this.fault('after-commit');
    } finally { await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    check(hash(await fs.readFile(dest)) === hash(bytes), 'Write readback mismatch');
  }
  async put(bytes) {
    const ref = { sha256: hash(bytes), bytes: bytes.length };
    await this.write('objects/' + ref.sha256, bytes, true);
    return ref;
  }
  async object(ref) {
    check(/^[a-f0-9]{64}$/.test(ref?.sha256 || ''), 'Invalid object hash');
    const bytes = await fs.readFile(path.join(this.root, 'objects', ref.sha256));
    check(bytes.length === ref.bytes && hash(bytes) === ref.sha256, 'Object integrity failure');
    return bytes;
  }
}

async function withLock(root, operation) {
  const canonical = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  const name = 'claude-backup-' + hash(Buffer.from(canonical)).slice(0, 32);
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(new Error(error.code === 'EADDRINUSE' ? 'Another backup owns this store' : 'Backup lock unavailable')));
    server.listen(address, resolve);
  });
  try { return await operation(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

class HttpSource {
  constructor(session, { fetchImpl = fetch, wait = sleep } = {}) {
    check(/^[A-Za-z0-9_-]{20,4096}$/.test(session || ''), 'A separately supplied Claude session credential is required');
    this.session = session; this.fetch = fetchImpl; this.wait = wait;
  }
  async read(endpoint, organizationId) {
    const url = new URL(endpoint, 'https://claude.ai');
    check(url.origin === 'https://claude.ai' && !url.username && !url.password, 'Credential destination refused');
    const headers = { cookie: 'sessionKey=' + this.session, accept: 'application/json' };
    if (url.pathname.startsWith('/v1/code/sessions')) {
      check(/^[A-Za-z0-9_-]+$/.test(organizationId || ''), 'Session organization unresolved');
      headers['anthropic-version'] = '2023-06-01'; headers['x-organization-uuid'] = organizationId;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      let response;
      try {
        response = await this.fetch(url.href, { method: 'GET', redirect: 'manual',
          headers, signal: AbortSignal.timeout(20000) });
      } catch {
        if (attempt < 2) { await this.wait(250 * (attempt + 1)); continue; }
        throw Object.assign(new Error('Network request failed after bounded retries'), { code: 'network' });
      }
      if (response.status === 401) throw Object.assign(new Error('Claude authorization expired; no automatic login attempted'), { code: 'authentication' });
      if (response.status === 403 || response.status >= 300 && response.status < 400) throw Object.assign(new Error('Claude access blocked; no browser or challenge bypass attempted'), { code: 'access' });
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        const seconds = Number(response.headers.get('retry-after'));
        await this.wait(Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 30000) : 500 * (attempt + 1));
        continue;
      }
      check(response.ok, 'Claude request failed with HTTP ' + response.status);
      check(!/text\/html/i.test(response.headers.get('content-type') || ''), 'Claude returned an HTML page; acquisition blocked');
      const raw = Buffer.from(await response.arrayBuffer());
      check(raw.length <= 64 * 1024 * 1024, 'Response exceeds configured collection limit');
      let value;
      try { value = JSON.parse(raw.toString('utf8')); } catch { throw new Error('Claude returned invalid JSON'); }
      return { value, raw };
    }
  }
}

async function inventory(get) {
  const organizations = await get('/api/organizations');
  check(Array.isArray(organizations) && organizations.length > 0, 'Organization listing unavailable');
  const records = [], summaries = [], seen = new Set();
  for (const org of organizations) {
    const orgId = org.uuid || org.id;
    check(typeof orgId === 'string' && /^[A-Za-z0-9_-]+$/.test(orgId), 'Invalid organization identity');
    const count = await get(`/api/organizations/${orgId}/chat_conversations/count`);
    check(Number.isInteger(count) && count >= 0, 'Conversation count schema changed');
    const ids = new Set();
    let ended = false;
    for (let page = 0; page < 400; page++) {
      const batch = await get(`/api/organizations/${orgId}/chat_conversations?limit=100&offset=${page * 100}`);
      check(Array.isArray(batch), 'Conversation list schema changed');
      const before = ids.size;
      for (const record of batch) {
        check(typeof record.uuid === 'string' && /^[A-Za-z0-9_-]+$/.test(record.uuid), 'Invalid conversation identity');
        if (ids.has(record.uuid)) continue;
        ids.add(record.uuid);
        const key = orgId + '/' + record.uuid;
        check(!seen.has(key), 'Duplicate listed source'); seen.add(key);
        check(record.updated_at && Number.isFinite(Date.parse(record.updated_at)), 'Source revision missing');
        records.push({ ...record, orgId, kind: 'chat' });
      }
      if (batch.length < 100) { ended = true; break; }
      check(ids.size > before, 'Conversation pagination repeated a page');
    }
    check(ended && ids.size === count, 'Conversation count/list coverage mismatch');
    let cursor = null, sessions = 0, sessionEnd = false;
    const cursors = new Set(), sessionIds = new Set();
    for (let page = 0; page < 400; page++) {
      const body = await get('/v1/code/sessions?limit=50&exclude_tags=-' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), orgId);
      check(Array.isArray(body.data), 'Session listing schema changed');
      for (const session of body.data) {
        check(/^cse_[A-Za-z0-9]+$/.test(session.id || '') && !sessionIds.has(session.id), 'Missing or duplicate session ID');
        check(Number.isFinite(Date.parse(session.updated_at)), 'Session revision missing');
        sessionIds.add(session.id); sessions++;
        records.push({ ...session, uuid: session.id, orgId, kind: 'session' });
      }
      if (!body.next_cursor) { sessionEnd = true; break; }
      check(!cursors.has(body.next_cursor), 'Session pagination repeated a cursor');
      cursors.add(body.next_cursor); cursor = body.next_cursor;
    }
    check(sessionEnd, 'Session pagination limit reached');
    summaries.push({ orgId, count, collected: ids.size, sessions });
  }
  records.sort((a, b) => (a.orgId + '/' + a.uuid).localeCompare(b.orgId + '/' + b.uuid, 'en'));
  return { records, summaries };
}

async function renderer() {
  const context = vm.createContext({ console: { log() {} } });
  vm.runInContext(await fs.readFile(path.resolve(__dirname, '../../lib/chat-markdown.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve(__dirname, '../../lib/cowork-api.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve(__dirname, '../../lib/cowork-markdown.js'), 'utf8'), context);
  const render = value => {
    const copy = structuredClone(value);
    copy.chat_messages = context.currentBranchMessages(copy);
    return context.convertToMarkdown(copy, copy.name || 'Untitled', copy.uuid);
  };
  render.session = value => context.coworkEventsToMessages(value.events).length
    ? context.coworkToMarkdown(value.metadata, value.events) : null;
  return render;
}

async function collect({ root, accountId, source, fault }) {
  check(typeof accountId === 'string' && accountId.length > 0, 'Expected account must be configured');
  return withLock(root, async () => {
    const store = new Store(root, fault);
    let prior;
    try { prior = await store.read('checkpoint.json'); } catch (error) { if (error.code !== 'ENOENT') throw new Error('Checkpoint is unreadable; retained for diagnosis'); }
    check(!prior || prior.accountId === accountId, 'Checkpoint account mismatch');
    // A receipt committed before the checkpoint is authoritative. Finish its
    // interrupted bookkeeping without inventing a new acquisition timestamp.
    if (prior && prior.state !== 'collected') {
      let committed;
      try { committed = await store.read('runs/' + prior.runId + '.json'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (committed) {
        await verify(root, prior.runId, { accountId, after: committed.startedAt });
        prior.state = 'collected';
        prior.records = Object.fromEntries(committed.records.map(r => [r.orgId + '/' + r.id, r]));
        await store.write('checkpoint.json', encode(prior));
        await store.write('latest-collection.json', encode({ runId: prior.runId }));
        return { state: 'collected', runId: prior.runId, records: committed.records.length, recovered: true, fullBackup: false };
      }
    }
    const state = { schemaVersion: 1, runId: prior && prior.state !== 'collected' ? prior.runId : randomUUID(),
      accountId, startedAt: new Date().toISOString(), state: 'running', records: prior?.records || {} };
    const requests = [];
    const get = async (endpoint, organizationId) => {
      const { raw, value } = await source.read(endpoint, organizationId);
      requests.push({ endpoint, organizationId, raw: await store.put(raw) });
      return value;
    };
    try {
      const account = await get('/api/account');
      check(account.uuid === accountId, 'Authenticated account mismatch');
      await store.write('checkpoint.json', encode(state));
      const listed = await inventory(get), render = await renderer();
      const selected = {};
      for (const record of listed.records) {
        const key = record.orgId + '/' + record.uuid, old = state.records[key];
        if (old?.listedUpdatedAt === record.updated_at) {
          await store.object(old.raw);
          if (old.markdown) await store.object(old.markdown);
          for (const response of old.responses || []) await store.object(response.raw);
          selected[key] = old; continue;
        }
        const responseStart = requests.length;
        let body, raw, markdown;
        if (record.kind === 'session') {
          const response = await get('/v1/code/sessions/' + record.uuid, record.orgId);
          const metadata = response.response_shape || response;
          check(metadata.id === record.uuid, 'Session body identity mismatch');
          const events = [], cursors = new Set(), sequences = new Set();
          let cursor = null, ended = false;
          for (let page = 0; page < 400; page++) {
            const part = await get('/v1/code/sessions/' + record.uuid + '/events?limit=500' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), record.orgId);
            check(Array.isArray(part.data), 'Session events schema changed');
            for (const event of part.data) {
              check(Number.isInteger(event.sequence_num) && !sequences.has(event.sequence_num), 'Missing or repeated session event sequence');
              sequences.add(event.sequence_num); events.push(event);
            }
            if (part.resume_cursor == null || part.data.length === 0) { ended = true; break; }
            const next = String(part.resume_cursor);
            check(!cursors.has(next), 'Session events cursor repeated'); cursors.add(next); cursor = next;
          }
          check(ended, 'Session events pagination incomplete');
          const ordered = [...sequences].sort((a, b) => a - b);
          check(ordered.every((n, i) => i === 0 || n === ordered[i - 1] + 1), 'Session event sequence has gaps');
          body = { uuid: metadata.id, updated_at: metadata.updated_at, name: metadata.title, metadata, events };
          raw = await store.put(encode(body)); // Derived aggregate; original response bytes remain in requests.
          const text = render.session(body);
          markdown = text ? await store.put(Buffer.from(text)) : null;
        } else {
          const endpoint = `/api/organizations/${record.orgId}/chat_conversations/${record.uuid}?tree=True&rendering_mode=messages&render_all_tools=true`;
          body = await get(endpoint);
          check(body.uuid === record.uuid && Array.isArray(body.chat_messages), 'Conversation body identity/schema mismatch');
          raw = requests.at(-1).raw;
          markdown = body.chat_messages.length ? await store.put(Buffer.from(render(body))) : null;
        }
        check(Date.parse(body.updated_at) >= Date.parse(record.updated_at), 'Fetched conversation revision is stale');
        selected[key] = { id: record.uuid, orgId: record.orgId, kind: record.kind, title: body.name || record.name || 'Untitled',
          createdAt: body.created_at || record.created_at || null, updatedAt: body.updated_at,
          listedUpdatedAt: record.updated_at, projectId: record.project_uuid || null,
          raw, markdown, responses: requests.slice(responseStart), disposition: markdown ? 'captured' : 'empty' };
        state.records[key] = selected[key];
        await store.write('checkpoint.json', encode(state));
      }
      const after = await inventory(get);
      const identity = list => JSON.stringify(list.records.map(r => [r.orgId, r.uuid, r.updated_at]));
      check(identity(listed) === identity(after), 'Remote inventory changed during collection; retry required');
      const receipt = { schemaVersion: 1, runId: state.runId, accountId, startedAt: state.startedAt,
        completedAt: new Date().toISOString(), state: 'collected', acquisition: 'direct-http',
        coverage: { chats: true, projectConversations: true, projectKnowledge: false, attachments: false, sessionEvents: true, sessionFiles: false, artifacts: false },
        organizations: listed.summaries, requests, records: Object.values(selected) };
      await store.write('runs/' + state.runId + '.json', encode(receipt), true);
      await verify(root, state.runId, { accountId, after: state.startedAt });
      state.state = 'collected'; state.records = selected;
      await store.write('checkpoint.json', encode(state));
      await store.write('latest-collection.json', encode({ runId: state.runId }));
      return { state: 'collected', runId: state.runId, records: receipt.records.length, fullBackup: false };
    } catch (error) {
      state.state = 'blocked'; state.reason = error.code || 'verification';
      // Persist a neutral reason only: provider bodies and credentials never enter logs.
      await store.write('checkpoint.json', encode(state)).catch(() => {});
      throw error;
    }
  });
}

async function verify(root, runId, { accountId, after, fullBackup = false }) {
  check(/^[a-f0-9-]{36}$/.test(runId || ''), 'Invalid run ID');
  const store = new Store(root), receipt = await store.read('runs/' + runId + '.json');
  check(receipt.state === 'collected' && receipt.schemaVersion === 1, 'Collection not complete');
  check(accountId && receipt.accountId === accountId, 'Snapshot account mismatch');
  const started = Date.parse(receipt.startedAt), completed = Date.parse(receipt.completedAt);
  check(Number.isFinite(Date.parse(after)) && started >= Date.parse(after) && completed >= started && completed <= Date.now() + 60000, 'Snapshot freshness not established');
  if (fullBackup) check(Object.values(receipt.coverage).every(x => x === true), 'Full backup coverage unavailable');
  const seen = new Set();
  for (const request of receipt.requests) await store.object(request.raw);
  for (const record of receipt.records) {
    const key = record.orgId + '/' + record.id;
    check(!seen.has(key), 'Duplicate captured source'); seen.add(key);
    const raw = JSON.parse((await store.object(record.raw)).toString('utf8'));
    for (const response of record.responses || []) await store.object(response.raw);
    check(raw.uuid === record.id, 'Raw source identity mismatch');
    if (record.markdown) await store.object(record.markdown);
    else check(record.disposition === 'empty' && (record.kind === 'session' ? (await renderer()).session(raw) === null : Array.isArray(raw.chat_messages) && raw.chat_messages.length === 0), 'Source omitted without an empty disposition');
  }
  for (const org of receipt.organizations) {
    check(org.count === org.collected && receipt.records.filter(r => r.orgId === org.orgId && r.kind === 'chat').length === org.count, 'Captured organization coverage mismatch');
    check(receipt.records.filter(r => r.orgId === org.orgId && r.kind === 'session').length === org.sessions, 'Captured session coverage mismatch');
  }
  return { state: 'verified', runId, records: receipt.records.length, fullBackup: Object.values(receipt.coverage).every(Boolean) };
}

module.exports = { collect, verify, Store, HttpSource, withLock, hash };
