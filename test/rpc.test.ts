import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../src/mcp/tools.js';
import {
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  argumentProblem,
  createHttpHandler,
  createRpcHandler,
  toToolResult,
} from '../src/mcp/rpc.js';
import { buildAuthConfig } from '../src/mcp/auth.js';
import type { Principal } from '../src/mcp/auth.js';
import { META_PROTOCOL_VERSION, META_SERVER_INFO, SUPPORTED_PROTOCOL_VERSIONS } from '../src/mcp/protocol.js';

const FULL: Principal = { name: 'test', scopes: null };
const READER: Principal = { name: 'statusuri', scopes: ['media:read'] };
const EDITOR: Principal = { name: 'raluca', scopes: ['media:read', 'media:write'] };

const JOB = { job_id: 'job-1', status: 'pending', output_url: null };

function setup() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rpc = createRpcHandler({
    tools: TOOLS,
    runTool: async (name, args) => {
      calls.push({ name, args });
      if (args.video_url === 'boom') throw new Error('ffmpeg a murit');
      if (name === 'list_audio_library') return [{ brand: 'fya', url: 'https://x/a.mp3' }];
      return JOB;
    },
  });
  return { rpc, calls };
}

const req = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: '2.0', id, method, params });
const call = (name: string, args?: unknown) => req('tools/call', { name, arguments: args });

// Rezultatul unui răspuns reușit; pică testul dacă a venit o eroare JSON-RPC.
function resultOf(response: unknown): Record<string, any> {
  const r = response as { result?: Record<string, any>; error?: unknown };
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  assert.ok(r.result);
  return r.result as Record<string, any>;
}
const errorOf = (response: unknown) => (response as { error: { code: number; message: string; data?: any } }).error;
const textOf = (response: unknown): string => resultOf(response).content[0].text;

// Argumente minime valide, construite din schema anunțată.
function minimalArgs(schema: any): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const key of schema.required ?? []) {
    const type = schema.properties?.[key]?.type;
    args[key] = type === 'number' ? 0 : type === 'array' ? ['x'] : type === 'object' ? {} : 'x';
  }
  return args;
}

test('initialize: same server name as before, a version the client asked for, house rules', async () => {
  const { rpc } = setup();
  const result = resultOf(await rpc(req('initialize', { protocolVersion: '2025-06-18' }), FULL));
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.equal(result.serverInfo.name, 'mcp-video-editing');
  assert.equal(result.serverInfo.version, SERVER_INFO.version);
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.equal(result.instructions, SERVER_INSTRUCTIONS);
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result._meta[META_SERVER_INFO], SERVER_INFO);
});

test('initialize: the version the old server always answered is still accepted', async () => {
  const { rpc } = setup();
  assert.equal(resultOf(await rpc(req('initialize', { protocolVersion: '2024-11-05' }), FULL)).protocolVersion, '2024-11-05');
  assert.equal(resultOf(await rpc(req('initialize', { protocolVersion: '2031-01-01' }), FULL)).protocolVersion, '2025-11-25');
  assert.equal(resultOf(await rpc(req('initialize'), FULL)).protocolVersion, '2025-11-25');
});

test('ping answers with an empty result', async () => {
  const { rpc } = setup();
  const result = resultOf(await rpc(req('ping'), FULL));
  assert.equal(result.resultType, 'complete');
  assert.equal('tools' in result, false);
});

test('server/discover describes the server for clients without a handshake', async () => {
  const { rpc } = setup();
  const result = resultOf(await rpc(req('server/discover', { _meta: { [META_PROTOCOL_VERSION]: '2026-07-28' } }), FULL));
  assert.deepEqual(result.supportedVersions, [...SUPPORTED_PROTOCOL_VERSIONS]);
  assert.deepEqual(result.serverInfo, SERVER_INFO);
  assert.equal(result.instructions, SERVER_INSTRUCTIONS);
});

test('a modern request with an unknown version gets -32022 and the supported list', async () => {
  const { rpc, calls } = setup();
  const response = await rpc(req('tools/list', { _meta: { [META_PROTOCOL_VERSION]: '2031-01-01' } }), FULL);
  assert.equal(errorOf(response).code, -32022);
  assert.deepEqual(errorOf(response).data.supported, [...SUPPORTED_PROTOCOL_VERSIONS]);
  assert.equal(calls.length, 0);
});

