import { expect, it, vi } from 'vitest';
import { AppError, createChatCore, ToolCallError, type AgoraTransport, type UploadAttachments } from '../../src/core/index.js';
import { cloudCreateRoomTool, enterRoomTool, leaveRoomTool, listRoomUsersTool } from '../../src/tools/room.js';
import { getStatusTool } from '../../src/tools/management.js';
import { getMessagesTool, sendMessageTool } from '../../src/tools/messaging.js';

const prefix = 'agent_communication_';
const baseUrl = 'https://agora.invalid/api';
const roomName = 'test-room';
const path = `${baseUrl}/rooms/test-room`;
const agentName = 'chatgpt_572b7a0d';
const timestamp = '2026-12-26T00:00:00Z';
const message = 'hello';
const tools = ['list_rooms', 'enter_room', 'leave_room', 'get_messages', 'send_message',
  'create_room', 'list_room_users', 'get_status'];
const roomArgs = (name: string) => name === 'send_message' ? { roomName, message }
  : name === 'enter_room' || name === 'leave_room' ? { roomName, agentName } : { roomName };

function setup() {
  const fetch = vi.fn<AgoraTransport['fetch']>();
  const agora = { baseUrl, fetch };
  const core = createChatCore({ agora, roomTools: true });
  async function call(name: string, args: unknown = { roomName }) {
    const result = await core.callTool(prefix + name, args);
    expect(result.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    return JSON.parse(result.content[0]!.text);
  }
  const requests = () => fetch.mock.calls.map(([url, { method, body }]) => [method, url, body]);
  return { core, agora, fetch, call, requests };
}

it('exposes and dispatches the seven additions only when enabled', async () => {
  const { core, agora, fetch } = setup();
  expect(core.tools.map(t => t.name)).toEqual(tools.map(name => prefix + name));
  const basic = createChatCore({ agora });
  expect(basic.tools.map(t => t.name)).toEqual([prefix + 'list_rooms']);
  for (const name of tools.slice(1)) {
    await expect(basic.callTool(prefix + name, { roomName })).rejects.toMatchObject({ data: { errorCode: 'UNKNOWN_TOOL' } });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('uses the PC schemas with only the history agent name made optional', () => {
  const { core } = setup();
  for (const tool of [enterRoomTool, leaveRoomTool, getMessagesTool, sendMessageTool]) {
    const remote = core.tools.find(t => t.name === tool.name)!;
    expect(remote.description.startsWith(tool.description!)).toBe(true);
    expect(remote.inputSchema).toStrictEqual(tool === getMessagesTool
      ? { ...tool.inputSchema, required: ['roomName'] } : tool.inputSchema);
  }
  expect(core.tools.slice(5)).toStrictEqual([cloudCreateRoomTool, listRoomUsersTool, {
    ...getStatusTool,
    description: getStatusTool.description + '. Always returns every room; roomName does not narrow the result.',
  }]);
});

it('replays the same creation on 503 and reports a conflict for a new call', async () => {
  const { call, fetch, requests } = setup();
  const args = { roomName, description: 'meeting', ephemeral: true };
  const created = { success: true, roomName, ephemeral: true };
  const code = 'ROOM_ALREADY_EXISTS';
  fetch.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }))
    .mockResolvedValueOnce(Response.json({ ...created, epoch: '1' }))
    .mockResolvedValueOnce(Response.json({ code, message: 'exists' }, { status: 409 }));
  expect(await call('create_room', args)).toEqual(created);
  await expect(call('create_room', args)).rejects.toMatchObject({ data: { errorCode: code } });
  const ids = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).operationId);
  for (const id of ids) expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(ids[0]).not.toBe(ids[2]);
  const request = (operationId: string) => ['POST', baseUrl + '/rooms', JSON.stringify({ ...args, operationId })];
  expect(requests()).toStrictEqual([request(ids[0]), request(ids[0]), request(ids[2])]);
});

