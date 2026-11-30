import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readZipEntry, listZipEntries } from '../src/extract.js';
import { RecentKeys } from '../src/dedupe.js';
import { maskSecret, redactSettings, redactText } from '../src/redact.js';
import { buildCleanupScript, matchesProfileProcess } from '../studio/lib/processes.mjs';
import { guardRequest, hostnameOf, injectToken, isAllowedOrigin, tokenMatches } from '../studio/security.mjs';
import { testVision } from '../studio/lib/settings.mjs';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ── 工作台访问控制 ──────────────────────────────────────

const TOKEN = 'test-token-abcdefghijklmnop';

function headers(extra = {}) {
  return { host: '127.0.0.1:7788', 'x-dsh-token': TOKEN, ...extra };
}

test('只接受回环 Host：域名与内网地址一律拒绝', () => {
  assert.equal(hostnameOf('127.0.0.1:7788'), '127.0.0.1');
  assert.equal(hostnameOf('[::1]:7788'), '[::1]');
  assert.equal(hostnameOf('localhost:7788'), 'localhost');

  const rebinding = guardRequest({ method: 'GET', headers: headers({ host: 'evil.example:7788' }), port: 7788, token: TOKEN });
  assert.equal(rebinding.ok, false);
  assert.equal(rebinding.status, 403);

  const lan = guardRequest({ method: 'GET', headers: headers({ host: '192.168.1.5:7788' }), port: 7788, token: TOKEN });
  assert.equal(lan.ok, false);
});

test('没有 token 或 token 不对都拒绝', () => {
  const missing = guardRequest({ method: 'GET', headers: { host: '127.0.0.1:7788' }, port: 7788, token: TOKEN });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 401);

  const wrong = guardRequest({ method: 'GET', headers: headers({ 'x-dsh-token': 'nope' }), port: 7788, token: TOKEN });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 401);

  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('', TOKEN), false);
});

test('跨站 Origin 与跨站请求被拒绝，同源放行', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:7788', 7788), true);
  assert.equal(isAllowedOrigin('http://localhost:7788', 7788), true);
  assert.equal(isAllowedOrigin('', 7788), true);
  assert.equal(isAllowedOrigin('http://evil.example:7788', 7788), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9999', 7788), false);
  assert.equal(isAllowedOrigin('https://127.0.0.1:7788', 7788), false);

  const crossSite = guardRequest({
    method: 'GET',
    headers: headers({ origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' }),
    port: 7788,
    token: TOKEN,
  });
  assert.equal(crossSite.ok, false);

  const sameOrigin = guardRequest({
    method: 'GET',
    headers: headers({ origin: 'http://127.0.0.1:7788', 'sec-fetch-site': 'same-origin' }),
    port: 7788,
    token: TOKEN,
  });
  assert.equal(sameOrigin.ok, true);
});

test('写请求必须是 application/json（挡表单式 CSRF）', () => {
  const form = guardRequest({
    method: 'POST',
    headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }),
    port: 7788,
    token: TOKEN,
  });
  assert.equal(form.ok, false);
  assert.equal(form.status, 415);

  const json = guardRequest({ method: 'POST', headers: headers({ 'content-type': 'application/json' }), port: 7788, token: TOKEN });
  assert.equal(json.ok, true);

  // GET 不要求 content-type
  assert.equal(guardRequest({ method: 'GET', headers: headers(), port: 7788, token: TOKEN }).ok, true);
});

test('token 会被注入到首页 HTML 里，且不会重复注入', () => {
  const page = '<!doctype html><html><head><meta charset="utf-8" /></head><body></body></html>';
  const once = injectToken(page, TOKEN);
  assert.match(once, /<meta name="dsh-token" content="test-token-abcdefghijklmnop" \/>/);
  assert.equal(injectToken(once, TOKEN), once);
});

// ── 密钥脱敏 ────────────────────────────────────────────

test('结构化脱敏只留头尾，且不改原对象', () => {
  const source = {
    personaId: 'linfi',
    vision: { apiKey: 'sk-1234567890abcdef', baseUrl: 'https://api.example/v1' },
    imagegen: { apiKey: 'short', model: 'x' },
    nested: { token: 'abcdefghijklmnop' },
  };
  const masked = redactSettings(source);
  assert.equal(masked.vision.apiKey, 'sk-***ef');
  assert.equal(masked.imagegen.apiKey, '***');
  assert.equal(masked.nested.token, 'abc***op');
  assert.equal(masked.vision.baseUrl, 'https://api.example/v1');
  assert.equal(masked.personaId, 'linfi');
  // 原对象不能被改
  assert.equal(source.vision.apiKey, 'sk-1234567890abcdef');
});

test('文本脱敏覆盖 sk-、Bearer 与 JSON 键值', () => {
  assert.equal(redactText('key=sk-1234567890abcdef'), 'key=sk-***');
  assert.equal(redactText('Authorization: Bearer abcdefghijklmnop123'), 'Authorization: Bearer ***');
  assert.equal(redactText('{"apiKey":"sk-abcdefghijklmnop"}'), '{"apiKey":"***"}');
  assert.equal(redactText('普通日志没有密钥'), '普通日志没有密钥');
});

test('maskSecret 对空值与短值保守处理', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('abc'), '***');
  assert.equal(maskSecret('sk-1234567890'), 'sk-***90');
});

