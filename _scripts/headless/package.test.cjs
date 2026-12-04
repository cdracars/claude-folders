const { test } = require('node:test');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');

test('offline provider package capture, recovery, corruption guards and restore', { timeout: 60000 }, async () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  await promisify(execFile)(python, ['-B', path.join(__dirname, 'package_test.py')], { timeout: 55000 });
});
