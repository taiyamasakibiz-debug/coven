// 委任で通った呼びかけの、セッションと前置き（書く・コマンドは許可カード付き。MCP は渡さない）
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionKey, sessionParams, toolsServer } from '../coven-bridge.mjs';

const cfgLike = { cwd: '/home/owner/vault', inboxCwd: '/home/owner/.coven-bridge/inbox', settingSources: ['user', 'project', 'local'] };
const sh = toolsServer({ mcp: { path: '/agent/tools/mcp?channel=c_abc23' } }, 'https://coven.test', 'cvb_x');

test('委任: 受付箱のフォルダで、設定は1つも読まない。道具は絞らない。MCP は渡さない', () => {
  const p = sessionParams(false, cfgLike, [sh], true);
  assert.equal(p.cwd, cfgLike.inboxCwd);
  assert.notEqual(p.cwd, cfgLike.cwd);
  assert.deepEqual(p.mcpServers, []);
  assert.deepEqual(p._meta.claudeCode.options, { settingSources: [] });
  assert.deepEqual(p._meta.claudeCode.options.settingSources, []);
  assert.equal(p._meta.claudeCode.options.tools, undefined);
});

test('委任じゃない受付箱は今のまま（受付箱のフォルダ・読む3つ）／主からも今のまま', () => {
  const i = sessionParams(false, cfgLike, [sh]);
  assert.equal(i.cwd, cfgLike.inboxCwd);
  assert.deepEqual(i._meta.claudeCode.options.tools, ['Read', 'Glob', 'Grep']);
  assert.equal(i.mcpServers.length, 0);
  const o = sessionParams(true, cfgLike, [sh], true);
  assert.equal(o.cwd, cfgLike.cwd);
  assert.equal(o.mcpServers.length, 1);
  assert.deepEqual(o._meta.claudeCode.options, { settingSources: ['user', 'project', 'local'] });
});

test('セッションの鍵: 主・委任・受付箱は混ぜない。委任は呼んだ人ごと', () => {
  const k = [sessionKey(true, 'c_1', null), sessionKey(false, 'c_1', null, true, 'a_kuro'), sessionKey(false, 'c_1', null)];
  assert.equal(new Set(k).size, 3);
  assert.equal(sessionKey(false, 'c_1', null), sessionKey(false, 'c_1', null, false, 'a_kuro'));
  assert.notEqual(sessionKey(false, 'c_1', 't', true, 'a_kuro'), sessionKey(false, 'c_1', 't', true, 'a_rune'));
  assert.notEqual(sessionKey(false, 'c_1', 't', true, 'a_kuro'), sessionKey(false, 'c_1', 'u', true, 'a_kuro'));
  assert.equal(sessionKey(false, 'c_1', 't', true, 'a_kuro'), sessionKey(false, 'c_1', 't', true, 'a_kuro'));
});
