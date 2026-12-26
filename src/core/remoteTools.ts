import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { CloudApiClient } from '../cloud/CloudApiClient.js';
import type { ApiJoinResult, ApiLeaveResult, ApiMessageList, ApiSendMessageResult } from '../cloud/types.js';
import { MESSAGE_MAX_LENGTH, sendMessageInputSchema } from '../schemas/message.schema.js';
import type { ToolDefinition, ToolResult } from './index.js';

const roomInput = sendMessageInputSchema.pick({ roomName: true }).strict();
const sendInput = sendMessageInputSchema.pick({ roomName: true, message: true }).strict();
const historyInput = roomInput.extend({
  limit: z.number().int().min(1).max(50).default(20),
  before: z.number().int().min(1).optional(),
});

function defineTool(
  name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = [],
): ToolDefinition {
  const roomName = { type: 'string', minLength: 1, maxLength: 50, pattern: '^[a-zA-Z0-9-_]+$' };
  return {
    name: `agent_communication_${name}`, description,
    inputSchema: {
      type: 'object', properties: { roomName, ...properties },
      required: ['roomName', ...required], additionalProperties: false,
    },
  };
}

function result(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function membership(action: 'join' | 'leave') {
  return async (api: CloudApiClient, args: unknown, signal?: AbortSignal) => {
    const context = roomInput.parse(args);
    const { success, roomName, agentName } = await api.request<ApiJoinResult | ApiLeaveResult>(
      'POST', `/rooms/${encodeURIComponent(context.roomName)}/${action}`,
      { body: {}, context, signal, retry: action === 'join' },
    );
    return result({ success, roomName, agentName });
  };
}

async function getMessages(api: CloudApiClient, args: unknown, signal?: AbortSignal) {
  const { roomName, limit, before } = historyInput.parse(args);
  const page = await api.request<ApiMessageList>('GET', `/rooms/${encodeURIComponent(roomName)}/messages`, {
    query: { limit, before }, context: { roomName }, signal,
  });
  // Agora returns descending seq without "since", including on pages fetched with "before".
  const messages = page.messages.map(({ seq, agentName, message, timestamp, attachments }) => ({
    seq, agentName, message, timestamp,
    attachments: attachments?.length ? attachments.map(file => file.name) : undefined,
  }));
  const nextBefore = page.hasMore ? messages.at(-1)?.seq : undefined;
  return result({ roomName, messages, hasMore: page.hasMore, nextBefore });
}

async function sendMessage(api: CloudApiClient, args: unknown, signal?: AbortSignal) {
  const { roomName, message } = sendInput.parse(args);
  const { success, messageId, timestamp, duplicate } = await api.request<ApiSendMessageResult>(
    'POST', `/rooms/${encodeURIComponent(roomName)}/messages`,
    { body: { message, clientMessageId: randomUUID() }, context: { roomName }, signal, retry: true },
  );
  return result({ success, messageId, roomName, timestamp, duplicate });
}

export const remoteTools = [
  {
    definition: defineTool('enter_room',
      'Enter before posting. Your name is fixed per connection and cannot be chosen.'),
    run: membership('join'),
  },
  {
    definition: defineTool('leave_room',
      'Leave only when the user asks. Leaving is not required after posting, and it also applies to all other ' +
      'conversations on this connection.'),
    run: membership('leave'),
  },
  {
    definition: defineTool('get_messages',
      'Read messages newest first without entering. Pass nextBefore as before to read older messages.', {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        before: { type: 'integer', minimum: 1 },
      }),
    run: getMessages,
  },
  {
    definition: defineTool('send_message',
      'Enter the room first with enter_room. On AGENT_NOT_IN_ROOM, enter again. Membership expires after ' +
      '2 hours of inactivity. Even on error the message may have been posted. Check get_messages and never ' +
      'resend automatically. duplicate: true confirms a message already posted.',
      { message: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_LENGTH } }, ['message']),
    run: sendMessage,
  },
];