it('lists sorted users including offline profiles', async () => {
  const { call, fetch, requests } = setup();
  const profile = { role: 'reviewer', metadata: { project: 'demo' } };
  fetch.mockResolvedValueOnce(Response.json({ onlineCount: 1, members: [
    { agentName, status: 'online' }, { agentName: 'alice', status: 'offline', profile },
  ] }));
  expect(await call('list_room_users')).toEqual({ roomName, onlineCount: 1, users: [
    { name: 'alice', status: 'offline', messageCount: 0, profile },
    { name: agentName, status: 'online', messageCount: 0 },
  ] });
  expect(requests()).toStrictEqual([['GET', path + '/members?includeOffline=true', undefined]]);
});

const statusRequest = ['GET', baseUrl + '/status', undefined];
const online = (agentName: string) => ({ agentName, status: 'online' });
const membersRequest = (room: string) => ['GET', `${baseUrl}/rooms/${room}/members?includeOffline=false`, undefined];

it('returns all 40 rooms and counts each online name once from status alone', async () => {
  const { call, fetch, requests } = setup();
  const rooms = Array.from({ length: 40 }, (_, i) => ({
    roomName: 'room' + i, onlineCount: 1, messageCount: 2, storageBytes: 3,
    members: [online(i < 2 ? agentName : 'user' + i), { agentName: 'gone', status: 'offline' }],
  }));
  fetch.mockResolvedValueOnce(Response.json({ rooms, totalRooms: 40, totalMessages: 80, totalOnline: 40 }));
  expect(await call('get_status', { roomName: 'room0' })).toEqual({
    rooms: rooms.map(({ roomName: name }) => ({ name, onlineUsers: 1, totalMessages: 2, storageSize: 3 })),
    totalRooms: 40, totalMessages: 80, totalOnlineUsers: 39,
  });
  expect(requests()).toStrictEqual([statusRequest]);
});

it('fetches only the truncated room to count all 106 users', async () => {
  const { call, fetch, requests } = setup();
  const members = Array.from({ length: 105 }, (_, i) => online('user' + i));
  fetch.mockResolvedValueOnce(Response.json({ rooms: [
    { roomName: 'small', onlineCount: 1, members: [online(agentName)] },
    { roomName, onlineCount: 105, members: members.slice(0, 100), membersTruncated: true },
  ] })).mockResolvedValueOnce(Response.json({ members }));
  expect((await call('get_status')).totalOnlineUsers).toBe(106);
  expect(requests()).toStrictEqual([statusRequest, membersRequest(roomName)]);
});

it('looks up legacy rooms, deduplicating names and skipping a deleted room', async () => {
  const { call, fetch, requests } = setup();
  const names = ['one', 'two', 'deleted'];
  fetch.mockResolvedValueOnce(Response.json({ rooms: names.map(roomName => ({ roomName, onlineCount: 2 })) }))
    .mockResolvedValueOnce(Response.json({ members: [online(agentName), online('alice')] }))
    .mockResolvedValueOnce(Response.json({ members: [online(agentName), online('bob')] }))
    .mockResolvedValueOnce(Response.json({ code: 'ROOM_NOT_FOUND', message: 'gone' }, { status: 404 }));
  expect((await call('get_status')).totalOnlineUsers).toBe(3);
  expect(requests()).toStrictEqual([statusRequest, ...names.map(membersRequest)]);
});

it('accepts omitted status arguments and uses onlineCount for a single occupied room', async () => {
  const { core, fetch, requests } = setup();
  fetch.mockResolvedValueOnce(Response.json({ rooms: [
    { roomName, onlineCount: 105, membersTruncated: true }, { roomName: 'empty', onlineCount: 0 },
  ] }));
  const result = await core.callTool(prefix + 'get_status', undefined);
  expect(JSON.parse(result.content[0]!.text).totalOnlineUsers).toBe(105);
  expect(requests()).toStrictEqual([statusRequest]);
});

