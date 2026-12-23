import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transformSync } from 'esbuild';

const source = readFileSync(
  new URL('../src/renderer/services/favoriteClassificationWorker.ts', import.meta.url),
  'utf8',
);
const code = transformSync(
  source.replaceAll(
    'import.meta.url',
    JSON.stringify(
      new URL('../src/renderer/services/favoriteClassificationWorker.ts', import.meta.url).href,
    ),
  ),
  {
    loader: 'ts',
    format: 'cjs',
  },
).code;
const setup = () => {
  const instances = [];
  class FakeWorker {
    messages = [];
    terminated = false;
    constructor(url, options) {
      this.url = url;
      this.options = options;
      instances.push(this);
    }
    postMessage(value) {
      this.messages.push(structuredClone(value));
    }
    terminate() {
      this.terminated = true;
    }
    reply(index, result) {
      this.onmessage({ data: { id: this.messages[index].id, result } });
    }
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'Worker', code)(module, module.exports, FakeWorker);
  return { runtime: module.exports.createFavoriteClassificationWorker(), instances };
};
const result = () => ({
  cards: new Map(),
  rows: [],
  selectedKey: '',
  selectedIds: [],
  matched: new Map(),
});

test('智能分类使用同一模块 Worker，精简歌曲快照不携带音源或凭证', async () => {
  const { runtime, instances } = setup();
  const song = {
    id: '9007199254740993',
    mixSongId: 7,
    albumAudioId: '8',
    collectTime: 10,
    audioUrl: '敏感音源',
    token: '禁止跨线程',
  };
  const first = runtime.classify(
    [song],
    { version: 1 },
    new Map([['7', { id: '7', published: 1 }]]),
    '',
    100,
  );
  const second = runtime.classify([], {}, new Map(), '', 100);
  assert.equal(instances.length, 1);
  const worker = instances[0];
  assert.equal(worker.options.type, 'module');
  assert.ok(worker.url.href.endsWith('favoriteClassification.worker.ts'));
  assert.deepEqual(worker.messages[0].source, [
    { id: song.id, mixSongId: 7, albumAudioId: '8', collectTime: 10 },
  ]);
  assert.ok(worker.messages[0].facts instanceof Map);
  worker.reply(1, result());
  worker.reply(0, result());
  assert.deepEqual(await first, result());
  assert.deepEqual(await second, result());
  runtime.dispose();
});

test('重置终止 Worker，丢弃旧结果并允许下次重新创建', async () => {
  const { runtime, instances } = setup();
  const old = runtime.classify([], {}, new Map(), '', 1);
  const rejected = assert.rejects(old, /分类整理已取消/);
  runtime.dispose();
  await rejected;
  assert.equal(instances[0].terminated, true);
  instances[0].reply(0, result());
  const next = runtime.classify([], {}, new Map(), '', 2);
  assert.equal(instances.length, 2);
  instances[1].reply(0, result());
  await next;
  runtime.dispose();
});

test('Worker 崩溃释放全部等待任务，不遗留整理状态', async () => {
  const { runtime, instances } = setup();
  const tasks = [
    runtime.classify([], {}, new Map(), '', 1),
    runtime.classify([], {}, new Map(), '', 1),
  ];
  const rejected = Promise.all(tasks.map((task) => assert.rejects(task, /分类整理已取消/)));
  instances[0].onerror();
  await rejected;
  assert.equal(instances[0].terminated, true);
});
