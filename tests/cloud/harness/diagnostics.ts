import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { stripVTControlCharacters } from 'util';
import { cloudFetch as fetch } from '../../../src/cloud/http';

const run = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
export const debugLogName = 'wrangler-debug.log';

export function diagnosticsDir(): string {
  return path.resolve(__dirname, '../../..', '.codex-artifacts/cloud-tests', run);
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  at: string;
}

export async function captureHealth(url: string, instanceId: string) {
  const at = new Date().toISOString();
  try {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(2000) });
    const body = await response.json().catch(() => null) as { version?: string } | null;
    return { at, status: response.status, ok: response.ok && body?.version === instanceId };
  } catch {
    return { at, ok: false };
  }
}

function sanitizeLog(text: string): string {
  let log = stripVTControlCharacters(text).replace(/Bearer\s+[^\s"']+|agora_[\w.-]+/gi, '[redacted]');
  // Also mask literal values echoed in errors, without replacing common flags like "1".
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || ['PATH', 'HOME', 'TMPDIR'].includes(key)) continue;
    if (value.length >= 4 || /token|secret|password|key|auth/i.test(key)) {
      log = log.replaceAll(value, '[redacted]');
    }
  }
  return log;
}

interface Failure {
  label: 'main' | 'fault' | 'agora';
  phase: 'migration' | 'startup' | 'unexpected-exit' | 'issue-token' | 'delete-rooms';
  exit?: ExitInfo;
  health?: Awaited<ReturnType<typeof captureHealth>>;
  logFile: string;
  dir?: string;
}

export function writeFailureDiagnostics({ label, phase, exit, health, logFile, dir = diagnosticsDir() }: Failure) {
  const recordedAt = new Date().toISOString();
  const destination = path.join(dir, label + '-' + phase + '-' + recordedAt.replace(/[:.]/g, '-'));
  try {
    mkdirSync(destination, { recursive: true });
    const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    writeFileSync(path.join(destination, 'wrangler.log'), sanitizeLog(log));
    const report = { label, phase, recordedAt, exit,
      health: health && { at: health.at, status: health.status, ok: health.ok } };
    writeFileSync(path.join(destination, 'diagnostics.json'), JSON.stringify(report, null, 2));
    const debugFile = path.join(path.dirname(logFile), debugLogName);
    if (existsSync(debugFile)) {
      const debug = sanitizeLog(readFileSync(debugFile, 'utf8'));
      writeFileSync(path.join(destination, debugLogName), debug.trimEnd().split(/\r?\n/).slice(-200).join('\n'));
    }
  } catch {
    console.error('Could not save cloud diagnostics');
  }
  return destination;
}
