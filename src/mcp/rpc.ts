// Dispecerul JSON-RPC al serverului MCP și adaptorul HTTP. Fără Express, fără
// Supabase și fără ffmpeg: runTool vine din afară, deci test/rpc.test.ts rulează
// tot fluxul cu un runTool fals.

import {
  ERROR_INTERNAL,
  ERROR_INVALID_PARAMS,
  ERROR_INVALID_REQUEST,
  ERROR_METHOD_NOT_FOUND,
  completeResult,
  discoverFields,
  httpStatusFor,
  isRecord,
  isSupportedProtocolVersion,
  negotiateLegacyVersion,
  requestedProtocolVersion,
  unsupportedVersionError,
} from './protocol.js';
import type { CacheHints, ServerInfo } from './protocol.js';
import { TOOL_POLICY, decorateTools, deniedMessage, isToolAllowed, resolveToolName } from './policy.js';
import type { CanonicalToolName, ToolDefinition } from './policy.js';
import { authenticate } from './auth.js';
import type { AuthConfig, Principal } from './auth.js';

// Clienții MCP construiesc prefixul tool-urilor din acest nume (în ClickUp apar
// ca mcp_video_editing__concat_clips), iar skill-urile le cheamă cu acel prefix.
// Numele nu se schimbă niciodată. Versiunea se mișcă liber și arată, din client
// sau din /health, ce build e live.
export const SERVER_INFO: ServerInfo = { name: 'mcp-video-editing', version: '1.2.0' };

// Trimise la initialize și server/discover, ca fiecare client să pornească cu
// regulile casei fără ca fiecare prompt să le repete.
export const SERVER_INSTRUCTIONS = [
  'Editare video și imagine pe server (ffmpeg și sharp), din surse date ca URL public.',
  'Tool-urile de editare sunt asincrone: întorc job_id, apoi chemi get_job_status până când status e completed (output_url e fișierul final) sau failed (error spune de ce).',
  'Sursa nu e modificată niciodată: fiecare job scrie un fișier nou.',
  'Trimite idempotency_key când reîncerci același apel: primești jobul existent, nu unul nou.',
  'add_audio scoate implicit sunetul original al clipului; trimite mute_original=false ca să-l păstrezi.',
  'apply_video_effects întoarce un clip fără sunet: muzica se pune după, cu add_audio.',
  'generate_music costă bani (Vertex AI Lyria): caută întâi o piesă potrivită cu list_audio_library.',
].join(' ');

// Lista de tool-uri depinde de permisiunile tokenului, deci o poate ține în
// cache doar clientul acela, niciodată un proxy comun.
const LIST_CACHE: CacheHints = { ttlMs: 5 * 60 * 1000, cacheScope: 'private' };

export interface RpcLogger {
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface RpcDeps {
  tools: readonly ToolDefinition[];
  runTool: (name: CanonicalToolName, args: Record<string, unknown>) => Promise<unknown>;
  serverInfo?: ServerInfo;
  instructions?: string;
  log?: RpcLogger;
}

export type RpcId = string | number | null;

export interface RpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export type RpcResponse =
  | { jsonrpc: '2.0'; id: RpcId; result: Record<string, unknown> }
  | { jsonrpc: '2.0'; id: RpcId; error: RpcErrorBody };

type Outcome = { result: Record<string, unknown>; cache?: CacheHints } | { error: RpcErrorBody };

// Verificare minimă înainte să se creeze jobul: doar câmpurile marcate required
// în schema anunțată, și doar prezența lor (o listă cerută trebuie să fie o listă
// nevidă). Tipurile fine nu sunt verificate aici: un apel care mergea ieri merge
// și azi. Întoarce textul problemei sau null.
export function argumentProblem(inputSchema: unknown, args: Record<string, unknown>): string | null {
  if (!isRecord(inputSchema) || !Array.isArray(inputSchema.required)) return null;
  const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  const missing: string[] = [];

  for (const key of inputSchema.required) {
    if (typeof key !== 'string') continue;
    const value = args[key];
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      missing.push(key);
      continue;
    }
    const property = properties[key];
    if (isRecord(property) && property.type === 'array' && (!Array.isArray(value) || value.length === 0)) {
      return `argumentul ${key} trebuie să fie o listă cu cel puțin un element.`;
    }
  }

  if (missing.length === 0) return null;
  return missing.length === 1
    ? `lipsește argumentul obligatoriu ${missing[0]}.`
    : `lipsesc argumentele obligatorii ${missing.join(', ')}.`;
}

