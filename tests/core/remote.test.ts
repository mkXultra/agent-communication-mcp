import { expect, it, vi } from 'vitest';
import { createChatCore, ToolCallError, type AgoraTransport } from '../../src/core/index.js';

const prefix = 'agent_communication_';
const baseUrl = 'https://agora.invalid/api';
const roomName = 'test-room';
const path = `${baseUrl}/rooms/test-room`;
const agentName = 'chatgpt_572b7a0d';
const timestamp = '2026-12-26T00:00:00Z';
const message = 'hello';
const tools = ['list_rooms', 'enter_room', 'leave_room', 'get_messages', 'send_message'];
const roomArgs = (name: string) => name === 'send_message' ? { roomName, message } : { roomName };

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

it('exposes and dispatches the four additions only when enabled', async () => {
  const { core, agora, fetch } = setup();
  expect(core.tools.map(t => t.name)).toEqual(tools.map(name => prefix + name));
  const basic = createChatCore({ agora });
  expect(basic.tools.map(t => t.name)).toEqual([prefix + 'list_rooms']);
  for (const name of tools.slice(1)) {
    await expect(basic.callTool(prefix + name, { roomName })).rejects.toMatchObject({ data: { errorCode: 'UNKNOWN_TOOL' } });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('lists, joins and leaves with the name assigned by Agora', async () => {
  const { call, fetch, requests } = setup();
  const membership = { success: true, roomName, agentName };
  fetch.mockResolvedValueOnce(Response.json({ rooms: [] }))
    .mockResolvedValueOnce(Response.json({ ...membership, alreadyMember: true, epoch: '1' }))
    .mockResolvedValueOnce(Response.json(membership));
  await call('list_rooms', {});
  expect(await call('enter_room')).toEqual(membership);
  expect(await call('leave_room')).toEqual(membership);
  expect(requests()).toStrictEqual([
    ['GET', `${baseUrl}/rooms?limit=200`, undefined],
    ['POST', `${path}/join`, '{}'],
    ['POST', `${path}/leave`, '{}'],
  ]);
});

it('never retries leave', async () => {
  const { call, fetch } = setup();
  fetch.mockResolvedValue(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }));
  await expect(call('leave_room')).rejects.toMatchObject({ data: { errorCode: 'SERVICE_UNAVAILABLE' } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('pages newest first using the oldest seq and exposes only attachment names', async () => {
  const { call, fetch, requests } = setup();
  const post = (seq: number) => ({ seq, agentName, message, timestamp });
  const file = { id: 'private-id', name: '文書.txt', size: 17, contentType: 'text/plain' };
  fetch.mockResolvedValueOnce(Response.json({ roomName, hasMore: true, nextCursor: 3, messages: [
    { ...post(3), metadata: { token: 'metadata-only' }, mentions: ['alice'], attachments: [file] },
    { ...post(2), attachments: [], id: 'hidden' },
  ] })).mockResolvedValueOnce(Response.json({ roomName, hasMore: false, messages: [post(1)] }));
  const first = await call('get_messages', { roomName, limit: 2 });
  expect(first).toEqual({ roomName, hasMore: true, nextBefore: 2,
    messages: [{ ...post(3), attachments: [file.name] }, post(2)] });
  const last = await call('get_messages', { roomName, before: first.nextBefore });
  expect(last).toEqual({ roomName, hasMore: false, messages: [post(1)] });
  expect(requests()).toStrictEqual([
    ['GET', `${path}/messages?limit=2`, undefined],
    ['GET', `${path}/messages?limit=20&before=2`, undefined],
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

it('reports the actual name without joining when a post is refused', async () => {
  const { call, fetch } = setup();
  const code = 'AGENT_NOT_IN_ROOM';
  fetch.mockResolvedValue(Response.json({ code, message: 'absent', details: { agentName } }, { status: 403 }));
  const pending = call('send_message', { roomName, message });
  await expect(pending).rejects.toBeInstanceOf(ToolCallError);
  await expect(pending).rejects.toMatchObject({ data: { errorCode: code }, message: expect.stringContaining(agentName) });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects extra keys and out-of-range values before sending', async () => {
  const { call, fetch } = setup();
  const invalid = { data: { errorCode: 'VALIDATION_ERROR' } };
  for (const name of tools.slice(1)) {
    await expect(call(name, { ...roomArgs(name), agentName })).rejects.toMatchObject(invalid);
  }
  for (const extra of [{ offset: 0 }, { limit: 51 }, { limit: 0 }, { limit: 1.5 }, { before: 0 }, { before: 1.5 }]) {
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
