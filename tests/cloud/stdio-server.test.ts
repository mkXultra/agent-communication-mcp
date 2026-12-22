// The MCP server as MCP clients run it (stdio, JSON-RPC), in cloud mode against the real agora.
// Two server processes share one room: a wait in one process is released by a message sent from the other.
// Also the mode the server chooses at startup from its environment (docs/cloud-architecture.md §5.1), with what it
// writes to stderr and nothing but JSON-RPC on stdout.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { CloudApiClient, DEFAULT_API_URL } from '../../src/cloud/index.js';
import { waitUntil } from './harness/mcp.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const TSX = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const agoraUrl = process.env.AGENT_COMM_API_URL!;
const token = process.env.AGENT_COMM_TOKEN!;

class StdioServer {
  stderr = '';
  /** Every line written to stdout (the MCP channel), parsed or not. */
  readonly stdoutLines: string[] = [];
  private stdout = '';
  private nextId = 1;
  private meta?: Record<string, unknown>;
  private readonly pending = new Map<number, (message: any) => void>();
  private readonly exited: Promise<number | null>;

  constructor(readonly process: ChildProcess) {
    process.stdout!.setEncoding('utf8');
    process.stdout!.on('data', (chunk: string) => {
      this.stdout += chunk;
      let newline: number;
      while ((newline = this.stdout.indexOf('\n')) >= 0) {
        const line = this.stdout.slice(0, newline).trim();
        this.stdout = this.stdout.slice(newline + 1);
        if (!line) continue;
        this.stdoutLines.push(line);
        let message: { id?: number };
        try {
          message = JSON.parse(line);
        } catch {
          continue; // Not JSON-RPC: kept in stdoutLines for the assertions.
        }
        if (message.id === undefined) continue;
        this.pending.get(message.id)?.(message);
        this.pending.delete(message.id);
      }
    });
    process.stderr!.setEncoding('utf8');
    process.stderr!.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolve) => process.once('exit', (code) => resolve(code)));
  }

  static async start(env: Record<string, string | undefined>, modern = false): Promise<StdioServer> {
    const child = spawn(TSX, ['src/index.ts'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    const server = new StdioServer(child);
    await waitUntil(() => server.stderr.includes('Agent Communication MCP Server started on stdio'), 20000, 'server start');
    if (modern) {
      server.meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'cloud-stdio-test', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } },
      };
      return server;
    }
    await server.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'cloud-stdio-test', version: '1.0.0' },
    });
    server.notify('notifications/initialized');
    return server;
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.meta) params = { ...params, _meta: this.meta };
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.process.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  stream(args: Record<string, unknown>, cursor: string | null = null): number {
    const id = this.nextId++;
    const params = { _meta: this.meta, name: 'message.received', arguments: args, cursor };
    this.process.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'events/stream', id, params }) + '\n');
    return id;
  }

  cancel(requestId: number): void {
    const params = { requestId, _meta: this.meta };
    this.process.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params }) + '\n');
  }

  notifications(kind: string) {
    return this.stdoutLines.map(line => JSON.parse(line))
      .filter(m => m.method === 'notifications/events/' + kind).map(m => m.params);
  }

  notify(method: string): void {
    this.process.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await this.request('tools/call', { name: `agent_communication_${name}`, arguments: args });
    if (response.error) throw new Error(`${name}: ${response.error.message}`);
    return JSON.parse(response.result.content[0].text);
  }

  /** Closes stdin like an MCP client that goes away and resolves with the exit code. */
  async closeStdin(): Promise<number | null> {
    this.process.stdin!.end();
    return this.waitForExit();
  }

  waitForExit(timeoutMs = 10000): Promise<number | null> {
    return Promise.race([
      this.exited,
      new Promise<number | null>((_, reject) => setTimeout(() => reject(new Error('server did not exit')), timeoutMs)),
    ]);
  }
}

