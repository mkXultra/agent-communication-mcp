// The existing tool outputs rebuilt from the cloud API (docs/cloud-architecture.md §5.2 / §5.3), checked
// against the real agora: get_messages paging, resend-safe send_message, list_rooms, list_room_users,
// get_status and the file-mode behaviours the API does not have on its own.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CloudApiClient } from '../../src/cloud/index.js';
import type { ApiMessage } from '../../src/cloud/types.js';
import { ToolRegistry } from '../../src/server/ToolRegistry.js';
import { MemoryTransport } from '../helpers/MemoryTransport.js';
import { createMcpClient, withEnv, type McpTestClient } from './harness/mcp.js';
import { AgoraProxy } from './harness/proxy.js';

const agoraUrl = process.env.AGENT_COMM_API_URL!;
const token = process.env.AGENT_COMM_TOKEN!;

interface ToolMessage {
  id: string;
  agentName: string;
  roomName: string;
  message: string;
  timestamp: string;
  mentions: string[];
  metadata?: Record<string, unknown>;
}

/** tools/list of a server built the way src/index.ts builds it, in cloud mode (AGENT_COMM_TOKEN is set). */
async function listedTools(): Promise<Array<{ name: string; description: string; inputSchema: any }>> {
  const server = new Server({ name: 'agent-communication', version: '1.0.0' }, { capabilities: { tools: {} } });
  const transport = new MemoryTransport();
  const registry = new ToolRegistry();
  await server.connect(transport);
  await registry.registerAll(server);
  try {
    expect(registry.mode).toBe('cloud');
    const response = await transport.simulateRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    return (response.result as { tools: Array<{ name: string; description: string; inputSchema: any }> }).tools;
  } finally {
    await transport.close();
    await registry.shutdown();
  }
}

