import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundleDir = mkdtempSync(join(tmpdir(), 'echo-xiaomi-bundle-'));
const outfile = join(bundleDir, 'bundle.mjs');

const stubPlugin = {
  name: 'xiaomi-test-stubs',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({
      path: 'electron-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onResolve({ filter: /^\.\.\/logger$/ }, () => ({
      path: 'logger-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onResolve({ filter: /^\.\.\/storage\/kv$/ }, () => ({
      path: 'kv-stub',
      namespace: 'xiaomi-stub',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'xiaomi-stub' }, (args) => {
      if (args.path === 'electron-stub') {
        return {
          contents:
            'export const app = { isPackaged: false }; export const safeStorage = { isEncryptionAvailable: () => false };',
          loader: 'js',
        };
      }
      if (args.path === 'logger-stub') {
        return {
          contents: 'export default { info() {}, warn() {}, error() {}, debug() {} };',
          loader: 'js',
        };
      }
      return {
        contents:
          'export function getKvStorage() { return { get: () => null, set() {}, delete() {} }; }',
        loader: 'js',
      };
    });
  },
};

await build({
  stdin: {
    contents: `
      export * as shared from ${JSON.stringify(join(root, 'src/shared/xiaomiCast.ts'))};
      export { XiaomiBackend } from ${JSON.stringify(join(root, 'src/main/mediaTransport/xiaomiAdapter.ts'))};
      export { MediaServer } from ${JSON.stringify(join(root, 'src/main/mediaTransport/mediaServer.ts'))};
      export { XiaomiAuthStore } from ${JSON.stringify(join(root, 'src/main/outputs/xiaomiAuthStore.ts'))};
      export { XiaomiRuntime } from ${JSON.stringify(join(root, 'src/main/outputs/xiaomiRuntime.ts'))};
    `,
    resolveDir: root,
    sourcefile: 'xiaomi-test-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  plugins: [stubPlugin],
});
process.on('exit', () => {
  try {
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响测试结果。
  }
});

const { shared, XiaomiBackend, MediaServer, XiaomiAuthStore, XiaomiRuntime } = await import(
  pathToFileURL(outfile).href
);

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function makeRangeUpstream(data, options = {}) {
  return http.createServer((req, res) => {
    if (options.head405 && req.method === 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (options.ignoreRange) {
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': data.length,
      });
      if (req.method !== 'HEAD') res.end(data);
      else res.end();
      return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      if (req.method !== 'HEAD') res.end(data.subarray(start, end + 1));
      else res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': data.length,
    });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
}

function makeMemoryStore(encryptionAvailable = true) {
  const map = new Map();
  const xor = (buf) => {
    const out = Buffer.from(buf);
    for (let i = 0; i < out.length; i += 1) out[i] ^= 0x5a;
    return out;
  };
  const store = new XiaomiAuthStore({
    kvGet: (key) => map.get(key) ?? null,
    kvSet: (key, value) => map.set(key, value),
    kvDelete: (key) => map.delete(key),
    isEncryptionAvailable: () => encryptionAvailable,
    encrypt: (plain) => xor(Buffer.from(plain, 'utf8')).toString('base64'),
    decrypt: (base64) => xor(Buffer.from(base64, 'base64')).toString('utf8'),
  });
  return { store, map };
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('passToken 输入支持独立字段与 Cookie 粘贴解析', () => {
  const direct = shared.parsePassTokenInput({ userId: ' 123456 ', passToken: ' ptk-abc ' });
  assert.deepEqual(direct, { ok: true, userId: '123456', passToken: 'ptk-abc' });

  const cookiePaste = shared.parsePassTokenInput({
    passToken: 'deviceId=ABCD; userId=778899; passToken="cookie-pass-token"; cUserId=zz',
  });
  assert.deepEqual(cookiePaste, { ok: true, userId: '778899', passToken: 'cookie-pass-token' });

  const override = shared.parsePassTokenInput({
    userId: '999',
    passToken: 'userId=111; passToken=ptk1',
  });
  assert.deepEqual(override, { ok: true, userId: '999', passToken: 'ptk1' });

  assert.equal(shared.parsePassTokenInput({ passToken: 'only-token' }).ok, false);
  assert.equal(shared.parsePassTokenInput({ userId: 'abc', passToken: 'token' }).ok, false);
  assert.equal(shared.parsePassTokenInput({ passToken: '' }).ok, false);
});

test('登录限速窗口与字节偏移估算边界', () => {
  const now = 1_000_000;
  assert.equal(
    shared.remainingLoginLockSeconds([now - 1000, now - 900, now - 800, now - 700], now),
    0,
  );
  const lock = shared.remainingLoginLockSeconds(
    [now - 1000, now - 900, now - 800, now - 700, now - 600],
    now,
  );
  assert.ok(lock > 290 && lock <= 300);
  assert.equal(
    shared.remainingLoginLockSeconds([now - 301_000, now - 1, now - 2, now - 3, now - 4], now),
    0,
  );

  assert.deepEqual(shared.computeByteOffsetForSeek(60, 180, 900_000), {
    offsetBytes: 300_000,
    streamOffsetSec: 60,
  });
  // 靠近曲尾时夹到安全区间并保证偏移不越界。
  const nearEnd = shared.computeByteOffsetForSeek(999, 180, 900_000);
  assert.ok(nearEnd.offsetBytes < 900_000);
  assert.ok(nearEnd.streamOffsetSec <= 179.5);
  assert.equal(shared.computeByteOffsetForSeek(10, 0, 900_000), null);
  assert.equal(shared.computeByteOffsetForSeek(10, 180, null), null);
  assert.equal(shared.isM3u8Url('https://example.com/live.m3u8?x=1'), true);
  assert.equal(shared.isM3u8Url('https://example.com/a.mp3'), false);
});

// ---------------------------------------------------------------------------
// 加密凭据存储与运行时
// ---------------------------------------------------------------------------

test('凭据仅在 safeStorage 可用时加密落盘，KV 原文不含明文凭据', () => {
  const { store, map } = makeMemoryStore(true);
  const creds = {
    userId: '12345',
    serviceToken: 'service-token-secret-123',
    ssecurity: 'ssec-secret',
    passToken: 'pass-token-secret-456',
    cUserId: '',
    deviceId: 'DEV1',
    obtainedAtMs: 1234,
  };
  assert.equal(store.saveCredentials(creds), true);
  for (const value of map.values()) {
    assert.ok(!String(value).includes('pass-token-secret-456'));
    assert.ok(!String(value).includes('service-token-secret-123'));
  }
  assert.deepEqual(store.loadCredentials(), creds);

  const { store: plainStore, map: plainMap } = makeMemoryStore(false);
  assert.equal(plainStore.saveCredentials(creds), false);
  assert.equal(plainMap.size, 0);
});

test('XiaomiRuntime 扫码登录只向调用方返回脱敏状态，并持久化凭据', async () => {
  const { store, map } = makeMemoryStore(true);
  const credentials = {
    userId: '24680',
    serviceToken: 'svc-secret-token',
    ssecurity: 'ssec',
    passToken: 'ptk-secret-token',
    cUserId: 'cuser',
    deviceId: 'devqr',
    obtainedAtMs: 5000,
  };
  const events = [];
  let setCreds = null;
  const native = {
    async startQrLogin() {
      return {
        sessionId: 'qr-1',
        qrImageUrl: 'https://account.xiaomi.com/qr.png',
        loginUrl: 'https://account.xiaomi.com/qrLogin?x=1',
      };
    },
    async pollQrLogin() {
      return { state: 'confirmed', message: '登录成功', credentials };
    },
    async cancelQrLogin() {},
    setSessionCredentials(value) {
      setCreds = value;
    },
    getSessionCredentials() {
      return setCreds;
    },
    credentialsVersion() {
      return 1;
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    now: () => 10_000,
    onAuthChanged: () => events.push('auth-changed'),
  });

  assert.equal(runtime.authStatus().loggedIn, false);
  const result = await runtime.pollQrLogin('qr-1');
  assert.equal(result.state, 'confirmed');
  assert.equal(result.authStatus.loggedIn, true);
  assert.equal(result.authStatus.userId, '24680');
  assert.ok(!JSON.stringify(result).includes('svc-secret-token'));
  assert.ok(!JSON.stringify(result).includes('ptk-secret-token'));
  assert.deepEqual(store.loadCredentials(), credentials);
  assert.deepEqual(events, ['auth-changed']);

  // 构造新的 runtime 实例（模拟重启）能从加密存储恢复 serviceToken 到原生模块。
  const runtime2 = new XiaomiRuntime({ native, store });
  assert.equal(runtime2.authStatus().loggedIn, true);
  assert.equal(setCreds.serviceToken, 'svc-secret-token');
  assert.ok(map.size > 0);

  await runtime2.logout();
  assert.equal(runtime2.authStatus().loggedIn, false);
  assert.equal(store.loadCredentials(), null);
});

test('passToken 登录失败 5 次触发限速，AUTH_EXPIRED 时标记未登录', async () => {
  const { store } = makeMemoryStore(true);
  let calls = 0;
  const native = {
    async loginWithPassToken() {
      calls += 1;
      return { ok: false, error: 'passToken 已过期', lockRemainingSec: 0 };
    },
    setSessionCredentials() {},
    getSessionCredentials() {
      return null;
    },
    credentialsVersion() {
      return 0;
    },
    async listDevices() {
      throw new Error('AUTH_EXPIRED: token expired');
    },
  };
  let clock = 100_000;
  const runtime = new XiaomiRuntime({ native, store, now: () => clock });
  for (let i = 0; i < 5; i += 1) {
    const result = await runtime.loginWithPassToken({
      passToken: 'userId=12345; passToken=bad-token',
    });
    assert.equal(result.ok, false);
    if (i < 4) assert.equal(calls, i + 1);
  }
  assert.equal(calls, 5);
  const locked = await runtime.loginWithPassToken({
    passToken: 'userId=12345; passToken=bad-token',
  });
  assert.equal(locked.ok, false);
  assert.ok(locked.lockRemainingSec > 0);
  assert.equal(calls, 5, '限速期间不得再调用原生登录接口');
  clock += 301_000;
  assert.equal(runtime.authStatus().lockRemainingSec, 0);
});

test('listDevices 遇到 AUTH_EXPIRED 时把已登录态回落为未登录', async () => {
  const { store } = makeMemoryStore(true);
  const credentials = {
    userId: '111',
    serviceToken: 'svc',
    ssecurity: '',
    passToken: 'ptk',
    cUserId: '',
    deviceId: 'D',
    obtainedAtMs: 1,
  };
  let authChanges = 0;
  const native = {
    setSessionCredentials() {},
    credentialsVersion() {
      return 0;
    },
    async listDevices() {
      throw new Error('AUTH_EXPIRED: serviceToken expired');
    },
  };
  const runtime = new XiaomiRuntime({
    native,
    store,
    onAuthChanged: () => {
      authChanges += 1;
    },
  });
  // 直接放入已登录内存态以模拟运行中 token 被吊销。
  runtime.loggedIn = true;
  runtime.userId = credentials.userId;
  await assert.rejects(() => runtime.listDevices(), /小米登录态已失效/);
  assert.equal(runtime.authStatus().loggedIn, false);
  assert.equal(authChanges, 1);
});

// ---------------------------------------------------------------------------
// MediaServer 虚拟字节偏移中转与长度探测
// ---------------------------------------------------------------------------

test('MediaServer startOffset 将虚拟字节 0 映射到源偏移并正确响应 Range/HEAD', async (t) => {
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => 65 + (i % 26)));
  for (const ignoreRange of [false, true]) {
    const upstream = makeRangeUpstream(data, { ignoreRange });
    const origin = await listen(upstream);
    const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
    await media.start(0);
    t.after(async () => {
      await media.stop();
      await closeServer(upstream);
    });
    const resource = media.registerResource(
      {
        source: { kind: 'http', url: `${origin}/song.mp3` },
        mime: 'audio/mpeg',
        length: data.length,
        startOffset: 400,
      },
      'seek-session',
    );
    assert.ok(resource);

    const full = await request(resource.url);
    assert.equal(full.status, 200);
    assert.equal(Number(full.headers['content-length']), 600);
    assert.equal(full.headers['content-range'], undefined);
    assert.deepEqual(full.body, data.subarray(400));

    const ranged = await request(resource.url, { headers: { Range: 'bytes=10-19' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers['content-range'], 'bytes 10-19/600');
    assert.deepEqual(ranged.body, data.subarray(410, 420));

    const head = await request(resource.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers['content-length']), 600);
    assert.equal(head.body.length, 0);
  }
});

test('probeHttpResource 在 HEAD 被拒时退回 Range 0-0 解析总长度', async (t) => {
  const data = Buffer.from('hello-xiaomi-cast');
  const upstream = makeRangeUpstream(data, { head405: true });
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  t.after(async () => {
    await closeServer(upstream);
  });
  const result = await media.probeHttpResource({ kind: 'http', url: `${origin}/a.flac` });
  assert.equal(result.length, data.length);
  assert.equal(result.mime, 'audio/mpeg');
});

// ---------------------------------------------------------------------------
// XiaomiBackend 状态机：起播、补发、暂停/硬停续播、字节 seek、EOF
// ---------------------------------------------------------------------------

function createBackendFixture(t, options = {}) {
  const data = options.data ?? Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  let clock = 1_000_000;
  const playCalls = [];
  const control = {
    available: true,
    pauseOutcome: 'paused',
    resumeCalls: 0,
    stopCalls: 0,
    stopFastCalls: 0,
    volumeCalls: [],
    async listDevices() {
      return [];
    },
    async playUrl(deviceId, url, opts) {
      playCalls.push({ deviceId, url, opts });
      return { ok: true, method: options.forceMethod ?? 'url' };
    },
    async pause() {
      return { ok: true, outcome: control.pauseOutcome };
    },
    async resume() {
      control.resumeCalls += 1;
    },
    async stop() {
      control.stopCalls += 1;
    },
    async stopFast() {
      control.stopFastCalls += 1;
    },
    async setVolume(_id, volume) {
      control.volumeCalls.push(volume);
    },
    async getPlayStatus() {
      return { status: 1, volume: 30, positionSec: 0, durationSec: 180, positionReported: false };
    },
  };
  return {
    data,
    control,
    playCalls,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
  };
}

async function setupBackend(t, overrides = {}) {
  const fx = createBackendFixture(t, overrides);
  const upstream = makeRangeUpstream(fx.data, overrides.upstreamOptions);
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  await media.start(0);
  const { EventEmitter } = await import('node:events');
  const bus = new EventEmitter();
  const ended = [];
  bus.on('playback-ended', (payload) => ended.push(payload));
  const backend = new XiaomiBackend({
    targetId: 'speaker-1',
    hardware: 'L05B',
    displayName: '客厅音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    control: fx.control,
    media,
    mediaSessionId: 'xiaomi:test',
    bus,
    now: fx.now,
    allowLoopbackRelay: true,
  });
  t.after(async () => {
    await media.stop();
    await closeServer(upstream);
  });
  const sourceUrl = `${origin}/track.mp3`;
  return { ...fx, backend, bus, ended, sourceUrl, media };
}

test('小米投放经局域网中转下发 URL，且 seek 用字节偏移代理精确对齐源字节', async (t) => {
  const { backend, playCalls, sourceUrl, data } = await setupBackend(t);
  await backend.setTrackMeta({ title: '测试曲', durationMs: 180_000 });
  const loaded = await backend.load(sourceUrl);
  assert.ok(loaded && loaded.seq > 0);
  assert.equal(playCalls.length, 1);
  assert.ok(playCalls[0].url.startsWith('http://127.0.0.1:'));
  assert.notEqual(playCalls[0].url, sourceUrl);
  assert.equal(playCalls[0].opts.hardware, 'L05B');

  // 音箱拉到的代理流首字节与源文件一致。
  const firstStream = await request(playCalls[0].url);
  assert.equal(firstStream.status, 200);
  assert.deepEqual(firstStream.body, data);

  // seek 到 60s（总 180s，源长 1000B）→ 字节偏移 floor(60/180*1000)=333。
  await backend.seek(60);
  assert.equal(playCalls.length, 2);
  assert.notEqual(playCalls[1].url, playCalls[0].url);
  const state = await backend.getState();
  assert.equal(state.trackGeneration, loaded.seq, 'seek 不应改变 trackGeneration');

  const ranged = await request(playCalls[1].url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 10-19/667');
  assert.deepEqual(ranged.body, data.subarray(343, 353));

  // 流内位置 5s 加上 seek 偏移 60s = 曲内约 65s。
  backend.observeStatus({
    status: 1,
    positionSec: 5,
    durationSec: 120,
    volume: 25,
    positionReported: true,
  });
  const pos = backend.currentPositionSec();
  assert.ok(pos >= 65 && pos < 65.2, `expected ~65s, got ${pos}`);
});

test('起播确认：超宽限期音箱仍报停止才补发，补发后重新计时且恢复播放即停补', async (t) => {
  const { backend, playCalls, sourceUrl, advance } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);
  assert.equal(playCalls.length, 1);

  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 1, '宽限期内不得补发');

  advance(6_000);
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 2);

  // 刚补发完马上又收到停止（模拟旧轮询状态延迟），不能立刻连发第 2 次补发。
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  await backend.flushBackground();
  assert.equal(playCalls.length, 2, '补发后宽限计时必须重置');

  backend.observeStatus({ status: 1, positionSec: 1, durationSec: 180, positionReported: true });
  advance(10_000);
  backend.observeStatus({ status: 1, positionSec: 11, durationSec: 180, positionReported: true });
  assert.equal(playCalls.length, 2);
});