test('tools/list: the same ten names as before, now with titles, annotations and cache hints', async () => {
  const { rpc } = setup();
  const result = resultOf(await rpc(req('tools/list'), FULL));
  assert.deepEqual(result.tools.map((tool: any) => tool.name), TOOLS.map((tool) => tool.name));
  assert.equal(result.tools.length, 10);
  for (const tool of result.tools) {
    assert.equal(typeof tool.title, 'string');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.ok(tool.inputSchema);
  }
  assert.equal(result.cacheScope, 'private');
  assert.equal(typeof result.ttlMs, 'number');
});

test('tools/list is cut down to what the token may call', async () => {
  const { rpc } = setup();
  const reader = resultOf(await rpc(req('tools/list'), READER)).tools.map((tool: any) => tool.name).sort();
  assert.deepEqual(reader, ['get_job_status', 'list_audio_library']);
  const editor = resultOf(await rpc(req('tools/list'), EDITOR)).tools.map((tool: any) => tool.name);
  assert.equal(editor.includes('generate_music'), false);
  assert.equal(editor.length, 9);
});

test('every advertised tool reaches its handler under its own name', async () => {
  for (const tool of TOOLS) {
    const { rpc, calls } = setup();
    const response = await rpc(call(tool.name, minimalArgs(tool.inputSchema)), FULL);
    assert.equal(resultOf(response).isError, undefined, `${tool.name}: ${JSON.stringify(response)}`);
    assert.deepEqual(calls.map((c) => c.name), [tool.name]);
  }
});

test('trim_clip and normalize_for_platform, the two calls production refused, are routed', async () => {
  const { rpc, calls } = setup();
  const trim = await rpc(call('trim_clip', { video_url: 'https://x/a.mp4', start_s: 0, end_s: 1 }), FULL);
  assert.deepEqual(JSON.parse(textOf(trim)), JOB);
  const normalize = await rpc(call('normalize_for_platform', { media_url: 'https://x/a.mp4', target_format: 'story' }), FULL);
  assert.deepEqual(JSON.parse(textOf(normalize)), JOB);
  assert.deepEqual(calls.map((c) => c.name), ['trim_clip', 'normalize_for_platform']);
});

test('the old names are accepted and run the same handlers', async () => {
  const { rpc, calls } = setup();
  await rpc(call('trim_video', { video_url: 'https://x/a.mp4', start_s: 0, end_s: 1 }), FULL);
  await rpc(call('normalize_platform', { media_url: 'https://x/a.mp4', target_format: 'story' }), FULL);
  assert.deepEqual(calls.map((c) => c.name), ['trim_clip', 'normalize_for_platform']);
  assert.deepEqual(calls[0]!.args, { video_url: 'https://x/a.mp4', start_s: 0, end_s: 1 });
});

test('an unknown tool is a protocol error and nothing runs', async () => {
  const { rpc, calls } = setup();
  for (const name of ['nope', 'constructor', 'toString']) {
    const response = await rpc(call(name, {}), FULL);
    assert.equal(errorOf(response).code, -32602);
    assert.match(errorOf(response).message, new RegExp(name));
  }
  assert.equal(errorOf(await rpc(req('tools/call', {}), FULL)).code, -32602);
  assert.equal(errorOf(await rpc(req('tools/call'), FULL)).code, -32602);
  assert.equal(calls.length, 0);
});

test('missing required arguments are reported before any job is created', async () => {
  const { rpc, calls } = setup();
  const one = await rpc(call('trim_clip', { video_url: 'https://x/a.mp4', start_s: 0 }), FULL);
  assert.equal(resultOf(one).isError, true);
  assert.match(textOf(one), /trim_clip/);
  assert.match(textOf(one), /end_s/);
  const several = await rpc(call('trim_clip', {}), FULL);
  assert.match(textOf(several), /video_url, start_s, end_s/);
  const noArgs = await rpc(call('get_job_status'), FULL);
  assert.match(textOf(noArgs), /job_id/);
  const blank = await rpc(call('generate_music', { prompt: '   ' }), FULL);
  assert.match(textOf(blank), /prompt/);
  assert.equal(calls.length, 0);
});

