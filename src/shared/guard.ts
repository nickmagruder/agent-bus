import { timingSafeEqual } from 'node:crypto';
import { PLATFORMS, type Platform } from './platform.ts';

/** Headers the guard needs from an incoming HTTP request. */
export interface GuardInput {
  host: string | undefined;
  origin: string | undefined;
  authorization: string | undefined;
}

export interface GuardOptions {
  port: number;
  tokens: Partial<Record<Platform, string>>;
}

export type GuardResult =
  { ok: true; platform: Platform } | { ok: false; status: 401 | 403; reason: string };

export function allowedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

export function allowedOrigins(port: number): string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/**
 * Rejects anything that isn't a same-machine, authenticated client, and says
 * which platform it is.
 *
 * Host and Origin checks block DNS rebinding (a web page making the browser
 * talk to 127.0.0.1); the MCP spec requires them for local HTTP servers.
 * Non-browser clients usually send no Origin, so Host is the check that
 * always applies. The bearer token stops other local programs, and because
 * each platform has its own token, the caller can't claim another platform.
 */
export function checkRequest(input: GuardInput, options: GuardOptions): GuardResult {
  const local = checkLocal(input, options.port);
  if (!local.ok) return local;
  const platform = platformForBearer(input.authorization, options.tokens);
  if (!platform) {
    return { ok: false, status: 401, reason: 'Missing or invalid bearer token' };
  }
  return { ok: true, platform };
}

/**
 * The Host and Origin checks alone. Only the quota dashboard's two read-only
 * paths (#272) stop here: a browser can't send a platform token.
 */
export function checkLocal(
  input: Pick<GuardInput, 'host' | 'origin'>,
  port: number,
): { ok: true } | { ok: false; status: 403; reason: string } {
  const host = input.host?.toLowerCase();
  if (!host || !allowedHosts(port).includes(host)) {
    return { ok: false, status: 403, reason: 'Host not allowed' };
  }
  if (input.origin !== undefined && !allowedOrigins(port).includes(input.origin.toLowerCase())) {
    return { ok: false, status: 403, reason: 'Origin not allowed' };
  }
  return { ok: true };
}

/** Compares against every configured platform's token (no early exit) and returns the match. */
export function platformForBearer(
  header: string | undefined,
  tokens: Partial<Record<Platform, string>>,
): Platform | undefined {
  const prefix = 'Bearer ';
  if (!header?.startsWith(prefix)) return undefined;
  const given = Buffer.from(header.slice(prefix.length));
  let match: Platform | undefined;
  for (const platform of PLATFORMS) {
    const expected = tokens[platform];
    if (!expected) continue;
    if (tokenEquals(given, expected)) match = platform;
  }
  return match;
}

function tokenEquals(given: Buffer, token: string): boolean {
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
