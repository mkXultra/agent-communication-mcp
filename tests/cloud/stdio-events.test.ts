// MCP Events (SEP-3415, protocol 2026-07-28) over the real stdio MCP server in cloud mode, against the real agora.
//
// The events extension is the official TypeScript SDK2 one (io.modelcontextprotocol/events): a client lists the
// event types and explicitly opens a push `events/stream` for `message.received`. The acting identity is the name
// enter_room selected on that MCP connection; the subscription carries no agentName. Events are delivered inline
// (sender, room, seq, full untrusted text, mentions, timestamp, stable message id, attachment count only) and must
// leave the unread state, read position and wait_for_messages untouched.
//
// A dedicated agora sets ALL_WAITING_NOTICE_MS=3000 so the server notice (agentName `system`) can be produced in a
// test. The notices only fire while every online member is waiting, so they never interfere with the other tests.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { CloudApiClient } from '../../src/cloud/index.js';
import { deleteAllRooms, issueToken, startAgora, type AgoraInstance } from './harness/agora.js';
import { AgoraProxy } from './harness/proxy.js';
import { sleep, waitUntil } from './harness/mcp.js';

const REPO_ROOT = path.resolve(__dirname, '../..');
const TSX = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const NOTICE_AFTER_MS = 3000;
const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
const INVALID_PARAMS = -32602;
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const METHOD_NOT_FOUND = -32601;
const TOOL_NAMES = [
  'agent_communication_list_rooms',
  'agent_communication_create_room',
  'agent_communication_enter_room',
  'agent_communication_leave_room',
  'agent_communication_list_room_users',
  'agent_communication_send_message',
  'agent_communication_download_attachment',
  'agent_communication_delete_attachments_through_post',
  'agent_communication_get_messages',
  'agent_communication_wait_for_messages',
  'agent_communication_get_status',
  'agent_communication_clear_room_messages',
];

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'stdio-events-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } },
};

interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

/** One MCP server process on stdio, driven with JSON-RPC lines exactly like an MCP client does. */
class StdioClient {
  stderr = '';
  readonly stdoutLines: string[] = [];
  private stdout = '';
  private nextId = 1;
  private readonly meta: Record<string, unknown> | undefined;
  private readonly pending = new Map<number, (message: JsonRpcMessage) => void>();
  private readonly exited: Promise<number | null>;

