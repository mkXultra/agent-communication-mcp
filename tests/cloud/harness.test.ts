// The test harness itself: an agora instance is only used when it is the one this run started.
// Test runs in parallel (e.g. several reviewers) pick free ports independently; when another run takes the port
// before our wrangler dev binds it, our wrangler exits and the other run's agora answers on that port.

import childProcess from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, inject, it, vi } from 'vitest';
import {
  agoraHasAuthDb,
  issueToken,
  nodeVersionProblem,
  probeHealth,
  resolveAgoraDir,
  startAgora,
} from './harness/agora.js';
import { writeFailureDiagnostics } from './harness/diagnostics.js';

/** Polls `dir` until the harness has written a diagnostics.json (the log is written before it). */
async function waitForDiagnostics(dir: string, timeoutMs = 60000): Promise<{ report: any; log: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
      const reportFile = path.join(dir, entry, 'diagnostics.json');
      if (!existsSync(reportFile)) continue;
      let report: any;
      try {
        report = JSON.parse(readFileSync(reportFile, 'utf8'));
      } catch {
        continue; // Still being written.
      }
      const logFile = path.join(dir, entry, 'wrangler.log');
      return { report, log: existsSync(logFile) ? readFileSync(logFile, 'utf8') : '' };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No failure diagnostics were written under ${dir}`);
}

describe('agora test harness', () => {
  it('names the Node.js version wrangler needs instead of failing to start it', () => {
    expect(nodeVersionProblem('>=22.0.0', 'v20.20.2')).toBe(
      'Cloud mode tests run wrangler dev, which needs Node.js >=22.0.0; this is Node.js v20.20.2',
    );
    expect(nodeVersionProblem('>=22.0.0', 'v22.17.0')).toBeUndefined();
    expect(nodeVersionProblem('>=22.0.0', 'v26.7.0')).toBeUndefined();
    expect(nodeVersionProblem(undefined, 'v18.20.0')).toBeUndefined();
  });

  it('recognizes the agora it started by the instance id that /health reports', async () => {
    const url = inject('agoraUrl');
    expect(await probeHealth(url, inject('agoraInstanceId'))).toBe(true);
    expect(await probeHealth(url, `test-${randomUUID()}`)).toBe(false);
  });

  it('does not take another agora on the chosen port for its own and starts on a new port', async () => {
    // Stands in for the agora of another test run: it answers /health, with that run's instance id.
    const foreign = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, version: `test-${randomUUID()}` }));
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    const foreignPort = (foreign.address() as AddressInfo).port;

    try {
      const instance = await startAgora({ firstPort: foreignPort });
      try {
        expect(instance.port).not.toBe(foreignPort);
        expect(await probeHealth(instance.url, instance.instanceId)).toBe(true);
        expect(await probeHealth(`http://127.0.0.1:${foreignPort}`, instance.instanceId)).toBe(false);
      } finally {
        await instance.stop();
      }
      expect(await probeHealth(instance.url, instance.instanceId)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  }, 120000);

  it('skips the D1 setup on a checkout without the AUTH_DB binding', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-auth-db-'));
    try {
      writeFileSync(path.join(dir, 'wrangler.toml'), '[[d1_databases]]\nbinding = "OTHER_DB"\n');
      expect(agoraHasAuthDb(dir)).toBe(false);
      writeFileSync(
        path.join(dir, 'wrangler.toml'),
        '[[d1_databases]]\nbinding = "AUTH_DB"\nmigrations_dir = "migrations"\n',
      );
      expect(agoraHasAuthDb(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the crash and debug log path while masking credentials and environment values', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-diagnostics-'));
    const secrets = ['short7', 'plain-private-value', 'escaped"\\value\nline'];
    try {
      vi.stubEnv('API_TOKEN', secrets[0]);
      vi.stubEnv('CUSTOM_URL', secrets[1]);
      vi.stubEnv('PRIVATE_VALUE', secrets[2]);
      const logFile = path.join(dir, 'source.log');
      const crash = 'workerd: segmentation fault (Too many open files) ENOSPC';
      const lead = 'Logs were written to "/tmp/wrangler-2026-12-25.log"';
      writeFileSync(logFile, '\x1b[97mERROR\x1b[0m ' + crash + '\n' + lead +
        '\nBearer fake-auth agora_fake\n' + secrets.join('\n'));
      const health = { ok: false, at: new Date().toISOString(), body: secrets };
      const written = writeFailureDiagnostics({
        dir, label: 'main', phase: 'delete-rooms', logFile, health,
        exit: { code: 1, signal: null, at: new Date().toISOString() },
      });
      const report = JSON.parse(readFileSync(path.join(written, 'diagnostics.json'), 'utf8'));
      expect(report.exit.code).toBe(1);
      expect(report.health).toEqual({ ok: false, at: health.at });
      const log = readFileSync(path.join(written, 'wrangler.log'), 'utf8');
      expect(log).toContain('ERROR ' + crash + '\n' + lead);
      for (const value of ['\x1b', 'fake-auth', 'agora_fake', ...secrets]) expect(log).not.toContain(value);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a sanitized diagnostic when the wrangler dev it started exits', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-exit-'));
    const token = `agora_${randomUUID().replace(/-/g, '')}`;
    try {
      vi.stubEnv('AGENT_COMM_TOKEN', token);
      const instance = await startAgora({ diagnosticsDir: dir });
      const debugFile = path.join(path.dirname(instance.logFile), 'wrangler-debug.log');
      try {
        expect(instance.pid).toBeGreaterThan(0);
        expect(statSync(debugFile).size).toBeGreaterThan(0);
        appendFileSync(debugFile, '\nold entry\n' + 'line\n'.repeat(200) +
          '\x1b[97mProxyWorker stack\x1b[0m Bearer fake-auth ' + token + '\n');
        process.kill(-instance.pid, 'SIGTERM');
        const { report, log } = await waitForDiagnostics(dir);
        expect(report.label).toBe('agora');
        expect(report.phase).toBe('unexpected-exit');
        expect(report.exit.at).toEqual(expect.any(String));
        expect(report.exit.signal === 'SIGTERM' || report.exit.code !== null).toBe(true);
        expect(report.health.at).toEqual(expect.any(String));
        expect(JSON.stringify(report) + log).not.toContain(token);
      } finally {
        await instance.stop();
      }
      expect(existsSync(debugFile)).toBe(false);
      const saved = readFileSync(path.join(dir, readdirSync(dir)[0]!, 'wrangler-debug.log'), 'utf8');
      expect(saved.split('\n').length).toBeLessThanOrEqual(200);
      expect(saved).toContain('ProxyWorker stack');
      for (const value of ['old entry', '\x1b', 'fake-auth', token]) expect(saved).not.toContain(value);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);

  it('keeps data and applies the D1 migration only once across a restart', async () => {
    const spy = vi.spyOn(childProcess, 'spawnSync');
    try {
      const instance = await startAgora();
      try {
        const token = await issueToken(instance.url, `agent-communication-mcp harness ${randomUUID()}`);
        const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
        const created = await fetch(`${instance.url}/rooms`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ roomName: 'harness-restart-room' }),
        });
        expect(created.status).toBe(201);
        await created.arrayBuffer();

        await instance.restart();
        expect(await probeHealth(instance.url, instance.instanceId)).toBe(true);

        const listed = await fetch(`${instance.url}/rooms`, { headers });
        expect(listed.status).toBe(200);
        const body = (await listed.json()) as { rooms: Array<{ name: string }> };
        expect(body.rooms.map((room) => room.name)).toContain('harness-restart-room');
        const applies = spy.mock.calls.filter(([, args]) =>
          Array.isArray(args) && args.includes(instance.persistDir) && args.includes('apply'));
        expect(applies).toHaveLength(agoraHasAuthDb(resolveAgoraDir()) ? 1 : 0);
      } finally {
        await instance.stop();
      }
    } finally {
      spy.mockRestore();
    }
  }, 240000);
});
