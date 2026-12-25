import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as pinia from 'pinia';
import * as vue from 'vue';
import { stampPluginSongs } from '../src/renderer/plugins/favorites.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const compile = (path, dependencies = {}) => {
  const module = { exports: {} };
  const code = transformSync(read(path), { loader: 'ts', format: 'cjs' }).code;
  new Function('require', 'module', 'exports', code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name} for ${path}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
};

const historyStats = compile('../src/shared/historyStats.ts');
const embeddedMetadata = compile('../src/shared/embeddedMetadata.ts');
const searchHighlight = compile('../src/shared/searchHighlight.ts');
const historyLimits = compile('../src/renderer/utils/historyLimits.ts');
const userSession = compile('../src/renderer/utils/userSession.ts');
const cloudHistory = compile('../src/renderer/utils/cloudHistory.ts', {
  '../../shared/historyStats': historyStats,
});
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const decimalText = (value) => {
  const text = String(value ?? '').trim();
  return /^\d+$/.test(text) && text.replace(/^0+/, '') ? text.replace(/^0+/, '') : '';
};

/** 与 lib.rs normalize_song_key / history_key_for_song 相同口径的内存 SQLite 桩 */
const createSqliteLikeStorage = (seedRows = []) => {
  const rows = new Map();
  const removedBatches = [];
  const songKeyOf = (song) => {
    const explicit = decimalText(song.song_id);
    if (explicit) return `mx:${explicit}`;
    const mix = String(song.mixSongId ?? '').trim();
    if (mix && mix !== '0') return `mx:${mix}`;
    if (song.hash) return `hash:${String(song.hash).toLowerCase()}`;
    return `id:${song.id ?? ''}`;
  };
  const historyKeyOf = (song, playedAt) => {
    const explicit = decimalText(song.song_id);
    const prefix =
      explicit ||
      String(song.mixSongId ?? '') ||
      String(song.fileId ?? '') ||
      String(song.id ?? '0');
    return `${prefix}:${playedAt}`;
  };
  const project = (row) => ({
    song: {
      ...structuredClone(row.song),
      historyKey: row.historyKey,
      lastPlayedAt: row.lastPlayedAt,
      playCount: row.playCount,
      listenedMs: row.listenedMs,
    },
    lastPlayedAt: row.lastPlayedAt,
    playCount: row.playCount,
    listenedMs: row.listenedMs,
    source: row.source,
    historyKey: row.historyKey,
  });
  for (const seed of seedRows) {
    rows.set(`${seed.accountId}|${seed.songKey}`, { ...seed });
  }

  return {
    rows,
    removedBatches,
    async adoptHistoryLegacy() {
      return { ok: true };
    },
    async getHistoryEntries({ accountId, offset = 0, limit = 1000 }) {
      return [...rows.values()]
        .filter((row) => row.accountId === accountId)
        .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
        .slice(offset, offset + limit)
        .map(project);
    },
    async getHistoryListenTotal() {
      return { ok: true, listenedMs: 0 };
    },
    async recordHistoryPlay({ accountId, song, playedAt, source }) {
      const key = `${accountId}|${songKeyOf(song)}`;
      const old = rows.get(key);
      const next = {
        accountId,
        songKey: songKeyOf(song),
        song: structuredClone(song),
        lastPlayedAt: playedAt,
        playCount: (old?.playCount ?? 0) + 1,
        listenedMs: old?.listenedMs ?? 0,
        source: source || old?.source || 0,
        historyKey: historyKeyOf(song, playedAt),
      };
      rows.set(key, next);
      return project(next);
    },
    async addHistoryListenTime({ accountId, song, listenedMs }) {
      const row = rows.get(`${accountId}|${songKeyOf(song)}`);
      if (!row) return { ok: true, updated: 0, listenedMs: 0, totalListenedMs: 0 };
      row.listenedMs += listenedMs;
      return { ok: true, updated: 1, listenedMs: row.listenedMs, totalListenedMs: row.listenedMs };
    },
    async removeHistoryEntries({ accountId, historyKeys }) {
      const wanted = new Set(historyKeys);
      removedBatches.push([...historyKeys]);
      for (const [key, row] of rows) {
        if (row.accountId === accountId && wanted.has(row.historyKey)) rows.delete(key);
      }
      return { ok: true };
    },
    async clearHistory({ accountId }) {
      for (const [key, row] of rows) if (row.accountId === accountId) rows.delete(key);
      return { ok: true };
    },
  };
};

