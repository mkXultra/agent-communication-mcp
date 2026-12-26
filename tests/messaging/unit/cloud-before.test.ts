import { expect, it } from 'vitest';
import { CloudBackend } from '../../../src/cloud/index.js';

it('keeps the original queries without an ID and searches 1000 at a time across tied timestamps', async () => {
  const queries: string[] = [];
  const params = { roomName: 'history', agentName: 'reader', limit: 2 };
  const all = Array.from({ length: 1006 }, (_, i) => ({
    id: `id-${1006 - i}`, seq: 1006 - i, timestamp: '2026-12-26T00:00:00Z',
    roomName: 'history', agentName: 'writer', message: 'hello', mentions: [],
  }));
  const fetch = async ({ search, searchParams }: URL) => {
    queries.push(search);
    const before = Number(searchParams.get('before') ?? 1007);
    const remaining = all.filter(m => m.seq < before);
    const messages = remaining.slice(0, Number(searchParams.get('limit')));
    return Response.json({ messages, hasMore: remaining.length > messages.length });
  };
  const { messaging } = new CloudBackend({ apiUrl: 'https://agora.invalid', token: 'mock' }, { api: { fetch } });
  await messaging.getMessages(params);
  await messaging.getMessages({ roomName: 'history', limit: 2, offset: 1 });
  await messaging.getMessages({ ...params, mentionsOnly: true });
  const scan = ['?limit=1000&agentName=reader', '?limit=1000&before=7&agentName=reader'];
  expect(queries.splice(0)).toEqual(['?limit=3&agentName=reader', '?limit=4', ...scan]);
  const result = await messaging.getMessages({ ...params, before: 'id-6' });
  expect(result.messages.map(m => m.id)).toEqual(['id-5', 'id-4']);
  expect(result.hasMore).toBe(true);
  expect(queries.splice(0)).toEqual(scan);
  const boundary = await messaging.getMessages({ ...params, before: 'id-7' });
  expect(boundary.messages.map(m => m.id)).toEqual(['id-6', 'id-5']);
  expect(queries.splice(0)).toEqual([scan[0], '?limit=3&before=7&agentName=reader']);
  await expect(messaging.getMessages({ ...params, before: 'gone' })).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  expect(queries).toEqual(scan);
});