  private constructor(readonly process: ChildProcess, modern: boolean) {
    this.meta = modern ? MODERN_META : undefined;
    process.stdout!.setEncoding('utf8');
    process.stdout!.on('data', (chunk: string) => {
      this.stdout += chunk;
      let newline: number;
      while ((newline = this.stdout.indexOf('\n')) >= 0) {
        const line = this.stdout.slice(0, newline).trim();
        this.stdout = this.stdout.slice(newline + 1);
        if (!line) continue;
        this.stdoutLines.push(line);
        let message: JsonRpcMessage;
        try {
          message = JSON.parse(line) as JsonRpcMessage;
        } catch {
          continue;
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

  static async start(env: Record<string, string | undefined>, modern = true): Promise<StdioClient> {
    const child = spawn(TSX, ['src/index.ts'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    const client = new StdioClient(child, modern);
    await waitUntil(
      () => client.stderr.includes('Agent Communication MCP Server started on stdio'),
      20000,
      'server start',
    );
    if (!modern) {
      const initialized = await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'stdio-events-legacy-test', version: '1.0.0' },
      });
      client.initialized = initialized;
      client.notify('notifications/initialized');
    }
    return client;
  }

  /** The result of the legacy `initialize` exchange, for the compatibility assertions. */
  initialized?: JsonRpcMessage;

  private write(message: Record<string, unknown>): void {
    this.process.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private params(params: Record<string, unknown>): Record<string, unknown> {
    return this.meta ? { ...params, _meta: this.meta } : params;
  }

  /** Sends a request and waits for its response (or its error). */
  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcMessage> {
    return this.begin(method, params).result;
  }

  /** Sends a request whose response may only arrive when it ends (a stream or a wait). */
  begin(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): { id: number; result: Promise<JsonRpcMessage> } {
    const id = this.nextId++;
    const result = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
    this.write({ jsonrpc: '2.0', id, method, params: this.params(params) });
    // A stream that is cancelled or outlives the test is never answered; do not turn its timeout into an
    // unhandled rejection after the test. Awaiting `result` still observes the rejection.
    result.catch(() => undefined);
    return { id, result };
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.write({ jsonrpc: '2.0', method, params: this.params(params) });
  }

  /** Opens a push stream and returns its JSON-RPC request id (also the subscription id in notifications). */
  stream(args: Record<string, unknown>, cursor: string | null = null): { id: number; result: Promise<JsonRpcMessage> } {
    return this.begin(
      'events/stream',
      { name: 'message.received', arguments: args, cursor },
      60000,
    );
  }

  cancel(requestId: number): void {
    this.notify('notifications/cancelled', { requestId });
  }

  notifications(kind: 'active' | 'event' | 'error' | 'terminated'): any[] {
    return this.stdoutLines
      .map((line) => {
        try {
          return JSON.parse(line) as JsonRpcMessage;
        } catch {
          return undefined;
        }
      })
      .filter((message): message is JsonRpcMessage => message?.method === `notifications/events/${kind}`)
      .map((message) => message.params);
  }

  /** The notifications of one stream: the SDK stamps every one with the stream's request id. */
  ofStream(kind: 'active' | 'event' | 'error' | 'terminated', requestId: number): any[] {
    return this.notifications(kind).filter((params) => params?._meta?.[SUBSCRIPTION_ID] === requestId);
  }

  events(requestId: number): any[] {
    return this.ofStream('event', requestId);
  }

  terminated(requestId: number): any[] {
    return this.ofStream('terminated', requestId);
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await this.request('tools/call', {
      name: `agent_communication_${name}`,
      arguments: args,
    });
    if (response.error) throw new Error(`${name}: ${response.error.message}`);
    return JSON.parse(response.result.content[0].text);
  }

  /** Closes stdin like an MCP client that goes away and resolves with the exit code. */
  async closeStdin(): Promise<number | null> {
    this.process.stdin!.end();
    return this.exited;
  }

  kill(): void {
    if (this.process.exitCode === null) this.process.kill('SIGKILL');
  }
}

describe('MCP Events over stdio in cloud mode', () => {
  let agora: AgoraInstance;
  let token: string;
  let api: CloudApiClient;
  let env: Record<string, string | undefined>;
  let scratch: string;
  const started: StdioClient[] = [];

  beforeAll(async () => {
    agora = await startAgora({ vars: { ALL_WAITING_NOTICE_MS: String(NOTICE_AFTER_MS) } });
    token = await issueToken(agora.url, 'stdio events test');
    api = new CloudApiClient({ apiUrl: agora.url, token });
    env = { AGENT_COMM_API_URL: agora.url, AGENT_COMM_TOKEN: token, AGENT_COMM_DATA_DIR: undefined };
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-comm-events-'));
  }, 120000);

  afterAll(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
    await agora?.stop();
  }, 60000);

  beforeEach(async () => {
    await deleteAllRooms(agora.url, token);
  });

  afterEach(() => {
    for (const client of started.splice(0)) client.kill();
  });

  async function start(modern = true): Promise<StdioClient> {
    const client = await StdioClient.start(env, modern);
    started.push(client);
    return client;
  }

  async function member(roomName: string, agentName: string) {
    const { members } = await api.listMembers(roomName);
    return members.find((candidate) => candidate.agentName === agentName)!;
  }

  /** A room entered by alice (the subscribing client) and bob (the sender). */
  async function joinedRoom(roomName: string): Promise<{ alice: StdioClient; bob: StdioClient }> {
    const alice = await start();
    const bob = await start();
    await alice.tool('create_room', { roomName });
    await alice.tool('enter_room', { agentName: 'alice', roomName });
    await bob.tool('enter_room', { agentName: 'bob', roomName });
    return { alice, bob };
  }

  it('lists message.received and delivers full payloads for all vs mentionsOnly, never its own messages', async () => {
    const roomName = 'events-delivery';
    const { alice, bob } = await joinedRoom(roomName);
    const readSeq = (await member(roomName, 'alice')).lastReadSeq;

    const discover = await alice.request('server/discover');
    expect(discover.result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/events']);
    const listedTools = await alice.request('tools/list');
    expect(listedTools.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    const listed = await alice.request('events/list');
    expect(listed.result.events).toMatchObject([
      {
        name: 'message.received',
        delivery: ['push'],
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['roomName'],
          properties: { roomName: { type: 'string' }, mentionsOnly: { type: 'boolean' } },
        },
      },
    ]);

    // Both filters are explicit subscriptions: one from now on for everything, one for mentions and notices.
    const all = alice.stream({ roomName });
    const mentions = alice.stream({ roomName, mentionsOnly: true });
    await waitUntil(
      () => alice.ofStream('active', all.id).length === 1 && alice.ofStream('active', mentions.id).length === 1,
      5000,
      'both streams active',
    );
    // A stream connection is not a wait and does not change the read position.
    expect(await member(roomName, 'alice')).toMatchObject({ connected: true, waiting: false, lastReadSeq: readSeq });

    const plain = await bob.tool('send_message', { roomName, message: 'for everyone', metadata: { secret: 'drop me' } });
    await waitUntil(() => alice.events(all.id).length === 1, 5000, 'all-filter plain message');
    await sleep(400);
    expect(alice.events(mentions.id)).toEqual([]);

    const mention = await bob.tool('send_message', { roomName, message: 'hello @alice', metadata: { secret: 'drop me' } });
    await waitUntil(
      () => alice.events(all.id).length === 2 && alice.events(mentions.id).length === 1,
      5000,
      'mention in both streams',
    );

    // Self exclusion: alice's own message is not an event on either stream.
    await alice.tool('send_message', { roomName, message: 'note to self @alice' });
    // A marker from bob bounds the absence check: once it is delivered, alice's self message would have been too.
    const marker = await bob.tool('send_message', { roomName, message: 'marker after self' });
    await waitUntil(() => alice.events(all.id).some((event) => event.eventId === marker.messageId), 5000, 'marker');
    expect(alice.events(all.id).some((event) => String(event.data.message).includes('note to self'))).toBe(false);
    expect(alice.events(mentions.id).some((event) => String(event.data.message).includes('note to self'))).toBe(false);

    const stored = (await api.getMessages(roomName, { since: 0, limit: 100 })).messages;
    const byId = (id: string) => stored.find((message) => message.id === id)!;

    // Required inline payload: sender, room, seq, the full untrusted text, mentions, timestamp and a stable id
    // (the message id), plus the attachment count. No metadata, attachment bytes, names or tokens.
    const plainEvent = alice.events(all.id).find((event) => event.eventId === plain.messageId)!;
    expect(plainEvent).toMatchObject({
      name: 'message.received',
      eventId: plain.messageId,
      timestamp: byId(plain.messageId).timestamp,
      data: {
        roomName,
        agentName: 'bob',
        seq: byId(plain.messageId).seq,
        message: 'for everyone',
        mentions: [],
        attachmentCount: 0,
      },
    });
    expect(Object.keys(plainEvent.data).sort()).toEqual([
      'agentName',
      'attachmentCount',
      'mentions',
      'message',
      'roomName',
      'seq',
    ]);
    expect(plainEvent.data).not.toHaveProperty('metadata');
    expect(plainEvent.data).not.toHaveProperty('attachments');

    expect(alice.events(mentions.id)).toHaveLength(1);
    expect(alice.events(mentions.id)[0]).toMatchObject({
      eventId: mention.messageId,
      data: { agentName: 'bob', roomName, message: 'hello @alice', mentions: ['alice'] },
    });

    // The event stream consumed nothing: the unread messages are still unread for wait_for_messages.
    const beforeWait = await member(roomName, 'alice');
    expect(beforeWait.lastReadSeq).toBe(readSeq);
    expect(beforeWait.waiting).toBe(false);
    const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
    expect(waited.messages.map((message: { message: string }) => message.message)).toEqual([
      'for everyone',
      'hello @alice',
      'marker after self',
    ]);
    expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([
      plain.messageId,
      mention.messageId,
      marker.messageId,
    ]);
  }, 60000);

  it('reports attachment metadata as a count only', async () => {
    const roomName = 'events-attachment';
    const { alice, bob } = await joinedRoom(roomName);
    const file = path.join(scratch, 'report.txt');
    await fs.writeFile(file, 'attachment body that must not be inlined');

    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    const sent = await bob.tool('send_message', {
      roomName,
      message: 'with a file @alice',
      attachments: [file],
      metadata: { token: 'must not leak' },
    });
    await waitUntil(() => alice.events(stream.id).length === 1, 10000, 'attachment event');

    const [event] = alice.events(stream.id);
    expect(event).toMatchObject({
      eventId: sent.messageId,
      data: { roomName, agentName: 'bob', message: 'with a file @alice', mentions: ['alice'], attachmentCount: 1 },
    });
    expect(Object.keys(event.data).sort()).toEqual([
      'agentName',
      'attachmentCount',
      'mentions',
      'message',
      'roomName',
      'seq',
    ]);
    expect(JSON.stringify(event)).not.toContain('attachment body that must not be inlined');
    expect(JSON.stringify(event)).not.toContain('must not leak');
  }, 60000);

  it('refuses delivery until enter_room and rejects an agentName override or a non-boolean mentionsOnly', async () => {
    const alice = await start();

    const unjoined = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: 'events-not-entered' },
      cursor: null,
    });
    expect(unjoined.error).toMatchObject({ code: FORBIDDEN });
    expect(unjoined.error!.message).toMatch(/enter_room/);

    const missingRoom = await alice.request('events/stream', {
      name: 'message.received',
      arguments: {},
      cursor: null,
    });
    expect(missingRoom.error).toMatchObject({ code: INVALID_PARAMS });

    for (const mentionsOnly of ['true', 'false', 1, 0, null]) {
      const rejected = await alice.request('events/stream', {
        name: 'message.received',
        arguments: { roomName: 'events-not-entered', mentionsOnly },
        cursor: null,
      });
      expect(rejected.error).toMatchObject({ code: INVALID_PARAMS });
    }

    // The subscribed identity is the one enter_room selected: an explicit agentName is not an input.
    const overridden = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: 'events-not-entered', agentName: 'bob' },
      cursor: null,
    });
    expect(overridden.error).toMatchObject({ code: INVALID_PARAMS });
    expect(overridden.error!.message).toMatch(/additional properties/);

    // A subscribed room becomes deliverable only while its enter_room binding lives; leaving ends it.
    const roomName = 'events-leave';
    await alice.tool('create_room', { roomName });
    await alice.tool('enter_room', { agentName: 'alice', roomName });
    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    await alice.tool('leave_room', { agentName: 'alice', roomName });
    await waitUntil(() => alice.terminated(stream.id).length === 1, 5000, 'stream terminated after leave');
    expect(alice.terminated(stream.id)[0].error).toMatchObject({ code: FORBIDDEN });

    const afterLeave = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName },
      cursor: null,
    });
    expect(afterLeave.error).toMatchObject({ code: FORBIDDEN });
    expect(afterLeave.error!.message).toMatch(/enter_room/);
  }, 60000);

  it('never delivers another room or a previous identity', async () => {
    const roomA = 'events-room-a';
    const roomB = 'events-room-b';
    const alice = await start();
    const bob = await start();
    await alice.tool('create_room', { roomName: roomA });
    await alice.tool('create_room', { roomName: roomB });
    await alice.tool('enter_room', { agentName: 'alice', roomName: roomA });
    await bob.tool('enter_room', { agentName: 'bob', roomName: roomA });
    await bob.tool('enter_room', { agentName: 'bob', roomName: roomB });

    const stream = alice.stream({ roomName: roomA });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'room A stream active');
    await bob.tool('send_message', { roomName: roomB, message: 'other room @alice' });
    const marker = await bob.tool('send_message', { roomName: roomA, message: 'room A marker @alice' });
    await waitUntil(
      () => alice.events(stream.id).some((event) => event.eventId === marker.messageId),
      5000,
      'room A marker',
    );
    expect(alice.events(stream.id).every((event) => event.data.roomName === roomA)).toBe(true);
    expect(alice.events(stream.id).some((event) => String(event.data.message).includes('other room'))).toBe(false);

    // Switching the name of a room ends the old subscription; the replacement identity starts from now.
    await alice.tool('enter_room', { roomName: roomA, agentName: 'carol' });
    await waitUntil(() => alice.terminated(stream.id).length === 1, 10000, 'old identity stream terminated');
    expect(alice.terminated(stream.id)[0].error).toMatchObject({ code: FORBIDDEN });

    const carol = alice.stream({ roomName: roomA, mentionsOnly: true });
    await waitUntil(() => alice.ofStream('active', carol.id).length === 1, 5000, 'carol stream active');
    await bob.tool('send_message', { roomName: roomA, message: 'old name @alice' });
    const forCarol = await bob.tool('send_message', { roomName: roomA, message: 'new name @carol' });
    await waitUntil(
      () => alice.events(carol.id).some((event) => event.eventId === forCarol.messageId),
      5000,
      'carol mention',
    );
    expect(alice.events(carol.id).map((event) => event.eventId)).toEqual([forCarol.messageId]);

    // The events of the old identity still arrive at no stream: it is not silently delivered as carol.
    expect(alice.events(stream.id).some((event) => String(event.data.message).includes('old name'))).toBe(false);
  }, 60000);

  it('delivers the all-waiting system notice to a mentionsOnly stream and leaves it to wait_for_messages', async () => {
    const roomName = 'events-notice';
    const { alice, bob } = await joinedRoom(roomName);
    const stream = alice.stream({ roomName, mentionsOnly: true });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');

    // A notice is posted when every online member waits: alice waits here as well as streaming, bob waits too.
    const aliceWait = alice.begin('tools/call', {
      name: 'agent_communication_wait_for_messages',
      arguments: { roomName, timeout: 30 },
    }, 40000);
    const bobWait = bob.begin('tools/call', {
      name: 'agent_communication_wait_for_messages',
      arguments: { roomName, timeout: 30 },
    }, 40000);
    await waitUntil(async () => (await member(roomName, 'alice')).waiting === true, 5000, 'alice waiting');
    await waitUntil(async () => (await member(roomName, 'bob')).waiting === true, 5000, 'bob waiting');

    await waitUntil(() => alice.events(stream.id).length === 1, NOTICE_AFTER_MS + 15000, 'system notice event');
    const [notice] = alice.events(stream.id);
    expect(notice).toMatchObject({
      name: 'message.received',
      eventId: expect.any(String),
      timestamp: expect.any(String),
      data: {
        roomName,
        agentName: 'system',
        seq: expect.any(Number),
        message: expect.stringMatching(/^全員が0分待機中です（alice, bob）$/),
        mentions: [],
        attachmentCount: 0,
      },
    });
    const stored = (await api.getMessages(roomName, { since: 0, limit: 100 })).messages;
    const storedNotice = stored.find((message) => message.agentName === 'system')!;
    expect(notice.eventId).toBe(storedNotice.id);
    expect(notice.data.seq).toBe(storedNotice.seq);
    expect(notice.timestamp).toBe(storedNotice.timestamp);

    // The stream did not consume the notice: both waits still return it (and it is unread until they do).
    const [aliceResult, bobResult] = await Promise.all([aliceWait.result, bobWait.result]);
    for (const response of [aliceResult, bobResult]) {
      expect(response.error).toBeUndefined();
      const waited = JSON.parse(response.result.content[0].text);
      expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([storedNotice.id]);
    }
    expect((await member(roomName, 'alice')).lastReadSeq).toBe(storedNotice.seq);
  }, 90000);

  it('pushes over the WebSocket without idle HTTP reads or wait registration', async () => {
    const roomName = 'events-push';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const proxied = { ...env, AGENT_COMM_API_URL: proxy.url };
      const alice = await StdioClient.start(proxied);
      const bob = await StdioClient.start(proxied);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');

      // Only the event socket's own connection is needed: no get_messages page and no wait_start/read frames.
      proxy.reset();
      await sleep(1500);
      expect(proxy.clientFrames).toEqual([]);
      expect(proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/messages?'))).toEqual(
        [],
      );
      expect((await member(roomName, 'alice'))).toMatchObject({ connected: true, waiting: false });

      const sent = await bob.tool('send_message', { roomName, message: 'pushed @alice' });
      await waitUntil(() => alice.events(stream.id).some((event) => event.eventId === sent.messageId), 5000, 'push');
      expect(proxy.clientFrames).toEqual([]);
      expect(proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/messages?'))).toEqual(
        [],
      );
    } finally {
      await proxy.close();
    }
  }, 60000);

  it('keeps legacy stdio clients on the unchanged tools and does not advertise Events', async () => {
    const legacy = await start(false);
    expect(legacy.initialized!.result.capabilities).not.toHaveProperty('extensions');

    const listed = await legacy.request('events/list');
    expect(listed.error).toMatchObject({ code: METHOD_NOT_FOUND });

    const tools = await legacy.request('tools/list');
    expect(tools.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());

    const roomName = 'events-legacy';
    // The legacy tools keep their error codes: a send before enter_room is still InvalidParams.
    await legacy.tool('create_room', { roomName });
    const beforeEnter = await legacy.request('tools/call', {
      name: 'agent_communication_send_message',
      arguments: { roomName, message: 'too early' },
    });
    expect(beforeEnter.error).toMatchObject({ code: INVALID_PARAMS });
    await legacy.tool('enter_room', { agentName: 'legacy', roomName });
    const sent = await legacy.tool('send_message', { roomName, message: 'still works @legacy' });
    expect(sent).toMatchObject({ success: true, roomName });
    expect((await legacy.tool('get_messages', { roomName })).messages).toMatchObject([
      { id: sent.messageId, agentName: 'legacy', message: 'still works @legacy' },
    ]);
    expect(await legacy.closeStdin()).toBe(0);
  }, 60000);

  /* ---------------------------------------------------------------------
   * Cursor scope, replay, reconnect and lifecycle
   * ------------------------------------------------------------------ */

  /** The cursor of a stream's first `active` notification (the from-now boundary, or the resume page's end). */
  function activeCursor(client: StdioClient, requestId: number): string {
    const [active] = client.ofStream('active', requestId);
    expect(typeof active?.cursor).toBe('string');
    return active.cursor as string;
  }

  function eventIds(client: StdioClient, requestId: number): string[] {
    return client.events(requestId).map((event) => event.eventId);
  }

  it('starts from now and replays a scoped cursor in order after the subscription is cancelled', async () => {
    const roomName = 'events-resume';
    const { alice, bob } = await joinedRoom(roomName);
    const readSeq = (await member(roomName, 'alice')).lastReadSeq;
    const before = await bob.tool('send_message', { roomName, message: 'before the stream @alice' });

    const first = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', first.id).length === 1, 5000, 'stream active');
    const fromNow = activeCursor(alice, first.id);
    await sleep(300);
    // A null cursor starts from now: nothing that happened before the subscription is replayed.
    expect(eventIds(alice, first.id)).toEqual([]);

    const firstMessage = await bob.tool('send_message', { roomName, message: 'first @alice' });
    await waitUntil(() => eventIds(alice, first.id).includes(firstMessage.messageId), 5000, 'first event');
    const delivered = alice.events(first.id)[0];
    expect(typeof delivered.cursor).toBe('string');
    const afterFirst = delivered.cursor as string;

    // A cancelled request gets no response (MCP), so wait for the observable release of its socket instead.
    alice.cancel(first.id);
    await waitUntil(
      async () => (await member(roomName, 'alice')).connected === false,
      5000,
      'socket closed after cancellation',
    );

    const second = await bob.tool('send_message', { roomName, message: 'while away @alice' });
    const third = await bob.tool('send_message', { roomName, message: 'still away @alice' });

    // The event cursor resumes within its scope: every message after it, in order, each once.
    const resumed = alice.stream({ roomName }, afterFirst);
    await waitUntil(() => eventIds(alice, resumed.id).length === 2, 5000, 'resumed events');
    expect(eventIds(alice, resumed.id)).toEqual([second.messageId, third.messageId]);

    // The from-now boundary is a resume point too: it replays the streamed message and the gap, never the old one.
    const fromBoundary = alice.stream({ roomName }, fromNow);
    await waitUntil(() => eventIds(alice, fromBoundary.id).length === 3, 5000, 'replayed from the boundary');
    expect(eventIds(alice, fromBoundary.id)).toEqual([firstMessage.messageId, second.messageId, third.messageId]);
    expect(eventIds(alice, fromBoundary.id)).not.toContain(before.messageId);

    // Replay consumed nothing: the read position is untouched and wait_for_messages still returns everything.
    expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
    const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
    expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([
      before.messageId,
      firstMessage.messageId,
      second.messageId,
      third.messageId,
    ]);
  }, 60000);

  it('refuses a cursor from another room, filter or identity', async () => {
    const roomA = 'events-scope-a';
    const roomB = 'events-scope-b';
    const alice = await start();
    await alice.tool('create_room', { roomName: roomA });
    await alice.tool('create_room', { roomName: roomB });
    await alice.tool('enter_room', { agentName: 'alice', roomName: roomA });
    await alice.tool('enter_room', { agentName: 'alice', roomName: roomB });

    const stream = alice.stream({ roomName: roomA, mentionsOnly: true });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'scope stream active');
    const cursor = activeCursor(alice, stream.id);

    // Another room: a cursor can never widen the subscription's room.
    const otherRoom = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: roomB, mentionsOnly: true },
      cursor,
    });
    expect(otherRoom.error).toMatchObject({ code: FORBIDDEN });
    expect(otherRoom.error!.message).toMatch(/another room/i);

    // Another filter on the same room is a different scope too.
    const otherFilter = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: roomA },
      cursor,
    });
    expect(otherFilter.error).toMatchObject({ code: FORBIDDEN });

    // Values this server never issued are refused terminally instead of retried on every check.
    for (const malformed of ['not-a-cursor', `${cursor}:extra`, 'agora-events:v1:a:b:2:epoch:1']) {
      const rejected = await alice.request('events/stream', {
        name: 'message.received',
        arguments: { roomName: roomA, mentionsOnly: true },
        cursor: malformed,
      });
      expect(rejected.error).toMatchObject({ code: NOT_FOUND });
    }

    // A well-formed position the room never reached cannot be resumed either.
    const ahead = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: roomA, mentionsOnly: true },
      cursor: cursor.replace(/:\d+$/, ':999999'),
    });
    expect(ahead.error).toMatchObject({ code: NOT_FOUND });

    // A previous identity's position cannot be resumed by the replacement identity.
    await alice.tool('enter_room', { roomName: roomA, agentName: 'carol' });
    const otherIdentity = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName: roomA, mentionsOnly: true },
      cursor,
    });
    expect(otherIdentity.error).toMatchObject({ code: FORBIDDEN });
  }, 60000);

  it('recovers the messages sent while its WebSocket was down without duplicates or a hot retry loop', async () => {
    const roomName = 'events-reconnect';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const proxied = { ...env, AGENT_COMM_API_URL: proxy.url };
      const alice = await StdioClient.start(proxied);
      const bob = await StdioClient.start(proxied);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      const before = await bob.tool('send_message', { roomName, message: 'before the stream' });
      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
      const first = await bob.tool('send_message', { roomName, message: 'before the drop @alice' });
      await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'first event');

      // The network drops every socket, and for a while refuses the reconnect. The refusals also show the backoff:
      // a check loop that retried every 500 ms would open an upgrade about four times in this window.
      proxy.reset();
      proxy.webSocketPolicy = 'reject';
      proxy.destroyWebSockets();
      const second = await bob.tool('send_message', { roomName, message: 'while down @alice' });
      const third = await bob.tool('send_message', { roomName, message: 'still down @alice' });
      await sleep(2300);
      const attempts = proxy.requests.filter((request) => request.method === 'UPGRADE').length;
      expect(attempts).toBeGreaterThan(0);
      expect(attempts).toBeLessThanOrEqual(3);

      proxy.webSocketPolicy = 'pass';
      proxy.reset();
      await waitUntil(
        () => [second.messageId, third.messageId].every((id) => eventIds(alice, stream.id).includes(id)),
        10000,
        'gap recovered',
      );
      // In order, once each, and nothing from before the subscription (no stale or duplicated delivery).
      expect(eventIds(alice, stream.id)).toEqual([first.messageId, second.messageId, third.messageId]);
      expect(eventIds(alice, stream.id)).not.toContain(before.messageId);

      // Caught up: an idle stream neither reconnects nor reads messages over HTTP, and still pushes new ones.
      proxy.reset();
      await sleep(1500);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(
        proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/messages?')),
      ).toEqual([]);
      const fourth = await bob.tool('send_message', { roomName, message: 'after recovery @alice' });
      await waitUntil(() => eventIds(alice, stream.id).includes(fourth.messageId), 5000, 'live after recovery');
    } finally {
      await proxy.close();
    }
  }, 60000);

  it('bounds reconnects when established sockets keep dropping, then recovers the gap in order', async () => {
    const roomName = 'events-reconnect-flap';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });
      const readSeq = (await member(roomName, 'alice')).lastReadSeq;

      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
      const first = await bob.tool('send_message', { roomName, message: 'before the flapping @alice' });
      await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'first event');

      // Every connection that manages to open is cut again a moment after it became ready: a flapping network where
      // the upgrade succeeds but the connection never lasts. Treating each such success as healthy would reopen the
      // stream at every 500 ms check (roughly ten attempts in this window); the 1 s -> 2 s -> 4 s backoff allows a
      // few. `cut === 1`/`4` post while the stream is down, so they are a real gap to replay afterwards.
      proxy.reset();
      const gap: string[] = [];
      const until = Date.now() + 5000;
      for (let cut = 0; Date.now() < until; cut += 1) {
        proxy.destroyWebSockets();
        if (cut === 1) {
          gap.push(
            (await bob.tool('send_message', { roomName, message: 'during the flapping @alice' })).messageId,
          );
        }
        if (cut === 4) {
          gap.push((await bob.tool('send_message', { roomName, message: 'still flapping @alice' })).messageId);
        }
        await sleep(150);
      }
      expect(gap).toHaveLength(2);
      const attempts = proxy.requests.filter((request) => request.method === 'UPGRADE').length;
      // The backoff arithmetic bounds this: a cut socket is noticed within one 500 ms check, and the retries then wait
      // 1 s, 2 s, 4 s, ... So a 5 s window allows two attempts at most. A stream that took each short-lived upgrade as
      // healthy would restart at 1 s every time and show three or four.
      expect(attempts).toBeGreaterThan(0);
      expect(attempts).toBeLessThanOrEqual(2);

      // Stable again: the next backed-off attempt connects, replays exactly the gap once each, in order.
      await waitUntil(
        () => gap.every((id) => eventIds(alice, stream.id).includes(id)),
        20000,
        'gap recovered after the flapping',
      );
      expect(eventIds(alice, stream.id)).toEqual([first.messageId, ...gap]);

      // The replay neither advanced the read position nor consumed the messages for the wait path.
      expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
      const watched = await bob.tool('send_message', { roomName, message: 'after the flapping @alice' });
      await waitUntil(() => eventIds(alice, stream.id).includes(watched.messageId), 5000, 'live after the flapping');
      expect(eventIds(alice, stream.id)).toEqual([first.messageId, ...gap, watched.messageId]);
    } finally {
      await proxy.close();
    }
  }, 90000);

  it('keeps a flapping subscription revocable during backoff without another attempt', async () => {
    const roomName = 'events-flap-revoke';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      // A connection that is upgraded and then cut enters the backoff; the first refused retry proves the 1 s delay,
      // and the 2 s delay after it is the window in which the membership is revoked.
      const leaving = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', leaving.id).length === 1, 5000, 'stream active');
      proxy.reset();
      proxy.webSocketPolicy = 'reject';
      proxy.destroyWebSockets();
      await waitUntil(
        () => proxy.requests.some((request) => request.method === 'UPGRADE'),
        5000,
        'backed-off reconnect attempt',
      );

      // This connection's own leave ends the subscription at once even mid-backoff, and it never retries again.
      await alice.tool('leave_room', { agentName: 'alice', roomName });
      await waitUntil(() => alice.terminated(leaving.id).length === 1, 5000, 'terminated during backoff');
      expect(alice.terminated(leaving.id)[0].error).toMatchObject({ code: FORBIDDEN });
      proxy.webSocketPolicy = 'pass';
      proxy.reset();
      await sleep(2500);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);

      // A leave from another connection while the socket is down: the retry is refused as a non-member and ends the
      // stream with forbidden instead of retrying and delivering for a membership the room no longer has.
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      const revoked = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', revoked.id).length === 1, 5000, 'revoked stream active');
      proxy.reset();
      proxy.destroyWebSockets();
      await api.leaveRoom(roomName, 'alice');
      await waitUntil(() => alice.terminated(revoked.id).length === 1, 10000, 'terminated after the external leave');
      expect(alice.terminated(revoked.id)[0].error).toMatchObject({ code: FORBIDDEN });
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE').length).toBeGreaterThan(0);
      const stray = await bob.tool('send_message', { roomName, message: 'after the revoked flap @alice' });
      proxy.reset();
      await sleep(2500);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(eventIds(alice, revoked.id)).not.toContain(stray.messageId);
    } finally {
      await proxy.close();
    }
  }, 90000);

  it('reports history the room no longer has as truncated when a cursor resumes past it', async () => {
    const roomName = 'events-truncated';
    const { alice, bob } = await joinedRoom(roomName);

    const first = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', first.id).length === 1, 5000, 'stream active');
    const boundary = activeCursor(alice, first.id);
    alice.cancel(first.id);
    await waitUntil(
      async () => (await member(roomName, 'alice')).connected === false,
      5000,
      'socket closed after cancellation',
    );

    const cleared = await bob.tool('send_message', { roomName, message: 'gone before a clear @alice' });
    await alice.tool('clear_room_messages', { roomName, confirm: true });
    const after = await bob.tool('send_message', { roomName, message: 'after the clear @alice' });

    // The cursor points at history the clear removed. The remaining messages are delivered in order, the lost
    // range is reported once as `truncated`, and the cursor continues at the new messages.
    const resumed = alice.stream({ roomName }, boundary);
    await waitUntil(() => eventIds(alice, resumed.id).length === 1, 5000, 'post-clear event');
    expect(eventIds(alice, resumed.id)).toEqual([after.messageId]);
    expect(eventIds(alice, resumed.id)).not.toContain(cleared.messageId);
    expect(alice.ofStream('active', resumed.id).some((active) => active.truncated === true)).toBe(true);
    const [afterEvent] = alice.events(resumed.id);
    expect(String(afterEvent.cursor).endsWith(`:${afterEvent.data.seq}`)).toBe(true);
  }, 60000);

  it('ends the stream when the room is recreated and refuses its old cursor', async () => {
    const roomName = 'events-recreated';
    const { alice, bob } = await joinedRoom(roomName);

    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    const boundary = activeCursor(alice, stream.id);
    const first = await bob.tool('send_message', { roomName, message: 'old room @alice' });
    await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'old room event');

    // Delete and recreate the room: seq restarts at 1 under a new epoch, so the old position cannot be resumed.
    await api.deleteRoom(roomName);
    await alice.tool('create_room', { roomName });
    await alice.tool('enter_room', { agentName: 'alice', roomName });
    await waitUntil(() => alice.terminated(stream.id).length === 1, 20000, 'terminated after recreation');
    const terminated = alice.terminated(stream.id)[0];
    expect([NOT_FOUND, FORBIDDEN]).toContain(terminated.error.code);
    expect(terminated.error.message).toMatch(/recreat|enter_room|no longer|not in room/i);

    const stale = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName },
      cursor: boundary,
    });
    expect(stale.error).toMatchObject({ code: NOT_FOUND });

    // A null cursor starts a subscription on the new room; the old stream never sees the new room's messages.
    const fresh = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', fresh.id).length === 1, 5000, 'fresh stream active');
    await bob.tool('enter_room', { agentName: 'bob', roomName });
    const second = await bob.tool('send_message', { roomName, message: 'new room @alice' });
    await waitUntil(() => eventIds(alice, fresh.id).includes(second.messageId), 5000, 'new room event');
    expect(eventIds(alice, stream.id)).toEqual([first.messageId]);
    const stored = (await api.getMessages(roomName, { since: 0, limit: 10 })).messages;
    expect(alice.events(fresh.id)[0].data.seq).toBe(stored.find((message) => message.id === second.messageId)!.seq);
  }, 90000);

  it('refuses a subscription for a recreated room joined only through another connection until this one re-enters', async () => {
    const roomName = 'events-recreated-stale';
    const { alice, bob } = await joinedRoom(roomName);
    const originalEpoch = (await api.listMembers(roomName)).epoch;

    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    const first = await bob.tool('send_message', { roomName, message: 'old generation @alice' });
    await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'old generation event');

    // The room is deleted and created again, and alice joins the new one from another connection only: this MCP
    // connection never entered the new generation, so its old epoch still names what it may deliver from.
    await api.deleteRoom(roomName);
    await api.createRoom(roomName);
    const staleJoin = await api.joinRoom(roomName, 'alice');
    await api.joinRoom(roomName, 'bob');
    expect(staleJoin.epoch).not.toBe(originalEpoch);

    // The open stream cannot resume across the recreation: it ends instead of delivering the new generation.
    await waitUntil(() => alice.terminated(stream.id).length === 1, 20000, 'terminated after recreation');
    expect(alice.terminated(stream.id)[0].error).toMatchObject({ code: NOT_FOUND });
    expect(alice.terminated(stream.id)[0].error.message).toMatch(/recreat/i);

    // A fresh null-cursor subscription is refused too: its socket is of a generation this connection never joined.
    const refused = await alice.request('events/stream', {
      name: 'message.received',
      arguments: { roomName },
      cursor: null,
    });
    expect(refused.error).toMatchObject({ code: NOT_FOUND });
    expect(refused.error!.message).toMatch(/recreat/i);
    const posted = await api.sendMessage(roomName, {
      agentName: 'bob',
      clientMessageId: randomUUID(),
      message: 'new generation while the subscription is refused',
    });
    await sleep(1200);
    // The refused stream never exists: no active, event or terminated notification for its id.
    expect(alice.ofStream('active', refused.id!)).toEqual([]);
    expect(alice.events(refused.id!)).toEqual([]);

    // Only an explicit local entry admits the new generation, and then a null-cursor stream delivers from now, without
    // replaying what happened while the connection was not admitted.
    await alice.tool('enter_room', { agentName: 'alice', roomName });
    const fresh = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', fresh.id).length === 1, 5000, 'fresh stream active');
    await sleep(600);
    expect(eventIds(alice, fresh.id)).toEqual([]);
    const second = await api.sendMessage(roomName, {
      agentName: 'bob',
      clientMessageId: randomUUID(),
      message: 'new generation after the local entry',
    });
    await waitUntil(() => eventIds(alice, fresh.id).includes(second.messageId), 5000, 'new generation event');
    expect(eventIds(alice, fresh.id)).not.toContain(posted.messageId);
    expect(alice.events(fresh.id)[0].data.seq).toBe(second.seq);

    // Delivery consumed nothing: a wait still returns both messages posted after the local entry, unread.
    const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
    expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([posted.messageId, second.messageId]);
  }, 90000);

  it('ends the stream when this agent leaves from another connection and drops the messages that follow', async () => {
    const roomName = 'events-external-leave';
    const { alice, bob } = await joinedRoom(roomName);
    const readSeq = (await member(roomName, 'alice')).lastReadSeq;

    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    const before = await bob.tool('send_message', { roomName, message: 'before the external leave @alice' });
    await waitUntil(() => eventIds(alice, stream.id).includes(before.messageId), 5000, 'event before the leave');

    // Another connection takes alice out of the room. The room broadcasts `left` to the remaining sockets of that
    // name, and keeps broadcasting messages too, so the stream has to stop by itself and drop what it buffered.
    await api.leaveRoom(roomName, 'alice');
    await waitUntil(() => alice.terminated(stream.id).length === 1, 20000, 'terminated after the external leave');
    expect(alice.terminated(stream.id)[0].error).toMatchObject({ code: FORBIDDEN });

    const after = await bob.tool('send_message', { roomName, message: 'after the external leave @alice' });
    await sleep(1200);
    expect(eventIds(alice, stream.id)).not.toContain(after.messageId);
    expect(alice.terminated(stream.id)).toHaveLength(1);
    // Nothing was consumed or replayed by the delivery that was dropped, and the stream did not retry its way back in.
    expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
    const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 }).catch((error: Error) => error);
    expect(waited).toBeInstanceOf(Error);
    expect(String((waited as Error).message)).toMatch(/not in room|AGENT_NOT_IN_ROOM|enter_room/i);
  }, 90000);

  it('refuses a gap page when an external leave is missed by a frozen socket', async () => {
    const roomName = 'events-gap-external-leave';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });
      const readSeq = (await member(roomName, 'alice')).lastReadSeq;

      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');

      // A real gap that has to be read over HTTP: cut the socket, post a message while it is down, and hold the
      // recovery page. The reconnected socket exists (the read only starts after it), so it can be frozen next.
      proxy.reset();
      proxy.holdRequests((request) => request.method === 'GET' && request.path.includes('/messages?'));
      proxy.destroyWebSockets();
      proxy.webSocketDelayMs = 600;
      const gap = await bob.tool('send_message', { roomName, message: 'gap before the external leave @alice' });
      await waitUntil(() => proxy.heldSocketCount() === 1, 8000, 'gap recovery read held');
      await waitUntil(() => proxy.webSocketTunnelCount() === 1, 8000, 'reconnected tunnel present');
      expect(eventIds(alice, stream.id)).not.toContain(gap.messageId);

      // Black-hole the established socket: the room's own-agent `left` presence frame can no longer arrive, while
      // the independent HTTP path still works. That is exactly the state the membership check has to cover.
      proxy.freezeWebSockets();
      await api.leaveRoom(roomName, 'alice');
      expect((await member(roomName, 'alice')).status).toBe('offline');
      expect(proxy.webSocketTunnelCount()).toBe(1);
      const afterLeave = await bob.tool('send_message', { roomName, message: 'posted after the external leave @alice' });

      // Let future requests through: the held page times out, the retried page returns both messages, and the
      // membership read must refuse it before anything is committed.
      proxy.holdRequests(undefined);
      await waitUntil(() => alice.terminated(stream.id).length === 1, 30000, 'terminated after the missed leave');
      expect(alice.terminated(stream.id)[0].error).toMatchObject({ code: FORBIDDEN });
      expect(eventIds(alice, stream.id)).not.toContain(afterLeave.messageId);
      expect(eventIds(alice, stream.id)).not.toContain(gap.messageId);
      // The membership was confirmed after the page, not inferred from the frozen socket alone.
      const memberReads = proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/members'));
      expect(memberReads.length).toBeGreaterThan(0);
      // The recovered page was dropped, not consumed: the unread state and read position are untouched.
      expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
      await sleep(1200);
      expect(eventIds(alice, stream.id)).not.toContain(afterLeave.messageId);
    } finally {
      await proxy.close();
    }
  }, 120000);

  it('stops delivery while this connection\'s own leave or switch is in flight', async () => {
    const roomName = 'events-local-suspension';
    const proxy = await AgoraProxy.start(agora.url);
    const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
    const bob = await StdioClient.start(env);
    started.push(alice, bob);
    try {
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      // The leave request never reaches agora while it is held: the server still reports alice online and keeps
      // sending her socket messages, so only the local suspension can stop delivery before the response arrives.
      const leaving = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', leaving.id).length === 1, 5000, 'leave stream active');
      proxy.holdRequests((request) => request.method === 'POST' && request.path.endsWith('/leave'));
      const leaveCall = alice.begin('tools/call', {
        name: 'agent_communication_leave_room',
        arguments: { agentName: 'alice', roomName },
      }, 20000);
      await waitUntil(
        () => proxy.requests.some((request) => request.method === 'POST' && request.path.endsWith('/leave')),
        5000,
        'held leave request',
      );
      await waitUntil(() => alice.terminated(leaving.id).length === 1, 5000, 'terminated during the held leave');
      expect(alice.terminated(leaving.id)[0].error).toMatchObject({ code: FORBIDDEN });
      const duringLeave = await bob.tool('send_message', { roomName, message: 'while the leave is in flight @alice' });
      await sleep(900);
      expect(eventIds(alice, leaving.id)).toEqual([]);
      expect((await member(roomName, 'alice')).status).toBe('online');

      // The held request is dropped: the leave failed while alice was still a member, so the binding stays admitted
      // (no stale epoch, no dead lifetime) and a new subscription delivers again.
      proxy.reset();
      const failedLeave = await leaveCall.result;
      expect(failedLeave.error).toBeDefined();
      const resumed = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', resumed.id).length === 1, 5000, 'stream after the failed leave');
      await sleep(600);
      expect(eventIds(alice, resumed.id)).not.toContain(duringLeave.messageId);
      const afterRestore = await bob.tool('send_message', { roomName, message: 'after the failed leave @alice' });
      await waitUntil(() => eventIds(alice, resumed.id).includes(afterRestore.messageId), 5000, 'event after restore');

      // The same holds for a switch: the old name's leave is held, admission is suspended at once, and the stream of
      // the old identity ends before the switch can return.
      const switching = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', switching.id).length === 1, 5000, 'switch stream active');
      proxy.holdRequests((request) => request.method === 'POST' && request.path.endsWith('/leave'));
      const enterCall = alice.begin('tools/call', {
        name: 'agent_communication_enter_room',
        arguments: { agentName: 'carol', roomName },
      }, 20000);
      await waitUntil(
        () => proxy.requests.some((request) => request.method === 'POST' && request.path.endsWith('/leave')),
        5000,
        'held switch leave request',
      );
      await waitUntil(() => alice.terminated(switching.id).length === 1, 5000, 'terminated during the held switch');
      expect(alice.terminated(switching.id)[0].error).toMatchObject({ code: FORBIDDEN });
      proxy.reset();
      const failedSwitch = await enterCall.result;
      expect(failedSwitch.error).toBeDefined();
      // The switch failed while alice was still online, so the old binding survives and can subscribe again.
      const afterSwitch = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', afterSwitch.id).length === 1, 5000, 'stream after the failed switch');
    } finally {
      await proxy.close();
    }
  }, 120000);

  it('replays a gap longer than one page without missing or duplicating events', async () => {
    const roomName = 'events-paging';
    const { alice } = await joinedRoom(roomName);
    const readSeq = (await member(roomName, 'alice')).lastReadSeq;

    const first = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', first.id).length === 1, 5000, 'stream active');
    const boundary = activeCursor(alice, first.id);
    alice.cancel(first.id);
    await waitUntil(
      async () => (await member(roomName, 'alice')).connected === false,
      5000,
      'socket closed after cancellation',
    );

    const sent = [];
    for (let i = 1; i <= 120; i++) {
      sent.push(
        await api.sendMessage(roomName, {
          agentName: 'bob',
          clientMessageId: randomUUID(),
          message: `gap ${i}`,
        }),
      );
    }

    const resumed = alice.stream({ roomName }, boundary);
    await waitUntil(() => eventIds(alice, resumed.id).length === 120, 20000, 'paged replay');
    expect(eventIds(alice, resumed.id)).toEqual(sent.map((message) => message.messageId));
    expect(new Set(eventIds(alice, resumed.id)).size).toBe(120);
    expect(alice.events(resumed.id).map((event) => event.data.seq)).toEqual(sent.map((message) => message.seq));
    // The replay page was read, not consumed.
    expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
  }, 90000);

  /* ---------------------------------------------------------------------
   * Independence from wait_for_messages, including failure/cancel paths
   * ------------------------------------------------------------------ */

  it('keeps a concurrent wait_for_messages independent of event delivery and cancellation', async () => {
    const roomName = 'events-wait-independence';
    const { alice, bob } = await joinedRoom(roomName);
    const readSeq = (await member(roomName, 'alice')).lastReadSeq;

    // An event stream on its own is not a wait and does not move the read position.
    const stream = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
    expect(await member(roomName, 'alice')).toMatchObject({ connected: true, waiting: false, lastReadSeq: readSeq });

    // A real wait runs on the wait connection while the event stream stays open on its own socket.
    const wait = alice.begin('tools/call', {
      name: 'agent_communication_wait_for_messages',
      arguments: { roomName, timeout: 30 },
    }, 40000);
    await waitUntil(async () => (await member(roomName, 'alice')).waiting === true, 5000, 'alice waiting');

    const first = await bob.tool('send_message', { roomName, message: 'to the wait and the event @alice' });
    const waited = JSON.parse((await wait.result).result.content[0].text);
    expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([first.messageId]);
    await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'event delivered alongside wait');
    const firstSeq = (await api.getMessages(roomName, { since: 0, limit: 10 })).messages.find(
      (message) => message.id === first.messageId,
    )!.seq;
    // Only the wait advances the read position; the event stream has not consumed anything.
    await waitUntil(
      async () => (await member(roomName, 'alice')).lastReadSeq === firstSeq,
      5000,
      'read position advanced by the wait',
    );

    // Cancelling the event stream while another wait is in flight must not end or disturb that wait.
    const secondWait = alice.begin('tools/call', {
      name: 'agent_communication_wait_for_messages',
      arguments: { roomName, timeout: 30 },
    }, 40000);
    await waitUntil(async () => (await member(roomName, 'alice')).waiting === true, 5000, 'second wait registered');
    alice.cancel(stream.id);
    const second = await bob.tool('send_message', { roomName, message: 'after the event cancel @alice' });
    const secondWaited = JSON.parse((await secondWait.result).result.content[0].text);
    expect(secondWaited.messages.map((message: { id: string }) => message.id)).toEqual([second.messageId]);

    // The cancelled stream sees nothing further and consumed nothing.
    await sleep(600);
    expect(eventIds(alice, stream.id)).toEqual([first.messageId]);

    // Cancelling a wait is equally isolated: it consumes nothing, a fresh stream stays open and gets the next
    // message, which then remains unread for a later wait.
    const afterCancel = alice.stream({ roomName });
    await waitUntil(() => alice.ofStream('active', afterCancel.id).length === 1, 5000, 'stream after event cancel');
    const cancelledWait = alice.begin('tools/call', {
      name: 'agent_communication_wait_for_messages',
      arguments: { roomName, timeout: 30 },
    }, 40000);
    await waitUntil(async () => (await member(roomName, 'alice')).waiting === true, 5000, 'wait registered before cancel');
    alice.cancel(cancelledWait.id);
    await waitUntil(async () => (await member(roomName, 'alice')).waiting === false, 5000, 'wait released after cancel');
    const third = await bob.tool('send_message', { roomName, message: 'still unread after the cancel' });
    await waitUntil(() => eventIds(alice, afterCancel.id).includes(third.messageId), 5000, 'event after wait cancel');
    const waitedAgain = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
    expect(waitedAgain.messages.map((message: { id: string }) => message.id)).toEqual([third.messageId]);
  }, 90000);

  it('fails a first subscription attempt without consuming or later replaying the messages it missed', async () => {
    const roomName = 'events-first-failure';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const proxied = { ...env, AGENT_COMM_API_URL: proxy.url };
      const alice = await StdioClient.start(proxied);
      const bob = await StdioClient.start(proxied);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });
      const readSeq = (await member(roomName, 'alice')).lastReadSeq;

      // No WebSocket can be established: the first check has no cursor to return, so the stream request fails.
      proxy.reset();
      proxy.webSocketPolicy = 'reject';
      const failed = await alice.request('events/stream', {
        name: 'message.received',
        arguments: { roomName },
        cursor: null,
      });
      expect(failed.error).toMatchObject({ code: RESOURCE_EXHAUSTED });
      expect(failed.error!.message).toMatch(/WebSocket is temporarily unavailable/i);

      // The failed attempt left no socket and no retry loop behind: one rejected upgrade, then nothing.
      await sleep(300);
      expect((await member(roomName, 'alice')).connected).toBe(false);
      const during = await bob.tool('send_message', { roomName, message: 'sent while subscribing was impossible' });
      await sleep(1400);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toHaveLength(1);

      // A later null-cursor subscription starts from now: it neither replays nor loses the unread message.
      proxy.webSocketPolicy = 'pass';
      proxy.reset();
      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active after failure');
      await sleep(600);
      expect(eventIds(alice, stream.id)).toEqual([]);
      expect(alice.ofStream('error', stream.id)).toEqual([]);
      expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
      const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
      expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([during.messageId]);
    } finally {
      await proxy.close();
    }
  }, 90000);

  it('stops retrying when cancelled during reconnect backoff and leaves the gap unread for wait_for_messages', async () => {
    const roomName = 'events-cancel-backoff';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const proxied = { ...env, AGENT_COMM_API_URL: proxy.url };
      const alice = await StdioClient.start(proxied);
      const bob = await StdioClient.start(proxied);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });
      const readSeq = (await member(roomName, 'alice')).lastReadSeq;

      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');
      const first = await bob.tool('send_message', { roomName, message: 'before the drop @alice' });
      await waitUntil(() => eventIds(alice, stream.id).includes(first.messageId), 5000, 'first event');

      // Drop the socket and refuse the reconnect, then cancel while the retry is in backoff.
      proxy.reset();
      proxy.webSocketPolicy = 'reject';
      proxy.destroyWebSockets();
      const gap1 = await bob.tool('send_message', { roomName, message: 'gap one @alice' });
      const gap2 = await bob.tool('send_message', { roomName, message: 'gap two @alice' });
      await waitUntil(
        () => proxy.requests.some((request) => request.method === 'UPGRADE'),
        5000,
        'reconnect attempt',
      );
      alice.cancel(stream.id);
      await sleep(300);

      // Restored network: a cancelled subscription does not try again or deliver the messages it missed.
      proxy.webSocketPolicy = 'pass';
      proxy.reset();
      await sleep(2000);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(eventIds(alice, stream.id)).toEqual([first.messageId]);

      // Nothing was consumed while the socket was down: the read position is untouched and a wait still gets all.
      expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
      const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
      expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([
        first.messageId,
        gap1.messageId,
        gap2.messageId,
      ]);
    } finally {
      await proxy.close();
    }
  }, 90000);

  it('releases the socket on cancellation, leave, switch and shutdown without stale delivery', async () => {
    const roomName = 'events-cleanup';
    const proxy = await AgoraProxy.start(agora.url);
    const proxied = { ...env, AGENT_COMM_API_URL: proxy.url };
    const alice = await StdioClient.start(proxied);
    const bob = await StdioClient.start(proxied);
    started.push(alice, bob);
    try {
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      const cancelled = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', cancelled.id).length === 1, 5000, 'cancelled stream active');
      proxy.reset();
      alice.cancel(cancelled.id);
      await waitUntil(
        async () => (await member(roomName, 'alice')).connected === false,
        5000,
        'socket closed after cancellation',
      );
      const stray = await bob.tool('send_message', { roomName, message: 'after cancel @alice' });
      await sleep(1200);
      // Nothing is delivered to the cancelled subscription, and nothing tries to reconnect it.
      expect(eventIds(alice, cancelled.id)).toEqual([]);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(
        proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/messages?')),
      ).toEqual([]);

      // Leaving terminates the subscription and does not reconnect it either.
      const left = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', left.id).length === 1, 5000, 'leave stream active');
      proxy.reset();
      await alice.tool('leave_room', { agentName: 'alice', roomName });
      await waitUntil(() => alice.terminated(left.id).length === 1, 5000, 'terminated after leave');
      expect(alice.terminated(left.id)[0].error).toMatchObject({ code: FORBIDDEN });
      await sleep(1200);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(eventIds(alice, left.id)).not.toContain(stray.messageId);

      // Switching identity ends the old name's subscription and does not reconnect it as either name.
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      const switched = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', switched.id).length === 1, 5000, 'switch stream active');
      proxy.reset();
      await alice.tool('enter_room', { roomName, agentName: 'carol' });
      await waitUntil(() => alice.terminated(switched.id).length === 1, 10000, 'terminated after switch');
      expect(alice.terminated(switched.id)[0].error).toMatchObject({ code: FORBIDDEN });
      const afterSwitch = await bob.tool('send_message', { roomName, message: 'after switch @alice' });
      await sleep(1200);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE')).toEqual([]);
      expect(eventIds(alice, switched.id)).not.toContain(afterSwitch.messageId);

      // A stream still open when the client goes away releases its socket; the process exits by itself.
      const open = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', open.id).length === 1, 5000, 'shutdown stream active');
      await expect(alice.closeStdin()).resolves.toBe(0);
    } finally {
      await proxy.close();
    }
  }, 90000);

  /* ---------------------------------------------------------------------
   * Prompt release of pending and stalled network resources
   * ------------------------------------------------------------------ */

  it('releases an upgrade that is still pending when the subscription is cancelled', async () => {
    const roomName = 'events-cancel-pending-upgrade';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      // The upgrade never gets an answer: only cancellation can release it (the connection timeout is 10 s).
      proxy.reset();
      proxy.webSocketPolicy = 'hang';
      const stream = alice.stream({ roomName });
      await waitUntil(
        () => proxy.requests.some((request) => request.method === 'UPGRADE'),
        5000,
        'upgrade request received',
      );
      expect(proxy.heldSocketCount()).toBe(1);

      alice.cancel(stream.id);
      await waitUntil(() => proxy.heldSocketCount() === 0, 3000, 'pending upgrade released');

      // Only the attempt was released: stdin is still open and the server still answers.
      const listed = await alice.request('tools/list');
      expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain(
        'agent_communication_send_message',
      );
      // The cancelled subscription never became active or delivered anything.
      expect(alice.ofStream('active', stream.id)).toEqual([]);
      expect(eventIds(alice, stream.id)).toEqual([]);

      // A later subscription still works normally.
      proxy.webSocketPolicy = 'pass';
      proxy.reset();
      const later = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', later.id).length === 1, 5000, 'stream active after cancel');
      const sent = await bob.tool('send_message', { roomName, message: 'after the pending cancel @alice' });
      await waitUntil(() => eventIds(alice, later.id).includes(sent.messageId), 5000, 'event after cancel');
    } finally {
      await proxy.close();
    }
  }, 60000);

  it('terminates a frozen established event socket on cancellation and on binding invalidation', async () => {
    const roomName = 'events-frozen-socket';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });

      // Cancellation must not wait for a close handshake a black-holed connection can never answer.
      const cancelled = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', cancelled.id).length === 1, 5000, 'stream active');
      await waitUntil(() => proxy.webSocketTunnelCount() === 1, 5000, 'event socket connected');
      proxy.freezeWebSockets();
      alice.cancel(cancelled.id);
      await waitUntil(() => proxy.webSocketTunnelCount() === 0, 3000, 'frozen socket terminated on cancel');
      const stray = await bob.tool('send_message', { roomName, message: 'after the frozen cancel @alice' });
      await sleep(800);
      expect(eventIds(alice, cancelled.id)).toEqual([]);
      expect(eventIds(alice, cancelled.id)).not.toContain(stray.messageId);

      // The room binding ending (this connection's own leave suspends it before the response) has the same effect.
      const left = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', left.id).length === 1, 5000, 'leave stream active');
      await waitUntil(() => proxy.webSocketTunnelCount() === 1, 5000, 'leave stream connected');
      proxy.freezeWebSockets();
      await alice.tool('leave_room', { agentName: 'alice', roomName });
      await waitUntil(() => proxy.webSocketTunnelCount() === 0, 3000, 'frozen socket terminated on leave');
      await waitUntil(() => alice.terminated(left.id).length === 1, 5000, 'terminated after the frozen leave');
      expect(alice.terminated(left.id)[0].error).toMatchObject({ code: FORBIDDEN });
      expect(eventIds(alice, left.id)).not.toContain(stray.messageId);
    } finally {
      await proxy.close();
    }
  }, 60000);

  it('aborts an in-flight gap recovery read when the subscription is cancelled', async () => {
    const roomName = 'events-cancel-recovery';
    const proxy = await AgoraProxy.start(agora.url);
    try {
      const alice = await StdioClient.start({ ...env, AGENT_COMM_API_URL: proxy.url });
      const bob = await StdioClient.start(env);
      started.push(alice, bob);
      await alice.tool('create_room', { roomName });
      await alice.tool('enter_room', { agentName: 'alice', roomName });
      await bob.tool('enter_room', { agentName: 'bob', roomName });
      const readSeq = (await member(roomName, 'alice')).lastReadSeq;

      const stream = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', stream.id).length === 1, 5000, 'stream active');

      // Cut the socket and delay the replacement's upstream connection, so the messages posted meanwhile are a real
      // gap that has to be read over HTTP; hold that read so it can only finish by being aborted.
      proxy.reset();
      proxy.holdRequests((request) => request.method === 'GET' && request.path.includes('/messages?'));
      proxy.destroyWebSockets();
      proxy.webSocketDelayMs = 600;
      const gap = await bob.tool('send_message', { roomName, message: 'gap while reconnecting @alice' });
      await waitUntil(() => proxy.heldSocketCount() === 1, 8000, 'gap recovery read held');
      expect(
        proxy.requests.filter((request) => request.method === 'GET' && request.path.includes('/messages?')).length,
      ).toBe(1);

      alice.cancel(stream.id);
      await waitUntil(() => proxy.heldSocketCount() === 0, 3000, 'held recovery read aborted');

      // No retry loop and no stale delivery after the cancellation.
      proxy.holdRequests(undefined);
      const upgradesAtCancel = proxy.requests.filter((request) => request.method === 'UPGRADE').length;
      await sleep(1200);
      expect(proxy.requests.filter((request) => request.method === 'UPGRADE').length).toBe(upgradesAtCancel);
      expect(eventIds(alice, stream.id)).not.toContain(gap.messageId);

      // The gap was never consumed: the unread message and the read position are untouched.
      expect((await member(roomName, 'alice')).lastReadSeq).toBe(readSeq);
      proxy.reset();
      const waited = await alice.tool('wait_for_messages', { roomName, timeout: 1 });
      expect(waited.messages.map((message: { id: string }) => message.id)).toEqual([gap.messageId]);

      // Binding invalidation aborts the same linked read: this connection's own leave ends the subscription and the
      // recovery fetch it was waiting on, without delivering the gap.
      proxy.reset();
      const leaving = alice.stream({ roomName });
      await waitUntil(() => alice.ofStream('active', leaving.id).length === 1, 5000, 'stream before leave');
      proxy.reset();
      proxy.holdRequests((request) => request.method === 'GET' && request.path.includes('/messages?'));
      proxy.destroyWebSockets();
      proxy.webSocketDelayMs = 600;
      const unreachable = await bob.tool('send_message', { roomName, message: 'gap during the leave @alice' });
      await waitUntil(() => proxy.heldSocketCount() === 1, 8000, 'recovery read held during leave');

      await alice.tool('leave_room', { agentName: 'alice', roomName });
      await waitUntil(() => proxy.heldSocketCount() === 0, 3000, 'held recovery read aborted by leave');
      await waitUntil(() => alice.terminated(leaving.id).length === 1, 5000, 'terminated after the leave');
      expect(alice.terminated(leaving.id)[0].error).toMatchObject({ code: FORBIDDEN });
      expect(eventIds(alice, leaving.id)).not.toContain(unreachable.messageId);
    } finally {
      await proxy.close();
    }
  }, 90000);
});