const waitFor = async (predicate, timeout = 2000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const setup = (t, { storage, cloudPages = [] }) => {
  const clockRef = { value: 1_760_000_001_000 };
  t.mock.method(Date, 'now', () => clockRef.value);

  pinia.setActivePinia(pinia.createPinia());
  const user = vue.reactive({
    isLoggedIn: true,
    accountRevision: 0,
    info: { userid: '900001', token: 'token-900001' },
  });
  globalThis.window = { electron: { storage } };
  t.after(() => {
    delete globalThis.window;
  });

  const historyModule = compile('../src/renderer/stores/historyStore.ts', {
    pinia,
    vue,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/userSession': { resolveAccountId: userSession.resolveAccountId },
    '@/utils/logger': logger,
    '@/services/songMetadata': { completeSongMetadata: async (songs) => songs },
    '@/utils/mappers/songMetadata': { needsSongMetadata: () => false },
    '@/utils/historyLimits': historyLimits,
    '../../shared/historyStats': historyStats,
    '../../shared/embeddedMetadata': embeddedMetadata,
    '../../shared/searchHighlight': searchHighlight,
  });

  const removeCalls = [];
  const api = {
    getYouthPlayHistory: async () => {
      const page = cloudPages.length ? cloudPages[0] : { songs: [], bp: '', has_more: false };
      return {
        status: 1,
        error_code: 0,
        data: { userid: 900001, ...page, songs: page.songs ?? [] },
      };
    },
    getYouthListenRank: async () => ({ status: 1, data: { lists: [] } }),
    getYouthListenRankTotal: async () => ({ status: 1, data: {} }),
    removeYouthPlayHistory: async (ids, operatedAt) => {
      removeCalls.push({ ids: [...ids], operatedAt });
      return {
        status: 1,
        error_code: 0,
        data: { bp: 'ack', uploaded_mix_ids: [...ids] },
      };
    },
  };

  const onlineModule = compile('../src/renderer/stores/historyOnlineStore.ts', {
    pinia,
    vue,
    '@/api/user': api,
    '@/stores/user': { useUserStore: () => user },
    '@/utils/cloudHistory': cloudHistory,
    '@/utils/userSession': userSession,
  });
  const recentModule = compile('../src/renderer/stores/historyRecentStore.ts', {
    pinia,
    vue,
    '@/api/user': api,
    '@/stores/historyStore': { useHistoryStore: () => history },
    '@/stores/historyOnlineStore': { useHistoryOnlineStore: () => online },
    '@/stores/user': { useUserStore: () => user },
    '@/utils/cloudHistory': cloudHistory,
    '@/utils/userSession': userSession,
    '../../shared/historyStats': historyStats,
  });

  const history = historyModule.useHistoryStore();
  const online = onlineModule.useHistoryOnlineStore();
  const recent = recentModule.useHistoryRecentStore();
  return { clockRef, history, online, recent, removeCalls };
};

const cloudRow = (mxid, playedAtMs) => ({
  mxid: String(mxid),
  ot: Math.floor(playedAtMs / 1000),
  pc: 90,
  op: 1,
  info: { name: `云端${mxid}`, singername: '歌手', hash: 'h'.repeat(32), timelen: 200000 },
});

test('插件显式 songId：按版本区分本地行、合并云端、按版本一次删净本地多行与云端墓碑', async (t) => {
  const HASH = 'abcdef0123456789abcdef0123456789';
  const HASH_UPPER = HASH.toUpperCase();
  const cloudPlayedAt = 1_760_000_002_000;

  // 预置一条升级前遗留的本地行：同为 song_id=123，但存储 song_key 是旧 hash 行、historyKey 不同。
  const storage = createSqliteLikeStorage([
    {
      accountId: '900001',
      songKey: `hash:${HASH}`,
      song: { id: `cloud:${HASH}`, mixSongId: 0, song_id: '123', title: '版本123', hash: HASH },
      lastPlayedAt: 1_760_000_000_000,
      playCount: 1,
      listenedMs: 0,
      source: 0,
      historyKey: 'legacy123:1760000000000',
    },
  ]);
  const { clockRef, history, online, recent, removeCalls } = setup(t, {
    storage,
    cloudPages: [
      {
        songs: [cloudRow(123, cloudPlayedAt), cloudRow(789, cloudPlayedAt + 1000)],
        bp: '',
        has_more: false,
      },
    ],
  });

  // 插件按 Next 契约传自定义字符串 id + songId（MixSongID）+ hash，并在 plugin_data 放干扰编号。
  const rawA = {
    id: `kugou:${HASH}`,
    songId: '123',
    mixSongId: 0,
    title: '版本123',
    artist: '歌手',
    duration: 200,
    coverUrl: '',
    audioUrl: '',
    hash: HASH_UPPER,
    plugin_data: { song_id: '999' },
  };
  const [stampedA] = stampPluginSongs('music-plugin', [rawA]);
  assert.equal(stampedA.song_id, '123');
  assert.equal(rawA.song_id, undefined, '插件传入对象不被原地修改');

  await history.recordPlay(stampedA, { source: 1 });
  clockRef.value += 2_000;
  const rawB = {
    ...rawA,
    id: `other:${HASH}`,
    songId: '456',
    song_id: undefined,
    title: '版本456',
    hash: HASH,
  };
  delete rawB.song_id;
  const [stampedB] = stampPluginSongs('music-plugin', [rawB]);
  await history.recordPlay(stampedB, { source: 1 });

  // 本地存储层应有 3 行（123 新行、123 旧别名行、456 独立版本行），但视图归并成 2 组。
  await history.addListenTime(stampedA, 1_000);
  await history.addListenTime(stampedB, 2_000);
  const versionRows = [...storage.rows.values()];
  assert.equal(versionRows.length, 3);
  const listenedBySongId = new Map();
  for (const row of versionRows) {
    const key = row.song.song_id + ':' + row.historyKey;
    listenedBySongId.set(key, row.listenedMs);
  }
  assert.equal(
    versionRows.filter((row) => row.song.song_id === '123').length,
    2,
    '升级前旧行与新行在存储中暂时并存',
  );
  assert.equal(
    versionRows.find((row) => row.song.song_id === '456')?.listenedMs,
    2_000,
    '实听时长只累加到对应版本行，不串到同 hash 另一版本',
  );
  assert.equal(
    versionRows.find((row) => row.song.song_id === '123' && row.songKey === 'mx:123')?.listenedMs,
    1_000,
  );
  assert.ok(listenedBySongId.size === 3);

  // 拉取云端历史（云端只有 mxid=123 与 789）。
  online.setCloudActive(true);
  await waitFor(() => online.cloud.loaded && !online.cloud.loading);
  online.setCloudActive(false);
  assert.equal(online.cloud.records.length, 2);

  const mergedBefore = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  assert.equal(mergedBefore.length, 3, '本地123旧行+新行+云端123合并为一条，456一条，云端789一条');
  const target123 = mergedBefore.find((entry) => entry.group === 'catalog:123');
  assert.ok(target123);
  assert.ok(
    target123.localKeys.length >= 1,
    '内存列表按版本收敛为一条；存储层完整 localKeys 由删除阶段并集收齐',
  );
  assert.equal(target123.song.playCount, 1, '本机最新行 playCount 不被云端 pc=90 覆盖');

  await recent.removeMany([historyStats.resolveSongId(target123.song)]);
  assert.equal(recent.deleting, false);
  assert.equal(recent.errorMessage, '');
  assert.deepEqual(removeCalls, [{ ids: [123], operatedAt: Math.floor(clockRef.value / 1000) }]);
  assert.equal(
    storage.removedBatches.length,
    1,
    '同版本所有本地 historyKey 在一次删除中清理，不残留旧行',
  );
  assert.equal(storage.removedBatches[0].length, 2);
  assert.ok(storage.removedBatches[0].includes('legacy123:1760000000000'));

  assert.deepEqual(
    history.entries.map((entry) => entry.song.song_id),
    ['456'],
    '本地只剩版本456',
  );
  assert.deepEqual(
    online.cloud.records.map((record) => record.id),
    ['789'],
    '云端 mxid=123 墓碑确认后移除',
  );
  const mergedAfter = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  assert.equal(mergedAfter.length, 2);
  assert.ok(mergedAfter.every((entry) => entry.group !== 'catalog:123'));
});

test('私有插件源（pluginSource 非空）与本地文件只删本地，绝不向云端发送其版本号墓碑', async (t) => {
  const HASH_PRIVATE = '11111111111111111111111111111111';
  const storage = createSqliteLikeStorage();
  const { history, online, recent, removeCalls } = setup(t, {
    storage,
    cloudPages: [{ songs: [], bp: '', has_more: false }],
  });
  await history.hydrate();

  const [privateTrack] = stampPluginSongs('music-plugin', [
    {
      id: 'fm-1',
      sourceId: 'fm-1',
      songId: '555',
      mixSongId: 0,
      title: '私有电台曲目',
      artist: '歌手',
      duration: 180,
      coverUrl: '',
      audioUrl: '',
      hash: HASH_PRIVATE,
    },
  ]);
  assert.equal(privateTrack.pluginSource, 'music-plugin/fm-1');
  assert.equal(privateTrack.song_id, '555');

  await history.recordPlay(privateTrack, { source: 1 });
  const merged = cloudHistory.mergeRecentHistory(history.entries, online.cloud.records);
  assert.equal(merged.length, 1);
  assert.notEqual(merged[0].group, 'catalog:555', '私有插件源不按目录 catalog: 归组');
  assert.equal(merged[0].songId, 0);

  await recent.removeMany([historyStats.resolveSongId(merged[0].song)]);
  assert.equal(removeCalls.length, 0, '私有插件源未触发任何云端删除请求');
  assert.equal(history.entries.length, 0);
  assert.equal(recent.removedVersion, 1);
});