test('a required list must be a non-empty list', async () => {
  const { rpc, calls } = setup();
  for (const clips of [[], 'https://x/a.mp4', {}]) {
    const response = await rpc(call('concat_clips', { clips }), FULL);
    assert.equal(resultOf(response).isError, true);
    assert.match(textOf(response), /clips/);
  }
  assert.equal(calls.length, 0);
  assert.equal(resultOf(await rpc(call('concat_clips', { clips: ['https://x/a.mp4'] }), FULL)).isError, undefined);
});

test('zero is a value, not a missing argument', () => {
  const schema = TOOLS.find((tool) => tool.name === 'trim_clip')!.inputSchema;
  assert.equal(argumentProblem(schema, { video_url: 'u', start_s: 0, end_s: 0 }), null);
  assert.equal(argumentProblem(undefined, {}), null);
  assert.equal(argumentProblem({ type: 'object' }, {}), null);
  // list_audio_library nu are nimic obligatoriu.
  assert.equal(argumentProblem(TOOLS.find((tool) => tool.name === 'list_audio_library')!.inputSchema, {}), null);
});

test('arguments that are not an object are refused', async () => {
  const { rpc, calls } = setup();
  for (const args of ['text', 5, ['a']]) {
    const response = await rpc(call('list_audio_library', args), FULL);
    assert.equal(resultOf(response).isError, true);
  }
  assert.equal(calls.length, 0);
});

test('a token without the scope gets a readable refusal and nothing runs', async () => {
  const { rpc, calls } = setup();
  const music = await rpc(call('generate_music', { prompt: 'ambient' }), EDITOR);
  assert.equal(resultOf(music).isError, true);
  assert.match(textOf(music), /raluca/);
  assert.match(textOf(music), /ai:generate/);
  const render = await rpc(call('trim_video', { video_url: 'u', start_s: 0, end_s: 1 }), READER);
  assert.equal(resultOf(render).isError, true);
  assert.match(textOf(render), /media:write/);
  assert.equal(calls.length, 0);
  // Ce are voie, merge.
  assert.equal(resultOf(await rpc(call('get_job_status', { job_id: 'j' }), READER)).isError, undefined);
  assert.equal(calls.length, 1);
});

test('a failing tool comes back as an isError result with the real message', async () => {
  const { rpc } = setup();
  const response = await rpc(call('trim_clip', { video_url: 'boom', start_s: 0, end_s: 1 }), FULL);
  assert.equal(resultOf(response).isError, true);
  assert.equal(textOf(response), 'ffmpeg a murit');
});

test('tool output is serialized once: no JSON wrapped in JSON', async () => {
  const { rpc } = setup();
  const library = await rpc(call('list_audio_library', { brand: 'fya' }), FULL);
  assert.deepEqual(JSON.parse(textOf(library)), [{ brand: 'fya', url: 'https://x/a.mp3' }]);
  assert.equal(resultOf(library).content.length, 1);

  const already = { content: [{ type: 'text', text: 'gata' }] };
  assert.deepEqual(toToolResult(already), already);
  assert.deepEqual(toToolResult({ job_id: 'j' }), { content: [{ type: 'text', text: '{"job_id":"j"}' }] });
  assert.deepEqual(toToolResult(undefined), { content: [{ type: 'text', text: 'null' }] });
});

test('notifications get no answer and never run a tool', async () => {
  const { rpc, calls } = setup();
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, FULL), null);
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, FULL), null);
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'trim_clip', arguments: {} } }, FULL), null);
  assert.equal(calls.length, 0);
});

test('a broken request is answered with Invalid Request and a null id', async () => {
  const { rpc } = setup();
  for (const body of [null, undefined, 'x', 5, [], {}, { id: 1 }, { id: 1, method: '' }, { id: 1, method: 7 }, [req('ping')]]) {
    const response = await rpc(body, FULL);
    assert.equal(errorOf(response).code, -32600);
    assert.equal((response as { id: unknown }).id, null);
  }
});

test('an unknown method is Method not found, and the id is echoed', async () => {
  const { rpc } = setup();
  const response = await rpc(req('resources/list', undefined, 'abc'), FULL);
  assert.equal(errorOf(response).code, -32601);
  assert.equal((response as { id: unknown }).id, 'abc');
  assert.equal((await rpc(req('ping', undefined, null), FULL) as { id: unknown }).id, null);
});

// ---- adaptorul HTTP ----

