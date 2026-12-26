import { execFile } from 'child_process';
import { once } from 'events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { promisify } from 'util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { checkChange, name } from '../../scripts/release/change-tag.mjs';
import { checkPublish, checkRelease } from '../../scripts/release/publish-eligibility.mjs';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const old = '0.12.0';
const target = '0.12.1';
const state = { tags: { latest: old, next: target }, versions: ['0.11.0', old, target] };

it('checks the release identity, ancestry and current npm state before publish', () => {
  const pkg = { name, version: target };
  expect(() => checkRelease(pkg, 'v' + old, true)).toThrow(/mismatch/);
  expect(() => checkRelease(pkg, 'v' + target, false)).toThrow(/outside main/);
  checkRelease(pkg, 'v' + target, true);
  const fresh = { tags: state.tags, versions: [old] };
  checkPublish(target, fresh);
  expect(() => checkPublish(target, state)).toThrow(/published/);
  expect(() => checkPublish(target, { ...fresh, tags: { latest: '0.12.2' } })).toThrow(/newer/);
  expect(() => checkPublish(old, { ...fresh, versions: [] })).toThrow(/newer/);
});

it.each([
  ['promote', '^0.12.0', old, /X.Y.Z/],
  ['promote', 'next', old, /X.Y.Z/],
  ['promote', '0.12.2', old, /unpublished/],
  ['promote', old, old, /not next/],
  ['rollback', target, old, /backward/],
  ['rollback', old, old, /backward/],
  ['rollback', '0.10.0', old, /unpublished/],
  ['verify-permission', '0.12.2', old, /unpublished/],
  ['other', target, old, /Unknown/],
] as const)('rejects %s %s', (action, version, latest, reason) => {
  expect(() => checkChange(action, version, latest, state)).toThrow(reason);
});

it('rejects next at or below latest and supports older published rollback targets', () => {
  for (const next of [old, '0.11.0']) {
    expect(() => checkChange('promote', next, old, { ...state, tags: { latest: old, next } })).toThrow(/forward/);
  }
  checkChange('rollback', '0.11.0', target, { ...state, tags: { latest: target } });
});

it('limits OIDC to serialized writes with a pinned npm and approved latest changes', () => {
  for (const [workflow, job] of [['npm-publish-next', 'publish'], ['npm-dist-tag', 'change']]) {
    const yaml = readFileSync('.github/workflows/' + workflow + '.yml', 'utf8');
    const write = yaml.split('\n  ' + job + ':')[1];
    expect(yaml.match(/id-token: write/g)).toHaveLength(1);
    expect(write).toContain('id-token: write');
    expect(write).toContain('group: npm-release\n      queue: max');
    expect(write).toContain('npm@11.21.3');
    if (job === 'change') expect(write).toContain('environment: npm-latest');
  }
  expect(readFileSync('scripts/release/publish-eligibility.mjs', 'utf8')).toContain("'--tag', 'next'");
});

const tags: Record<string, string> = { ...state.tags };
const writes: string[] = [];
const published: unknown[] = [];
let stalled = false;
let failedFirstConfirmation = false;
const server = http.createServer(async (req, res) => {
  if (stalled) return;
  const path = req.url!;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  res.setHeader('Content-Type', 'application/json');
  if (path === '/' + name) {
    if (req.method === 'PUT') {
      published.push(body['dist-tags']);
      res.writeHead(201).end('{"ok":true}');
    } else if (!serveVersions) {
      res.writeHead(404).end('{"error":"not found"}');
    } else if (writes.length === 1 && !failedFirstConfirmation) {
      failedFirstConfirmation = true;
      res.writeHead(503).end('{"error":"temporarily unavailable"}');
    } else {
      const versions = Object.fromEntries(state.versions.map(version => [version, { name, version }]));
      res.end(JSON.stringify({ name, versions, 'dist-tags': tags }));
    }
    return;
  }
  const tag = path.split('/').at(-1)!;
  if (req.method !== 'GET') writes.push(req.method + ' ' + tag);
  if (req.method === 'PUT') tags[tag] = body;
  if (req.method === 'DELETE') delete tags[tag];
  res.end(JSON.stringify(tags));
});

