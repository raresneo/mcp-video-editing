import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANONYMOUS_PRINCIPAL,
  AuthConfigError,
  LEGACY_PRINCIPAL,
  MIN_TOKEN_LENGTH,
  authenticate,
  bearerToken,
  buildAuthConfig,
  parseTokenList,
} from '../src/mcp/auth.js';

const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);
const SECRET = `S3CRET-${'x'.repeat(30)}`;
const list = (entries: unknown[]) => JSON.stringify(entries);

test('MCP_TOKENS empty or missing gives no tokens', () => {
  assert.deepEqual(parseTokenList(undefined), []);
  assert.deepEqual(parseTokenList(''), []);
  assert.deepEqual(parseTokenList('   '), []);
});

test('a valid list is parsed, scopes are checked and * means full access', () => {
  const tokens = parseTokenList(list([
    { name: 'raluca', token: TOKEN_A, scopes: ['media:read', 'media:write', 'media:read'] },
    { name: 'clickup', token: TOKEN_B, scopes: '*' },
  ]));
  assert.deepEqual(tokens, [
    { name: 'raluca', token: TOKEN_A, scopes: ['media:read', 'media:write'] },
    { name: 'clickup', token: TOKEN_B, scopes: null },
  ]);
  assert.deepEqual(parseTokenList(list([{ name: 'x', token: TOKEN_A, scopes: 'media:read, ai:generate' }]))[0]!.scopes,
    ['media:read', 'ai:generate']);
  assert.equal(parseTokenList(list([{ name: 'x', token: TOKEN_A, scopes: ['media:read', '*'] }]))[0]!.scopes, null);
});

test('invalid lists are refused and the message never contains a token', () => {
  const bad: string[] = [
    'not json',
    '{}',
    '"text"',
    list([1]),
    list([{ token: SECRET, scopes: '*' }]),
    list([{ name: '  ', token: SECRET, scopes: '*' }]),
    list([{ name: 'a', token: 'short', scopes: '*' }]),
    list([{ name: 'a', token: ` ${SECRET}`, scopes: '*' }]),
    list([{ name: 'a', scopes: '*' }]),
    list([{ name: 'a', token: SECRET }]),
    list([{ name: 'a', token: SECRET, scopes: [] }]),
    list([{ name: 'a', token: SECRET, scopes: ['admin'] }]),
    list([{ name: 'a', token: SECRET, scopes: [SECRET] }]),
    list([{ name: 'a', token: SECRET, scopes: 5 }]),
    list([{ name: 'a', token: SECRET, scopes: '*' }, { name: 'a', token: TOKEN_A, scopes: '*' }]),
    list([{ name: 'a', token: SECRET, scopes: '*' }, { name: 'b', token: SECRET, scopes: '*' }]),
    list([{ name: LEGACY_PRINCIPAL, token: SECRET, scopes: '*' }]),
    list([{ name: ANONYMOUS_PRINCIPAL, token: SECRET, scopes: '*' }]),
  ];
  for (const raw of bad) {
    assert.throws(
      () => parseTokenList(raw),
      (error: unknown) => {
        assert.ok(error instanceof AuthConfigError, raw);
        const message = (error as AuthConfigError).message;
        assert.equal(message.includes(SECRET), false, 'token leaked in the message');
        assert.equal(message.includes(TOKEN_A), false, 'token leaked in the message');
        return true;
      },
    );
  }
});

test('production without any token refuses to start', () => {
  assert.throws(() => buildAuthConfig({ NODE_ENV: 'production' }), AuthConfigError);
  // Render setează RENDER pe orice serviciu, chiar dacă NODE_ENV lipsește.
  assert.throws(() => buildAuthConfig({ RENDER: 'true' }), AuthConfigError);
  assert.throws(() => buildAuthConfig({ NODE_ENV: 'production', CRON_SECRET: '', MCP_TOKENS: '' }), AuthConfigError);
  assert.throws(() => buildAuthConfig({ NODE_ENV: 'production', MCP_ALLOW_UNAUTHENTICATED: 'yes' }), AuthConfigError);
});

test('an open server in production needs the explicit switch, and says so', () => {
  const config = buildAuthConfig({ NODE_ENV: 'production', MCP_ALLOW_UNAUTHENTICATED: 'true' });
  assert.equal(config.anonymous, true);
  assert.equal(config.warnings.length, 1);
});