test('暂停软生效用 resume 恢复；硬停后从原位置重推 URL 续播；暂停态 seek 后保持暂停', async (t) => {
  const { backend, playCalls, control, sourceUrl } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);
  assert.equal(playCalls.length, 1);

  control.pauseOutcome = 'paused';
  await backend.pause();
  assert.equal((await backend.getState()).state, 'paused');
  await backend.play();
  assert.equal(control.resumeCalls, 1);
  assert.equal(playCalls.length, 1, '软暂停恢复不应重推 URL');

  // 推进位置后硬停。
  control.pauseOutcome = 'stopped';
  await backend.pause();
  await backend.play();
  assert.equal(playCalls.length, 2, '硬停恢复需按位置重推偏移 URL');
  assert.equal(control.resumeCalls, 1);

  // 暂停态 seek 会先把新 URL 推给音箱，再补发 pause 让音箱停住。
  await backend.pause();
  await backend.seek(30);
  const state = await backend.getState();
  assert.equal(state.state, 'paused');
  assert.ok(Math.abs(state.positionSec - 30) < 0.5);
});

test('曲末位置回绕只触发一次 EOF 并先下发 stopFast；用户主动停止不触发 EOF', async (t) => {
  const { backend, control, ended, sourceUrl, advance } = await setupBackend(t);
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(sourceUrl);

  advance(12_000);
  backend.observeStatus({
    status: 1,
    positionSec: 178,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  backend.observeStatus({
    status: 1,
    positionSec: 1,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  assert.equal(ended.length, 1);
  assert.equal(control.stopFastCalls, 1);

  advance(5_000);
  backend.observeStatus({
    status: 1,
    positionSec: 6,
    durationSec: 180,
    volume: 30,
    positionReported: true,
  });
  assert.equal(ended.length, 1, '同一首曲末只能推进一次');

  // 重新 load 后用户主动 stop：之后的停止状态不得判为 EOF。
  await backend.load(`${sourceUrl}?v=2`);
  await backend.stop();
  advance(20_000);
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  backend.observeStatus({ status: 0, positionSec: 0, durationSec: 180, positionReported: false });
  assert.equal(ended.length, 1);
});

test('扫码轮询的过期、取消与真实失败状态区分，并透传 qrTips', async (t) => {
  const { store } = makeMemoryStore(true);
  let nextPoll = { state: 'waiting', message: '等待扫码' };
  const native = {
    async startQrLogin() {
      return {
        sessionId: 'qr-x',
        qrImageUrl: 'https://account.xiaomi.com/qr.png',
        loginUrl: 'https://c3.account.xiaomi.com/longPolling/login?ticket=test',
        qrTips: '官方扫码提示',
      };
    },
    async pollQrLogin() {
      return nextPoll;
    },
    async cancelQrLogin() {},
  };
  const runtime = new XiaomiRuntime({ native, store });
  const started = await runtime.startQrLogin();
  assert.equal(started.ok, true, started.error);
  assert.equal(started.qrTips, '官方扫码提示');
  assert.ok(started.qrDataUrl?.startsWith('data:image/png;base64,') || started.qrDataUrl);

  nextPoll = { state: 'expired', message: '二维码已过期' };
  const expired = await runtime.pollQrLogin('qr-x');
  assert.equal(expired.state, 'expired');
  assert.equal(expired.authStatus.lastError, null);

  nextPoll = { state: 'failed', message: '二维码登录已取消' };
  const cancelled = await runtime.pollQrLogin('qr-x');
  assert.equal(cancelled.state, 'failed');
  assert.equal(cancelled.authStatus.lastError, null, '用户主动取消不应写入 lastError');

  nextPoll = { state: 'failed', message: '小米返回了登录页 HTML' };
  const failed = await runtime.pollQrLogin('qr-x');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.authStatus.lastError, '小米返回了登录页 HTML');
  void t;
});

test('上游返回 application/octet-stream 时仍保持 audio/mpeg 中转类型，字节偏移起点单次下发', async (t) => {
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 251));
  const upstream = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    const ct = 'application/octet-stream';
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, {
        'Content-Type': ct,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
      });
      if (req.method !== 'HEAD') res.end(data.subarray(start, end + 1));
      else res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': data.length });
    if (req.method !== 'HEAD') res.end(data);
    else res.end();
  });
  const origin = await listen(upstream);
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  await media.start(0);
  t.after(async () => {
    await media.stop();
    await closeServer(upstream);
  });
  const { EventEmitter } = await import('node:events');
  const playCalls = [];
  const backend = new XiaomiBackend({
    targetId: 'speaker-1',
    hardware: 'L05B',
    displayName: '小米音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    media,
    mediaSessionId: 'xiaomi:mime-test',
    bus: new EventEmitter(),
    now: () => 1_000_000,
    allowLoopbackRelay: true,
    control: {
      available: true,
      async listDevices() {
        return [];
      },
      async playUrl(_id, url) {
        playCalls.push(url);
        return { ok: true, method: 'music' };
      },
      async pause() {
        return { ok: true, outcome: 'paused' };
      },
      async resume() {},
      async stop() {},
      async stopFast() {},
      async setVolume() {},
      async getPlayStatus() {
        return { status: 1, positionSec: 0, durationSec: 180, positionReported: false };
      },
    },
  });

  await backend.setTrackMeta({ durationMs: 180_000 });
  backend.prepareStartPosition(60);
  await backend.load(`${origin}/track.mp3`);
  assert.equal(playCalls.length, 1, '预置起始位置后只应下发一次流');

  const full = await request(playCalls[0]);
  assert.equal(full.headers['content-type'], 'audio/mpeg');
  assert.equal(full.body.length, 1000 - 333);
  assert.deepEqual(full.body.subarray(0, 16), data.subarray(333, 349));
  assert.ok(Math.abs(backend.currentPositionSec() - 60) < 1);
});