let root: string;
let registry: string;
let serveVersions = false;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'release-registry-'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  registry = 'http://127.0.0.1:' + port + '/';
  const config = join(root, 'npmrc');
  writeFileSync(config, 'registry=' + registry + '\n//127.0.0.1:' + port + '/:_authToken=fake-local-only\n');
  env = {
    PATH: dirname(process.execPath) + ':' + process.env.PATH, HOME: root, TMPDIR: root,
    npm_config_registry: registry, npm_config_userconfig: config,
    npm_config_globalconfig: join(root, 'global-npmrc'), npm_config_update_notifier: 'false',
  };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) rmSync(root, { recursive: true, force: true });
});

function run(cmd: string, args: string[]) {
  return promisify(execFile)(cmd, args, { cwd: root, env, timeout: 30_000, killSignal: 'SIGKILL' });
}

it('keeps the entry points and sends next for directory and tgz publishing', async () => {
  expect(manifest).toMatchObject({
    name, main: 'dist/index.js', types: 'dist/index.d.ts', bin: { [name]: 'dist/index.js' },
    files: ['dist/**/*', 'README.md', 'README.ja.md', 'LICENSE'], engines: { node: '>=18.0.0' },
  });
  expect(manifest.publishConfig).toEqual({ tag: 'next' });
  serveVersions = false;
  const flags = ['--registry', registry, '--userconfig', env.npm_config_userconfig!, '--ignore-scripts'];
  for (const tag of ['next', 'latest']) {
    const copy = { ...manifest };
    if (tag === 'latest') delete copy.publishConfig;
    writeFileSync(join(root, 'package.json'), JSON.stringify(copy));
    await run('npm', ['publish', ...flags]);
    const pack = await run('npm', ['pack', '--silent', ...flags]);
    await run('npm', ['publish', './' + pack.stdout.trim(), ...flags]);
    expect(published.splice(0)).toEqual([{ [tag]: manifest.version }, { [tag]: manifest.version }]);
  }
}, 90_000);

const script = resolve('scripts/release/change-tag.mjs');
const invoke = (code: string) => run(process.execPath, ['--input-type=module', '-e',
  'import { changeTag, confirm } from ' + JSON.stringify(script) + ';' + code]);

it('confirms promotion after a 503, proves permission, rolls back and promotes again', async () => {
  serveVersions = true;
  for (const action of ['promote', 'rollback', 'verify-permission']) {
    await expect(invoke(`await changeTag('${action}', '${target}', '0.11.0')`)).rejects.toThrow(/latest changed/);
  }
  expect(writes).toEqual([]);
  await invoke(`await changeTag('promote', '${target}', '${old}')`);
  expect(failedFirstConfirmation).toBe(true);
  expect(writes).toEqual(['PUT latest']);
  expect(tags.latest).toBe(target);
  await invoke(`await changeTag('verify-permission', '${target}', '${target}')`);
  expect(tags).toEqual({ latest: target, next: target });
  await invoke(`await changeTag('rollback', '${old}', '${target}')`);
  expect(tags.latest).toBe(old);
  await invoke(`await changeTag('promote', '${target}', '${old}')`);
  expect(tags.latest).toBe(target);
  expect(writes).toEqual(['PUT latest', 'PUT ci-check', 'DELETE ci-check', 'PUT latest', 'PUT latest']);
}, 60_000);

it('bounds even a successful confirmation read by the remaining time', async () => {
  serveVersions = true;
  await expect(invoke('await confirm(() => true, 10)')).rejects.toThrow(/ETIMEDOUT|timed out/);
  stalled = true;
  try {
    await expect(invoke('await confirm(() => true, 1000)')).rejects.toThrow(/ETIMEDOUT|timed out/);
  } finally {
    stalled = false;
  }
});
