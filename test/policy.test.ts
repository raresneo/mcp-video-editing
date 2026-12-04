import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../src/mcp/tools.js';
import {
  ALL_SCOPES,
  TOOL_ALIASES,
  TOOL_POLICY,
  decorateTools,
  deniedMessage,
  hasScope,
  isCanonicalToolName,
  isToolAllowed,
  policiesWithoutTool,
  resolveToolName,
  toolsWithoutPolicy,
} from '../src/mcp/policy.js';

const names = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name).sort();

test('tools.ts and the policy table name exactly the same tools', () => {
  assert.deepEqual(toolsWithoutPolicy(TOOLS), []);
  assert.deepEqual(policiesWithoutTool(TOOLS), []);
  assert.deepEqual(names(TOOLS), Object.keys(TOOL_POLICY).sort());
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
});

test('the two names production answered with "tool necunoscut" are real tools', () => {
  assert.equal(resolveToolName('trim_clip'), 'trim_clip');
  assert.equal(resolveToolName('normalize_for_platform'), 'normalize_for_platform');
});

test('the names the old router knew still work, as aliases that are not advertised', () => {
  assert.equal(resolveToolName('trim_video'), 'trim_clip');
  assert.equal(resolveToolName('normalize_platform'), 'normalize_for_platform');
  const advertised = TOOLS.map((tool) => tool.name);
  for (const [alias, target] of Object.entries(TOOL_ALIASES)) {
    assert.ok(isCanonicalToolName(target), `${alias} points to a real tool`);
    assert.equal(advertised.includes(alias), false);
    assert.equal(isCanonicalToolName(alias), false);
  }
});

test('unknown names and object prototype keys are not tools', () => {
  for (const name of ['', 'nope', 'TRIM_CLIP', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.equal(resolveToolName(name), undefined, name);
    assert.equal(isCanonicalToolName(name), false, name);
  }
  for (const name of [undefined, null, 42, {}, ['trim_clip']]) assert.equal(resolveToolName(name), undefined);
});

test('scopes: null and * mean full access, anything else must be granted', () => {
  for (const scope of ALL_SCOPES) {
    assert.equal(hasScope(null, scope), true);
    assert.equal(hasScope(['*'], scope), true);
    assert.equal(hasScope([], scope), false);
    assert.equal(hasScope([scope], scope), true);
  }
  assert.equal(hasScope(['media:read'], 'media:write'), false);
  assert.equal(hasScope(['media:read', 'media:write'], 'ai:generate'), false);
});

test('paid music generation sits alone behind ai:generate', () => {
  const paid = Object.entries(TOOL_POLICY).filter(([, policy]) => policy.scope === 'ai:generate').map(([name]) => name);
  assert.deepEqual(paid, ['generate_music']);
  assert.equal(isToolAllowed(['media:read', 'media:write'], 'generate_music'), false);
  assert.equal(isToolAllowed(['ai:generate'], 'generate_music'), true);
  assert.equal(isToolAllowed(['ai:generate'], 'trim_clip'), false);
});

test('only the two tools that just read the database are marked read-only', () => {
  const readOnly = Object.entries(TOOL_POLICY).filter(([, policy]) => policy.annotations.readOnlyHint).map(([name]) => name).sort();
  assert.deepEqual(readOnly, ['get_job_status', 'list_audio_library']);
  for (const name of readOnly) assert.equal(TOOL_POLICY[name as 'get_job_status'].scope, 'media:read');
  // Nimic din acest server nu șterge și nu suprascrie: fiecare job scrie un fișier nou.
  for (const policy of Object.values(TOOL_POLICY)) assert.notEqual(policy.annotations.destructiveHint, true);
});

test('tools/list for full access lists every tool with a title and annotations', () => {
  const listed = decorateTools(TOOLS, null);
  assert.deepEqual(names(listed), names(TOOLS));
  for (const tool of listed) {
    const annotations = tool.annotations as Record<string, unknown>;
    assert.equal(typeof tool.title, 'string');
    assert.equal(annotations.title, tool.title);
    assert.equal(typeof annotations.readOnlyHint, 'boolean');
    assert.equal(typeof annotations.openWorldHint, 'boolean');
    assert.ok(tool.inputSchema, 'schema is kept');
    assert.equal(typeof tool.description, 'string');
  }
});

test('tools/list is filtered by the scopes of the token', () => {
  assert.deepEqual(names(decorateTools(TOOLS, ['media:read'])), ['get_job_status', 'list_audio_library']);
  assert.deepEqual(names(decorateTools(TOOLS, ['ai:generate'])), ['generate_music']);
  const editor = names(decorateTools(TOOLS, ['media:read', 'media:write']));
  assert.equal(editor.includes('generate_music'), false);
  assert.equal(editor.length, TOOLS.length - 1);
  assert.deepEqual(decorateTools(TOOLS, []), []);
});

test('a tool without a policy is listed to nobody and reported', () => {
  const withExtra = [...TOOLS, { name: 'auto_caption', description: 'x', inputSchema: { type: 'object' } }];
  assert.equal(names(decorateTools(withExtra, null)).includes('auto_caption'), false);
  assert.deepEqual(toolsWithoutPolicy(withExtra), ['auto_caption']);
  assert.deepEqual(policiesWithoutTool(TOOLS.filter((tool) => tool.name !== 'trim_clip')), ['trim_clip']);
});

test('decorating does not change tools.ts', () => {
  const before = JSON.stringify(TOOLS);
  decorateTools(TOOLS, null);
  assert.equal(JSON.stringify(TOOLS), before);
  assert.equal('annotations' in TOOLS[0]!, false);
});

test('the refusal names the token, the scope and the tool', () => {
  const message = deniedMessage('generate_music', 'raluca');
  assert.match(message, /raluca/);
  assert.match(message, /ai:generate/);
  assert.match(message, /generate_music/);
});