function textResult(text: string, isError = false): Record<string, unknown> {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

// Ce întoarce un handler devine un singur bloc de text cu JSON. Un handler care
// întoarce deja forma MCP ({ content: [...] }) trece neschimbat, ca să nu mai
// apară JSON împachetat în JSON.
export function toToolResult(out: unknown): Record<string, unknown> {
  if (isRecord(out) && Array.isArray(out.content)) return out;
  return textResult(JSON.stringify(out ?? null));
}

export function createRpcHandler(deps: RpcDeps) {
  const serverInfo = deps.serverInfo ?? SERVER_INFO;
  const instructions = deps.instructions ?? SERVER_INSTRUCTIONS;

  // Erorile de protocol (tool inexistent, parametri lipsă) sunt erori JSON-RPC.
  // Tot ce ține de apel (permisiune, argumente, eșec la crearea jobului) se
  // întoarce ca rezultat cu isError, ca modelul să vadă mesajul și să se corecteze
  // singur. Eșecurile din procesare (descărcare, ffmpeg) apar în get_job_status.
  async function callTool(params: unknown, principal: Principal): Promise<Outcome> {
    if (!isRecord(params) || typeof params.name !== 'string' || params.name === '') {
      return { error: { code: ERROR_INVALID_PARAMS, message: 'Invalid params: tools/call needs a tool name' } };
    }
    const requested = params.name;
    const name = resolveToolName(requested);
    if (!name) return { error: { code: ERROR_INVALID_PARAMS, message: `Unknown tool: ${requested}` } };

    if (!isToolAllowed(principal.scopes, name)) {
      deps.log?.info('tools/call refuzat', name, 'pentru', principal.name);
      return { result: textResult(deniedMessage(name, principal.name), true) };
    }

    const args = params.arguments ?? {};
    if (!isRecord(args)) return { result: textResult(`${name}: arguments trebuie să fie un obiect JSON.`, true) };

    const schema = deps.tools.find((tool) => tool.name === name)?.inputSchema;
    const problem = argumentProblem(schema, args);
    if (problem) return { result: textResult(`${name}: ${problem}`, true) };

    try {
      // Citirile (statusul se cere în buclă) nu umplu logul; restul lasă urmă cu numele tokenului.
      if (!TOOL_POLICY[name].annotations.readOnlyHint) deps.log?.info('tools/call', name, 'de la', principal.name);
      return { result: toToolResult(await deps.runTool(name, args)) };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      deps.log?.error('tool error', name, message);
      return { result: textResult(message, true) };
    }
  }

  // Întoarce null pentru notificări (fără răspuns), altfel răspunsul JSON-RPC.
  return async function handleRpc(body: unknown, principal: Principal): Promise<RpcResponse | null> {
    if (!isRecord(body) || typeof body.method !== 'string' || body.method === '') {
      return { jsonrpc: '2.0', id: null, error: { code: ERROR_INVALID_REQUEST, message: 'Invalid Request' } };
    }
    const method = body.method;

    // Fără id e o notificare: JSON-RPC interzice răspunsul, deci nici nu executăm nimic.
    if (body.id === undefined) return null;
    const id: RpcId = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;

    const reply = (outcome: Outcome): RpcResponse =>
      'error' in outcome
        ? { jsonrpc: '2.0', id, error: outcome.error }
        : { jsonrpc: '2.0', id, result: completeResult(outcome.result, serverInfo, outcome.cache) };

    try {
      const version = requestedProtocolVersion(body);
      if (version !== undefined && !isSupportedProtocolVersion(version)) {
        return reply({ error: unsupportedVersionError(version) });
      }

      switch (method) {
        case 'initialize': {
          const params = isRecord(body.params) ? body.params : {};
          return reply({
            result: {
              protocolVersion: negotiateLegacyVersion(params.protocolVersion),
              capabilities: { tools: { listChanged: false } },
              serverInfo,
              instructions,
            },
          });
        }
        case 'ping':
          return reply({ result: {} });
        case 'server/discover':
          return reply({ result: { ...discoverFields(instructions), serverInfo } });
        case 'tools/list':
          return reply({ result: { tools: decorateTools(deps.tools, principal.scopes) }, cache: LIST_CACHE });
        case 'tools/call':
          return reply(await callTool(body.params, principal));
        default:
          return reply({ error: { code: ERROR_METHOD_NOT_FOUND, message: `Method not found: ${method}` } });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      deps.log?.error('rpc error', method, message);
      return reply({ error: { code: ERROR_INTERNAL, message } });
    }
  };
}

export interface HttpRequestLike {
  method: string;
  authorization: string | undefined;
  body: unknown;
}

export interface HttpResponseLike {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
}

// Tot ce decide ruta /api/mcp, fără Express: metodă, autorizare, status HTTP.
export function createHttpHandler(deps: {
  auth: AuthConfig;
  rpc: (body: unknown, principal: Principal) => Promise<RpcResponse | null>;
}) {
  return async function handleHttp(req: HttpRequestLike): Promise<HttpResponseLike> {
    // Streamable HTTP: un server fără stream răspunde 405 la GET și DELETE, iar
    // clientul rămâne pe POST.
    if (req.method.toUpperCase() !== 'POST') {
      return { status: 405, headers: { Allow: 'POST' }, body: { error: 'method_not_allowed' } };
    }

    const who = authenticate(deps.auth, req.authorization);
    if (!who.ok) {
      return { status: 401, headers: { 'WWW-Authenticate': 'Bearer' }, body: { error: 'unauthorized' } };
    }

    try {
      const response = await deps.rpc(req.body, who.principal);
      if (response === null) return { status: 202, headers: {} };
      const code = 'error' in response ? response.error.code : undefined;
      return { status: httpStatusFor(req.body, code), headers: {}, body: response };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        status: 500,
        headers: {},
        body: { jsonrpc: '2.0', id: null, error: { code: ERROR_INTERNAL, message } },
      };
    }
  };
}