describe('stdio MCP server in cloud mode', () => {
  const started: StdioServer[] = [];
  const api = new CloudApiClient({ apiUrl: agoraUrl, token });
  const cloudEnv = { AGENT_COMM_API_URL: agoraUrl, AGENT_COMM_TOKEN: token, AGENT_COMM_DATA_DIR: undefined };

  async function start(env: Record<string, string | undefined> = cloudEnv, modern = false): Promise<StdioServer> {
    const server = await StdioServer.start(env, modern);
    started.push(server);
    return server;
  }

  afterEach(() => {
    for (const server of started.splice(0)) {
      if (server.process.exitCode === null) server.process.kill('SIGKILL');
    }
  });

  it('offers MCP Events on 2026-07-28, filters, cancels and resumes without consuming waits', async () => {
    const alice = await start(cloudEnv, true);
    const bob = await start();
    const roomName = 'stdio-events';
    const args = { roomName, mentionsOnly: true };
    const member = async () => (await api.listMembers(roomName)).members.find(m => m.agentName === 'alice')!;
    const discover = await alice.request('server/discover');
    expect(discover.result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/events']);
    expect((await alice.request('events/list')).result.events).toMatchObject([
      { name: 'message.received', delivery: ['push'], inputSchema: { required: ['roomName'] } },
    ]);
    const subscribe = (args: Record<string, unknown>) =>
      alice.request('events/stream', { name: 'message.received', arguments: args, cursor: null });
    expect((await subscribe(args)).error.message).toContain('enter_room');
    await alice.tool('create_room', { roomName });
    await alice.tool('enter_room', { agentName: 'alice', roomName });
    await bob.tool('enter_room', { agentName: 'bob', roomName });
    expect((await subscribe({ ...args, agentName: 'bob' })).error).toBeDefined();
    await bob.tool('send_message', { roomName, message: 'old @alice' });
    const stream = alice.stream(args);
    await waitUntil(() => alice.notifications('active').length === 1, 5000, 'stream active');
    expect(await member()).toMatchObject({ connected: true, waiting: false });
    await alice.tool('send_message', { roomName, message: 'self @alice' });
    const readSeq = (await member()).lastReadSeq;
    await bob.tool('send_message', { roomName, message: 'not a mention' });
    const sent = await bob.tool('send_message', { roomName, message: 'hello @alice' });
    await waitUntil(() => alice.notifications('event').length > 0, 5000, 'message event');
    expect(alice.notifications('event')).toMatchObject([{
      eventId: sent.messageId, name: 'message.received', cursor: expect.any(String),
      data: { agentName: 'bob', roomName, message: 'hello @alice', mentions: ['alice'], attachmentCount: 0 },
    }]);
    expect((await member()).lastReadSeq).toBe(readSeq);
    alice.cancel(stream);
    await waitUntil(async () => !(await member()).connected, 5000, 'event socket closed');
    const missed = await bob.tool('send_message', { roomName, message: 'resume @alice' });
    alice.stream(args, alice.notifications('event')[0].cursor);
    await waitUntil(() => alice.notifications('event').length === 2, 5000, 'replay');
    expect(alice.notifications('event')[1].eventId).toBe(missed.messageId);
    const waited = await alice.tool('wait_for_messages', { roomName, timeout: 2 });
    expect(waited.messages.map((m: { id: string }) => m.id)).toContain(sent.messageId);
    await alice.tool('enter_room', { roomName, agentName: 'carol' });
    await waitUntil(() => alice.notifications('terminated').length === 1, 5000, 'binding changed');
    expect(await alice.closeStdin()).toBe(0);
    expect(await bob.closeStdin()).toBe(0);
  }, 60000);

  it('serves all tools over JSON-RPC and releases a wait with a message sent by another process', async () => {
    const alice = await start();
    const bob = await start();
    expect(alice.stderr).toContain(`Cloud mode: ${agoraUrl}`);

    const listed = await alice.request('tools/list');
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
      [
        'agent_communication_clear_room_messages',
        'agent_communication_create_room',
        'agent_communication_delete_attachments_through_post',
        'agent_communication_download_attachment',
        'agent_communication_enter_room',
        'agent_communication_get_messages',
        'agent_communication_get_status',
        'agent_communication_leave_room',
        'agent_communication_list_room_users',
        'agent_communication_list_rooms',
        'agent_communication_send_message',
        'agent_communication_wait_for_messages',
      ].sort(),
    );

    expect(await alice.tool('create_room', { roomName: 'stdio-room', description: 'over stdio' })).toEqual({
      success: true,
      roomName: 'stdio-room',
      ephemeral: false,
    });
    expect(await alice.tool('enter_room', { agentName: 'alice', roomName: 'stdio-room' })).toEqual({ success: true });
    expect(await bob.tool('enter_room', { agentName: 'bob', roomName: 'stdio-room' })).toEqual({ success: true });

    const waiting = alice.tool('wait_for_messages', { roomName: 'stdio-room', timeout: 15 });
    await waitUntil(
      async () => (await api.listMembers('stdio-room')).members.find((m) => m.agentName === 'alice')?.waiting === true,
      10000,
      'alice waiting in the other process',
    );
    const sent = await bob.tool('send_message', { roomName: 'stdio-room', message: 'hello from another process @alice' });
    const released = await waiting;
    expect(released.hasNewMessages).toBe(true);
    expect(released.timedOut).toBe(false);
    expect(released.messages).toEqual([
      {
        id: sent.messageId,
        seq: expect.any(Number),
        agentName: 'bob',
        roomName: 'stdio-room',
        message: 'hello from another process @alice',
        timestamp: sent.timestamp,
        mentions: ['alice'],
      },
    ]);

    expect((await alice.tool('get_messages', { agentName: 'alice', roomName: 'stdio-room' })).count).toBe(1);
    expect((await bob.tool('list_rooms')).rooms.map((room: { name: string }) => room.name)).toEqual(['stdio-room']);
    expect((await alice.tool('list_room_users', { roomName: 'stdio-room' })).users.map((u: { name: string }) => u.name)).toEqual([
      'alice',
      'bob',
    ]);
    const status = await bob.tool('get_status');
    expect(status).toMatchObject({ totalRooms: 1, totalMessages: 1, totalOnlineUsers: 2 });
    expect(await bob.tool('leave_room', { agentName: 'bob', roomName: 'stdio-room' })).toEqual({ success: true });
    expect(await alice.tool('clear_room_messages', { roomName: 'stdio-room', confirm: true })).toEqual({
      success: true,
      roomName: 'stdio-room',
      clearedCount: 1,
    });

    const invalid = await alice.request('tools/call', {
      name: 'agent_communication_enter_room',
      arguments: { agentName: 'alice', roomName: 'no-such-room' },
    });
    expect(invalid.error.message).toContain("Room 'no-such-room' not found");

    // Closing stdin ends the process even though a WebSocket is held, and the connection is released.
    expect((await api.listMembers('stdio-room')).members.find((m) => m.agentName === 'alice')!.connected).toBe(true);
    expect(await alice.closeStdin()).toBe(0);
    expect(await bob.closeStdin()).toBe(0);
    await waitUntil(
      async () => (await api.listMembers('stdio-room')).members.find((m) => m.agentName === 'alice')!.connected === false,
      10000,
      'alice disconnected',
    );
  }, 90000);

  it('shuts down on SIGTERM while holding a WebSocket', async () => {
    const server = await start();
    await server.tool('create_room', { roomName: 'sigterm-room' });
    await server.tool('enter_room', { agentName: 'alice', roomName: 'sigterm-room' });
    await server.tool('wait_for_messages', { roomName: 'sigterm-room', timeout: 1 });
    expect((await api.listMembers('sigterm-room')).members[0]!.connected).toBe(true);

    server.process.kill('SIGTERM');
    expect(await server.waitForExit()).toBe(0);
    await waitUntil(async () => (await api.listMembers('sigterm-room')).members[0]!.connected === false, 10000, 'disconnected');
  }, 60000);

  it('ends waits without a time limit and exits with 0 on SIGTERM and when stdin closes', async () => {
    const bySignal = await start();
    const byStdin = await start();
    await bySignal.tool('create_room', { roomName: 'no-limit-exit' });
    await bySignal.tool('enter_room', { agentName: 'alice', roomName: 'no-limit-exit' });
    await byStdin.tool('enter_room', { agentName: 'bob', roomName: 'no-limit-exit' });
    const waitWithoutLimit = (server: StdioServer) =>
      server
        .request('tools/call', {
          name: 'agent_communication_wait_for_messages',
          arguments: { roomName: 'no-limit-exit', timeout: 0 },
        })
        .catch(() => undefined);
    void waitWithoutLimit(bySignal);
    void waitWithoutLimit(byStdin);
    const members = async () => (await api.listMembers('no-limit-exit')).members;
    await waitUntil(async () => (await members()).every((member) => member.waiting && member.connected), 10000, 'both waiting');

    let startedAt = Date.now();
    bySignal.process.kill('SIGTERM');
    expect(await bySignal.waitForExit(5000)).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3000);

    startedAt = Date.now();
    expect(await byStdin.closeStdin()).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3000);

    await waitUntil(async () => (await members()).every((member) => !member.waiting && !member.connected), 10000, 'released');
  }, 60000);

  it('refuses to start with an API URL that is not http(s)', async () => {
    const child = spawn(TSX, ['src/index.ts'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_COMM_API_URL: 'ftp://agora.example', AGENT_COMM_TOKEN: 'x' },
    });
    const server = new StdioServer(child);
    expect(await server.waitForExit(20000)).toBe(1);
    expect(server.stderr).toContain('AGENT_COMM_API_URL must use http or https');
  }, 30000);
});

