import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_INVALID_REQUEST,
  ERROR_METHOD_NOT_FOUND,
  ERROR_PARSE,
  ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSIONS,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  NEWEST_LEGACY_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  completeResult,
  discoverFields,
  httpStatusFor,
  isModernRequest,
  isSupportedProtocolVersion,
  negotiateLegacyVersion,
  requestedProtocolVersion,
  unsupportedVersionError,
} from '../src/mcp/protocol.js';

const INFO = { name: 'mcp-video-editing', version: '9.9.9' };

const modern = (version: string, method = 'tools/list') => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params: { _meta: { [META_PROTOCOL_VERSION]: version } },
});

test('initialize echoes a legacy version the server speaks', () => {
  for (const version of LEGACY_PROTOCOL_VERSIONS) assert.equal(negotiateLegacyVersion(version), version);
  // Versiunea pe care serverul vechi o răspundea mereu rămâne acceptată.
  assert.equal(negotiateLegacyVersion('2024-11-05'), '2024-11-05');
});

test('initialize falls back to the newest legacy version for anything else', () => {
  assert.equal(negotiateLegacyVersion('1999-01-01'), NEWEST_LEGACY_VERSION);
  assert.equal(negotiateLegacyVersion(undefined), NEWEST_LEGACY_VERSION);
  assert.equal(negotiateLegacyVersion(42), NEWEST_LEGACY_VERSION);
  // 2026-07-28 nu are initialize: un client care îl cere totuși primește o versiune cu handshake.
  assert.equal(negotiateLegacyVersion('2026-07-28'), NEWEST_LEGACY_VERSION);
});

test('a modern request carries its version in params._meta', () => {
  assert.equal(requestedProtocolVersion(modern('2026-07-28')), '2026-07-28');
  assert.equal(isModernRequest(modern('2026-07-28')), true);
  assert.equal(isModernRequest(modern('2025-06-18')), false);
});

test('requests without _meta are legacy, not errors', () => {
  for (const body of [null, undefined, 'x', [], {}, { params: null }, { params: { _meta: 5 } }, { params: { _meta: {} } }]) {
    assert.equal(requestedProtocolVersion(body), undefined);
    assert.equal(isModernRequest(body), false);
  }
});

test('every advertised version is supported and unknown ones are not', () => {
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) assert.equal(isSupportedProtocolVersion(version), true);
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2026-07-28'));
  assert.equal(isSupportedProtocolVersion('2030-01-01'), false);
});

test('an unknown version produces the spec error with the supported list', () => {
  const error = unsupportedVersionError('2030-01-01');
  assert.equal(error.code, ERROR_UNSUPPORTED_PROTOCOL_VERSION);
  assert.equal(error.code, -32022);
  assert.deepEqual(error.data, { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: '2030-01-01' });
});

test('completeResult adds resultType, server identity and cache hints without dropping fields', () => {
  const plain = completeResult({ tools: [1, 2] }, INFO);
  assert.deepEqual(plain.tools, [1, 2]);
  assert.equal(plain.resultType, 'complete');
  assert.deepEqual(plain._meta, { [META_SERVER_INFO]: INFO });
  assert.equal('ttlMs' in plain, false);

  const cached = completeResult({ tools: [] }, INFO, { ttlMs: 1000, cacheScope: 'private' });
  assert.equal(cached.ttlMs, 1000);
  assert.equal(cached.cacheScope, 'private');

  const kept = completeResult({ resultType: 'partial', _meta: { mine: true } }, INFO);
  assert.equal(kept.resultType, 'partial');
  assert.deepEqual(kept._meta, { mine: true, [META_SERVER_INFO]: INFO });
});

test('discover lists every supported version and the tools capability', () => {
  const fields = discoverFields('reguli');
  assert.deepEqual(fields.supportedVersions, [...SUPPORTED_PROTOCOL_VERSIONS]);
  assert.deepEqual(fields.capabilities, { tools: { listChanged: false } });
  assert.equal(fields.instructions, 'reguli');
});

test('http status: 400 for a broken request or version, 404 only for a modern unknown method', () => {
  assert.equal(httpStatusFor({}, undefined), 200);
  assert.equal(httpStatusFor({}, ERROR_PARSE), 400);
  assert.equal(httpStatusFor({}, ERROR_INVALID_REQUEST), 400);
  assert.equal(httpStatusFor(modern('2030-01-01'), ERROR_UNSUPPORTED_PROTOCOL_VERSION), 400);
  assert.equal(httpStatusFor(modern('2026-07-28', 'nope'), ERROR_METHOD_NOT_FOUND), 404);
  // Clienții vechi primesc în continuare 200 cu eroarea JSON-RPC în corp.
  assert.equal(httpStatusFor({ jsonrpc: '2.0', id: 1, method: 'nope' }, ERROR_METHOD_NOT_FOUND), 200);
  assert.equal(httpStatusFor({}, -32602), 200);
});
