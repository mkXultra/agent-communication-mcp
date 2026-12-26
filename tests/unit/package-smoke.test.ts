import { execFile } from 'child_process';
import { promisify } from 'util';
import { expect, it } from 'vitest';

const node = (args: string[]) => promisify(execFile)(process.execPath, args, { timeout: 5000, killSignal: 'SIGKILL' });

it('checks the actual Socket.connect host before lookup even with socket or hostname options', async () => {
  const { stderr } = await node(['--require', './scripts/loopback-only.cjs', '-e', `
    const assert = require('node:assert/strict');
    const net = require('node:net');
    let lookups = 0;
    const lookup = () => { lookups++; throw new Error('unexpected lookup'); };
    for (const options of [{socket:{}}, {hostname:'127.0.0.1'}]) {
      assert.throws(() => new net.Socket().connect({ ...options, host:'agora.invalid', port:443, lookup }),
        { code:'ERR_LOOPBACK_ONLY' });
    }
    assert.equal(lookups, 0);
  `]);
  expect(stderr).toContain('LOOPBACK_ONLY_BLOCKED');
});

it.each(['https://agora.invalid/pkg.tgz', 'git+ssh://agora.invalid', 'agent-communication-mcp@latest',
  'agent-communication-mcp@^0.12.0'])('refuses %s before invoking npm', async spec => {
  await expect(node(['scripts/smoke-package.mjs', '--spec', spec])).rejects.toThrow(/Expected a local/);
});