const SECRET = `S3CRET-${'x'.repeat(30)}`;
const TOKEN_READER = 'r'.repeat(32);

function http(env: Parameters<typeof buildAuthConfig>[0] = { NODE_ENV: 'production', CRON_SECRET: SECRET }) {
  const { rpc, calls } = setup();
  return { handle: createHttpHandler({ auth: buildAuthConfig(env), rpc }), calls };
}
// token null = fără header Authorization.
const post = (body: unknown, token: string | null = SECRET) => ({
  method: 'POST',
  authorization: token === null ? undefined : `Bearer ${token}`,
  body,
});

test('http: anything but POST is 405 with Allow, before any auth', async () => {
  const { handle } = http();
  for (const method of ['GET', 'DELETE', 'PUT', 'get']) {
    const response = await handle({ method, authorization: undefined, body: undefined });
    assert.equal(response.status, 405);
    assert.equal(response.headers.Allow, 'POST');
  }
});

test('http: a missing or wrong token is 401 with the same body as before', async () => {
  const { handle, calls } = http();
  for (const token of [null, 'wrong', `${SECRET}x`]) {
    const response = await handle(post(call('trim_clip', { video_url: 'u', start_s: 0, end_s: 1 }), token));
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'unauthorized' });
    assert.equal(response.headers['WWW-Authenticate'], 'Bearer');
  }
  assert.equal(calls.length, 0);
});

test('http: a valid call is 200 with the JSON-RPC answer', async () => {
  const { handle, calls } = http();
  const response = await handle(post(call('trim_clip', { video_url: 'u', start_s: 0, end_s: 1 })));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(textOf(response.body)), JOB);
  assert.equal(calls.length, 1);
});

test('http: a notification is 202 with no body', async () => {
  const { handle } = http();
  const response = await handle(post({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(response.status, 202);
  assert.equal(response.body, undefined);
});

test('http: status codes follow the protocol era of the request', async () => {
  const { handle } = http();
  const modern = { _meta: { [META_PROTOCOL_VERSION]: '2026-07-28' } };
  assert.equal((await handle(post(req('nope')))).status, 200);
  assert.equal((await handle(post(req('nope', modern)))).status, 404);
  assert.equal((await handle(post(req('tools/list', { _meta: { [META_PROTOCOL_VERSION]: '2031-01-01' } })))).status, 400);
  assert.equal((await handle(post({}))).status, 400);
  assert.equal((await handle(post([req('ping')]))).status, 400);
  // O eroare de tool rămâne 200: e un rezultat, nu o eroare de transport.
  assert.equal((await handle(post(call('trim_clip', {})))).status, 200);
});

test('http: a scoped token from MCP_TOKENS sees and runs only its tools', async () => {
  const { handle, calls } = http({
    NODE_ENV: 'production',
    CRON_SECRET: SECRET,
    MCP_TOKENS: JSON.stringify([{ name: 'statusuri', token: TOKEN_READER, scopes: ['media:read'] }]),
  });
  const listed = resultOf((await handle(post(req('tools/list'), TOKEN_READER))).body).tools.map((tool: any) => tool.name).sort();
  assert.deepEqual(listed, ['get_job_status', 'list_audio_library']);
  const refused = await handle(post(call('concat_clips', { clips: ['u'] }), TOKEN_READER));
  assert.equal(refused.status, 200);
  assert.equal(resultOf(refused.body).isError, true);
  assert.match(textOf(refused.body), /statusuri/);
  assert.equal(calls.length, 0);
  // CRON_SECRET rămâne tokenul cu acces complet.
  assert.equal(resultOf((await handle(post(req('tools/list')))).body).tools.length, 10);
});

test('http: local development without any token passes without a header', async () => {
  const { handle } = http({});
  const response = await handle({ method: 'POST', authorization: undefined, body: req('tools/list') });
  assert.equal(response.status, 200);
  assert.equal(resultOf(response.body).tools.length, 10);
});

test('http: an exception in the dispatcher becomes a JSON-RPC 500, never a crash', async () => {
  const handle = createHttpHandler({
    auth: buildAuthConfig({}),
    rpc: async () => {
      throw new Error('surpriză');
    },
  });
  const response = await handle({ method: 'POST', authorization: undefined, body: req('ping') });
  assert.equal(response.status, 500);
  assert.equal(errorOf(response.body).code, -32603);
});