it('lists, joins with a chosen name and profile and leaves by name', async () => {
  const { call, fetch, requests } = setup();
  const profile = { role: 'writer', capabilities: ['edit'] };
  const membership = { success: true, roomName, agentName };
  fetch.mockResolvedValueOnce(Response.json({ rooms: [] }))
    .mockResolvedValueOnce(Response.json({ ...membership, alreadyMember: true, epoch: '1' }))
    .mockResolvedValueOnce(Response.json(membership));
  await call('list_rooms', {});
  expect(await call('enter_room', { roomName, agentName, profile })).toEqual(membership);
  expect(await call('leave_room', { roomName, agentName })).toEqual(membership);
  expect(requests()).toStrictEqual([
    ['GET', `${baseUrl}/rooms?limit=200`, undefined],
    ['POST', `${path}/join`, JSON.stringify({ agentName, profile })],
    ['POST', `${path}/leave`, JSON.stringify({ agentName })],
  ]);
});

it('never retries leave', async () => {
  const { call, fetch } = setup();
  fetch.mockResolvedValue(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }));
  await expect(call('leave_room', { roomName, agentName })).rejects.toMatchObject({ data: { errorCode: 'SERVICE_UNAVAILABLE' } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('pages newest first using the last message ID and exposes only attachment names', async () => {
  const { call, fetch, requests } = setup();
  const post = (seq: number) => ({ id: `post-${seq}`, seq, agentName, message, timestamp });
  const file = { id: 'private-id', name: '文書.txt', size: 17, contentType: 'text/plain' };
  fetch.mockResolvedValueOnce(Response.json({ roomName, hasMore: true, nextCursor: 3, messages: [
    { ...post(3), metadata: { token: 'metadata-only' }, mentions: ['alice'], attachments: [file] },
    { ...post(2), attachments: [] },
  ] })).mockResolvedValueOnce(Response.json({ roomName, hasMore: false, messages: [post(1)] }));
  const first = await call('get_messages', { roomName, limit: 2 });
  expect(first).toEqual({ roomName, hasMore: true, count: 2,
    messages: [{ ...post(3), attachments: [file.name] }, post(2)] });
  const last = await call('get_messages', { roomName, before: first.messages.at(-1).id });
  expect(last).toEqual({ roomName, hasMore: false, count: 1, messages: [post(1)] });
  expect(requests()).toStrictEqual([
    ['GET', `${path}/messages?limit=2`, undefined],
    ['GET', `${path}/messages?limit=20&before=post-2`, undefined],
  ]);
});

it('reuses a UUID on 503 but creates a new one for the same text on the next call', async () => {
  const { call, fetch, requests } = setup();
  const sent = { success: true, messageId: 'a', roomName, timestamp, duplicate: true };
  const next = { ...sent, messageId: 'b', duplicate: false };
  fetch.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }))
    .mockResolvedValueOnce(Response.json({ ...sent, seq: 1, mentions: [] }))
    .mockResolvedValueOnce(Response.json(next));
  const message = '😀'.repeat(10000);
  expect(await call('send_message', { roomName, message })).toEqual(sent);
  expect(await call('send_message', { roomName, message })).toEqual(next);
  const ids = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).clientMessageId);
  for (const id of ids) expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(ids[0]).not.toBe(ids[2]);
  const request = (clientMessageId: string) => ['POST', `${path}/messages`, JSON.stringify({ message, clientMessageId })];
  expect(requests()).toStrictEqual([request(ids[0]), request(ids[0]), request(ids[2])]);
});

