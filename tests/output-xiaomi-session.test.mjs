import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundleDir = mkdtempSync(join(tmpdir(), 'echo-output-xiaomi-'));
const outfile = join(bundleDir, 'bundle.mjs');

await build({
  stdin: {
    contents: `
      export { OutputHost } from ${JSON.stringify(join(root, 'src/main/outputs/outputHost.ts'))};
      export { MediaServer } from ${JSON.stringify(join(root, 'src/main/mediaTransport/mediaServer.ts'))};
    `,
    resolveDir: root,
    sourcefile: 'output-xiaomi-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  external: ['electron'],
});
const { OutputHost, MediaServer } = await import(pathToFileURL(outfile).href);

const data = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
let origin = '';
let upstreamServer;
before(async () => {
  upstreamServer = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${upstreamServer.address().port}`;
});
after(async () => {
  upstreamServer.closeAllConnections();
  await new Promise((resolve) => upstreamServer.close(resolve));
  try {
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // 忽略临时目录清理失败。
  }
});

const DEVICES = [
  {
    deviceId: 'mi-spk-1',
    miotDid: 'did-1',
    name: '客厅小爱音箱',
    hardware: 'L05B',
    model: '小米小爱音箱 Play',
  },
  {
    deviceId: 'mi-spk-2',
    miotDid: 'did-2',
    name: '卧室触屏音箱',
    hardware: 'X08C',
    model: '小爱触屏音箱',
  },
];

async function harness(t, options = {}) {
  const player = [];
  const outputEvents = [];
  const local = {
    loads: 0,
    pauses: 0,
    plays: 0,
    loadedUrl: '',
    seeked: 0,
    beginSourceChange() {
      return 1;
    },
    async loadFile(url) {
      this.loads += 1;
      this.loadedUrl = url;
      return { seq: 7, duration: 180 };
    },
    async pause() {
      this.pauses += 1;
    },
    async play() {
      this.plays += 1;
    },
    async stop() {},
    async seek(time) {
      this.seeked = time;
    },
    async setVolume() {},
    getState() {
      return {
        playing: options.localPlaying ?? false,
        paused: !(options.localPlaying ?? false),
        volume: options.localVolume ?? 80,
        timePos: options.localTimePos ?? 0,
        duration: 180,
        path: options.localPath ?? '',
        trackSeq: 3,
      };
    },
  };
  const xiaomi = {
    available: true,
    playUrlCalls: [],
    pauseCalls: 0,
    resumeCalls: 0,
    stopCalls: 0,
    stopFastCalls: 0,
    volumeCalls: [],
    failStatus: false,
    playOk: true,
    pauseOutcome: 'paused',
    status: { status: 1, volume: 32, positionSec: 0, durationSec: 180, positionReported: false },
    async listDevices() {
      return options.listError ? Promise.reject(new Error(options.listError)) : DEVICES;
    },
    async playUrl(deviceId, url) {
      this.playUrlCalls.push({ deviceId, url });
      return this.playOk ? { ok: true, method: 'url' } : { ok: false, error: '音箱拒绝播放该地址' };
    },
    async pause() {
      this.pauseCalls += 1;
      return { ok: true, outcome: this.pauseOutcome };
    },
    async resume() {
      this.resumeCalls += 1;
    },
    async stop() {
      this.stopCalls += 1;
    },
    async stopFast() {
      this.stopFastCalls += 1;
    },
    async setVolume(_id, volume) {
      this.volumeCalls.push(volume);
    },
    async getPlayStatus() {
      if (this.failStatus) throw new Error('network down');
      return this.status;
    },
  };
  const auth = { loggedIn: options.loggedIn ?? true };
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  let clock = 1_000_000;
  const host = new OutputHost({
    now: () => clock,
    local,
    xiaomi,
    xiaomiAuthStatus: () => ({
      available: true,
      loggedIn: auth.loggedIn,
      userId: auth.loggedIn ? '12345' : null,
      authMode: 'qr',
      hasPassToken: true,
      obtainedAt: 1,
      lockRemainingSec: 0,
      persistentStorage: true,
      lastError: null,
    }),
    media,
    allowLoopbackRelay: true,
    schedule: options.schedule ?? (() => ({ cancel() {} })),
    emitPlayer: (event, ...args) => player.push([event, ...args]),
    emitOutput: (event) => outputEvents.push(event),
    log: () => {},
  });
  host.setEnabled(true);
  t.after(async () => {
    await host.shutdown();
    await media.stop();
  });
  return {
    host,
    local,
    xiaomi,
    auth,
    media,
    player,
    outputEvents,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('小米音箱作为第三类投放目标进入 targets，未登录时清空云端设备', async (t) => {
  const box = await harness(t);
  const targets = await box.host.refresh();
  const xiaomi = targets.filter((item) => item.protocol === 'xiaomi');
  assert.equal(xiaomi.length, 2);
  assert.equal(xiaomi[0].manufacturer, '小米');
  assert.match(xiaomi[0].note, /L05B/);
  assert.equal(box.host.sessionView().xiaomiAuth.loggedIn, true);
  assert.equal(box.host.searching, false);

  box.auth.loggedIn = false;
  await box.host.refreshXiaomiDevices();
  assert.equal(box.host.targets().filter((item) => item.protocol === 'xiaomi').length, 0);
});

test('连接小米音箱接管当前曲目并交接路由，切回本机恢复原始 URL 与位置', async (t) => {
  const sourceUrl = `${origin}/current.mp3`;
  const box = await harness(t, {
    localPlaying: true,
    localPath: sourceUrl,
    localTimePos: 20,
  });
  await box.host.refresh();

  const connected = await box.host.connect('mi-spk-1');
  assert.deepEqual(connected, { ok: true });
  assert.equal(box.host.ownsTransport, true);
  assert.equal(box.host.suppressLocalPlaybackEvents, true);
  assert.equal(box.host.snapshot().protocol, 'xiaomi');
  assert.equal(box.host.snapshot().targetId, 'mi-spk-1');
  assert.ok(box.local.pauses >= 1);
  assert.ok(box.xiaomi.playUrlCalls.length >= 1);
  const lastPlayUrl = box.xiaomi.playUrlCalls.at(-1).url;
  assert.ok(lastPlayUrl.startsWith('http://127.0.0.1:'), '推给音箱的是局域网中转 URL');

  await box.host.pause();
  assert.equal(box.xiaomi.pauseCalls, 1);
  assert.equal((await box.host.getState()).playing, false);

  await box.host.play();
  assert.equal(box.xiaomi.resumeCalls, 1);
  assert.equal((await box.host.getState()).playing, true);

  await box.host.setVolume(26);
  assert.equal(box.xiaomi.volumeCalls.at(-1), 26);

  await box.host.activateLocal('user');
  assert.equal(box.host.ownsTransport, false);
  assert.equal(box.host.snapshot().protocol, 'local');
  assert.ok(box.xiaomi.stopCalls >= 1);
  assert.equal(box.local.loadedUrl, sourceUrl);
  assert.equal(box.local.seeked, 20);
  assert.equal(box.local.plays, 1);
});

test('小米曲末轮询触发 EOF playback-end 与 stopFast，且只推进一次', async (t) => {
  const box = await harness(t);
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-1'), { ok: true });

  box.host.setTrackMeta({ durationMs: 20_000 });
  const loaded = await box.host.load(`${origin}/short.mp3`);
  assert.ok(loaded);
  assert.ok(loaded.seq > 0);

  box.xiaomi.status = {
    status: 1,
    volume: 32,
    positionSec: 0,
    durationSec: 20,
    positionReported: false,
  };
  box.advance(20_000);
  await box.host.pollOnce();

  const eofEvents = box.player.filter(
    ([name, reason]) => name === 'playback-end' && reason === 'eof',
  );
  assert.equal(eofEvents.length, 1);
  assert.equal(box.xiaomi.stopFastCalls, 1);
  assert.equal(box.host.snapshot().state, 'paused');

  box.advance(2_000);
  await box.host.pollOnce();
  assert.equal(
    box.player.filter(([name, reason]) => name === 'playback-end' && reason === 'eof').length,
    1,
  );
});

test('小米云端状态连续失败达到阈值后按断链暂停处理，不自动回本机播放', async (t) => {
  const box = await harness(t, { localPlaying: true });
  await box.host.refresh();
  assert.deepEqual(await box.host.connect('mi-spk-1'), { ok: true });
  box.local.plays = 0;

  box.xiaomi.failStatus = true;
  await box.host.pollOnce();
  await box.host.pollOnce();
  assert.equal(box.outputEvents.filter((event) => event.type === 'session-ended').length, 0);
  await box.host.pollOnce();

  assert.equal(box.host.snapshot().state, 'paused');
  assert.equal(box.local.plays, 0);
  assert.ok(
    box.outputEvents.some(
      (event) => event.type === 'session-ended' && event.payload?.reason === 'device-offline',
    ),
  );
});

test('小米接管当前音源失败时回滚到本机播放并返回错误', async (t) => {
  const sourceUrl = `${origin}/rollback.mp3`;
  const box = await harness(t, {
    localPlaying: true,
    localPath: sourceUrl,
    localTimePos: 15,
  });
  await box.host.refresh();
  box.xiaomi.playOk = false;

  const result = await box.host.connect('mi-spk-1');
  assert.equal(result.ok, false);
  assert.match(result.error, /音箱拒绝播放/);
  assert.equal(box.host.ownsTransport, false);
  assert.equal(box.host.snapshot().protocol, 'local');
  // 本机只是暂停未卸载，回滚走原位 seek + play（与 DLNA 回滚口径一致）。
  assert.equal(box.local.seeked, 15);
  assert.equal(box.local.plays, 1);
});

test('小米交接优先使用预解析 MP3 且只推一次偏移流；本机 OGG 无预解析时跳过交接不推流', async (t) => {
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.ogg`,
    localTimePos: 20,
  });
  await box.host.refresh();

  const handoffUrl = `${origin}/resolved-mp3.mp3`;
  const connected = await box.host.connect('mi-spk-1', undefined, {
    url: handoffUrl,
    mime: 'audio/mpeg',
    durationMs: 180_000,
  });
  assert.deepEqual(connected, { ok: true });
  assert.equal(box.xiaomi.playUrlCalls.length, 1, '交接只下发一次流，不先 0 起播再 seek 重推');

  const pushedProxyUrl = box.xiaomi.playUrlCalls[0].url;
  const fetched = await new Promise((resolve, reject) => {
    http.get(pushedProxyUrl, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
      );
      res.on('error', reject);
    });
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers['content-type'], 'audio/mpeg');
  // 20s / 180s * 4096B = 455 字节偏移。
  const expectedOffset = Math.floor((20 / 180) * data.length);
  assert.equal(fetched.body.length, data.length - expectedOffset);
  assert.deepEqual(
    fetched.body.subarray(0, 32),
    data.subarray(expectedOffset, expectedOffset + 32),
  );

  // 切回本机再连接：本机当前路径是 .ogg 且未给预解析 MP3 时，不应把 .ogg 推给音箱。
  await box.host.activateLocal('user');
  box.xiaomi.playUrlCalls.length = 0;
  const box2 = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-source.ogg`,
    localTimePos: 10,
  });
  await box2.host.refresh();
  const result2 = await box2.host.connect('mi-spk-1');
  assert.equal(result2.ok, true);
  assert.equal(box2.host.snapshot().protocol, 'xiaomi');
  assert.equal(box2.xiaomi.playUrlCalls.length, 0);
});

test('小米播放期间 270ms 本地插值定时器平滑推进 time-update，暂停后停止推进且断连清理定时器', async (t) => {
  const intervals = [];
  const box = await harness(t, {
    localPlaying: true,
    localPath: `${origin}/local-cur.mp3`,
    localTimePos: 30,
    schedule: (fn, ms) => {
      const handle = { fn, ms, cancelled: false };
      intervals.push(handle);
      return {
        cancel() {
          handle.cancelled = true;
        },
      };
    },
  });
  await box.host.refresh();
  assert.deepEqual(
    await box.host.connect('mi-spk-1', undefined, {
      url: `${origin}/pos-track.mp3`,
      mime: 'audio/mpeg',
      durationMs: 180_000,
    }),
    { ok: true },
  );
  // connect 完成后处于播放态（playBody 置 playing=true）。
  box.xiaomi.status = {
    status: 1,
    volume: 30,
    positionSec: 32,
    durationSec: 180,
    positionReported: true,
  };
  await box.host.pollOnce();

  const positionTimers = intervals.filter((item) => item.ms === 270 && !item.cancelled);
  assert.equal(positionTimers.length, 1, '应注册一个 270ms 位置补帧定时器');

  const beforeTicks = box.player.filter(([name]) => name === 'time-update').length;
  box.advance(300);
  positionTimers[0].fn();
  box.advance(300);
  positionTimers[0].fn();
  const ticks = box.player
    .filter(([name]) => name === 'time-update')
    .slice(beforeTicks)
    .map(([, payload]) => payload.time);
  assert.equal(ticks.length, 2, '不跑 2s 云端轮询也应独立发出平滑 time-update');
  assert.ok(ticks[1] > ticks[0] + 0.2 && ticks[0] > 32, `时间应随墙钟递增: ${ticks}`);

  // 暂停后本地补帧不再推进。
  await box.host.pause();
  const afterPauseCount = box.player.filter(([name]) => name === 'time-update').length;
  box.advance(500);
  positionTimers[0].fn();
  assert.equal(
    box.player.filter(([name]) => name === 'time-update').length,
    afterPauseCount,
    '暂停时补帧定时器不得再推进进度',
  );

  // 切回本机后位置定时器被取消回收。
  await box.host.activateLocal('user');
  assert.equal(positionTimers[0].cancelled, true, '离开小米会话应取消位置定时器');
});
