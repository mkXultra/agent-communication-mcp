// User-Agent of the cloud API: `agent-communication-mcp/<package.json version>` on ordinary
// requests, attachment upload and download, the `token` command and both room WebSocket handshakes (wait and
// events), observed on a local mock server that records what it actually received. `Authorization` is unchanged.
// Nothing here contacts the production API; the events case runs the real bin in cloud mode against these mocks.

import { spawn } from 'child_process';
import { once } from 'events';
import { createInterface } from 'readline';
import { setTimeout as sleep } from 'timers/promises';
import { promises as fs, readFileSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { WebSocketServer, type WebSocket as WebSocketConnection } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTokenCommand } from '../../src/cli/token.js';
import { CloudApiClient } from '../../src/cloud/CloudApiClient.js';
import { CloudWaitService } from '../../src/cloud/CloudWaitService.js';
import { USER_AGENT } from '../../src/version.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const PACKAGE_VERSION = (JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string })
  .version;
const EXPECTED_USER_AGENT = `agent-communication-mcp/${PACKAGE_VERSION}`;
const TOKEN = `agora_${'ab'.repeat(32)}`;
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

interface ReceivedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

interface ReceivedUpgrade {
  url: string;
  headers: http.IncomingHttpHeaders;
}

let server: http.Server;
let socketServer: WebSocketServer;
let apiUrl: string;
const requests: ReceivedRequest[] = [];
const upgrades: ReceivedUpgrade[] = [];
const connections = new Set<WebSocketConnection>();

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** The room name in `/rooms/{room}/...`, percent-decoded. */
function roomOf(pathname: string): string {
  return decodeURIComponent(pathname.split('/')[2] ?? '');
}

