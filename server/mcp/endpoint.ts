import { checkHttpMcpEndpoint, type McpCheckResult } from './doctor.ts';
import { McpSetupError } from './hosts.ts';
import type { McpSession } from './session.ts';

export interface SavedHttpEndpointRecord {
  transport?: 'stdio' | 'http';
  endpoint?: string;
  desktopEndpoint?: string;
  chosenEndpoint?: boolean;
}

export function validateLoopbackMcpEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpSetupError('MCP_ENDPOINT_INVALID', `Invalid MCP endpoint URL: ${rawUrl}`, 400);
  }
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (
    parsed.protocol !== 'http:' ||
    !allowedHosts.has(parsed.hostname.toLowerCase()) ||
    parsed.pathname !== '/mcp' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new McpSetupError(
      'MCP_ENDPOINT_INVALID',
      'Only loopback http://127.0.0.1:<port>/mcp or http://localhost:<port>/mcp endpoints are allowed.',
      400,
    );
  }
  return parsed.toString();
}

export function parseOptionalLoopbackMcpEndpoint(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new McpSetupError('MCP_ENDPOINT_INVALID', 'endpoint must be a string', 400);
  }
  return raw.trim() ? validateLoopbackMcpEndpoint(raw.trim()) : undefined;
}

export function resolveSetupEndpoint(options: {
  transport: 'stdio' | 'http';
  endpoint?: string;
  studioEndpoint?: string;
  sessionEndpoint?: string;
  defaultEndpoint: string;
  saved?: SavedHttpEndpointRecord;
}): { endpoint: string; chosen: boolean } {
  const normalize = (value?: string) => value?.trim().replace(/\/+$/, '') || undefined;
  const requested = normalize(options.endpoint);
  const sessionEndpoint = normalize(options.sessionEndpoint);
  const automatic = sessionEndpoint ?? normalize(options.studioEndpoint) ?? options.defaultEndpoint;
  if (options.transport !== 'http') {
    return { endpoint: requested ?? automatic, chosen: false };
  }
  if (requested) {
    return { endpoint: requested, chosen: requested !== sessionEndpoint };
  }
  const savedEndpoint = options.saved?.transport === 'http' && options.saved.chosenEndpoint
    ? normalize(options.saved.endpoint)
    : undefined;
  if (savedEndpoint) {
    return { endpoint: savedEndpoint, chosen: true };
  }
  return { endpoint: automatic, chosen: false };
}

export async function verifyHttpMcpEndpoint(
  endpoint: string,
  session?: McpSession,
): Promise<McpCheckResult> {
  let target: string;
  try {
    target = validateLoopbackMcpEndpoint(endpoint);
  } catch (error) {
    const setupError = error instanceof McpSetupError ? error : null;
    return {
      ok: false,
      transport: 'http',
      target: endpoint,
      latencyMs: 0,
      code: setupError?.code ?? 'MCP_ENDPOINT_INVALID',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return checkHttpMcpEndpoint(target, { session });
}