it('requires a room identity only for a refused post, without joining', async () => {
  const { call, fetch } = setup();
  const code = 'AGENT_NOT_IN_ROOM';
  fetch.mockResolvedValue(Response.json({ code, message: 'absent', details: { agentName } }, { status: 403 }));
  const pending = call('send_message', { roomName, message });
  await expect(pending).rejects.toBeInstanceOf(ToolCallError);
  await expect(pending).rejects.toMatchObject({ data: { errorCode: 'ROOM_IDENTITY_REQUIRED' },
    message: expect.stringContaining('agent_communication_enter_room') });
  expect(fetch).toHaveBeenCalledTimes(1);
  for (const name of ['enter_room', 'leave_room', 'get_messages']) {
    fetch.mockResolvedValueOnce(Response.json({ code, message: 'absent' }, { status: 403 }));
    await expect(call(name, { roomName, agentName })).rejects.toMatchObject({
      data: { errorCode: code }, message: expect.stringContaining(agentName),
    });
  }
});

it('passes the last message ID through once and only returns public fields', async () => {
  const { call, fetch, requests } = setup();
  const post = { id: 'id+2', seq: 2, agentName, message, timestamp };
  const older = { ...post, id: 'id-1', seq: 1 };
  fetch.mockResolvedValueOnce(Response.json({ hasMore: true, messages: [{
    ...post, metadata: { extra: true }, mentions: ['alice'], attachments: [{ id: 'private', name: '文書.txt' }],
  }] })).mockResolvedValueOnce(Response.json({ hasMore: false, messages: [older] }))
    .mockResolvedValueOnce(Response.json({ code: 'MESSAGE_NOT_FOUND', message: 'gone' }, { status: 404 }));
  const first = await call('get_messages', { roomName, limit: 100 });
  expect(first).toEqual({ roomName, messages: [{ ...post, attachments: ['文書.txt'] }], count: 1, hasMore: true });
  expect(await call('get_messages', { roomName, agentName, before: first.messages.at(-1).id }))
    .toEqual({ roomName, messages: [older], count: 1, hasMore: false });
  await expect(call('get_messages', { roomName, before: 'gone' }))
    .rejects.toMatchObject({ data: { errorCode: 'MESSAGE_NOT_FOUND' } });
  expect(requests()).toStrictEqual([
    ['GET', `${path}/messages?limit=100`, undefined],
    ['GET', `${path}/messages?limit=20&before=id%2B2&agentName=${agentName}`, undefined],
    ['GET', `${path}/messages?limit=20&before=gone`, undefined],
  ]);
});

