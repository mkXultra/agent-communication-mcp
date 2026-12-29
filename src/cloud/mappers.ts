// Agent Communication MCP Server - cloud API shapes -> existing tool output shapes
// docs/cloud-architecture.md §5.2: the API responses are not one-to-one with the tool outputs.

import type { Message } from '../types/entities.js';
import type { ApiMessage } from './types.js';

/** docs/api.yaml `AgentName`: the sender of the server's notices (api 0.8.0, D18), a name no client can use. */
export const SYSTEM_AGENT = 'system';

/**
 * `mentionsOnly` as the API applies it (docs/api.yaml getMessages, api 0.8.0): the `mentions` the server extracted from
 * the message name the agent, or the message is a server notice, which mentions nobody and is never filtered out.
 */
export function passesMentionsOnly(message: ApiMessage, agentName: string): boolean {
  if (message.agentName === SYSTEM_AGENT) return true;
  return Array.isArray(message.mentions) && message.mentions.includes(agentName);
}

/**
 * The message shape the file mode returns, plus `seq` (the room position, which the attachment range deletion needs;
 * additive and cloud-only) and `attachments` (§3.9) when the message has any; like the other optional fields,
 * `attachments` is left out otherwise.
 */
export function toToolMessage(message: ApiMessage): Message {
  return {
    id: message.id,
    seq: message.seq,
    agentName: message.agentName,
    roomName: message.roomName,
    message: message.message,
    timestamp: message.timestamp,
    mentions: message.mentions,
    ...(message.metadata !== undefined ? { metadata: message.metadata } : {}),
    ...(message.attachments && message.attachments.length > 0
      ? {
          attachments: message.attachments.map(({ id, name, size, contentType, deleted }) => ({
            id,
            name,
            size,
            contentType,
            ...(deleted !== undefined ? { deleted } : {}),
          })),
        }
      : {}),
  };
}

export interface WaitForMessagesResult {
  messages: Message[];
  hasNewMessages: boolean;
  timedOut: boolean;
  warning?: string;
  waitingAgents?: string[];
}

/** The warning the file mode returns (MessageService.waitForMessages), built from the other waiting agents. */
export function deadlockWarning(otherWaitingAgents: number): string {
  return `Potential deadlock detected: ${otherWaitingAgents} other agent(s) are also waiting for messages`;
}

/**
 * `hasNewMessages` is derived from `messages.length > 0`; the waiting agents come from the `waiting` frame (or the
 * long-poll response). Like the file mode, `waitingAgents` lists the *other* waiting agents, `warning` uses the
 * file-mode text, and both are omitted when nobody else is waiting.
 */
export function toWaitResult(
  agentName: string,
  messages: ApiMessage[],
  timedOut: boolean,
  waiting: { waitingAgents?: string[] } | undefined,
): WaitForMessagesResult {
  const others = (waiting?.waitingAgents ?? []).filter((name) => name !== agentName);
  return {
    messages: messages.map(toToolMessage),
    hasNewMessages: messages.length > 0,
    timedOut,
    warning: others.length > 0 ? deadlockWarning(others.length) : undefined,
    waitingAgents: others.length > 0 ? others : undefined,
  };
}
