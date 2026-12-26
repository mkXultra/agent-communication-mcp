// Agent Communication MCP Server - the version this process runs as
// The one source of the version: `../package.json` from `dist/version.js` is the published package's package.json
// (the same import `src/index.ts` makes for serverInfo), so a release changes the version in one place.

import { version } from '../package.json';

/** The HTTP and WebSocket User-Agent every request to the cloud API carries. */
export const USER_AGENT = `agent-communication-mcp/${version}`;
