import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizeResults,
  parseBingResults,
  shouldSearch,
  WebSearch,
} from '../src/websearch.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function response(text, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

test('什么时候该联网：实时词 / 明确要求 / 关闭时', () => {
  assert.equal(shouldSearch('今天上海天气怎么样', { enabled: true }), true);
  assert.equal(shouldSearch('最近有什么新闻', { enabled: true }), true);
  assert.equal(shouldSearch('帮我搜一下最近的新闻', { enabled: true }), true);
  assert.equal(shouldSearch('在干嘛呢', { enabled: true }), false);
  assert.equal(shouldSearch('今天好累啊', { enabled: true }), false);
  assert.equal(shouldSearch('今天天气怎么样', { enabled: false }), false);
  assert.equal(shouldSearch('今天天气怎么样', { enabled: true, auto: false }), false);
  assert.equal(shouldSearch('搜一下今天天气', { enabled: true, auto: false }), true);
});

test('Bing HTML 解析', () => {
  const html = `
    <li class="b_algo"><h2><a href="https://example.com/a">标题 A</a></h2><p>摘要 A&ensp;内容</p></li>
    <li class="b_algo"><h2><a href="https://example.com/b">标题 B</a></h2><div class="b_caption"><p>摘要 B</p></div></li>
  `;
  const results = parseBingResults(html, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, '标题 A');
  assert.match(results[0].snippet, /摘要 A/);
  assert.equal(results[1].url, 'https://example.com/b');
});

test('博查/智谱的 JSON 结构归一化', () => {
  const bocha = normalizeResults({
    data: { webPages: { value: [{ name: '博查标题', url: 'https://b.test/1', summary: '博查摘要' }] } },
  });
  assert.equal(bocha[0].title, '博查标题');
  assert.match(bocha[0].snippet, /博查摘要/);

  const zhipu = normalizeResults({
    search_result: [{ title: '智谱标题', link: 'https://z.test/1', content: '智谱内容' }],
  });
  assert.equal(zhipu[0].url, 'https://z.test/1');
});

test('Bing 请求带查询词并返回结果', async () => {
  let requested = '';
  const web = new WebSearch({
    config: { enabled: true, provider: 'bing', maxResults: 2 },
    logger: silent,
    fetchImpl: async (url) => {
      requested = url;
      return response(
        '<li class="b_algo"><h2><a href="https://x.test/1">结果一</a></h2><p>摘要一</p></li>',
      );
    },
  });
  const results = await web.search('上海天气');
  assert.match(requested, /q=%E4%B8%8A%E6%B5%B7%E5%A4%A9%E6%B0%94/);
  assert.equal(results[0].title, '结果一');
});

test('Tavily：带 Bearer，answer 会排在第一条', async () => {
  let auth = '';
  let body;
  const web = new WebSearch({
    config: { enabled: true, provider: 'tavily', apiKey: 'tvly-x', maxResults: 2 },
    logger: silent,
    fetchImpl: async (_url, options) => {
      auth = options.headers.authorization;
      body = JSON.parse(options.body);
      return response(
        JSON.stringify({
          answer: '一句话答案',
          results: [{ title: 'T', url: 'https://t.test', content: 'C' }],
        }),
      );
    },
  });
  const results = await web.search('问题');
  assert.equal(auth, 'Bearer tvly-x');
  assert.equal(body.query, '问题');
  assert.equal(results[0].title, '综合回答');
  assert.equal(results[1].url, 'https://t.test');
});

test('智谱：打到 /web_search', async () => {
  let requested = '';
  const web = new WebSearch({
    config: {
      enabled: true,
      provider: 'zhipu',
      apiKey: 'sk-x',
      maxResults: 2,
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    },
    logger: silent,
    fetchImpl: async (url) => {
      requested = url;
      return response(JSON.stringify({ search_result: [{ title: 'T', link: 'https://z.test', content: 'C' }] }));
    },
  });
  const results = await web.search('问题');
  assert.match(requested, /\/web_search$/);
  assert.equal(results[0].title, 'T');
});

test('SearXNG 没填地址会明确报错', async () => {
  const web = new WebSearch({ config: { enabled: true, provider: 'searxng' }, logger: silent });
  await assert.rejects(() => web.search('问题'), /实例地址/);
});

test('同一查询命中缓存，不重复请求', async () => {
  let calls = 0;
  const web = new WebSearch({
    config: { enabled: true, provider: 'bing', maxResults: 2 },
    logger: silent,
    fetchImpl: async () => {
      calls += 1;
      return response('<li class="b_algo"><h2><a href="https://x.test">T</a></h2><p>C</p></li>');
    },
  });
  await web.search('缓存测试');
  await web.search('缓存测试');
  assert.equal(calls, 1);
});

test('注入块包含查询、时间、来源和防注入说明', () => {
  const web = new WebSearch({ config: { enabled: true }, logger: silent });
  const block = web.buildBlock(
    [
      { title: '标题', url: 'https://a.test', snippet: '摘要' },
      { title: '标题2', url: 'https://b.test', snippet: '摘要2', date: '2026-10-28' },
    ],
    { query: '今天新闻' },
  );
  assert.match(block, /联网搜索结果/);
  assert.match(block, /今天新闻/);
  assert.match(block, /https:\/\/a\.test/);
  assert.match(block, /2026-10-28/);
  assert.match(block, /不要编造/);
});
