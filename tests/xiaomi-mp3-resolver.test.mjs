import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as xiaomiShared from '../src/shared/xiaomiCast.ts';

const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

function makeResolverFixture(outputProtocol, defaultQuality = 'flac') {
  const calls = { merge: [], mp3: [] };
  const { createResolver } = compile('../src/renderer/stores/player/resolver.ts', {
    '@/api/music': {
      getSongPrivilegeLite: async () => ({ status: 1, data: [] }),
      getSongUrl: async (hash, quality) => {
        calls.merge.push({ hash, quality });
        return { status: 1, url: [`https://cdn.example/${hash}-${quality || 'def'}.ogg`] };
      },
      getSongMp3Url: async (hash, quality) => {
        calls.mp3.push({ hash, quality });
        const ok = quality === '320' || quality === '128';
        return {
          status: 1,
          url: ok ? [`https://cdn.example/${hash}-${quality}.mp3`] : [],
        };
      },
      getCloudSongUrl: async () => null,
      getSongClimax: async () => ({}),
    },
    '@/utils/logger': { debug() {}, info() {}, warn() {}, error() {} },
    '@/utils/cover': { normalizeCoverUrl: (v) => v },
    '@/utils/song': {
      clampPreferredAudioQuality: (q) => q || '128',
      doesRelateGoodMatchQuality: () => false,
      getSongQualityCandidates: () => ['128'],
      isViperAudioQuality: () => false,
      resolveEffectiveSongQuality: () => '128',
    },
    '@/utils/songQualityAccess': {
      getPlaybackQualityAccessReason: () => '',
      parseSongQualityAccess: () => ({ qualities: [] }),
    },
    '@/plugins/audioSource': {
      resolvePluginAudioSource: async () => null,
      transformPluginAudioSource: async (_ctx, source) => source,
    },
    '@/services/cloudAudioIndex': { getCloudAudioSourceForSong: async () => null },
    './utils': {
      normalizeEffect: (v) => v || 'none',
      normalizeQuality: (v) => v || 'flac',
      resolveTrackLoudness: () => null,
      resolveUrlsFromResponse: (res) => (Array.isArray(res?.url) ? res.url : []),
      resolveAudioFailureReason: () => null,
      summarizeSong: (s) => ({ id: s?.id }),
    },
  });

  const state = {
    audioEffect: 'none',
    currentTrackId: 'track-1',
    currentAudioUrl: 'https://cdn.example/old.ogg',
    currentResolvedSourceKind: 'catalog',
    currentResolvedAudioQuality: 'flac',
    currentResolvedAudioEffect: 'none',
    currentTrackSnapshot: null,
  };
  const resolver = createResolver(
    state,
    { refreshFavoriteSongIdentity() {} },
    { defaultAudioQuality: defaultQuality, compatibilityMode: true, viperQualityEnabled: true },
    {
      ensure: async () => ({ status: 1, data: [] }),
      membership: { concept: true, superVip: true },
      captureAccessRequest: () => () => true,
    },
    undefined,
    undefined,
    () => outputProtocol,
  );
  return { resolver, calls };
}

const track = {
  id: 'track-1',
  hash: 'ABCDEF1234567890ABCDEF1234567890',
  albumId: 1001,
  albumAudioId: 2002,
  duration: 236,
  relateGoods: [{ quality: '128', hash: 'ABCDEF1234567890ABCDEF1234567890' }],
};

test('小米音箱投放改走 /song/url 解析 MP3，不复用本机 OGG 缓存也不请求聚合 OGG', async () => {
  const { resolver, calls } = makeResolverFixture('xiaomi');
  const result = await resolver.resolveAudioUrl({
    ...track,
    audioUrl: 'https://cdn.example/old.ogg',
  });
  assert.equal(result.url, `https://cdn.example/${track.hash}-320.mp3`);
  assert.equal(result.quality, '320');
  assert.equal(result.effect, 'none');
  assert.deepEqual(calls.mp3, [{ hash: track.hash, quality: '320' }]);
  assert.equal(calls.merge.length, 0, '小米 MP3 命中时不应再调聚合接口拿 OGG');
});

test('本机播放保持既有聚合取址路径，不调用 /song/url MP3 分支', async () => {
  const { resolver, calls } = makeResolverFixture('local');
  await resolver.resolveAudioUrl({ ...track, audioUrl: undefined });
  assert.equal(calls.mp3.length, 0);
  assert.ok(calls.merge.length >= 1);
});

test('小米音箱播放偏好 128 时优先取 128 MP3，且 320 失败时回退 128', async () => {
  const { resolver, calls } = makeResolverFixture('xiaomi', '128');
  const result = await resolver.resolveAudioUrl(track);
  assert.equal(result.quality, '128');
  assert.equal(result.url.endsWith('.mp3'), true);
  assert.deepEqual(calls.mp3, [{ hash: track.hash, quality: '128' }]);

  assert.deepEqual(xiaomiShared.xiaomiMp3QualityCandidates('flac'), ['320', '128']);
  assert.equal(xiaomiShared.isMp3AudioUrl('https://x/a.mp3?token=1'), true);
  assert.equal(xiaomiShared.isMp3AudioUrl('https://x/a.ogg?token=1'), false);
});

test('远端原曲投放（DLNA / 小米）禁用分轨混音加载，本机保留分轨能力', () => {
  const src = readFileSync(
    new URL('../src/renderer/stores/player/playback.ts', import.meta.url),
    'utf8',
  );
  const start = src.indexOf('  const shouldLoadStemMix =');
  const end = src.indexOf('  const STEM_TRACKS_CACHE_TTL_MS', start);
  assert.ok(start >= 0 && end > start);
  const code = transformSync(src.slice(start, end), { loader: 'ts' }).code;
  const buildFn = new Function(
    'settingStore',
    'state',
    'getOutputProtocol',
    `${code}; return shouldLoadStemMix;`,
  );
  const settingStore = { stemMixingEnabled: true };
  const state = { audioEffect: 'none' };
  const song = { id: '1', hash: 'abc' };
  assert.equal(buildFn(settingStore, state, () => 'xiaomi')(song), false);
  assert.equal(buildFn(settingStore, state, () => 'dlna')(song), false);
  assert.equal(buildFn(settingStore, state, () => 'local')(song), true);
});
