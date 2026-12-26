import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createMcpClient, enterAgents } from '../cloud/harness/mcp.js';

it('pages by ID before filtering, and checks the room and member before the ID', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'test-before-'));
  const client = await createMcpClient(dir);
  const { call, registry: { cloud } } = client;
  const roomName = 'history';
  const agentName = 'reader';
  const get = (args = {}) => call('get_messages', { roomName, agentName, limit: 2, ...args });
  // Inspect the error before the SDK serializes only its numeric code and message.
  const rejects = (args: object, errorCode: string) =>
    expect(client.registry.callTool('agent_communication_get_messages',
      { roomName, agentName, limit: 2, ...args }, new AbortController().signal))
      .rejects.toMatchObject({ code: -32602, data: { errorCode } });
  const missing = 'MESSAGE_NOT_FOUND';
  try {
    await call('create_room', { roomName });
    const agents = await enterAgents(client, roomName, ['writer', agentName]);
    await rejects({ before: 'unknown' }, missing);
    await rejects({ before: '' }, 'VALIDATION_ERROR');
    await rejects({ roomName: 'absent', before: 'unknown' }, 'ROOM_NOT_FOUND');
    await rejects({ agentName: 'outsider', before: 'unknown' }, 'AGENT_NOT_IN_ROOM');

    if (!cloud) vi.useFakeTimers({ toFake: ['Date'] });
    const ids: string[] = [];
    for (const message of ['@reader one', 'two', '@reader three', 'four', '@reader five']) {
      ids.unshift((await call('send_message', { roomName, message })).messageId);
    }
    const readSeq = async () => (await cloud?.api.listMembers(roomName))?.members
      .find(m => m.agentName === agentName)?.lastReadSeq;
    const initial = await readSeq();
    if (cloud) expect(initial).toBe(0);
    const first = await get();
    expect(await get()).toEqual(first);
    const second = await get({ before: first.messages.at(-1).id });
    const third = await get({ before: second.messages.at(-1).id });
    const pages = [first, second, third];
    expect(pages.map(p => [p.count, p.hasMore])).toEqual([[2, true], [2, true], [1, false]]);
    const posts = pages.flatMap(p => p.messages);
    expect(posts.map(m => m.id)).toEqual(ids);
    if (!cloud) expect(new Set(posts.map(m => m.timestamp)).size).toBe(1);
    expect(await get({ before: ids[4] })).toMatchObject({ messages: [], hasMore: false });
    const filtered = { mentionsOnly: true, offset: 1, limit: 1 };
    expect(await get(filtered)).toMatchObject({ messages: [{ id: ids[2] }], hasMore: true });
    expect(await get({ ...filtered, before: ids[1] })).toMatchObject({ messages: [{ id: ids[4] }], hasMore: false });
    expect(await readSeq()).toBe(initial);

    await call('create_room', { roomName: 'other' });
    await call('enter_room', { roomName: 'other', agentName: 'writer' });
    const other = await call('send_message', { roomName: 'other', message: 'other' });
    await rejects({ before: other.messageId }, missing);
    await rejects({ before: 'unknown' }, missing);
    const reader = agents.of(agentName);
    const page = { roomName, agentName, limit: 2, before: ids[1] };
    expect(await reader.call('get_messages', page)).toEqual(second);
    expect(await call('clear_room_messages', { roomName, confirm: true })).toMatchObject({ clearedCount: 5 });
    await expect(reader.registry.callTool('agent_communication_get_messages', page, new AbortController().signal))
      .rejects.toMatchObject({ code: -32602, data: { errorCode: missing } });
    await rejects({ before: ids[1] }, missing);
  } finally {
    vi.useRealTimers();
    await client.close();
    await rm(dir, { recursive: true });
  }
});
