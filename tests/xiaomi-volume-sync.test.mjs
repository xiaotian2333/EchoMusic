import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync, transformSync } from 'esbuild';

const require = createRequire(import.meta.url);

const compile = (path, dependencies = {}) => {
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    mod,
    mod.exports,
  );
  return mod.exports;
};

const { createAudioManager } = compile('../src/renderer/stores/player/audio.ts', {
  './utils': {
    buildMediaState: () => ({}),
    clampNumber: (v, min, max) => Math.min(max, Math.max(min, v)),
    normalizeEffect: (v) => v || 'none',
    normalizeQuality: (v) => v,
  },
  '../../../shared/playback': { DEFAULT_PLAYER_VOLUME: 80 },
  '../../../shared/xiaomiCast': { isXiaomiQualityAboveHigh: () => false },
  './stateMachine': { getPlaybackIsLoading: () => false },
});

test('audioManager.syncRemoteVolume 只更新本地音量镜像不回发 setVolume，冷却期内忽略旧回报', () => {
  const state = { volume: 32, lastNonZeroVolume: 32 };
  const mirrorCalls = [];
  const engine = {
    volume: 32,
    setVolume(value) {
      throw new Error(`syncRemoteVolume 不得调用 engine.setVolume 触发 IPC 回声: ${value}`);
    },
    syncExternalVolume(value) {
      mirrorCalls.push(value);
      this.volume = value;
      return value;
    },
  };
  const manager = createAudioManager(state, engine, async () => {}, {
    defaultAudioQuality: '128',
    stemMixingEnabled: false,
  });

  // 音箱端从 32 调到 58：本地 state 与引擎镜像同步更新，非零记忆同步。
  assert.equal(manager.syncRemoteVolume(58, 10_000), true);
  assert.equal(state.volume, 58);
  assert.equal(state.lastNonZeroVolume, 58);
  assert.equal(engine.volume, 58);
  assert.deepEqual(mirrorCalls, [58]);

  // 用户刚在软件内把音量设为 80（setVolume 会发一次 IPC，由 mock 记录而不报错）。
  let ipcLikeCalls = 0;
  engine.setVolume = (value) => {
    ipcLikeCalls += 1;
    return value;
  };
  const beforeSet = Date.now();
  manager.setVolume(80);
  assert.equal(state.volume, 80);
  assert.equal(ipcLikeCalls, 1);

  // 冷却期内收到旧快照 58 或排队的中间值 60：不回拉滑块；收到与当前一致的 80 视为确认通过。
  assert.equal(manager.syncRemoteVolume(58, beforeSet + 300), false);
  assert.equal(state.volume, 80);
  assert.equal(manager.syncRemoteVolume(60, beforeSet + 900), false);
  assert.equal(state.volume, 80);
  assert.equal(manager.syncRemoteVolume(80, beforeSet + 400), true);

  // 冷却期过后音箱端外部调节为 45：重新接受并同步（含静音 0 时不覆盖 lastNonZeroVolume）。
  assert.equal(manager.syncRemoteVolume(45, beforeSet + 2_000), true);
  assert.equal(state.volume, 45);
  assert.equal(state.lastNonZeroVolume, 45);
  assert.equal(manager.syncRemoteVolume(0, beforeSet + 3_000), true);
  assert.equal(state.volume, 0);
  assert.equal(state.lastNonZeroVolume, 45);
});

test('PlayerEngine.syncExternalVolume 只更新本地 volume 值且不调用 player:set-volume IPC', () => {
  const ipcVolumes = [];
  globalThis.window = {
    electron: {
      player: {
        setVolume: (value) => {
          ipcVolumes.push(value);
          return Promise.resolve();
        },
      },
    },
  };
  try {
    const bundle = buildSync({
      entryPoints: ['src/renderer/utils/player.ts'],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
    }).outputFiles[0].text;
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', bundle)(require, mod, mod.exports);
    // 不跑构造函数（避免绑定整套原生事件回调），只验证原型上的音量镜像与 setVolume IPC 行为。
    const engine = Object.create(mod.exports.PlayerEngine.prototype);
    engine.volumeValue = 30;

    engine.setVolume(50);
    assert.deepEqual(ipcVolumes, [50]);
    assert.equal(engine.volume, 50);

    const result = engine.syncExternalVolume(68);
    assert.equal(result, 68);
    assert.equal(engine.volume, 68);
    assert.equal(engine.syncExternalVolume(120), 100);
    assert.equal(engine.volume, 100);
    assert.deepEqual(ipcVolumes, [50], '镜像同步不得再向主进程发 set-volume IPC');
  } finally {
    delete globalThis.window;
  }
});
