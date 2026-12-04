// Autorizarea cererilor MCP. Fără Express și fără config, ca testele să o
// încarce direct. Două surse de tokenuri:
//   - CRON_SECRET: tokenul unic de până acum, cu acces complet;
//   - MCP_TOKENS: listă JSON de tokenuri cu nume și permisiuni, de exemplu
//     [{"name":"raluca","token":"<minim 24 de caractere>","scopes":["media:read","media:write"]}]
// Amândouă pot fi active în același timp: așa se rotește un token fără pauză
// (adaugi tokenul nou, muți clientul pe el, îl scoți pe cel vechi).
//
// Niciun mesaj de eroare de aici nu conține valoarea unui token.

import { createHash, timingSafeEqual } from 'node:crypto';
import { ALL_SCOPES } from './policy.js';
import type { GrantedScopes } from './policy.js';

export const MIN_TOKEN_LENGTH = 24;
export const LEGACY_PRINCIPAL = 'cron-secret';
export const ANONYMOUS_PRINCIPAL = 'anonim';

export interface TokenEntry {
  name: string;
  token: string;
  scopes: GrantedScopes;
}

export interface Principal {
  name: string;
  scopes: GrantedScopes;
}

export interface AuthEnv {
  CRON_SECRET?: string | undefined;
  MCP_TOKENS?: string | undefined;
  MCP_ALLOW_UNAUTHENTICATED?: string | undefined;
  NODE_ENV?: string | undefined;
  RENDER?: string | undefined;
}

export interface AuthConfig {
  tokens: TokenEntry[];
  // true doar când nu există niciun token și serverul nu e în producție (sau
  // MCP_ALLOW_UNAUTHENTICATED=true): cererile trec fără Authorization.
  anonymous: boolean;
  // De scris în log la pornire. Nu conțin valori de tokenuri.
  warnings: string[];
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SCOPE_HELP = `${ALL_SCOPES.join(', ')} sau "*" pentru acces complet`;

function parseScopes(value: unknown, where: string): GrantedScopes {
  const valid: readonly string[] = ALL_SCOPES;
  const list: unknown = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(list)) {
    throw new AuthConfigError(`${where}: lipsește "scopes". Scrie o listă din ${SCOPE_HELP}.`);
  }
  const scopes: string[] = [];
  for (const raw of list) {
    const scope = typeof raw === 'string' ? raw.trim() : '';
    if (scope === '*') return null;
    if (!valid.includes(scope)) {
      // O valoare lungă pusă aici din greșeală poate fi chiar tokenul: nu o afișăm.
      const shown = scope && scope.length <= 20 ? `"${scope}"` : 'o valoare care nu e scope';
      throw new AuthConfigError(`${where}: "scopes" conține ${shown}. Valide: ${SCOPE_HELP}.`);
    }
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  if (scopes.length === 0) {
    throw new AuthConfigError(`${where}: "scopes" e gol. Scrie cel puțin unul din ${SCOPE_HELP}.`);
  }
  return scopes;
}

// MCP_TOKENS -> lista de tokenuri. Gol sau lipsă = nicio intrare. Orice altceva
// decât o listă validă aruncă AuthConfigError, iar serverul nu pornește: mai bine
// un deploy eșuat (Render îl păstrează pe cel vechi) decât permisiuni ghicite.
export function parseTokenList(raw: string | undefined): TokenEntry[] {
  const text = (raw ?? '').trim();
  if (!text) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AuthConfigError(
      'MCP_TOKENS nu este JSON valid. Forma: [{"name":"...","token":"...","scopes":["media:read"]}]',
    );
  }
  if (!Array.isArray(parsed)) throw new AuthConfigError('MCP_TOKENS trebuie să fie o listă JSON.');

