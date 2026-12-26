import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { smoke } from './smoke-package.mjs';

const name = 'agent-communication-mcp';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
if (manifest.name !== name) throw new Error('Unexpected package');
const registry = process.env.npm_config_registry || 'https://registry.npmjs.org/';
if (!/^(https:\/\/registry\.npmjs\.org|http:\/\/127\.0\.0\.1:\d+)\/?$/.test(registry)) {
  throw new Error('Unexpected npm registry');
}

function npm(args, timeout = 60_000) {
  return execFileSync('npm', [...args, '--registry', registry, '--prefer-online', '--fetch-retries=0'], {
    timeout: Math.min(timeout, 60_000),
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

function readState(timeout) {
  const data = JSON.parse(npm(['view', name, 'dist-tags', 'versions', '--json'], timeout));
  if (!data['dist-tags']?.latest || !Array.isArray(data.versions)) throw new Error('Incomplete npm state');
  return { latest: data['dist-tags'].latest, versions: data.versions };
}

function parts(value) {
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(value)) throw new Error('Expected X.Y.Z');
  return value.split('.').map(Number);
}

async function waitForLatest(version) {
  const end = performance.now() + 300_000;
  let lastError;
  while (true) {
    const remaining = Math.floor(end - performance.now());
    if (remaining < 1) throw new Error('Timed out waiting for latest ' + version, { cause: lastError });
    try {
      if (readState(remaining).latest === version && performance.now() < end) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(Math.min(5000, end - performance.now()));
  }
}

const action = process.argv[2];
const rollback = action === 'rollback';
const version = rollback ? process.env.VERSION : manifest.version;
const target = parts(version);

if (action === 'publish') {
  const { latest, versions } = readState();
  const current = parts(latest);
  const order = target[0] - current[0] || target[1] - current[1] || target[2] - current[2];
  if (order <= 0) throw new Error('Version must be newer than latest');
  if (versions.includes(version)) throw new Error('Already published');
  npm(['publish', './' + name + '-' + version + '.tgz', '--tag', 'latest', '--ignore-scripts']);
} else {
  if (rollback) {
    const { latest, versions } = readState();
    if (latest !== process.env.EXPECTED_LATEST) throw new Error('latest changed');
    if (version === latest) throw new Error('Already latest');
    if (!versions.includes(version)) throw new Error('Version is unpublished');
    npm(['dist-tag', 'add', name + '@' + version, 'latest']);
  } else if (action !== 'verify') {
    throw new Error('Unknown action');
  }
  await waitForLatest(version);
  await smoke(name + '@latest', rollback, version);
}
