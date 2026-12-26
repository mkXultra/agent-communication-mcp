import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatCore, ToolCallError, type AgoraTransport } from '../../src/core/index.js';

const name = 'agent_communication_list_rooms';
const baseUrl = 'https://agora.invalid/api';
const cancelled = { code: -32603, data: { errorCode: 'SERVICE_UNAVAILABLE' } };

function setup() {
  const fetch = vi.fn<AgoraTransport['fetch']>();
  const agora = { baseUrl, fetch };
  return { core: createChatCore({ agora }), agora, fetch };
}

describe('ChatCore list_rooms', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('advertises only list_rooms and merges both pages without supplying credentials', async () => {
    const { core, agora, fetch } = setup();
    expect(core.tools).toEqual([{
      name,
      description: 'List all available rooms',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }]);
    const createdAt = '2026-12-01T00:00:00Z';
    const lastMessageAt = '2026-12-02T00:00:00Z';
    fetch.mockResolvedValueOnce(Response.json({
      rooms: [{ name: 'z', createdAt, description: '', lastMessageAt: null, epoch: '1' }],
      count: 2, nextCursor: 'page+2',
    })).mockResolvedValueOnce(Response.json({
      rooms: [{ name: 'a', createdAt, description: 'A', lastMessageAt, ephemeral: true, epoch: '2' }],
      count: 2,
    }));

    const result = await core.callTool(name, { ignored: true });
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({
      rooms: [
        { name: 'a', description: 'A', createdAt, messageCount: 0, userCount: 0, lastMessageAt, ephemeral: true },
        { name: 'z', createdAt, messageCount: 0, userCount: 0, ephemeral: false },
      ],
      total: 2,
    }) }] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}/rooms?limit=200`,
      `${baseUrl}/rooms?limit=200&cursor=page%2B2`,
    ]);
    for (const [i, [, init]] of fetch.mock.calls.entries()) {
      expect(fetch.mock.contexts[i]).toBe(agora);
      expect(init.method).toBe('GET');
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
    }
  });

  it('reports the full MCP error for a 401', async () => {
    const { core, fetch } = setup();
    fetch.mockResolvedValue(Response.json({ code: 'UNAUTHORIZED', message: 'Invalid token' }, { status: 401 }));
    const call = core.callTool(name, {});
    await expect(call).rejects.toBeInstanceOf(ToolCallError);
    await expect(call).rejects.toMatchObject({
      code: -32602, message: 'MCP error -32602: Invalid token', data: { errorCode: 'UNAUTHORIZED' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown tools without contacting Agora', async () => {
    const { core, fetch } = setup();
    await expect(core.callTool('agent_communication_create_room', {})).rejects.toMatchObject({
      code: -32602,
      message: 'MCP error -32602: Unknown tool: agent_communication_create_room',
      data: { errorCode: 'UNKNOWN_TOOL' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an already aborted call before the first request', async () => {
    const { core, fetch } = setup();
    await expect(core.callTool(name, {}, { signal: AbortSignal.abort() })).rejects.toMatchObject(cancelled);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects during backoff without advancing the clock and never sends the retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const { core, fetch } = setup();
    const controller = new AbortController();
    fetch.mockResolvedValue(new Response(null, { status: 503, headers: { 'Retry-After': '2' } }));
    const call = core.callTool(name, {}, { signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 2000);
    expect(fetch).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(call).rejects.toMatchObject(cancelled);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects when aborted at the end of page one and never fetches page two', async () => {
    const { core, fetch } = setup();
    const controller = new AbortController();
    const page = Response.json({ rooms: [], nextCursor: 'next' });
    const read = page.text.bind(page);
    vi.spyOn(page, 'text').mockImplementation(async () => {
      const text = await read();
      controller.abort();
      return text;
    });
    fetch.mockResolvedValueOnce(page).mockResolvedValue(Response.json({ rooms: [] }));
    await expect(core.callTool(name, {}, { signal: controller.signal })).rejects.toMatchObject(cancelled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('loads without fs or ws', async () => {
    vi.resetModules();
    vi.doMock('fs', () => { throw new Error('Unexpected fs import'); });
    vi.doMock('ws', () => { throw new Error('Unexpected ws import'); });
    try {
      const core = await import('../../src/core/index.js');
      expect(core.createChatCore).toBeTypeOf('function');
    } finally {
      vi.doUnmock('fs');
      vi.doUnmock('ws');
    }
  });
});