test('outside production no token means anonymous full access, like before', () => {
  const config = buildAuthConfig({});
  assert.equal(config.anonymous, true);
  assert.deepEqual(config.tokens, []);
  const who = authenticate(config, undefined);
  assert.deepEqual(who, { ok: true, principal: { name: ANONYMOUS_PRINCIPAL, scopes: null } });
});

test('CRON_SECRET keeps working as the full access token', () => {
  const config = buildAuthConfig({ NODE_ENV: 'production', CRON_SECRET: SECRET });
  assert.equal(config.anonymous, false);
  assert.deepEqual(config.warnings, []);
  assert.deepEqual(authenticate(config, `Bearer ${SECRET}`), {
    ok: true,
    principal: { name: LEGACY_PRINCIPAL, scopes: null },
  });
});

test('a short CRON_SECRET still works, exactly as typed, but is flagged', () => {
  const short = 'parola mea 1';
  assert.ok(short.length < MIN_TOKEN_LENGTH);
  const config = buildAuthConfig({ NODE_ENV: 'production', CRON_SECRET: short });
  assert.equal(config.warnings.length, 1);
  assert.equal(config.warnings[0]!.includes(short), false, 'the warning must not print the secret');
  assert.equal(authenticate(config, `Bearer ${short}`).ok, true);
  assert.equal(authenticate(config, 'Bearer parola').ok, false);
});

test('the same value in CRON_SECRET and MCP_TOKENS is refused', () => {
  assert.throws(
    () => buildAuthConfig({ CRON_SECRET: SECRET, MCP_TOKENS: list([{ name: 'a', token: SECRET, scopes: ['media:read'] }]) }),
    (error: unknown) => error instanceof AuthConfigError && !error.message.includes(SECRET),
  );
});

test('an invalid MCP_TOKENS stops the config instead of being ignored', () => {
  assert.throws(() => buildAuthConfig({ CRON_SECRET: SECRET, MCP_TOKENS: 'not json' }), AuthConfigError);
});

test('each token authenticates as its own name with its own scopes', () => {
  const config = buildAuthConfig({
    NODE_ENV: 'production',
    CRON_SECRET: SECRET,
    MCP_TOKENS: list([
      { name: 'raluca', token: TOKEN_A, scopes: ['media:read', 'media:write'] },
      { name: 'statusuri', token: TOKEN_B, scopes: ['media:read'] },
    ]),
  });
  assert.deepEqual(config.tokens.map((entry) => entry.name), ['raluca', 'statusuri', LEGACY_PRINCIPAL]);
  assert.deepEqual(authenticate(config, `Bearer ${TOKEN_A}`), {
    ok: true,
    principal: { name: 'raluca', scopes: ['media:read', 'media:write'] },
  });
  assert.deepEqual(authenticate(config, `Bearer ${TOKEN_B}`), {
    ok: true,
    principal: { name: 'statusuri', scopes: ['media:read'] },
  });
  assert.deepEqual(authenticate(config, `Bearer ${SECRET}`), {
    ok: true,
    principal: { name: LEGACY_PRINCIPAL, scopes: null },
  });
});

test('wrong, missing or malformed credentials are refused', () => {
  const config = buildAuthConfig({ NODE_ENV: 'production', CRON_SECRET: SECRET });
  for (const header of [undefined, '', 'Bearer', 'Bearer ', `Basic ${SECRET}`, SECRET, `Bearer ${SECRET}x`, `Bearer x${SECRET}`,
    `Bearer ${SECRET.slice(0, -1)}`, `Bearer ${SECRET.toLowerCase()}`, `Bearer  ${SECRET}`]) {
    assert.deepEqual(authenticate(config, header), { ok: false }, String(header));
  }
});

test('the Bearer scheme is matched in any letter case', () => {
  assert.equal(bearerToken('Bearer abc'), 'abc');
  assert.equal(bearerToken('bearer abc'), 'abc');
  assert.equal(bearerToken('BEARER abc def'), 'abc def');
  assert.equal(bearerToken('Token abc'), null);
  assert.equal(bearerToken(undefined), null);
  const config = buildAuthConfig({ CRON_SECRET: SECRET });
  assert.equal(authenticate(config, `bearer ${SECRET}`).ok, true);
});