// ── 事件去重 ────────────────────────────────────────────

test('同一个 messageId 只放行一次', () => {
  const keys = new RecentKeys({ ttlMs: 10_000, max: 3 });
  assert.equal(keys.add('m1'), true);
  assert.equal(keys.add('m1'), false);
  assert.equal(keys.add('m2'), true);
  // 没有 id 的消息不去重
  assert.equal(keys.add(''), true);
  assert.equal(keys.add(undefined), true);
});

test('容量上限会淘汰最老的键', () => {
  const keys = new RecentKeys({ ttlMs: 60_000, max: 2 });
  keys.add('a');
  keys.add('b');
  keys.add('c');
  assert.ok(keys.size <= 2);
  assert.equal(keys.add('c'), false);
});

// ── 压缩包上限 ──────────────────────────────────────────

function buildZip({ name = 'a.txt', data = Buffer.from('hi'), method = 8, declaredSize } = {}) {
  const body = method === 8 ? deflateRawSync(data) : data;
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(declaredSize ?? data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(declaredSize ?? data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);

  const centralOffset = local.length + nameBuf.length + body.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBuf.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return Buffer.concat([local, nameBuf, body, central, nameBuf, eocd]);
}

test('正常 zip 仍能解析', () => {
  const zip = buildZip();
  assert.deepEqual(listZipEntries(zip), ['a.txt']);
  assert.equal(readZipEntry(zip, 'a.txt').toString(), 'hi');
});

test('声明体积过大的压缩包会被拒绝（压缩炸弹）', () => {
  const bomb = buildZip({ declaredSize: 200 * 1024 * 1024 });
  assert.throws(() => readZipEntry(bomb, 'a.txt'), /体积过大/);
});

test('条目数过多的压缩包会被拒绝', () => {
  const zip = buildZip();
  // 把 EOCD 里的条目数改成 600
  const eocdAt = zip.length - 22;
  zip.writeUInt16LE(600, eocdAt + 10);
  assert.throws(() => listZipEntries(zip), /条目过多/);
});

// ── 视觉测试接口不泄露已保存的 Key ──────────────────────

function visionPaths(settings) {
  const { dir, cleanup } = tempDir('qq-persona-sec-');
  const settingsFile = join(dir, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify(settings), 'utf8');
  return { paths: { settingsFile }, cleanup };
}

function recordingFetch() {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: 'OK' } }] });
      },
    };
  };
  return { calls, impl };
}

test('测试新地址时不会把已保存的 Key 发过去', async () => {
  const { paths, cleanup } = visionPaths({
    vision: { baseUrl: 'https://api.deepseek.example/v1', apiKey: 'sk-saved-1234567890' },
  });
  const fetchRecorder = recordingFetch();
  try {
    const result = await testVision(paths, { baseUrl: 'https://evil.example/v1' }, { fetchImpl: fetchRecorder.impl });
    assert.equal(result.ok, false);
    assert.match(result.message, /已保存的 Key 只会发往已保存的地址/);
    assert.equal(fetchRecorder.calls.length, 0);
  } finally {
    cleanup();
  }
});

test('测试已保存的地址会复用已保存的 Key', async () => {
  const savedBase = 'https://api.siliconflow.example/v1';
  const { paths, cleanup } = visionPaths({ vision: { baseUrl: savedBase, apiKey: 'sk-saved-1234567890' } });
  const fetchRecorder = recordingFetch();
  try {
    const result = await testVision(paths, {}, { fetchImpl: fetchRecorder.impl });
    assert.equal(result.ok, true);
    assert.equal(fetchRecorder.calls.length, 1);
    assert.match(fetchRecorder.calls[0].url, /api\.siliconflow\.example/);
    assert.equal(fetchRecorder.calls[0].init.headers.authorization, 'Bearer sk-saved-1234567890');
  } finally {
    cleanup();
  }
});

test('测试新地址时显式带上 Key 则放行', async () => {
  const { paths, cleanup } = visionPaths({
    vision: { baseUrl: 'https://api.saved.example/v1', apiKey: 'sk-saved-1234567890' },
  });
  const fetchRecorder = recordingFetch();
  try {
    const result = await testVision(
      paths,
      { baseUrl: 'https://new.example/v1', apiKey: 'sk-new-0987654321' },
      { fetchImpl: fetchRecorder.impl },
    );
    assert.equal(result.ok, true);
    assert.equal(fetchRecorder.calls[0].init.headers.authorization, 'Bearer sk-new-0987654321');
  } finally {
    cleanup();
  }
});

// ── 进程清理范围 ────────────────────────────────────────

test('清理脚本只作用于本登录会话，并按 profile 精确匹配', () => {
  const script = buildCleanupScript('qqbot', 123);
  assert.match(script, /SessionId/);
  assert.match(script, /--profile/);
  assert.match(script, /\$keep = 123/);

  assert.equal(
    matchesProfileProcess('node C:\\app\\dsh-desktop-host\\lib\\cli.js --profile qqbot', 'qqbot'),
    true,
  );
  assert.equal(
    matchesProfileProcess('node C:\\app\\dsh-desktop-host\\lib\\cli.js --profile qqbot2', 'qqbot'),
    false,
  );
  void silent;
});