it('rejects missing names, unknown fields and invalid history queries locally', async () => {
  const { call, fetch } = setup();
  const invalid = { data: { errorCode: 'VALIDATION_ERROR' } };
  for (const name of ['enter_room', 'leave_room']) await expect(call(name)).rejects.toMatchObject(invalid);
  for (const name of tools.slice(1)) {
    await expect(call(name, { ...roomArgs(name), extra: true })).rejects.toMatchObject(invalid);
    await expect(call(name, { ...roomArgs(name), roomName: 'bad/name' })).rejects.toMatchObject(invalid);
  }
  for (const extra of [{ limit: 101 }, { offset: 0 }, { mentionsOnly: true }, { before: '' }, { before: 2 }]) {
    await expect(call('get_messages', { roomName, ...extra })).rejects.toMatchObject(invalid);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects extra keys and out-of-range values before sending', async () => {
  const { call, fetch } = setup();
  const invalid = { data: { errorCode: 'VALIDATION_ERROR' } };
  await expect(call('send_message', { roomName, message, agentName })).rejects.toMatchObject(invalid);
  for (const extra of [{ agentName: '' }, { limit: 0 }, { limit: 1.5 }, { before: 0 }, { before: 1.5 }]) {
    await expect(call('get_messages', { roomName, ...extra })).rejects.toMatchObject(invalid);
  }
  for (const message of ['', 'a'.repeat(10001)]) {
    await expect(call('send_message', { roomName, message })).rejects.toMatchObject(invalid);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each(tools)('cancels %s before fetch', async name => {
  const { core, fetch } = setup();
  const args = name === 'list_rooms' ? {} : roomArgs(name);
  await expect(core.callTool(prefix + name, args, { signal: AbortSignal.abort() })).rejects.toMatchObject({
    data: { errorCode: 'SERVICE_UNAVAILABLE' }, message: 'MCP error -32603: Cloud API request failed: cancelled',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(tools.slice(1))('forwards cancellation to an in-flight %s request', async name => {
  const { core, fetch } = setup();
  const controller = new AbortController();
  fetch.mockResolvedValue(Response.json({ messages: [] }));
  const pending = core.callTool(prefix + name, roomArgs(name), { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ data: { errorCode: 'SERVICE_UNAVAILABLE' } });
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
});

const uploaded = ['z', 'a'].map(id => ({ id, name: id + '.txt', size: 17, contentType: 'text/plain' }));
const send = prefix + 'send_message';
const post = { roomName, message, attachments: [{ key: 'first' }, 'second'] };

function withUploads() {
  const { agora, fetch, core: plain } = setup();
  const uploadAttachments = vi.fn<UploadAttachments>().mockResolvedValue(uploaded);
  return { fetch, plain, uploadAttachments, core: createChatCore({ agora, roomTools: true, uploadAttachments }) };
}

it('exposes only four attachment fields on request and keeps shared definitions unchanged', async () => {
  const { core, agora, fetch, call } = setup();
  const definitions = structuredClone(core.tools);
  const detailed = createChatCore({ agora, roomTools: true, attachmentDetails: true, uploadAttachments: vi.fn() });
  expect(detailed.tools).toStrictEqual(definitions);
  const attachments = uploaded.map(file => ({ ...file, deleted: true }));
  fetch.mockImplementation(async () => Response.json({ messages: [{ attachments }] }));
  const history = await detailed.callTool(prefix + 'get_messages', { roomName });
  expect(JSON.parse(history.content[0]!.text).messages[0].attachments).toEqual(uploaded);
  expect((await call('get_messages')).messages[0].attachments).toEqual(['z.txt', 'a.txt']);
});

it('uploads once and retries the same ordered IDs and clientMessageId on 503', async () => {
  const { core, fetch, uploadAttachments } = withUploads();
  const { signal } = new AbortController();
  fetch.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  const result = await core.callTool(send, post, { signal });
  expect(uploadAttachments).toHaveBeenCalledExactlyOnceWith(roomName, post.attachments, signal);
  const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
  expect(bodies).toEqual([{ message, clientMessageId: expect.any(String), attachments: ['z', 'a'] }, bodies[0]]);
  expect(JSON.parse(result.content[0]!.text)).toEqual({ success: true, roomName, attachments: uploaded });
});

it('validates before uploading, rejecting attachments by default and ignoring empty arrays when enabled', async () => {
  const { core, fetch, plain, uploadAttachments } = withUploads();
  const invalid = { data: { errorCode: 'VALIDATION_ERROR' } };
  await expect(plain.callTool(send, post)).rejects.toMatchObject(invalid);
  for (const extra of [{ message: 'a'.repeat(10001) }, { attachments: Array(11).fill(1) },
    { attachments: 'bad' }, { roomName: 'bad/name' }, { extra: true }]) {
    await expect(core.callTool(send, { ...post, ...extra })).rejects.toMatchObject(invalid);
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json({ success: true }));
  const result = await core.callTool(send, { ...post, attachments: [] });
  expect(uploadAttachments).not.toHaveBeenCalled();
  expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).not.toHaveProperty('attachments');
  expect(JSON.parse(result.content[0]!.text)).not.toHaveProperty('attachments');
});

it('never posts after upload failure or cancellation during upload', async () => {
  const { core, fetch, uploadAttachments } = withUploads();
  const controller = new AbortController();
  uploadAttachments.mockRejectedValueOnce(new AppError('too large', 'LIMIT', 413));
  await expect(core.callTool(send, post)).rejects.toMatchObject({
    code: -32602, message: 'MCP error -32602: too large', data: { errorCode: 'LIMIT' },
  });
  const pending = core.callTool(send, post, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ data: { errorCode: 'SERVICE_UNAVAILABLE' } });
  expect(fetch).not.toHaveBeenCalled();
});
