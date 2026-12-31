import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { CloudApiClient } from '../cloud/CloudApiClient.js';
import { createRoom } from '../cloud/createRoom.js';
import { getStatus } from '../cloud/getStatus.js';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../cloud/limits.js';
import { listRoomUsers } from '../cloud/listRoomUsers.js';
import type { ApiJoinResult, ApiLeaveResult, ApiMessageList, ApiSendMessageResult } from '../cloud/types.js';
import { AgentNotInRoomError, RoomIdentityRequiredError } from '../errors/index.js';
import { getMessagesInputSchema, publicSendMessageInputSchema } from '../schemas/message.schema.js';
import { createRoomSchema, enterRoomSchema, getStatusSchema, leaveRoomSchema, listRoomUsersSchema } from '../schemas/index.js';
import { getStatusTool, handleGetStatus } from '../tools/management.js';
import { getMessagesTool, sendMessageTool } from '../tools/messaging.js';
import { cloudCreateRoomTool, enterRoomTool, handleCreateRoom, handleListRoomUsers, leaveRoomTool, listRoomUsersTool } from '../tools/room.js';
import type { AttachmentOptions, ToolDefinition, ToolResult } from './index.js';

const sendInput = publicSendMessageInputSchema.pick({ roomName: true, message: true }).strict();
const sendWithAttachments = sendInput.extend({
  attachments: z.array(z.unknown()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
});
const historyInput = getMessagesInputSchema.pick({
  roomName: true, agentName: true, limit: true, before: true,
}).strict().refine(({ limit }) => limit <= 100, { path: ['limit'], message: 'Maximum limit is 100' });

function defineTool(tool: typeof enterRoomTool, note: string, inputSchema = tool.inputSchema): ToolDefinition {
  return { name: tool.name, description: `${tool.description}. ${note}`, inputSchema };
}

function result(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function membership(action: 'join' | 'leave') {
  const input = (action === 'join' ? enterRoomSchema : leaveRoomSchema).strict();
  return async (api: CloudApiClient, args: unknown, signal?: AbortSignal) => {
    const { roomName, ...body } = input.parse(args);
    const member = await api.request<ApiJoinResult | ApiLeaveResult>(
      'POST', `/rooms/${encodeURIComponent(roomName)}/${action}`,
      { body, context: { roomName, agentName: body.agentName }, signal, retry: action === 'join' },
    );
    return result({ success: member.success, roomName: member.roomName, agentName: member.agentName });
  };
}

async function getMessages(api: CloudApiClient, args: unknown, signal: AbortSignal | undefined, { attachmentDetails }: AttachmentOptions) {
  const { limit, before, ...context } = historyInput.parse(args);
  const { roomName, agentName } = context;
  const page = await api.request<ApiMessageList>('GET', `/rooms/${encodeURIComponent(roomName)}/messages`, {
    query: { limit, before, agentName }, context, signal,
  });
  const messages = page.messages.map(({ id, seq, agentName, message, timestamp, attachments }) => ({
    id, seq, agentName, message, timestamp,
    attachments: attachments?.length ? attachments.map(({ id, name, size, contentType }) =>
      attachmentDetails ? { id, name, size, contentType } : name) : undefined,
  }));
  return result({ roomName, messages, count: messages.length, hasMore: page.hasMore });
}

async function sendMessage(api: CloudApiClient, args: unknown, signal: AbortSignal | undefined, { uploadAttachments }: AttachmentOptions) {
  const input = uploadAttachments ? sendWithAttachments : sendInput;
  const { roomName, message, attachments: files }: z.infer<typeof sendWithAttachments> = input.parse(args);
  const attachments = uploadAttachments && files?.length ? await uploadAttachments(roomName, files, signal) : undefined;
  const body = { message, clientMessageId: randomUUID(), attachments: attachments?.map(file => file.id) };
  const { success, messageId, timestamp, duplicate } = await api.request<ApiSendMessageResult>(
    'POST', `/rooms/${encodeURIComponent(roomName)}/messages`,
    { body, context: { roomName }, signal, retry: true },
  ).catch(error => {
    if (error instanceof AgentNotInRoomError) throw new RoomIdentityRequiredError(roomName);
    throw error;
  });
  return result({ success, messageId, roomName, timestamp, duplicate, attachments });
}

export const remoteTools: {
  definition: ToolDefinition;
  run(api: CloudApiClient, args: unknown, signal: AbortSignal | undefined, options: AttachmentOptions): Promise<ToolResult>;
}[] = [
  {
    definition: defineTool(enterRoomTool,
      'Enter before posting or subscribing on a read/write connection. All conversations on this connection ' +
      'share one name per room. Entering with a different name makes the previous name leave.'),
    run: membership('join'),
  },
  {
    definition: defineTool(leaveRoomTool,
      'Leave only when the user asks. This leaves the room for all conversations on this connection ' +
      'and ends its subscriptions to the room.'),
    run: membership('leave'),
  },
  {
    definition: defineTool(getMessagesTool,
      'Newest first. Pass the last message ID as before to read older messages. Omit agentName to read ' +
      'without entering, or use the name you entered with.',
      { ...getMessagesTool.inputSchema, required: ['roomName'] }),
    run: getMessages,
  },
  {
    definition: defineTool(sendMessageTool,
      'Membership expires after 2 hours of inactivity unless subscribed. Even on error the message may have ' +
      'been posted. Check get_messages and never resend automatically. duplicate: true confirms a message already posted.'),
    run: sendMessage,
  },
  {
    definition: cloudCreateRoomTool as ToolDefinition,
    run(api, args, signal) {
      const params = createRoomSchema.strict().parse(args);
      return handleCreateRoom(params, { createRoom: () => createRoom(api, params, signal) }) as Promise<ToolResult>;
    },
  },
  {
    definition: listRoomUsersTool as ToolDefinition,
    run(api, args, signal) {
      const params = listRoomUsersSchema.strict().parse(args);
      return handleListRoomUsers(params, { listRoomUsers: () => listRoomUsers(api, params, signal) }) as Promise<ToolResult>;
    },
  },
  {
    definition: defineTool(getStatusTool, 'Always returns every room; roomName does not narrow the result.'),
    run(api, args = {}, signal) {
      const params = getStatusSchema.strict().parse(args);
      return handleGetStatus(params, { getStatus: () => getStatus(api, signal) }) as Promise<ToolResult>;
    },
  },
];
