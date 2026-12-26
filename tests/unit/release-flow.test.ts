import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';

it('limits release permissions, approvals and dispatch inputs', () => {
  const workflow = load(readFileSync('.github/workflows/release.yml', 'utf8'));
  const { jobs } = workflow;
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(jobs.ci.if).toBe("github.ref == 'refs/heads/main' && inputs.action == 'publish'");
  expect(jobs.rollback.if).toBe("github.ref == 'refs/heads/main' && inputs.action == 'rollback'");
  expect(jobs.ci.uses).toBe('./.github/workflows/ci.yml');
  expect([jobs.pack.needs, jobs.publish.needs, jobs.release.needs]).toEqual(['ci', 'pack', 'publish']);
  for (const id of Object.keys(jobs)) {
    const job = jobs[id];
    const writesNpm = ['publish', 'rollback'].includes(id);
    expect(job.environment).toBe(writesNpm ? 'npm-latest' : undefined);
    expect(job.permissions ?? workflow.permissions).toEqual(writesNpm
      ? { contents: 'read', 'id-token': 'write' }
      : { contents: id === 'release' ? 'write' : 'read' });
    for (const step of job.steps ?? []) {
      expect(step.run ?? '').not.toContain('inputs.');
      if (id === 'publish') expect(step.run ?? '').not.toMatch(/npm\s+(ci|run\s+build)\b/);
      if (step.uses?.startsWith('actions/checkout')) {
        expect(step.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
      }
    }
  }
});

it('publishes the tested tgz to latest only, rejects unsafe writes and rolls back both ways', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-registry-'));
  console.info('Mock registry', root, 'PID', process.pid);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const { name } = manifest;
  const old = '0.12.0';
  const target = '0.12.1';
  const tags = { latest: old };
  let delayed = false;
  const versions = new Set([old]);
  const writes: unknown[] = [];
  const file = name + '-' + target + '.tgz';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const path = req.url;
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'GET') writes.push([req.method, path, body]);
    if (path === '/' + name) {
      if (req.method === 'PUT') {
        Object.assign(tags, body['dist-tags']);
        versions.add(tags.latest);
        return res.writeHead(201).end('{"ok":true}');
      }
      if (tags.latest === target && !delayed) {
        delayed = true;
        return res.writeHead(503).end('{}');
      }
      const entries = Array.from(versions, version => [version, { name, version }]);
      return res.end(JSON.stringify({ name, versions: Object.fromEntries(entries), 'dist-tags': tags }));
    }
    if (req.method === 'PUT' && path?.endsWith('/latest')) tags.latest = body;
    res.end(JSON.stringify(tags));
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const registry = 'http://127.0.0.1:' + port + '/';
    const config = join(root, 'npmrc');
    writeFileSync(config, 'registry=' + registry + '\n//127.0.0.1:' + port + '/:_authToken=fake-local-only\n');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version: target }));
    copyFileSync('scripts/release.mjs', join(root, 'release.mjs'));
    writeFileSync(join(root, 'smoke-package.mjs'), 'export function smoke(...args) { console.log(JSON.stringify(args)) }');
    const run = (cmd: string, args: string[], inputs = {}) => promisify(execFile)(cmd, args, {
      cwd: root, timeout: 30_000, killSignal: 'SIGKILL',
      env: {
        PATH: dirname(process.execPath) + ':' + process.env.PATH, HOME: root, TMPDIR: root,
        npm_config_registry: registry, npm_config_userconfig: config,
        npm_config_globalconfig: join(root, 'global-npmrc'), npm_config_update_notifier: 'false', ...inputs,
      },
    });
    const invoke = (action: string, VERSION?: string, EXPECTED_LATEST?: string) =>
      run(process.execPath, ['release.mjs', action], { VERSION, EXPECTED_LATEST });

    await run('npm', ['pack', '--silent', '--ignore-scripts']);
    await invoke('publish');
    expect(writes).toEqual([['PUT', '/' + name, expect.objectContaining({
      'dist-tags': { latest: target },
      _attachments: { [file]: expect.objectContaining({ data: readFileSync(join(root, file), 'base64') }) },
    })]]);
    writes.length = 0;
    const verify = await invoke('verify');
    expect(delayed).toBe(true);
    expect(JSON.parse(verify.stdout)).toEqual([name + '@latest', false, target]);
    await expect(invoke('rollback', old, old)).rejects.toThrow(/latest changed/);
    await expect(invoke('rollback', '0.11.0', target)).rejects.toThrow(/unpublished/);
    await expect(invoke('rollback', target, target)).rejects.toThrow(/Already latest/);
    await expect(invoke('publish')).rejects.toThrow(/newer/);
    expect(writes).toEqual([]);

    for (const version of [old, target]) {
      const result = await invoke('rollback', version, tags.latest);
      expect(tags.latest).toBe(version);
      expect(JSON.parse(result.stdout)).toEqual([name + '@latest', true, version]);
      expect(writes.splice(0)).toEqual([['PUT', '/-/package/' + name + '/dist-tags/latest', version]]);
    }

    tags.latest = old;
    await expect(invoke('publish')).rejects.toThrow(/Already published/);
    versions.delete(target);
    versions.add('0.12.10');
    tags.latest = '0.12.10';
    await expect(invoke('publish')).rejects.toThrow(/newer/);
    expect(writes).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
