// Protocolul MCP, partea care nu depinde de nimic: versiuni, coduri de eroare,
// forma răspunsurilor. Fără importuri, ca testele să-l încarce direct.
//
// Serverul vorbește cu două generații de clienți:
//   - cei vechi (2025-11-25 și mai jos) încep cu initialize și primesc versiunea
//     cerută, dacă o știm;
//   - cei noi (2026-07-28) nu mai fac handshake: trimit versiunea pe fiecare
//     cerere, în params._meta, pot chema server/discover, iar o versiune
//     necunoscută primește -32022 ca să reîncerce cu una știută.
// Tot ce se adaugă în răspunsuri e aditiv: clienții vechi nu văd nicio diferență.

export const MODERN_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28'];
export const NEWEST_LEGACY_VERSION = '2025-11-25';
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = [
  NEWEST_LEGACY_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  ...MODERN_PROTOCOL_VERSIONS,
  ...LEGACY_PROTOCOL_VERSIONS,
];

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export const ERROR_PARSE = -32700;
export const ERROR_INVALID_REQUEST = -32600;
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INVALID_PARAMS = -32602;
export const ERROR_INTERNAL = -32603;
export const ERROR_UNSUPPORTED_PROTOCOL_VERSION = -32022;

export interface ServerInfo {
  name: string;
  version: string;
  title?: string;
}

export interface CacheHints {
  ttlMs: number;
  cacheScope: 'public' | 'private';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Versiunea pe care un client nou o declară pe cerere. Clienții vechi nu o
// trimit, deci undefined înseamnă „vechi sau necunoscut”, nu eroare.
export function requestedProtocolVersion(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.params) || !isRecord(body.params._meta)) return undefined;
  const version = body.params._meta[META_PROTOCOL_VERSION];
  return typeof version === 'string' ? version : undefined;
}

export function isSupportedProtocolVersion(version: string): boolean {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(version);
}

export function isModernRequest(body: unknown): boolean {
  const version = requestedProtocolVersion(body);
  return version !== undefined && MODERN_PROTOCOL_VERSIONS.includes(version);
}

// initialize există doar la clienții vechi: întoarcem versiunea cerută dacă o
// vorbim, altfel cea mai nouă dintre cele vechi.
export function negotiateLegacyVersion(requested: unknown): string {
  return typeof requested === 'string' && LEGACY_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : NEWEST_LEGACY_VERSION;
}

export function unsupportedVersionError(requested: string) {
  return {
    code: ERROR_UNSUPPORTED_PROTOCOL_VERSION,
    message: 'Unsupported protocol version',
    data: { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested },
  };
}

// 2026-07-28 cere ca fiecare rezultat să spună resultType și să numească
// serverul în _meta; listele poartă și indicații de cache. Clienții vechi le ignoră.
export function completeResult(
  result: Record<string, unknown>,
  serverInfo: ServerInfo,
  cache?: CacheHints,
): Record<string, unknown> {
  const meta = isRecord(result._meta) ? result._meta : {};
  return {
    ...result,
    resultType: typeof result.resultType === 'string' ? result.resultType : 'complete',
    ...(cache ? { ttlMs: cache.ttlMs, cacheScope: cache.cacheScope } : {}),
    _meta: { ...meta, [META_SERVER_INFO]: serverInfo },
  };
}

// server/discover (obligatoriu din 2026-07-28): versiuni, capabilități, reguli.
export function discoverFields(instructions: string) {
  return {
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: { tools: { listChanged: false } },
    instructions,
  };
}

// Statusul HTTP al unui răspuns JSON-RPC. Clienții noi deosebesc „server nou,
// altă versiune” (400) și „metodă inexistentă” (404) după status plus corpul
// erorii; clienții vechi primesc în continuare 200 cu eroarea JSON-RPC.
export function httpStatusFor(body: unknown, errorCode: number | undefined): number {
  if (errorCode === ERROR_PARSE || errorCode === ERROR_INVALID_REQUEST) return 400;
  if (errorCode === ERROR_UNSUPPORTED_PROTOCOL_VERSION) return 400;
  if (errorCode === ERROR_METHOD_NOT_FOUND && isModernRequest(body)) return 404;
  return 200;
}
