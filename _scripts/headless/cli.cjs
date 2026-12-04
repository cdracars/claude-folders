#!/usr/bin/env node
const fs = require('node:fs/promises');
const path = require('node:path');
const { collect, verify, Store, HttpSource, hash } = require('./runner.cjs');

function options(args) {
  const result = { command: args[0] };
  for (let i = 1; i < args.length; i += 2) {
    if (!/^--[a-z-]+$/.test(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Options require explicit values');
    if (Object.hasOwn(result, args[i].slice(2))) throw new Error('Duplicate option');
    result[args[i].slice(2)] = args[i + 1];
  }
  return result;
}

async function restore({ root, runId, accountId, after, destination }) {
  const result = await verify(root, runId, { accountId, after });
  const store = new Store(root), receipt = await store.read('runs/' + runId + '.json');
  const target = path.resolve(destination);
  const source = path.resolve(root);
  if (target === source || target.startsWith(source + path.sep) || source.startsWith(target + path.sep)) throw new Error('Restore destination must be separate from the object store');
  // Exclusive creation prevents overwriting existing exports, vaults or user edits.
  await fs.mkdir(target);
  const refs = new Map();
  for (const request of receipt.requests) refs.set(request.raw.sha256, request.raw);
  for (const record of receipt.records) {
    refs.set(record.raw.sha256, record.raw);
    if (record.markdown) refs.set(record.markdown.sha256, record.markdown);
    for (const response of record.responses || []) refs.set(response.raw.sha256, response.raw);
  }
  await fs.mkdir(path.join(target, 'objects'));
  for (const ref of refs.values()) {
    const output = path.join(target, 'objects', ref.sha256);
    await fs.writeFile(output, await store.object(ref), { flag: 'wx', mode: 0o600 });
    if (hash(await fs.readFile(output)) !== ref.sha256) throw new Error('Restore readback mismatch');
  }
  await fs.mkdir(path.join(target, 'runs'));
  await fs.writeFile(path.join(target, 'runs', runId + '.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await verify(target, runId, { accountId, after });
  return { ...result, state: 'restored', objects: refs.size };
}

async function main(args) {
  const opts = options(args);
  if (!['collect', 'verify', 'restore'].includes(opts.command)) throw new Error('Usage: cli.cjs collect|verify|restore --store PATH --account ID [--credential-file PATH | --run ID --after ISO_DATE --destination NEW_PATH]');
  const allowed = new Set(['command', 'store', 'account', ...(opts.command === 'collect' ? ['credential-file'] : ['run', 'after', ...(opts.command === 'restore' ? ['destination'] : ['full-backup'])])]);
  for (const key of Object.keys(opts)) if (!allowed.has(key)) throw new Error('Unknown option: ' + key);
  if (!opts.store || !opts.account) throw new Error('Store and expected account are required');
  const root = path.resolve(opts.store);
  // Original exports and session-bearing response data stay outside repositories.
  for (let dir = root; ; dir = path.dirname(dir)) {
    try { await fs.lstat(path.join(dir, '.git')); throw new Error('Private object store must be outside Git checkouts'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (path.dirname(dir) === dir) break;
  }
  if (opts.command === 'collect') {
    if (!opts['credential-file']) throw new Error('A private credential file is required; credentials are never read from browser profiles');
    const credential = (await fs.readFile(opts['credential-file'], 'utf8')).trim();
    return collect({ root, accountId: opts.account, source: new HttpSource(credential) });
  }
  if (!opts.run || !opts.after) throw new Error('An explicit run and freshness cutoff are required');
  if (opts.command === 'restore') {
    if (!opts.destination) throw new Error('A new restore destination is required');
    return restore({ root, runId: opts.run, accountId: opts.account, after: opts.after, destination: opts.destination });
  }
  if (opts['full-backup'] && opts['full-backup'] !== 'true') throw new Error('full-backup accepts only true');
  return verify(root, opts.run, { accountId: opts.account, after: opts.after, fullBackup: opts['full-backup'] === 'true' });
}

if (require.main === module) main(process.argv.slice(2)).then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(() => {
  // Provider/library errors must never echo response bodies or credentials.
  process.stderr.write('Backup operation failed. No completion claimed. Check arguments, authorization and private checkpoint state.\n');
  process.exitCode = 1;
});
module.exports = { main, restore, options };
