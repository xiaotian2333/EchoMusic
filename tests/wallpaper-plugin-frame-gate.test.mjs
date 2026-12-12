import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const listeners = new Map();
const documentListeners = new Map();
const frames = [];
const posted = [];
const windowStub = {
  addEventListener: (type, handler) => listeners.set(type, handler),
  removeEventListener: (type) => listeners.delete(type),
};
const documentStub = {
  querySelectorAll: () => frames,
  addEventListener: (type, handler) => documentListeners.set(type, handler),
  removeEventListener: (type) => documentListeners.delete(type),
  head: { appendChild() {} },
};

const load = () => {
  const code = transformSync(
    readFileSync(new URL('../src/renderer/wallpaper/pluginFrameGate.ts', import.meta.url), 'utf8'),
    { loader: 'ts', format: 'cjs' },
  ).code;
  const mod = { exports: {} };
  const stubs = {
    './frameContract': {
      onWallpaperFrameModeChange: () => () => {},
      readWallpaperFrameMode: () => ({ fps: 60, frozen: true }),
    },
  };
  const factory = new Function(
    'module',
    'exports',
    'require',
    'window',
    'document',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    code,
  );
  factory(
    mod,
    mod.exports,
    (id) => {
      assert.ok(id in stubs, id);
      return stubs[id];
    },
    windowStub,
    documentStub,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  );
  return mod.exports;
};

const api = load();
const frame = () => ({
  contentDocument: null,
  contentWindow: { postMessage: (message) => posted.push(message) },
});

test('页面里的 iframe 都算插件画面，同源也要发（打包后宿主与插件都是 file://）', () => {
  const same = { contentDocument: {}, contentWindow: {} };
  const cross = frame();
  frames.splice(0, frames.length, same, cross);
  assert.deepEqual(api.pluginFrames(documentStub), [same, cross]);
});

test('同源插件帧也要收得到设定，ack 之后照样报受控', () => {
  posted.length = 0;
  const same = {
    contentDocument: {},
    contentWindow: { postMessage: (message) => posted.push(message) },
  };
  frames.splice(0, frames.length, same);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 60,
    repostMs: 1000,
  });
  assert.equal(posted.length, 1, '同源帧也要收到帧率设定');
  assert.equal(posted[0].frozen, true);
  listeners.get('message')({ data: { channel: api.PLUGIN_FRAME_ACK }, source: same.contentWindow });
  assert.deepEqual(reports, [true]);
  stop();
});

test('页面里还有别的 iframe 时，只要插件帧回了 ack 就算受控', () => {
  posted.length = 0;
  const stranger = { contentDocument: null, contentWindow: { postMessage: () => {} } };
  const plugin = frame();
  frames.splice(0, frames.length, stranger, plugin);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 120,
    repostMs: 1000,
  });
  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: plugin.contentWindow,
  });
  assert.deepEqual(reports, [true], '陌生帧不回话也不影响判定');
  stop();
});

test('把当前帧率设定 postMessage 给插件，收到 ack 才认为受控', async () => {
  posted.length = 0;
  frames.splice(0, frames.length, frame());
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 60,
    repostMs: 1000,
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].channel, api.PLUGIN_FRAME_CHANNEL);
  assert.equal(posted[0].fps, 60, '设定原样发过去');
  assert.equal(posted[0].frozen, true, '冻结状态一起发过去');

  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: frames[0].contentWindow,
  });
  assert.deepEqual(reports, [true], 'ack 到达即报受控');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(reports, [true], '受控之后不再报不受控');
  stop();
});

test('插件不回 ack 时报告不受控', async () => {
  frames.splice(0, frames.length, frame());
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 40,
    repostMs: 1000,
  });
  assert.deepEqual(reports, []);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(reports, [false]);
  stop();
});

test('页面里没有插件画面时按受控上报一次，停止后摘掉监听', async () => {
  frames.splice(0, frames.length);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 30,
    repostMs: 1000,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(reports, [true], '没有插件帧时主进程不必按「不受控」把窗口收起来');
  stop();
  assert.equal(listeners.has('message'), false);
  assert.equal(documentListeners.has('load'), false);
});

test('插件帧全部消失后通知主进程恢复受控', async () => {
  frames.splice(0, frames.length, frame());
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 30,
    repostMs: 20,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(reports, [false]);
  frames.splice(0, frames.length);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(reports, [false, true], '插件帧消失后要清掉 pluginFrameUnsupported');
  stop();
});

test('同一个 iframe 内重载（contentWindow 身份不变）后旧 ack 作废，重新等待 ack', async () => {
  posted.length = 0;
  const first = frame();
  frames.splice(0, frames.length, first);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 40,
    repostMs: 1000,
  });
  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: first.contentWindow,
  });
  assert.deepEqual(reports, [true]);

  // reload / 路由跳转：还是同一个 iframe 元素、同一个 contentWindow（WindowProxy
  // 身份稳定），只是里面的文档换了一份 —— load 事件就是「换文档」的信号。
  documentListeners.get('load')({ target: first });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(reports, [true, false], '新文档没重新 ack 之前不能算受控');

  // 新文档补回 ack：恢复受控
  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: first.contentWindow,
  });
  assert.deepEqual(reports, [true, false, true]);
  stop();
});

test('图片等子资源的 load 事件不影响已认到的 ack', async () => {
  const plugin = frame();
  frames.splice(0, frames.length, plugin);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 40,
    repostMs: 1000,
  });
  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: plugin.contentWindow,
  });
  assert.deepEqual(reports, [true]);
  documentListeners.get('load')({ target: { tagName: 'IMG' } });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(reports, [true], '图片加载不该把插件重新判成不受控');
  stop();
});

test('插件重建 iframe（换成新元素）后要重新 ack 才算受控', async () => {
  posted.length = 0;
  const first = frame();
  frames.splice(0, frames.length, first);
  const reports = [];
  const stop = api.startPluginFrameGate({
    onSupportChange: (supported) => reports.push(supported),
    ackWaitMs: 40,
    repostMs: 30,
  });
  listeners.get('message')({
    data: { channel: api.PLUGIN_FRAME_ACK },
    source: first.contentWindow,
  });
  assert.deepEqual(reports, [true]);

  // 插件删掉旧 iframe、插了一个新的：新元素没回过话，ack 不继承。
  frames.splice(0, frames.length, frame());
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(reports, [true, false]);
  stop();
});