test('投递方式决策：公网链接直投公网 URL，内网回环/鉴权头/本地文件走中转', () => {
  const pub = 'http://fs.youthandroid2.kugou.com/2026/track.mp3?sign=abc';
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'auto' }).kind, 'direct');
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'direct' }).kind, 'direct');
  assert.equal(shared.chooseXiaomiDeliveryMode({ url: pub, mode: 'relay' }).kind, 'relay');
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'http://192.168.1.20/a.mp3', mode: 'auto' }).kind,
    'direct',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'http://127.0.0.1:3000/a.mp3', mode: 'direct' }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({
      url: 'https://cdn.example/a.mp3',
      headers: { Cookie: 'foo=bar' },
      mode: 'auto',
    }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'file:///D:/a.mp3', mode: 'direct' }).kind,
    'relay',
  );
  assert.equal(
    shared.chooseXiaomiDeliveryMode({ url: 'C:/music/a.mp3', mode: 'auto' }).kind,
    'relay',
  );
});

test('公网直链模式直接推原始公网 URL 给音箱（不经本机中转），并拒绝无偏移入口的 seek', async (t) => {
  const { EventEmitter } = await import('node:events');
  const playCalls = [];
  const media = new MediaServer({ bindHost: '127.0.0.1', log: () => {} });
  // 故意不启动 media 且 allowLoopbackRelay=false：若误走局域网中转必然抛错。
  const backend = new XiaomiBackend({
    targetId: 'remote-spk',
    hardware: 'L05B',
    displayName: '异地音箱',
    routeEpoch: 1,
    trackGeneration: 1,
    media,
    mediaSessionId: 'xiaomi:direct-test',
    bus: new EventEmitter(),
    allowLoopbackRelay: false,
    getDeliveryMode: () => 'auto',
    control: {
      available: true,
      async listDevices() {
        return [];
      },
      async playUrl(_id, url) {
        playCalls.push(url);
        return { ok: true, method: 'music' };
      },
      async pause() {
        return { ok: true, outcome: 'paused' };
      },
      async resume() {},
      async stop() {},
      async stopFast() {},
      async setVolume() {},
      async getPlayStatus() {
        return { status: 1, positionSec: 0, durationSec: 180, positionReported: false };
      },
    },
  });
  t.after(async () => {
    await media.stop();
  });

  const publicUrl = 'http://fs.youthandroid2.kugou.com/20261225/abc/v3/hash/track.mp3?token=xyz';
  await backend.setTrackMeta({ durationMs: 180_000 });
  await backend.load(publicUrl);
  assert.deepEqual(playCalls, [publicUrl], '推给音箱的应是完整原始公网 URL');
  assert.equal(backend.activeToken, null);
  assert.equal(media.port, 0, '公网直链不应启动本机局域网中转服务');
  const state = await backend.getState();
  assert.equal(state.capabilities.relayed, false);
  assert.equal(state.capabilities.seek, 'none');

  await assert.rejects(() => backend.seek(30), /公网直链/);
  assert.equal(playCalls.length, 1, '直链模式 seek 失败不得向音箱推送任何坏 URL');
});
