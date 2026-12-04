const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { collect, verify, Store, HttpSource, withLock } = require('./runner.cjs');

function source() {
  let requests = 0, failAt = 0;
  const records = [{ uuid: 'chat-a', name: 'Example', updated_at: '2026-12-04T00:00:00Z', project_uuid: 'project-a' }];
  const fixture = {
    fail(n) { requests = 0; failAt = n; },
    async get(endpoint) {
      if (++requests === failAt) throw Object.assign(new Error('simulated outage'), { code: 'network' });
      if (endpoint === '/api/account') return { uuid: 'expected' };
      if (endpoint === '/api/organizations') return [{ uuid: 'org-a', name: 'Synthetic' }];
      if (endpoint.startsWith('/v1/code/sessions?')) return { data: [] };
      if (endpoint.endsWith('/count')) return 1;
      if (/chat_conversations\?/.test(endpoint)) return records;
      if (endpoint.includes('/chat_conversations/chat-a?')) return { uuid: 'chat-a', name: 'Example', updated_at: records[0].updated_at,
        chat_messages: [{ uuid: 'message-a', sender: 'human', text: 'Preserve the whole original.', created_at: records[0].updated_at }] };
      throw new Error('Unexpected endpoint: ' + endpoint);
    }
  };
  fixture.read = async endpoint => { const value = await fixture.get(endpoint); return { value, raw: Buffer.from(JSON.stringify(value)) }; };
  return fixture;
}

const stages = ['before-write', 'after-write', 'before-commit', 'after-commit'];
let baseline;
async function operationCounts() {
  if (!baseline) baseline = (async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-operations-'));
    const counts = {};
    try { await collect({ root, accountId: 'expected', source: source(), fault: async stage => { counts[stage] = (counts[stage] || 0) + 1; } }); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
    return counts;
  })();
  return baseline;
}
for (let trial = 0; trial < 100; trial++) test(`browser-free recovery ${trial + 1}/100`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-recover-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const live = source();
  let fault, injected = false;
  const kind = trial % 10;
  if (kind < 4) {
    let calls = 0;
    const target = 1 + (Math.floor(trial / 10) * 13) % (await operationCounts())[stages[kind]];
    fault = async stage => {
      if (stage === stages[kind] && ++calls === target) {
        injected = true; throw new Error('injected storage interruption');
      }
    };
  } else if (kind === 4) { live.fail(1 + Math.floor(trial / 10) % 6); injected = true; }
  else if (kind === 5 || kind === 6) {
    let calls = 0;
    const http = new HttpSource('synthetic-session-credential-only', {
      fetchImpl: async () => { calls++; return new Response('{}', { status: kind === 5 ? 401 : 403 }); }, wait: async () => {}
    });
    live.read = endpoint => http.read(endpoint);
    t.after(() => assert.equal(calls, 1, 'Authentication/access refusal must never be retried'));
    injected = true;
  } else if (kind === 7 || kind === 8) {
    const read = live.read;
    live.read = async endpoint => {
      if (endpoint === (kind === 7 ? '/api/account' : '/api/organizations/org-a/chat_conversations/count')) {
        const value = kind === 7 ? { uuid: 'wrong' } : 2;
        injected = true; return { value, raw: Buffer.from(JSON.stringify(value)) };
      }
      return read(endpoint);
    };
  } else {
    await withLock(root, async () => {
      await assert.rejects(collect({ root, accountId: 'expected', source: live }), /Another backup/);
      injected = true;
    });
  }
  if (kind !== 9) await assert.rejects(collect({ root, accountId: 'expected', source: live, fault }));
  assert.equal(injected, true, 'The specified fault must actually happen');
  // Authentication fixtures explicitly regain authorization here. A blocked
  // attempt is not itself a recovered live collection.
  const recovered = await collect({ root, accountId: 'expected', source: source() });
  assert.equal(recovered.state, 'collected');
  const result = await verify(root, recovered.runId, { accountId: 'expected', after: '2026-01-01' });
  assert.equal(result.records, 1);
  const receipt = await new Store(root).read('runs/' + recovered.runId + '.json');
  assert.equal(receipt.records.length, 1);
  assert.match((await new Store(root).object(receipt.records[0].raw)).toString(), /Preserve the whole original/);
  await assert.rejects(verify(root, recovered.runId, { accountId: 'expected', after: '2026-01-01', fullBackup: true }), /coverage/);
});