  const entries: TokenEntry[] = [];
  parsed.forEach((item: unknown, index: number) => {
    const position = `MCP_TOKENS[${index}]`;
    if (!isRecord(item)) throw new AuthConfigError(`${position} trebuie să fie un obiect.`);

    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) throw new AuthConfigError(`${position}: lipsește "name".`);
    const where = `${position} ("${name}")`;
    if (name === LEGACY_PRINCIPAL || name === ANONYMOUS_PRINCIPAL) {
      throw new AuthConfigError(`${where}: numele e rezervat, alege altul.`);
    }
    if (entries.some((entry) => entry.name === name)) {
      throw new AuthConfigError(`${where}: numele apare de două ori.`);
    }

    const token = typeof item.token === 'string' ? item.token : '';
    if (token.length < MIN_TOKEN_LENGTH || token !== token.trim()) {
      throw new AuthConfigError(
        `${where}: "token" trebuie să aibă cel puțin ${MIN_TOKEN_LENGTH} de caractere, fără spații la capete.`,
      );
    }
    if (entries.some((entry) => entry.token === token)) {
      throw new AuthConfigError(`${where}: același token e folosit de două intrări.`);
    }

    entries.push({ name, token, scopes: parseScopes(item.scopes, where) });
  });
  return entries;
}

export function buildAuthConfig(env: AuthEnv): AuthConfig {
  const warnings: string[] = [];
  const tokens = parseTokenList(env.MCP_TOKENS);

  // Luat exact cum e, fără trim: un secret existent trebuie să se potrivească la fel ca înainte.
  const legacy = env.CRON_SECRET ?? '';
  if (legacy) {
    if (tokens.some((entry) => entry.token === legacy)) {
      throw new AuthConfigError('CRON_SECRET și o intrare din MCP_TOKENS au aceeași valoare. Folosește valori diferite.');
    }
    tokens.push({ name: LEGACY_PRINCIPAL, token: legacy, scopes: null });
    if (legacy.length < MIN_TOKEN_LENGTH) {
      warnings.push(
        `CRON_SECRET are sub ${MIN_TOKEN_LENGTH} de caractere. Înlocuiește-l cu unul lung, generat aleator.`,
      );
    }
  }

  if (tokens.length > 0) return { tokens, anonymous: false, warnings };

  const production = env.NODE_ENV === 'production' || Boolean(env.RENDER);
  if (production && env.MCP_ALLOW_UNAUTHENTICATED !== 'true') {
    throw new AuthConfigError(
      'Niciun token MCP configurat în producție. Setează CRON_SECRET sau MCP_TOKENS. ' +
        'Dacă vrei intenționat un server deschis, setează MCP_ALLOW_UNAUTHENTICATED=true.',
    );
  }
  warnings.push('Niciun token MCP configurat: /api/mcp acceptă cereri fără Authorization.');
  return { tokens, anonymous: true, warnings };
}

// „Bearer <token>”, cu schema scrisă oricum. Tokenul e luat exact cum vine.
export function bearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^bearer (.+)$/i.exec(authorization);
  return match?.[1] ?? null;
}

function sha256(value: string): Uint8Array {
  return createHash('sha256').update(value).digest();
}

export type AuthOutcome = { ok: true; principal: Principal } | { ok: false };

export function authenticate(config: AuthConfig, authorization: string | undefined): AuthOutcome {
  if (config.anonymous) return { ok: true, principal: { name: ANONYMOUS_PRINCIPAL, scopes: null } };

  const presented = bearerToken(authorization);
  if (presented === null) return { ok: false };

  // Comparație în timp constant pe hash-uri (aceeași lungime), fără ieșire la
  // prima potrivire: durata răspunsului nu spune nimic despre token.
  const digest = sha256(presented);
  let match: TokenEntry | undefined;
  for (const entry of config.tokens) {
    if (timingSafeEqual(digest, sha256(entry.token))) match = entry;
  }
  return match ? { ok: true, principal: { name: match.name, scopes: match.scopes } } : { ok: false };
}
