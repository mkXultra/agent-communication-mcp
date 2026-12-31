import { describe, expect, it } from 'vitest';
import { toToolMessage, toWaitResult } from '../../src/cloud/mappers.js';
import type { ApiMessage } from '../../src/cloud/types.js';
import { getMessagesOutputSchema, waitForMessagesOutputSchema } from '../../src/schemas/message.schema.js';

const file = { id: 'att-1', name: 'report.txt', size: 7, contentType: 'text/plain' };

describe('cloud attachment metadata after automatic retention', () => {
  it.each([
    { state: 'deleted', attachment: { ...file, deleted: true } },
    { state: 'live', attachment: { ...file, deleted: false } },
    { state: 'legacy', attachment: file },
  ])('preserves the $state attachment and message through both tool outputs', ({ attachment }) => {
    const message: ApiMessage = {
      id: 'm1',
      seq: 1,
      agentName: 'alice',
      roomName: 'demo',
      message: 'Here is the report',
      timestamp: '2026-10-12T00:00:00.000Z',
      mentions: [],
      attachments: [attachment],
    };

    const listed = getMessagesOutputSchema.parse({
      roomName: message.roomName,
      messages: [toToolMessage(message)],
      count: 1,
      hasMore: false,
    });
    // WebSocket and HTTP long polling both use toWaitResult.
    const waited = waitForMessagesOutputSchema.parse(toWaitResult('bob', [message], false, undefined));

    expect(listed.messages).toStrictEqual([message]);
    expect(waited.messages).toStrictEqual([message]);
  });
});
