import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compare, confirm, name, npm, readState } from './change-tag.mjs';

export function checkRelease(manifest, tag, onMain) {
  if (manifest.name !== name || tag !== 'v' + manifest.version) throw new Error('Release tag or package mismatch');
  if (!onMain) throw new Error('Release commit is outside main');
}

export function checkPublish(version, { tags, versions }) {
  if (versions.includes(version)) throw new Error('Already published');
  if (compare(version, tags.latest) <= 0) throw new Error('Version must be newer than latest');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const { RELEASE_TAG, GITHUB_SHA } = process.env;
  const sha = execFileSync('git', ['rev-parse', 'refs/tags/' + RELEASE_TAG + '^{commit}'], {
    encoding: 'utf8', timeout: 10_000,
  }).trim();
  if (sha !== GITHUB_SHA) throw new Error('Release tag moved');
  const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'], { timeout: 10_000 });
  checkRelease(manifest, RELEASE_TAG, ancestry.status === 0);

  const state = readState();
  checkPublish(manifest.version, state);
  console.log('If publication or confirmation fails, check docs/release.md before retrying.');
  npm(['publish', './' + name + '-' + manifest.version + '.tgz', '--tag', 'next', '--ignore-scripts']);
  await confirm(tags => tags.next === manifest.version && tags.latest === state.tags.latest);
}