/** Enough of agora's API for these paths; the values are never asserted, only the headers that arrive with them. */
function handleRequest(request: http.IncomingMessage, response: http.ServerResponse, body: string): void {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  if (request.method === 'GET' && pathname === '/status') return sendJson(response, 200, {});
  if (request.method === 'POST' && pathname === '/tokens') {
    return sendJson(response, 201, {
      token: TOKEN,
      tokenId: 'tk_00112233445566778899aabb',
      userId: 'u_00112233445566778899aabb',
      createdAt: '2026-09-17T05:00:00.000Z',
      expiresAt: '2026-09-24T05:00:00.000Z',
    });
  }
  if (request.method === 'POST' && /^\/rooms\/[^/]+\/attachments$/.test(pathname)) {
    return sendJson(response, 200, { attachmentId: 'att_1', seq: 1 });
  }
  if (request.method === 'GET' && /^\/rooms\/[^/]+\/attachments\/[^/]+$/.test(pathname)) {
    response.writeHead(200, {
      'content-type': 'text/plain',
      'content-length': '3',
      'content-disposition': "attachment; filename*=UTF-8''note.txt",
    });
    response.end('hi!');
    return;
  }
  if (request.method === 'POST' && /^\/rooms\/[^/]+\/join$/.test(pathname)) {
    const parsed = JSON.parse(body || '{}') as { agentName?: string };
    return sendJson(response, 200, {
      success: true,
      roomName: roomOf(pathname),
      agentName: parsed.agentName,
      epoch: 'epoch-1',
      alreadyMember: false,
      lastReadSeq: 0,
    });
  }
  sendJson(response, 404, { code: 'ROOM_NOT_FOUND', message: 'No such room' });
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
      handleRequest(request, response, body);
    });
  });
  socketServer = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    upgrades.push({ url: request.url ?? '', headers: request.headers });
    socketServer.handleUpgrade(request, socket, head, (connection) => {
      connections.add(connection);
      connection.on('close', () => connections.delete(connection));
      connection.on('message', (data) => {
        let frame: { type?: string; requestId?: string } | undefined;
        try {
          frame = JSON.parse(data.toString()) as { type?: string; requestId?: string };
        } catch {
          return;
        }
        if (frame?.type === 'wait_start' || frame?.type === 'wait_end' || frame?.type === 'read') {
          connection.send(
            JSON.stringify({ type: 'ack', ackFor: frame.type, requestId: frame.requestId, lastReadSeq: 0 }),
          );
        }
      });
      // A room with nothing in it: the handshake completes after `backlog_end` and the `waiting` frame.
      connection.send(
        JSON.stringify({
          type: 'ready',
          roomName: roomOf(new URL(request.url ?? '/', 'http://127.0.0.1').pathname),
          epoch: 'epoch-1',
          latestSeq: 0,
          lastReadSeq: 0,
        }),
      );
      connection.send(JSON.stringify({ type: 'backlog_end', upToSeq: 0 }));
      connection.send(JSON.stringify({ type: 'waiting', waitingAgents: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const connection of connections) connection.terminate();
  connections.clear();
  await new Promise<void>((resolve) => socketServer.close(() => resolve()));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function received(method: string, pathname: string): ReceivedRequest {
  const found = requests.find(
    (entry) => entry.method === method && new URL(entry.url, 'http://127.0.0.1').pathname === pathname,
  );
  expect(found, `${method} ${pathname} was not received`).toBeDefined();
  return found!;
}

describe('User-Agent on the cloud API', () => {
  it('is the package version, and Authorization is unchanged for status, attachment upload and download', async () => {
    expect(USER_AGENT).toBe(EXPECTED_USER_AGENT);
    const api = new CloudApiClient({ apiUrl, token: TOKEN });

    await api.getStatus();
    const status = received('GET', '/status');
    expect(status.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
    expect(status.headers.authorization).toBe(`Bearer ${TOKEN}`);

    await api.uploadAttachment('ua-room', 'alice', {
      name: 'note.txt',
      contentType: 'text/plain',
      size: 3,
      body: (async function* () {
        yield Buffer.from('hi!');
      })(),
    });
    const upload = received('POST', '/rooms/ua-room/attachments');
    expect(upload.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
    expect(upload.headers.authorization).toBe(`Bearer ${TOKEN}`);

    const chunks: string[] = [];
    const saved = await api.downloadAttachment('ua-room', 'att_1', async (download) => {
      expect(download.name).toBe('note.txt');
      for await (const chunk of download.body) chunks.push(Buffer.from(chunk).toString('utf8'));
      return chunks.join('');
    });
    expect(saved).toBe('hi!');
    const download = received('GET', '/rooms/ua-room/attachments/att_1');
    expect(download.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
    expect(download.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('is the package version on the token command, which sends no Authorization', async () => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runTokenCommand(
      { json: false, apiUrl },
      { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) },
      { env: {} },
    );
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout.split('\n')[0]).toBe(TOKEN);

    const issued = received('POST', '/tokens');
    expect(issued.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
    expect(issued.headers.authorization).toBeUndefined();
  });

  it('is the package version on the wait WebSocket handshake', async () => {
    const api = new CloudApiClient({ apiUrl, token: TOKEN });
    const waits = new CloudWaitService(api, { connectTimeoutMs: 5000, ackTimeoutMs: 5000, pingIntervalMs: 60000 });
    const controller = new AbortController();
    try {
      const before = upgrades.length;
      const waiting = waits.waitForMessages('alice', 'ua-wait', 10000, false, controller.signal).then(
        () => 'returned',
        () => 'cancelled',
      );
      // The handshake is the observation; the wait itself is ended at once so the test does not sit out its timeout.
      const deadline = Date.now() + 10000;
      while (upgrades.length === before) {
        if (Date.now() > deadline) throw new Error('the wait WebSocket handshake did not arrive');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      expect(['returned', 'cancelled']).toContain(await waiting);

      const handshake = upgrades[before]!;
      expect(handshake.url).toContain('/rooms/ua-wait/ws');
      expect(handshake.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
      expect(handshake.headers.authorization).toBe(`Bearer ${TOKEN}`);
    } finally {
      controller.abort();
      await waits.close();
    }
  });

  // The events extension is the SDK2 one; `src/index.ts` serves it only from Node 20 (Node 18 keeps SDK1), so the
  // real bin cannot open that socket there. Everything else in this file runs on every CI Node version.
  it.skipIf(NODE_MAJOR < 20)('is the package version on the events WebSocket handshake', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-comm-ua-events-'));
    try {
      const child = spawn(process.execPath, ['--require', 'tsx/cjs', '--import', 'tsx/esm', 'src/index.ts'], {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH, HOME: dataDir, AGENT_COMM_API_URL: apiUrl, AGENT_COMM_TOKEN: TOKEN },
      });
      const pid = child.pid;
      let closed = false;
      child.once('close', () => { closed = true; });
      child.stderr.resume();
      try {
        await once(child, 'spawn');
        const lines = createInterface({ input: child.stdout });
        const meta = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'user-agent-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } },
        };
        const send = (id: number, method: string, params: object) =>
          child.stdin.write(JSON.stringify({ id, method, jsonrpc: '2.0', params: { ...params, _meta: meta } }) + '\n');

        const entered = once(lines, 'line', { signal: AbortSignal.timeout(15000) });
        send(1, 'tools/call', {
          name: 'agent_communication_enter_room',
          arguments: { agentName: 'alice', roomName: 'ua-events' },
        });
        expect(JSON.parse((await entered)[0])).toMatchObject({ id: 1, result: expect.any(Object) });

        const upgraded = once(server, 'upgrade', { signal: AbortSignal.timeout(10000) });
        send(2, 'events/stream', { name: 'message.received', arguments: { roomName: 'ua-events' }, cursor: null });
        const [handshake] = await upgraded;
        expect(handshake.url).toContain('/rooms/ua-events/ws');
        expect(handshake.headers['user-agent']).toBe(EXPECTED_USER_AGENT);
        expect(handshake.headers.authorization).toBe(`Bearer ${TOKEN}`);
      } finally {
        child.stdin.end();
        for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
          const deadline = Date.now() + 3000;
          while (!closed && Date.now() < deadline) await sleep(20);
          if (!closed && pid) child.kill(signal);
        }
        if (!closed) await once(child, 'close', { signal: AbortSignal.timeout(3000) });
      }
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 45000);
});
