import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withWeb } from '../src/gateway.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fakeWeb(overrides = {}) {
  return {
    enabled: () => true,
    provider: () => 'fake',
    search: async () => [{ title: '标题', url: 'https://x.test', snippet: '摘要' }],
    buildBlock: (results, { query }) =>
      `【联网搜索结果】查询：${query}\n1. ${results[0].title}\n${results[0].snippet}`,
    ...overrides,
  };
}

test('开启且命中实时词时，把结果拼到消息前', async () => {
  const result = await withWeb('阿伟：今天天气怎么样', '今天天气怎么样', {
    web: fakeWeb(),
    config: { web: { enabled: true } },
    logger: silent,
  });
  assert.ok(result.startsWith('【联网搜索结果】'));
  assert.match(result, /今天天气怎么样/);
  assert.ok(result.endsWith('阿伟：今天天气怎么样'));
});

test('关闭联网时完全不搜', async () => {
  let called = false;
  const web = fakeWeb({
    enabled: () => false,
    search: async () => {
      called = true;
      return [];
    },
  });
  const result = await withWeb('x', '今天天气怎么样', {
    web,
    config: { web: { enabled: false } },
    logger: silent,
  });
  assert.equal(result, 'x');
  assert.equal(called, false);
});

test('普通聊天不发搜索请求', async () => {
  let called = false;
  const web = fakeWeb({
    search: async () => {
      called = true;
      return [];
    },
  });
  const result = await withWeb('x', '今天好累啊', {
    web,
    config: { web: { enabled: true } },
    logger: silent,
  });
  assert.equal(result, 'x');
  assert.equal(called, false);
});

test('搜索失败时退回原消息并记日志', async () => {
  const warnings = [];
  const web = fakeWeb({
    search: async () => {
      throw new Error('网络超时');
    },
  });
  const result = await withWeb('x', '最新新闻', {
    web,
    config: { web: { enabled: true } },
    logger: { ...silent, warn: (message) => warnings.push(message) },
  });
  assert.equal(result, 'x');
  assert.match(warnings[0], /联网搜索失败/);
});

test('没有结果时不注入空块', async () => {
  const web = fakeWeb({ search: async () => [] });
  const result = await withWeb('x', '最新新闻', {
    web,
    config: { web: { enabled: true } },
    logger: silent,
  });
  assert.equal(result, 'x');
});
