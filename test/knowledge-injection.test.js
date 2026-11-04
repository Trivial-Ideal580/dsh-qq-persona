import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withKnowledge } from '../src/gateway.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fakeKnowledge(hits = [{ text: '专业版 199 元。', file: '价格.md', base: '手册', score: 2 }]) {
  return {
    search(query) {
      if (query === 'boom') throw new Error('索引损坏');
      return hits;
    },
    buildContextBlock(list) {
      if (list.length === 0) return '';
      return `【你了解的资料】\n${list.map((hit) => `【1】来源《${hit.base}》${hit.file}\n${hit.text}`).join('\n\n')}`;
    },
  };
}

test('命中时把资料拼在用户消息前面', () => {
  const body = '阿伟：专业版多少钱';
  const result = withKnowledge(body, '专业版多少钱', {
    knowledge: fakeKnowledge(),
    persona: {},
    config: {},
    logger: silent,
  });
  assert.ok(result.startsWith('【你了解的资料】'));
  assert.ok(result.includes('199'));
  assert.ok(result.endsWith(body));
});

test('没有命中时不改消息', () => {
  const body = '阿伟：在吗';
  const result = withKnowledge(body, '在吗', {
    knowledge: fakeKnowledge([]),
    persona: {},
    config: {},
    logger: silent,
  });
  assert.equal(result, body);
});

test('knowledge.enabled=false 时完全跳过', () => {
  let called = false;
  const knowledge = {
    search() {
      called = true;
      return [];
    },
    buildContextBlock: () => '',
  };
  const result = withKnowledge('x', 'y', {
    knowledge,
    persona: {},
    config: { knowledge: { enabled: false } },
    logger: silent,
  });
  assert.equal(result, 'x');
  assert.equal(called, false);
});

test('检索抛错时退回原消息', () => {
  const warnings = [];
  const logger = { ...silent, warn: (message) => warnings.push(message) };
  const result = withKnowledge('阿伟：在吗', 'boom', {
    knowledge: fakeKnowledge(),
    persona: {},
    config: {},
    logger,
  });
  assert.equal(result, '阿伟：在吗');
  assert.ok(warnings[0].includes('知识库检索失败'));
});

test('人设可以限定只用某几个知识库', () => {
  let receivedIds;
  const knowledge = {
    search(_query, options) {
      receivedIds = options.ids;
      return [];
    },
    buildContextBlock: () => '',
  };
  withKnowledge('x', 'y', {
    knowledge,
    persona: { knowledge: ['kb-a'] },
    config: {},
    logger: silent,
  });
  assert.deepEqual(receivedIds, ['kb-a']);
});
