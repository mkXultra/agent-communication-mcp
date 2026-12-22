#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ToolRegistry } from './server/ToolRegistry.js';
import { ErrorHandler } from './server/ErrorHandler.js';
import { getDataDirectory } from './utils/dataDir.js';
import { fileModeNotice, resolveCloudConfig } from './cloud/index.js';
import { runCli } from './cli/main.js';
import { version } from '../package.json';

async function main() {
  try {
    const toolRegistry = new ToolRegistry(getDataDirectory());
    const info = { name: 'agent-communication', version };
    const onerror = (error: Error) => ErrorHandler.logError(error, 'MCP Server');

    // Handle graceful shutdown
    process.on('SIGINT', async () => {
      console.error('Received SIGINT, shutting down gracefully...');
      try {
        await toolRegistry.shutdown();
        process.exit(0);
      } catch (error) {
        ErrorHandler.logError(error, 'Shutdown');
        process.exit(1);
      }
    });
    
    process.on('SIGTERM', async () => {
      console.error('Received SIGTERM, shutting down gracefully...');
      try {
        await toolRegistry.shutdown();
        process.exit(0);
      } catch (error) {
        ErrorHandler.logError(error, 'Shutdown');
        process.exit(1);
      }
    });
    
    // SDK 2 negotiates both 2026-07-28 and legacy stdio. Keep SDK 1 for
    // file mode and Node 18, which the new SDK does not support.
    if (toolRegistry.cloud && Number(process.versions.node.split('.')[0]) >= 20) {
      const { serveCloudStdio } = await import('./server/cloudStdio.js');
      await toolRegistry.initialize();
      serveCloudStdio(info, toolRegistry, toolRegistry.cloud.api, onerror);
    } else {
      const server = new Server(info, { capabilities: { tools: {} } });
      await toolRegistry.registerAll(server);
      server.onerror = onerror;
      await server.connect(new StdioServerTransport());
    }
    
    console.error('Agent Communication MCP Server started on stdio');
    
    // docs/cloud-architecture.md §5.1: AGENT_COMM_TOKEN selects cloud mode. stderr only: stdout is the MCP stdio channel.
    const cloudConfig = resolveCloudConfig();
    if (cloudConfig) {
      console.error(`Cloud mode: ${cloudConfig.apiUrl}`);
    } else {
      console.error(fileModeNotice());
    }
    
    // The MCP client closed stdin: end the waits in progress (one without a time limit would keep the process alive).
    // Cloud mode also releases the WebSockets it holds for the process lifetime and exits; file mode exits by itself
    // once the file operations under way are done.
    process.stdin.once('end', async () => {
      await toolRegistry.shutdown();
      if (cloudConfig) process.exit(0);
    });
    
  } catch (error) {
    ErrorHandler.logError(error, 'Server startup');
    process.exit(1);
  }
}

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  ErrorHandler.logError({
    reason,
    promise: promise.toString()
  }, 'Unhandled promise rejection');
  process.exit(1);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  ErrorHandler.logError(error, 'Uncaught exception');
  process.exit(1);
});

if (require.main === module) {
  // No arguments: the MCP server (main). `token`, `--help` and `--version` print and exit; see src/cli/main.ts.
  runCli(process.argv.slice(2), { version, startServer: main }).then((exitCode) => {
    if (exitCode !== undefined) process.exitCode = exitCode;
  });
}