describe('tool outputs in cloud mode', () => {
  let client: McpTestClient;
  const api = new CloudApiClient({ apiUrl: agoraUrl, token });

  beforeEach(async () => {
    client = await createMcpClient();
  });

  afterEach(async () => {
    await client.close();
  });

  /** Every message of the room, newest first, straight from the API (the order get_messages must reproduce). */
  async function allNewestFirst(roomName: string): Promise<ApiMessage[]> {
    const ascending: ApiMessage[] = [];
    let since = 0;
    for (;;) {
      const page = await api.getMessages(roomName, { since, limit: 1000 });
      ascending.push(...page.messages);
      if (!page.hasMore || page.messages.length === 0) break;
      since = page.nextCursor;
    }
    return ascending.reverse();
  }

  it('get_messages reproduces offset / limit (newest first) across more than one API page', async () => {
    await client.call('create_room', { roomName: 'paging' });
    // Members only: the sends below are direct API calls (independent MCP connections would also do).
    await api.joinRoom('paging', 'alice');
    await api.joinRoom('paging', 'bob');
    const total = 1210;
    for (let i = 0; i < total; i += 55) {
      await Promise.all(
        Array.from({ length: Math.min(55, total - i) }, (_, j) => {
          const n = i + j;
          const agentName = n % 2 === 0 ? 'alice' : 'bob';
          return api.sendMessage('paging', {
            agentName,
            message: n % 7 === 0 ? `message ${n} for @bob` : `message ${n}`,
            clientMessageId: `paging-${n}`,
          });
        }),
      );
    }
    const expected = await allNewestFirst('paging');
    expect(expected).toHaveLength(total);

    const cases = [
      { limit: 50, offset: 0 },
      { limit: 5, offset: 5 },
      { limit: 1000, offset: 0 },
      { limit: 300, offset: 950 },
      { limit: 100, offset: 1150 },
      { limit: 20, offset: 1205 },
      { limit: 10, offset: 1300 },
    ];
    for (const { limit, offset } of cases) {
      const result = await client.call('get_messages', { agentName: 'alice', roomName: 'paging', limit, offset });
      const slice = expected.slice(offset, offset + limit);
      expect(result.roomName).toBe('paging');
      expect(result.messages.map((m: ToolMessage) => m.id)).toEqual(slice.map((m) => m.id));
      expect(result.count).toBe(slice.length);
      expect(result.hasMore).toBe(offset + limit < total);
    }

    // Default limit (20), no agent.
    const defaults = await client.call('get_messages', { roomName: 'paging' });
    expect(defaults.messages.map((m: ToolMessage) => m.id)).toEqual(expected.slice(0, 20).map((m) => m.id));
    expect(defaults.hasMore).toBe(true);

    // mentionsOnly filters by the requesting agent before paging.
    const mentioned = expected.filter((m) => m.mentions.includes('bob'));
    const page = await client.call('get_messages', { agentName: 'bob', roomName: 'paging', mentionsOnly: true, limit: 40, offset: 150 });
    expect(page.messages.map((m: ToolMessage) => m.id)).toEqual(mentioned.slice(150, 190).map((m) => m.id));
    expect(page.hasMore).toBe(190 < mentioned.length);
    expect(page.messages.every((m: ToolMessage) => m.mentions.includes('bob'))).toBe(true);
  }, 120000);

  it('wait_for_messages lists mentionsOnly (a boolean, false by default) and returns only the messages that mention the acting name', async () => {
    const wait = (await listedTools()).find((tool) => tool.name === 'agent_communication_wait_for_messages')!;
    expect(Object.keys(wait.inputSchema.properties)).toEqual(['roomName', 'timeout', 'mentionsOnly']);
    expect(wait.inputSchema.properties.mentionsOnly).toEqual({
      type: 'boolean',
      description: 'Only return messages that mention the acting agent name; other new messages are marked read without being returned',
      default: false,
    });
    expect(wait.inputSchema.required).toEqual(['roomName']);

    await client.call('create_room', { roomName: 'mentions-contract' });
    // alice enters on her own connection (the acting name is per connection and room), bob on the test's client.
    const alice = await client.spawn();
    await alice.call('enter_room', { agentName: 'alice', roomName: 'mentions-contract' });
    await client.call('enter_room', { agentName: 'bob', roomName: 'mentions-contract' });
    await client.call('send_message', { roomName: 'mentions-contract', message: 'for anyone' });
    const sent = await client.call('send_message', { roomName: 'mentions-contract', message: 'hi @alice and @carol' });
    const result = await alice.call('wait_for_messages', { roomName: 'mentions-contract', timeout: 3, mentionsOnly: true });
    // The file-mode output shape plus the additive cloud `seq`: the messages whose `mentions` name the agent,
    // without clientMessageId.
    expect(result).toEqual({
      messages: [
        {
          id: sent.messageId,
          seq: expect.any(Number),
          agentName: 'bob',
          roomName: 'mentions-contract',
          message: 'hi @alice and @carol',
          timestamp: sent.timestamp,
          mentions: ['alice', 'carol'],
        },
      ],
      hasNewMessages: true,
      timedOut: false,
    });
  });

  it('advertises ephemeral on create_room in cloud mode (D22), with the original inputs unchanged', async () => {
    const create = (await listedTools()).find((tool) => tool.name === 'agent_communication_create_room')!;
    expect(create.description).toBe(
      'Create a new room. With ephemeral: true (cloud mode only) the server deletes the room automatically once every ' +
        'member has been offline for its grace period (30 minutes by default); the flag cannot be changed later.',
    );
    expect(Object.keys(create.inputSchema.properties)).toEqual(['roomName', 'description', 'ephemeral']);
    expect(create.inputSchema.required).toEqual(['roomName']);
    expect(create.inputSchema.additionalProperties).toBe(false);
    expect(create.inputSchema.properties.ephemeral).toEqual({
      type: 'boolean',
      description:
        'Create an ephemeral room (cloud mode only): the server deletes it automatically once every member has ' +
        'been offline for its grace period (30 minutes by default). The flag cannot be changed later',
      default: false,
    });
  });

  it('create_room forwards ephemeral: true to the real agora and maps the D22 flag back', async () => {
    const ephemeral = await client.call('create_room', { roomName: 'ephemeral-live', ephemeral: true });
    const explicitFalse = await client.call('create_room', { roomName: 'plain-live', ephemeral: false });
    const omitted = await client.call('create_room', { roomName: 'omitted-live' });

    expect(ephemeral).toEqual({ success: true, roomName: 'ephemeral-live', ephemeral: true });
    expect(explicitFalse).toEqual({ success: true, roomName: 'plain-live', ephemeral: false });
    expect(omitted).toEqual({ success: true, roomName: 'omitted-live', ephemeral: false });

    // The real server (agora 0.11.0, D22) echoes the flag in GET /rooms; a room created without it is not ephemeral.
    const rawFlags = Object.fromEntries((await api.listRooms()).map((room) => [room.name, room.ephemeral]));
    expect(rawFlags).toEqual({ 'ephemeral-live': true, 'plain-live': false, 'omitted-live': false });

    const list = await client.call('list_rooms');
    expect(list.rooms.map((room: { name: string; ephemeral: boolean }) => [room.name, room.ephemeral])).toEqual([
      ['ephemeral-live', true],
      ['omitted-live', false],
      ['plain-live', false],
    ]);

    // No field elsewhere (owner decision 2): the room status entries carry no ephemeral.
    const status = await client.call('get_status');
    for (const room of status.rooms) expect(room).not.toHaveProperty('ephemeral');
  });

  it('get_messages and wait_for_messages say that server notices from agent system are always returned', async () => {
    // The server notices of agora 0.8.0 (D18): tests/cloud/server-notices.test.ts.
    const notices =
      'Server notices from agentName "system" (e.g. every online member has been waiting for 30+ minutes) are always returned, also with mentionsOnly.';
    const descriptions = Object.fromEntries((await listedTools()).map((tool) => [tool.name, tool.description]));
    expect(descriptions.agent_communication_get_messages).toBe(`Get messages from a room. ${notices}`);
    expect(descriptions.agent_communication_wait_for_messages).toBe(
      'Wait for new messages in a room as the agent that entered it on this MCP connection (agent_communication_enter_room). ' +
        'This tool will block until new messages are available or the timeout is reached. Returns immediately if new messages are already available since the last check. ' +
        notices,
    );
  });

  it('send_message takes a message of up to 10000 code points, like agora', async () => {
    await client.call('create_room', { roomName: 'long-message' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'long-message' });
    const emoji = String.fromCodePoint(0x1f600);
    // 10000 code points are 20000 UTF-16 code units
    const longest = emoji.repeat(10000);
    expect(await client.call('send_message', { roomName: 'long-message', message: longest })).toMatchObject({ success: true });
    const result = await client.call('get_messages', { agentName: 'alice', roomName: 'long-message' });
    expect(result.messages.map((m: ToolMessage) => m.message)).toEqual([longest]);

    await expect(
      client.call('send_message', { roomName: 'long-message', message: emoji.repeat(10001) }),
    ).rejects.toThrow('Message cannot exceed 10000 characters');
    expect((await api.getMessages('long-message', {})).messages).toHaveLength(1);
  });

  it('get_messages returns the file-mode message shape', async () => {
    await client.call('create_room', { roomName: 'shape' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'shape' });
    const sent = await client.call('send_message', { roomName: 'shape', message: 'hi @bob and @carol' });
    expect(Object.keys(sent)).toEqual(['success', 'messageId', 'timestamp', 'roomName', 'mentions']);
    expect(sent).toMatchObject({ success: true, roomName: 'shape', mentions: ['bob', 'carol'] });

    const result = await client.call('get_messages', { agentName: 'alice', roomName: 'shape' });
    expect(Object.keys(result)).toEqual(['roomName', 'messages', 'count', 'hasMore']);
    expect(result.messages).toEqual([
      {
        id: sent.messageId,
        seq: expect.any(Number),
        agentName: 'alice',
        roomName: 'shape',
        message: 'hi @bob and @carol',
        timestamp: sent.timestamp,
        mentions: ['bob', 'carol'],
      },
    ]);
  });

  it('list_rooms returns the file-mode items with zero counts, sorted by name, plus total and lastMessageAt', async () => {
    await client.call('create_room', { roomName: 'zeta', description: 'last' });
    await client.call('create_room', { roomName: 'alpha' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'zeta' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'alpha' });
    const sent = await api.sendMessage('zeta', { agentName: 'alice', message: 'x', clientMessageId: 'zeta-1' });

    // agora writes the last post time back to the room list after the send (api 0.6.4, D16): the first message of a
    // room is copied right away, but not within the send request.
    let result = await client.call('list_rooms');
    for (let i = 0; i < 100 && result.rooms[1]?.lastMessageAt === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await client.call('list_rooms');
    }
    expect(result.total).toBe(2);
    expect(result.rooms.map((room: { name: string }) => room.name)).toEqual(['alpha', 'zeta']);
    // A room without messages leaves lastMessageAt out (the API returns null).
    expect(result.rooms[0]).toEqual({ name: 'alpha', createdAt: expect.any(String), messageCount: 0, userCount: 0, ephemeral: false });
    expect(result.rooms[1]).toEqual({
      name: 'zeta',
      description: 'last',
      createdAt: expect.any(String),
      messageCount: 0,
      userCount: 0,
      lastMessageAt: sent.timestamp,
      ephemeral: false,
    });
    expect(Number.isNaN(Date.parse(result.rooms[1].createdAt))).toBe(false);
  });

  it('list_room_users maps members to name / status / messageCount / profile, offline members included', async () => {
    await client.call('create_room', { roomName: 'people' });
    await client.call('enter_room', { agentName: 'zoe', roomName: 'people' });
    await api.joinRoom('people', 'adam', { role: 'reviewer', capabilities: ['review'] });
    await client.call('leave_room', { agentName: 'zoe', roomName: 'people' });

    const result = await client.call('list_room_users', { roomName: 'people' });
    expect(result).toEqual({
      roomName: 'people',
      users: [
        { name: 'adam', status: 'online', messageCount: 0, profile: { role: 'reviewer', capabilities: ['review'] } },
        { name: 'zoe', status: 'offline', messageCount: 0 },
      ],
      onlineCount: 1,
    });
  });

  it('get_status counts unique online agents across rooms and ignores roomName like the file mode', async () => {
    await client.call('create_room', { roomName: 'status-a' });
    await client.call('create_room', { roomName: 'status-b' });
    await client.call('create_room', { roomName: 'status-empty' });
    // One MCP connection acts as one name per room (alice here in status-a); the other members/sends are direct.
    await client.call('enter_room', { agentName: 'alice', roomName: 'status-a' });
    await api.joinRoom('status-a', 'bob');
    await api.joinRoom('status-b', 'alice');
    await api.joinRoom('status-b', 'carol');
    await client.call('send_message', { roomName: 'status-a', message: 'one' });
    await api.sendMessage('status-b', { agentName: 'carol', message: 'two' });
    await api.sendMessage('status-b', { agentName: 'carol', message: 'three' });

    const status = await client.call('get_status', { roomName: 'status-a' });
    expect(Object.keys(status)).toEqual(['rooms', 'totalRooms', 'totalOnlineUsers', 'totalMessages']);
    expect(status.totalRooms).toBe(3);
    expect(status.totalMessages).toBe(3);
    expect(status.totalOnlineUsers).toBe(3); // alice, bob, carol (alice is in two rooms)
    const byName = Object.fromEntries(status.rooms.map((room: { name: string }) => [room.name, room]));
    expect(byName['status-a']).toEqual({ name: 'status-a', onlineUsers: 2, totalMessages: 1, storageSize: expect.any(Number) });
    expect(byName['status-b']).toMatchObject({ onlineUsers: 2, totalMessages: 2 });
    expect(byName['status-empty']).toMatchObject({ onlineUsers: 0, totalMessages: 0 });
  });

  it('keeps the file-mode leave / read behaviour for members that already left', async () => {
    await client.call('create_room', { roomName: 'left' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'left' });
    await client.call('send_message', { roomName: 'left', message: 'before leaving' });
    expect(await client.call('leave_room', { agentName: 'alice', roomName: 'left' })).toEqual({ success: true });
    // PresenceService.leaveRoom only needs the member row, so leaving again succeeds.
    expect(await client.call('leave_room', { agentName: 'alice', roomName: 'left' })).toEqual({ success: true });
    // MessagingAdapter.getMessages checks the member row, not the online status.
    const messages = await client.call('get_messages', { agentName: 'alice', roomName: 'left' });
    expect(messages.messages.map((m: ToolMessage) => m.message)).toEqual(['before leaving']);
    // Re-entering is idempotent.
    expect(await client.call('enter_room', { agentName: 'alice', roomName: 'left' })).toEqual({ success: true });
    expect(await client.call('enter_room', { agentName: 'alice', roomName: 'left' })).toEqual({ success: true });
  });

  it('validates inputs the tool schemas let through with the file-mode messages, after the room check', async () => {
    await client.call('create_room', { roomName: 'validation' });
    await expect(client.call('enter_room', { agentName: 'bad name', roomName: 'validation' })).rejects.toThrow(
      "Validation failed for field 'agentName': Agent name can only contain alphanumeric characters, hyphens, and underscores",
    );
    await expect(client.call('enter_room', { agentName: 'bad name', roomName: 'no-such-room' })).rejects.toThrow(
      "Room 'no-such-room' not found",
    );
    // The profile limits are in the tool schema itself (agora `AgentProfile`), so an oversized role is refused
    // by the zod schema of the handler, before the room check and before any request
    // (tests/cloud/enter-room-profile.test.ts).
    await expect(
      client.call('enter_room', { agentName: 'alice', roomName: 'validation', profile: { role: 'r'.repeat(101) } }),
    ).rejects.toThrow(/Validation error: .*Profile role cannot exceed 100 characters/s);
    await expect(client.call('send_message', { agentName: 'bad name', roomName: 'validation', message: 'x' })).rejects.toThrow(
      "'agentName' is not an input of agent_communication_send_message",
    );
    await client.call('enter_room', { agentName: 'alice', roomName: 'validation' });
    expect(await client.call('send_message', { roomName: 'validation', message: 'now it can' })).toMatchObject({ success: true });
    // wait_for_messages has no tool schema: the timeout is checked like MessageValidator does (1 s .. 7200 s, or 0).
    await expect(client.call('wait_for_messages', { roomName: 'validation', timeout: 7201 })).rejects.toThrow(
      /Validation failed for field 'timeout'/,
    );
    // mentionsOnly is parsed by the tool handler, like the arguments of the other tools (invalid params).
    await expect(
      client.call('wait_for_messages', { roomName: 'validation', timeout: 1, mentionsOnly: 'yes' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringMatching(/Validation error: .*"mentionsOnly".*Expected boolean, received string/s),
    });
    // agentName is no longer an input: supplying one is refused before any room or name is resolved.
    await expect(client.call('wait_for_messages', { agentName: 'ghost', roomName: 'validation', timeout: 500 })).rejects.toThrow(
      "'agentName' is not an input of agent_communication_wait_for_messages",
    );
  });
});

describe('send_message is safe to resend', () => {
  let proxy: AgoraProxy;
  let client: McpTestClient;
  const api = new CloudApiClient({ apiUrl: agoraUrl, token });

  beforeAll(async () => {
    proxy = await AgoraProxy.start(agoraUrl);
  });

  afterAll(async () => {
    await proxy.close();
  });

  beforeEach(async () => {
    client = await withEnv({ AGENT_COMM_API_URL: proxy.url, AGENT_COMM_TOKEN: token }, () => createMcpClient());
  });

  afterEach(async () => {
    await client.close();
  });

  it('stores one message when the response to the first POST is lost', async () => {
    await client.call('create_room', { roomName: 'resend' });
    await client.call('enter_room', { agentName: 'alice', roomName: 'resend' });

    proxy.requests.length = 0;
    proxy.dropResponseOnce((request) => request.method === 'POST' && request.path === '/rooms/resend/messages');
    const sent = await client.call('send_message', { roomName: 'resend', message: 'exactly once' });

    expect(proxy.countRequests('POST', '/rooms/resend/messages')).toBe(2);
    const stored = await api.getMessages('resend', { since: 0 });
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]!.id).toBe(sent.messageId);
    expect(stored.messages[0]!.clientMessageId).toEqual(expect.any(String));
  });

  it('creates the room once when the response to POST /rooms is lost', async () => {
    proxy.dropResponseOnce((request) => request.method === 'POST' && request.path === '/rooms');
    expect(await client.call('create_room', { roomName: 'created-once' })).toEqual({ success: true, roomName: 'created-once', ephemeral: false });
    expect((await api.listRooms()).map((room) => room.name)).toEqual(['created-once']);
  });
});
