import { CloudApiClient } from '../cloud/CloudApiClient.js';
import { CloudTransportError } from '../cloud/errors.js';
import { listRooms } from '../cloud/listRooms.js';
import type { ApiAttachment } from '../cloud/types.js';
import { AppError } from '../errors/index.js';
import { handleListRooms, listRoomsTool } from '../tools/room.js';
import { remoteTools } from './remoteTools.js';
import { toolError } from './toolError.js';

export { AppError };
export type UploadAttachments = (roomName: string, files: unknown[], signal?: AbortSignal) => Promise<ApiAttachment[]>;

export interface AttachmentOptions {
  attachmentDetails?: boolean;
  uploadAttachments?: UploadAttachments;
}

export interface AgoraTransport {
  baseUrl: string;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
}

export class ToolCallError extends Error {
  readonly code: number;
  readonly data: { errorCode: string };

  constructor(error: unknown) {
    const { code, message, data } = toolError(error);
    super(`MCP error ${code}: ${message}`);
    this.code = code;
    this.data = data;
  }
}

export interface ChatCore {
  readonly tools: readonly ToolDefinition[];
  callTool(name: string, args: unknown, context?: { signal?: AbortSignal }): Promise<ToolResult>;
}

function cancelled() {
  return new CloudTransportError('Cloud API request failed: cancelled');
}

export function createChatCore(
  { agora, roomTools, ...attachments }: { agora: AgoraTransport; roomTools?: boolean } & AttachmentOptions,
): ChatCore {
  const remote = roomTools ? remoteTools : [];
  const api = new CloudApiClient({ apiUrl: agora.baseUrl }, {
    fetch(url, init) {
      // A retry or the next page can start after callTool has already rejected.
      if (init.signal?.aborted) throw cancelled();
      return agora.fetch(url.toString(), init);
    },
  });

  return {
    tools: [listRoomsTool as ToolDefinition, ...remote.map(tool => tool.definition)],
    async callTool(name, args, { signal } = {}) {
      let onAbort: (() => void) | undefined;
      try {
        const tool = remote.find(tool => tool.definition.name === name);
        if (!tool && name !== listRoomsTool.name) throw new AppError(`Unknown tool: ${name}`, 'UNKNOWN_TOOL', 404);
        const run = () => tool
          ? tool.run(api, args, signal, attachments)
          : handleListRooms(args, { listRooms: () => listRooms(api, signal) }) as Promise<ToolResult>;
        if (!signal) return await run();
        if (signal.aborted) throw cancelled();

        // The client's retry delay does not observe the signal.
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(cancelled());
          signal.addEventListener('abort', onAbort);
        });
        return await Promise.race([run(), aborted]);
      } catch (error) {
        throw new ToolCallError(error);
      } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
