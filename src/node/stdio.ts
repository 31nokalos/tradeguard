#!/usr/bin/env node
// MCP over stdio (Claude Desktop, Claude Code, Cursor). Logs go to stderr; stdout is the protocol.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from '../mcp.js';
import { createGuard } from './config.js';

const { guard, logPath, policyPath, hasKey } = createGuard();
if (!hasKey) console.error('[tradeguard] warning: COINGECKO_API_KEY is not set; CoinGecko calls will be rate-limited or rejected.');
console.error(`[tradeguard] stdio MCP server · policy ${policyPath ?? '(defaults)'} · decision log ${logPath}`);
const server = createMcpServer(guard);
await server.connect(new StdioServerTransport());
