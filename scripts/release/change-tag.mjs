import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const name = 'agent-communication-mcp';
const registry = process.env.npm_config_registry || 'https://registry.npmjs.org/';
if (!/^(https:\/\/registry\.npmjs\.org|http:\/\/127\.0\.0\.1:\d+)\/?$/.test(registry)) {
  throw new Error('Unexpected npm registry');
}

export function npm(args, timeout = 60_000) {
  return execFileSync('npm', [...args, '--registry', registry, '--prefer-online', '--fetch-retries=0'], {
    timeout: Math.min(timeout, 60_000),
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

export function readState(timeout) {
  const data = JSON.parse(npm(['view', name, 'dist-tags', 'versions', '--json'], timeout));
  return { tags: data['dist-tags'], versions: data.versions };
}

export function compare(version, latest) {
  const parts = (value) => {
    if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(value)) throw new Error('Expected X.Y.Z');
    return value.split('.').map(Number);
  };
  const a = parts(version);
  const b = parts(latest);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export async function confirm(matches, timeout = 300_000) {
  const deadline = performance.now() + timeout;
  let lastError;
  while (performance.now() < deadline) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    let state;
    try {
      state = readState(remaining);
    } catch (error) {
      lastError = error;
    }
    if (performance.now() >= deadline) break;
    if (state && matches(state.tags)) return;
    await sleep(Math.min(5000, deadline - performance.now()));
  }
  throw new Error('npm confirmation timed out. Check the registry as described in docs/release.md', { cause: lastError });
}

export function checkChange(action, version, expected, { tags, versions }) {
  if (tags.latest !== expected) throw new Error('latest changed');
  const order = compare(version, tags.latest);
  if (!versions.includes(version)) throw new Error('Version is unpublished');
  switch (action) {
    case 'promote':
      if (tags.next !== version) throw new Error('Version is not next');
      if (order <= 0) throw new Error('Promotion must move forward');
      break;
    case 'rollback':
      if (order >= 0) throw new Error('Rollback must move backward');
      break;
    case 'verify-permission':
      if ('ci-check' in tags) throw new Error('Remove stale ci-check before testing permission');
      break;
    default:
      throw new Error('Unknown action');
  }
}

export async function changeTag(action, version, expected) {
  checkChange(action, version, expected, readState());
  const verify = action === 'verify-permission';
  npm(['dist-tag', 'add', name + '@' + version, verify ? 'ci-check' : 'latest']);
  if (!verify) {
    await confirm(tags => tags.latest === version);
    return;
  }
  await confirm(tags => tags.latest === expected && tags['ci-check'] === version);
  npm(['dist-tag', 'rm', name, 'ci-check']);
  await confirm(tags => tags.latest === expected && !('ci-check' in tags));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { ACTION, VERSION, EXPECTED_LATEST } = process.env;
  try {
    await changeTag(ACTION, VERSION, EXPECTED_LATEST);
  } catch (error) {
    console.error('Check current npm tags before retrying. See docs/release.md');
    throw error;
  }
  if (ACTION !== 'verify-permission') {
    const { smoke } = await import('../smoke-package.mjs');
    await smoke(name + '@latest', ACTION === 'rollback', VERSION);
  }
}
