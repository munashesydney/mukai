import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { registerMukaiTools, type MukaiMcpServices } from './tools';

export type McpHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

export interface McpOptions extends MukaiMcpServices {
  token: string;
  version?: string;
  /** The configured HTTPS tunnel origin, if the owner exposes custom routes remotely. */
  publicBaseUrl: () => string;
}

const loopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

function hostAllowed(host: string, publicBaseUrl: string) {
  if (loopbackHost.test(host)) return true;
  if (!publicBaseUrl) return false;
  try {
    return new URL(publicBaseUrl).host === host;
  } catch {
    return false;
  }
}

function bearer(value: string | undefined, token: string) {
  const given = Buffer.from(value?.replace(/^Bearer\s+/i, '') || '');
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function deny(
  response: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
) {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify({ error: message }));
}

function sameOrigin(origin: string, host: string) {
  try {
    const source = new URL(origin);
    return (
      ['http:', 'https:'].includes(source.protocol) &&
      source.origin === origin &&
      source.host === host
    );
  } catch {
    return false;
  }
}

/**
 * Owner-only MCP endpoint. Stateless Streamable HTTP: one server and transport
 * per request, authenticated with the same bearer token as the owner API.
 */
export function createMcpHandler(options: McpOptions): McpHandler {
  return async (request, response) => {
    // The API router sets a JSON default before dispatch; MCP negotiates its own.
    response.removeHeader('Content-Type');
    response.removeHeader('Cache-Control');
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname !== '/mcp') return deny(response, 404, 'Not found.');
    const host = request.headers.host || '';
    if (!hostAllowed(host, options.publicBaseUrl()))
      return deny(response, 403, 'MCP host is not configured.');
    const origin = request.headers.origin;
    if (origin && !sameOrigin(origin, host))
      return deny(response, 403, 'Untrusted request origin.');
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      });
      response.end();
      return;
    }
    if (!bearer(request.headers.authorization, options.token))
      return deny(response, 401, 'API authentication required.', { 'WWW-Authenticate': 'Bearer' });
    // Stateless MCP has no server-initiated stream or session to delete.
    if (request.method !== 'POST')
      return deny(response, 405, 'Method not allowed.', { Allow: 'POST' });
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    }
    const server = new McpServer({
      name: 'mukai',
      version: options.version ?? '0.1.0',
    });
    registerMukaiTools(server, options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const close = () => {
      void server.close().catch(() => {});
    };
    response.once('close', close);
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) deny(response, 500, 'The MCP request failed.');
      else response.end();
    }
  };
}