describe('stdio MCP server: the mode chosen at startup', () => {
  const started: StdioServer[] = [];
  const api = new CloudApiClient({ apiUrl: agoraUrl, token });
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-comm-startup-'));
  });

  afterEach(async () => {
    for (const server of started.splice(0)) {
      if (server.process.exitCode === null) server.process.kill('SIGKILL');
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function start(env: Record<string, string | undefined>): Promise<StdioServer> {
    const server = await StdioServer.start(env);
    started.push(server);
    return server;
  }

  /** Stops a file-mode server the way an MCP client host does (it keeps running when stdin closes). */
  async function stop(server: StdioServer): Promise<void> {
    server.process.kill('SIGTERM');
    expect(await server.waitForExit()).toBe(0);
  }

  function modeLines(server: StdioServer): string[] {
    return server.stderr.split('\n').filter((line) => line.includes('ファイルモード') || line.startsWith('Cloud mode'));
  }

  function expectOnlyJsonRpcOnStdout(server: StdioServer): void {
    expect(server.stdoutLines.length).toBeGreaterThan(0);
    for (const line of server.stdoutLines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
  }

  it('starts in file mode without AGENT_COMM_TOKEN and says so in one stderr line', async () => {
    const server = await start({ AGENT_COMM_TOKEN: undefined, AGENT_COMM_API_URL: undefined, AGENT_COMM_DATA_DIR: dataDir });
    expect(await server.tool('create_room', { roomName: 'file-mode-room' })).toEqual({ success: true, roomName: 'file-mode-room' });
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(dataDir, 'rooms.json'), 'utf8')).rooms)).toEqual(['file-mode-room']);

    expect(modeLines(server)).toEqual(['AGENT_COMM_TOKEN が未設定のためファイルモードで起動']);
    expectOnlyJsonRpcOnStdout(server);
    await stop(server);
  }, 60000);

  it('ignores AGENT_COMM_API_URL without a token: file mode, and the stderr line says the URL is ignored', async () => {
    const server = await start({ AGENT_COMM_TOKEN: undefined, AGENT_COMM_API_URL: agoraUrl, AGENT_COMM_DATA_DIR: dataDir });
    await server.tool('create_room', { roomName: 'url-only-room' });
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(dataDir, 'rooms.json'), 'utf8')).rooms)).toEqual(['url-only-room']);
    expect((await api.listRooms()).map((room) => room.name)).not.toContain('url-only-room');

    expect(modeLines(server)).toEqual(['AGENT_COMM_TOKEN が未設定のためファイルモードで起動（AGENT_COMM_API_URL は無視）']);
    expectOnlyJsonRpcOnStdout(server);
    await stop(server);
  }, 60000);

  it('ends a wait without a time limit in file mode and exits with 0 on SIGTERM and when stdin closes', async () => {
    for (const stopBy of ['SIGTERM', 'stdin'] as const) {
      const server = await start({ AGENT_COMM_TOKEN: undefined, AGENT_COMM_API_URL: undefined, AGENT_COMM_DATA_DIR: dataDir });
      const roomName = `file-no-limit-${stopBy.toLowerCase()}`;
      await server.tool('create_room', { roomName });
      await server.tool('enter_room', { agentName: 'alice', roomName });
      void server
        .request('tools/call', { name: 'agent_communication_wait_for_messages', arguments: { roomName, timeout: 0 } })
        .catch(() => undefined);
      const waitingFile = path.join(dataDir, 'rooms', roomName, 'waiting_agents.json');
      const waitingAgents = async () => JSON.parse(await fs.readFile(waitingFile, 'utf8').catch(() => '[]')) as Array<{ agentName: string; timeout: number }>;
      await waitUntil(async () => (await waitingAgents()).length === 1, 10000, `alice waiting (${stopBy})`);
      expect(await waitingAgents()).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 0 })]);

      const startedAt = Date.now();
      if (stopBy === 'SIGTERM') server.process.kill('SIGTERM');
      else server.process.stdin!.end();
      expect(await server.waitForExit(5000)).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3000);
      // The wait took alice off the waiting list on the way out.
      expect(await waitingAgents()).toEqual([]);
    }
  }, 90000);

  it('starts in cloud mode at the default API URL with only AGENT_COMM_TOKEN', async () => {
    // Only startup and tools/list: no tool call, so nothing is sent to the production API.
    const server = await start({ AGENT_COMM_TOKEN: 'agora_startup_test_token', AGENT_COMM_API_URL: undefined, AGENT_COMM_DATA_DIR: dataDir });
    const listed = await server.request('tools/list');
    // The ten tools, download_attachment and delete_attachments_through_post (cloud mode only).
    expect(listed.result.tools).toHaveLength(12);

    expect(modeLines(server)).toEqual([`Cloud mode: ${DEFAULT_API_URL}`]);
    expectOnlyJsonRpcOnStdout(server);
    expect(await server.closeStdin()).toBe(0);
    expect(await fs.readdir(dataDir)).toEqual([]);
  }, 60000);

  it('starts in cloud mode at AGENT_COMM_API_URL when it is set together with the token', async () => {
    const server = await start({ AGENT_COMM_TOKEN: token, AGENT_COMM_API_URL: agoraUrl, AGENT_COMM_DATA_DIR: dataDir });
    expect(await server.tool('create_room', { roomName: 'url-and-token-room' })).toEqual({ success: true, roomName: 'url-and-token-room', ephemeral: false });
    expect((await api.listRooms()).map((room) => room.name)).toContain('url-and-token-room');

    expect(modeLines(server)).toEqual([`Cloud mode: ${agoraUrl}`]);
    expectOnlyJsonRpcOnStdout(server);
    expect(await server.closeStdin()).toBe(0);
    expect(await fs.readdir(dataDir)).toEqual([]);
  }, 60000);
});
