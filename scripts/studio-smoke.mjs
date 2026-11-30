/**
 * 工作台集成测试：起一个真实的 studio 服务（指向 workspace 内的假 profile），
 * 用 HTTP 把关键接口跑一遍。不会连接 QQ，也不会动真实 profile。
 *
 *   node scripts/studio-smoke.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOME = join(ROOT, '.tmp', 'studio-home');
const PROFILE = 'qqbot-smoke';
const PROFILE_DIR = join(HOME, 'profiles', PROFILE);
const PORT = 7799;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN_FILE = join(HOME, 'qq-persona', 'studio.token');

/** 工作台每次启动生成新令牌，脚本从 0600 文件里读。 */
function studioToken() {
  return readFileSync(TOKEN_FILE, 'utf8').trim();
}

function prepareFixture() {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(PROFILE_DIR, { recursive: true });
  writeFileSync(
    join(PROFILE_DIR, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-profile-qqbot',
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(PROFILE_DIR, 'config.json'),
    JSON.stringify({ credentials: { appId: '123456', appSecret: 'secret' }, bot: { name: '测试' } }, null, 2),
  );
}

async function waitForServer(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (!existsSync(TOKEN_FILE)) throw new Error('令牌还没生成');
      const response = await fetch(`${BASE}/api/state`, { headers: { 'x-dsh-token': studioToken() } });
      if (response.ok) return await response.json();
      // 401 说明令牌文件和服务不是同一轮，等一下重读
    } catch {
      // 还没起来
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('studio 服务没有在预期时间内启动');
}

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-dsh-token': studioToken(),
      ...(options.headers ?? {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const payload = await response.json();
  if (!response.ok || payload.ok === false) throw new Error(`${path}: ${payload.error ?? response.status}`);
  return payload;
}

const results = [];
const check = (name) => {
  results.push(name);
  console.log(`✔ ${name}`);
};

prepareFixture();
const child = spawn(process.execPath, [join(ROOT, 'studio', 'server.mjs'), '--profile', PROFILE, '--dsh-home', HOME, '--no-cleanup', '--port', String(PORT), '--no-open'], {
  cwd: ROOT,
  stdio: 'ignore',
  windowsHide: true,
});

try {
  const initial = await waitForServer();
  assert.equal(initial.ok, true);
  assert.equal(initial.profile.profile, PROFILE);
  assert.equal(initial.profile.installed, true, '启动时应自动安装插件');
  assert.ok(initial.personas.length >= 2, '应加载内置人设');
  assert.equal(initial.credentials.appId, '123456');
  assert.equal(initial.credentials.hasSecret, true);
  assert.equal(initial.bot.running, false);
  check('启动 + 自动安装 + 状态接口');

  const page = await fetch(`${BASE}/`);
  const html = await page.text();
  assert.match(html, /QQ 人设工作台/);
  assert.match(html, /<meta name="dsh-token"/, '首页应注入访问令牌');
  const css = await fetch(`${BASE}/style.css`);
  assert.equal(css.status, 200);
  check('静态页面可访问');

  // 安全回归：没有令牌、Host 不是回环、写请求不是 JSON，都必须被拒。
  const noToken = await fetch(`${BASE}/api/state`);
  assert.equal(noToken.status, 401, '缺少令牌应返回 401');
  const goodToken = studioToken();
  const stillNo = await fetch(`${BASE}/api/state`, { headers: { 'x-dsh-token': 'wrong' } });
  assert.equal(stillNo.status, 401);
  const formPost = await fetch(`${BASE}/api/personas`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dsh-token': goodToken },
    body: 'name=x',
  });
  assert.equal(formPost.status, 415, '非 JSON 写请求应被拒');
  check('未授权请求被拒绝（401 / 415）');

  const detail = await api('/api/personas/linfi');
  assert.equal(detail.persona.name, '林绯');
  check('读取人设详情');

  const preview = await api('/api/preview', {
    method: 'POST',
    body: { persona: detail.persona, scene: { scope: 'group' } },
  });
  assert.match(preview.prompt, /林绯/);
  assert.match(preview.prompt, /不要用 Markdown/);
  check('prompt 预览');

  const created = await api('/api/personas', {
    method: 'POST',
    body: {
      persona: {
        id: 'studio-test',
        name: '测试人格',
        identity: '一个用来测试的普通人',
        personality: ['安静'],
        examples: [{ user: '在吗', assistant: ['在'] }],
        style: { tone: '平淡', emojiRate: 0, length: 'short' },
      },
    },
  });
  assert.equal(created.persona.id, 'studio-test');
  assert.equal(created.personas.some((item) => item.id === 'studio-test'), true);
  check('新建人设（写 YAML）');

  const yaml = await api('/api/personas/studio-test/raw');
  assert.match(yaml.raw, /id: studio-test/);
  assert.match(yaml.raw, /name: 测试人格/);
  check('读回 YAML');

  const updated = await api('/api/personas/studio-test', {
    method: 'PUT',
    body: { persona: { ...created.persona, name: '测试人格 2', reply: { maxBubbles: 3, maxCharsPerBubble: 30 } } },
  });
  assert.equal(updated.persona.name, '测试人格 2');
  assert.equal(updated.persona.reply.maxBubbles, 3);
  check('修改人设');

  const duplicated = await api('/api/personas/studio-test/duplicate', {
    method: 'POST',
    body: { id: 'studio-test-copy', name: '副本' },
  });
  assert.equal(duplicated.persona.id, 'studio-test-copy');
  check('另存为人设副本');

  await api('/api/personas/studio-test-copy', { method: 'DELETE' });
  await api('/api/personas/studio-test', { method: 'DELETE' });
  const afterDelete = await api('/api/personas');
  assert.equal(afterDelete.personas.some((item) => item.id.startsWith('studio-test')), false);
  check('删除人设');

  // 新建时 id 可以留空（用名字推导），中文 id 也允许
  const cn = await api('/api/personas', {
    method: 'POST',
    body: { persona: { id: '', name: '中文名字', identity: '', personality: [] } },
  });
  assert.equal(cn.persona.id, '中文名字');
  assert.equal(cn.persona.name, '中文名字');
  check('id 留空 + 中文 id 可以保存');

  let duplicate = false;
  try {
    await api('/api/personas', { method: 'POST', body: { persona: { name: '中文名字' } } });
  } catch (error) {
    duplicate = /已经有一个/.test(error.message);
  }
  assert.equal(duplicate, true, '重名应给出明确提示');
  check('重名有明确提示');

  let badId = false;
  try {
    await api('/api/personas', { method: 'POST', body: { persona: { id: '../evil', name: '坏 id' } } });
  } catch (error) {
    badId = /不能包含/.test(error.message);
  }
  assert.equal(badId, true, '非法 id 应被拒绝');
  check('非法 id 被拒绝');

  await api(`/api/personas/${encodeURIComponent('中文名字')}`, { method: 'DELETE' });

  let blocked = false;
  try {
    await api('/api/personas/linfi', { method: 'DELETE' });
  } catch (error) {
    blocked = /不能删除/.test(error.message);
  }
  assert.equal(blocked, true, '内置人设应拒绝删除');
  check('内置人设不可删除');

  const madeDefault = await api('/api/personas/xiaoman/default', { method: 'POST' });
  assert.equal(madeDefault.defaultPersonaId, 'xiaoman');
  check('设为默认人设');

  const saved = await api('/api/settings', {
    method: 'PUT',
    body: {
      personaId: 'linfi',
      trigger: { requireMention: false, keywords: ['小绯'], randomChance: 0.1, cooldownSec: 5, activeWindowMin: 10 },
      style: { maxBubbles: 2, maxCharsPerBubble: 36, emojiRate: 0.3 },
    },
  });
  assert.equal(saved.settings.trigger.requireMention, false);
  assert.deepEqual(saved.settings.trigger.keywords, ['小绯']);
  const settingsFile = join(HOME, 'qq-persona', 'settings.json');
  assert.equal(existsSync(settingsFile), true);
  const reread = await api('/api/settings');
  assert.equal(reread.settings.trigger.randomChance, 0.1);
  check('保存运行时设置');

  const visionSaved = await api('/api/settings', {
    method: 'PUT',
    body: { vision: { enabled: true, baseUrl: 'https://vision.test/v1', model: 'qwen-vl', apiKey: 'sk-secret' } },
  });
  assert.equal(visionSaved.settings.vision.hasKey, true);
  assert.equal(visionSaved.settings.vision.apiKey, '', '接口不应把 Key 回传');
  assert.equal(visionSaved.settings.vision.model, 'qwen-vl');
  const visionState = await api('/api/state');
  assert.equal(visionState.settings.vision.apiKey, '');
  assert.equal(visionState.settings.vision.hasKey, true);
  const settingsRaw = readFileSync(join(HOME, 'qq-persona', 'settings.json'), 'utf8');
  assert.match(settingsRaw, /sk-secret/, 'Key 应真正落盘');
  check('保存视觉模型配置（Key 不回传）');

  const imageSaved = await api('/api/settings', {
    method: 'PUT',
    body: { imagegen: { enabled: true, baseUrl: 'https://img.test/v1', model: 'flux', apiKey: 'sk-image' } },
  });
  assert.equal(imageSaved.settings.imagegen.hasKey, true);
  assert.equal(imageSaved.settings.imagegen.apiKey, '');
  const imageState = await api('/api/state');
  assert.equal(imageState.settings.imagegen.apiKey, '');
  assert.match(readFileSync(join(HOME, 'qq-persona', 'settings.json'), 'utf8'), /sk-image/);
  check('保存画图配置（Key 不回传）');

  const credentials = await api('/api/credentials', {
    method: 'PUT',
    body: { appId: '654321', appSecret: 'new-secret' },
  });
  assert.equal(credentials.credentials.appId, '654321');
  const profileConfig = JSON.parse(readFileSync(join(PROFILE_DIR, 'config.json'), 'utf8'));
  assert.equal(profileConfig.credentials.appSecret, 'new-secret');
  check('保存凭据到 profile config.json');

  const multi = await api('/api/credentials', {
    method: 'PUT',
    body: {
      appId: '654321',
      appSecret: '',
      accounts: [
        { name: '二号', appId: '222222', appSecret: 'secret-2' },
        { name: '三号', appId: '333333', appSecret: 'secret-3' },
        { name: '四号', appId: '444444', appSecret: 'secret-4' },
      ],
    },
  });
  assert.equal(multi.credentials.accounts.length, 2);
  assert.equal(multi.credentials.accounts[0].appId, '222222');
  assert.equal(multi.credentials.accounts[0].hasSecret, true);
  assert.equal(multi.credentials.accounts[1].appId, '333333');
  const multiConfig = JSON.parse(readFileSync(join(PROFILE_DIR, 'config.json'), 'utf8'));
  assert.equal(multiConfig.accounts.length, 2);
  assert.equal(multiConfig.accounts[1].appSecret, 'secret-3');
  check('多机器人凭据（最多 3 个，附加最多 2 个）');

  const diagnostics = await api('/api/stickers/diagnostics');
  assert.ok(Array.isArray(diagnostics.checks));
  assert.equal(diagnostics.checks[0].required, true);
  assert.equal(typeof diagnostics.count, 'number');
  check('表情包功能检测接口');

  const logs = await api('/api/logs?cursor=0');
  assert.equal(typeof logs.cursor, 'number');
  await api('/api/logs/clear', { method: 'POST' });
  const cleared = await api('/api/logs?cursor=0');
  assert.equal(cleared.lines.length, 0);
  check('日志读取与清空');

  const stateAfter = await api('/api/state');
  assert.equal(stateAfter.settings.trigger.requireMention, false);
  check('状态接口反映设置');

  const cleaned = await api('/api/bot/cleanup', { method: 'POST' });
  assert.equal(cleaned.ok, true);
  assert.ok(Array.isArray(cleaned.killed));
  check('清理残留进程接口');

  let keyRejected = false;
  try {
    await api('/api/settings', { method: 'PUT', body: { vision: { apiKey: 'https://api.openai.com/v1' } } });
  } catch (error) {
    keyRejected = /网址/.test(error.message);
  }
  assert.equal(keyRejected, true, '把网址填成 Key 应被拒绝');
  check('拒绝把网址填成 API Key');

  const visionProbe = await api('/api/vision/test', {
    method: 'POST',
    body: { apiKey: 'https://api.openai.com/v1' },
  });
  assert.equal(visionProbe.valid, false);
  assert.match(visionProbe.message, /网址/);
  check('视觉测试接口指出 Key 填错');

  const webSaved = await api('/api/settings', {
    method: 'PUT',
    body: { web: { enabled: true, provider: 'bing', auto: true } },
  });
  assert.equal(webSaved.settings.web.enabled, true);
  assert.equal(webSaved.settings.web.apiKey, '');
  check('保存联网开关');

  const webProbe = await api('/api/web/test', {
    method: 'POST',
    body: { provider: 'nope' },
  });
  assert.equal(webProbe.valid, false);
  assert.match(webProbe.message, /不支持/);
  check('联网测试接口返回错误');

  const kbEmpty = await api('/api/kb');
  assert.equal(kbEmpty.bases.length, 0);
  const kbCreated = await api('/api/kb', { method: 'POST', body: { name: '测试知识库' } });
  const kbId = kbCreated.base.id;
  const kbUpload = await api(`/api/kb/${kbId}/files`, {
    method: 'POST',
    body: { name: '价格.md', data: Buffer.from('专业版 199 元，标准版 99 元。').toString('base64') },
  });
  assert.equal(kbUpload.file.chunks, 1);
  const kbSearch = await api(`/api/kb/${kbId}/search`, {
    method: 'POST',
    body: { query: '专业版多少钱' },
  });
  assert.ok(kbSearch.hits.length > 0);
  assert.match(kbSearch.hits[0].text, /199/);
  await api(`/api/kb/${kbId}`, { method: 'PATCH', body: { enabled: false } });
  const kbDisabled = await api(`/api/kb/${kbId}/search`, {
    method: 'POST',
    body: { query: '专业版多少钱' },
  });
  assert.equal(kbDisabled.hits.length, 0);
  await api(`/api/kb/${kbId}/files/${encodeURIComponent('价格.md')}`, { method: 'DELETE' });
  const kbAfterRemove = await api('/api/kb');
  assert.equal(kbAfterRemove.bases[0].files.length, 0);

  // 批量上传：成功/失败要逐个返回
  const pdfContent = 'BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET';
  const pdf = Buffer.from(
    `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
5 0 obj << /Length ${pdfContent.length} >>
stream
${pdfContent}
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF`,
    'latin1',
  );
  const batch = await api(`/api/kb/${kbId}/files`, {
    method: 'POST',
    body: {
      files: [
        { name: 'PDF 说明.pdf', data: pdf.toString('base64') },
        { name: '二进制.bin', data: Buffer.from([0, 1, 2, 0, 255]).toString('base64') },
      ],
    },
  });
  assert.equal(batch.results.length, 2);
  assert.equal(batch.results[0].ok, true, 'PDF 应该能读');
  assert.ok(batch.results[0].chars > 0);
  assert.equal(batch.results[1].ok, false, '二进制应明确失败');
  assert.match(batch.results[1].error, /二进制|不支持/);
  check('知识库：批量上传逐条返回成功/失败');

  await api(`/api/kb/${kbId}`, { method: 'DELETE' });
  check('知识库：新建/上传/检索/停用/删除');

  const rate = 24000;
  const samples = Math.round(rate * 0.3);
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * index) / rate) * 10000), 44 + index * 2);
  }
  const voiceUpload = await api('/api/voices', {
    method: 'POST',
    body: { name: '撒娇.wav', data: wav.toString('base64') },
  });
  assert.equal(voiceUpload.voices.length, 1);
  assert.ok(voiceUpload.voice.tags.includes('撒娇'));
  assert.ok(voiceUpload.voice.file.endsWith('.silk'));
  const voiceList = await api('/api/voices');
  assert.equal(voiceList.voices.length, 1);
  await api(`/api/voices/${voiceUpload.voice.id}`, { method: 'DELETE' });
  check('语音包：上传转码/列表/删除');

  const stickerState = await api('/api/stickers');
  assert.equal(stickerState.count, 0);
  assert.ok(Array.isArray(stickerState.items));
  check('表情包：接口可用');

  console.log(`\n全部 ${results.length} 项工作台集成测试通过。`);
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
  rmSync(HOME, { recursive: true, force: true });
}