test('HTTP transport never follows redirects or sends a credential to another origin', async () => {
  let calls = 0;
  const http = new HttpSource('synthetic-session-credential-only', { fetchImpl: async (url, options) => {
    calls++; assert.equal(new URL(url).origin, 'https://claude.ai'); assert.equal(options.redirect, 'manual');
    return new Response('', { status: 302, headers: { location: 'https://other.invalid/' } });
  } });
  await assert.rejects(http.read('https://other.invalid/'), /destination/);
  assert.equal(calls, 0);
  await assert.rejects(http.read('/api/account'), /blocked/);
  assert.equal(calls, 1);
});

test('HTTP raw responses retain exact bytes and bounded retries', async () => {
  let calls = 0;
  const raw = ' { "uuid" : "expected" }\n';
  const http = new HttpSource('synthetic-session-credential-only', { wait: async () => {}, fetchImpl: async () => {
    return ++calls < 3 ? new Response('{}', { status: 503 }) : new Response(raw, { headers: { 'content-type': 'application/json' } });
  } });
  assert.equal((await http.read('/api/account')).raw.toString(), raw);
  assert.equal(calls, 3);
});

test('collect and restore without a browser; stale and wrong-account snapshots are rejected', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-headless-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await collect({ root, accountId: 'expected', source: source() });
  assert.equal(result.state, 'collected');
  const checked = await verify(root, result.runId, { accountId: 'expected', after: '2026-01-01' });
  assert.equal(checked.records, 1);
  await assert.rejects(verify(root, result.runId, { accountId: 'wrong', after: '2026-01-01' }), /account/);
  await assert.rejects(verify(root, result.runId, { accountId: 'expected', after: '2099-01-01' }), /fresh/);
  const destination = root + '-restore';
  t.after(() => fs.rm(destination, { recursive: true, force: true }));
  const restored = await require('./cli.cjs').restore({ root, runId: result.runId, accountId: 'expected', after: '2026-01-01', destination });
  assert.equal(restored.state, 'restored');
  await assert.rejects(require('./cli.cjs').restore({ root, runId: result.runId, accountId: 'expected', after: '2026-01-01', destination }), /EEXIST/);
  const store = new Store(destination), receipt = await store.read('runs/' + result.runId + '.json');
  await fs.writeFile(path.join(destination, 'objects', receipt.records[0].raw.sha256), 'corrupted');
  await assert.rejects(verify(destination, result.runId, { accountId: 'expected', after: '2026-01-01' }), /integrity/);
});

test('session event pagination preserves original responses across incremental runs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-session-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fixture = source(), get = fixture.get;
  fixture.get = async endpoint => {
    if (endpoint.startsWith('/v1/code/sessions?')) return { data: [{ id: 'cse_abc', updated_at: '2026-12-04T00:00:00Z' }] };
    if (endpoint === '/v1/code/sessions/cse_abc') return { id: 'cse_abc', title: 'Session', updated_at: '2026-12-04T00:00:00Z' };
    if (endpoint.includes('/cse_abc/events?')) return endpoint.includes('cursor=') ? { data: [], resume_cursor: null } : {
      data: [{ sequence_num: 0, source: 'client', event_type: 'user', payload: { message: { content: [{ type: 'text', text: 'Original session message' }] } } }], resume_cursor: 1
    };
    return get(endpoint);
  };
  const first = await collect({ root, accountId: 'expected', source: fixture });
  const second = await collect({ root, accountId: 'expected', source: fixture });
  const store = new Store(root), receipt = await store.read('runs/' + second.runId + '.json');
  const session = receipt.records.find(r => r.kind === 'session');
  assert.equal(session.responses.length, 3);
  assert.match((await store.object(session.markdown)).toString(), /Original session message/);
  assert.equal((await verify(root, second.runId, { accountId: 'expected', after: '2026-01-01' })).records, 2);
  assert.notEqual(first.runId, second.runId);
  await fs.unlink(path.join(root, 'objects', session.responses[0].raw.sha256));
  await assert.rejects(verify(root, second.runId, { accountId: 'expected', after: '2026-01-01' }), /ENOENT/);
});

test('kernel lock is released after actual process termination', async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-kill-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', "require(process.argv[1]).withLock(process.argv[2],()=>new Promise(()=>{process.send('locked');setInterval(()=>{},1000)}))", require.resolve('./runner.cjs'), root], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (!child.killed) child.kill(); });
  await once(child, 'message');
  await assert.rejects(withLock(root, async () => {}), /Another backup/);
  const exited = once(child, 'exit'); child.kill(); await exited;
  await withLock(root, async () => {});
});
