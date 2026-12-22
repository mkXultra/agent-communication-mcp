import { McpServer, ProtocolError, type Tool } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CloudApiClient } from '../cloud/index.js';
import { cloudTools } from '../tools/index.js';
import { messageEvents } from './messageEvents.js';
import type { ToolRegistry } from './ToolRegistry.js';

/** Let the SDK negotiate the protocol, but keep the same tool schemas, identity and error codes in both eras. */
export function serveCloudStdio(
  info: { name: string; version: string },
  registry: ToolRegistry,
  api: CloudApiClient,
  onerror: (error: Error) => void,
): void {
  serveStdio(() => {
    const mcp = new McpServer(info, {
      capabilities: { tools: {} },
      extensions: [messageEvents(api, registry.identity, onerror)],
    });
    mcp.server.onerror = onerror;
    mcp.server.setRequestHandler('tools/list', () => ({ tools: cloudTools as Tool[] }));
    mcp.server.setRequestHandler('tools/call', async ({ params }, ctx) => {
      try {
        const result = await registry.callTool(params.name, params.arguments, ctx.mcpReq.signal);
        return { content: result.content.map(({ text }) => ({ type: 'text' as const, text })) };
      } catch (error) {
        if (error instanceof McpError) throw new ProtocolError(error.code, error.message, error.data);
        throw error;
      }
    });
    return mcp;
  }, { onerror });
}
