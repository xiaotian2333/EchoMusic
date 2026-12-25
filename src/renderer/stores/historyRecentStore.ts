import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import { removeYouthPlayHistory } from '@/api/user';
import { useHistoryStore } from '@/stores/historyStore';
import { useHistoryOnlineStore } from '@/stores/historyOnlineStore';
import { useUserStore } from '@/stores/user';
import {
  assertYouthHistoryUploadAccepted,
  extractCloudErrorMessage,
  mergeRecentHistory,
} from '@/utils/cloudHistory';
import { captureUserSession, resolveAccountId, userSessionSources } from '@/utils/userSession';
import { resolveSongId } from '../../shared/historyStats';

interface RemovalTarget {
  /** 合并列表里的曲目身份（resolveSongId 口径） */
  id: string;
  /** 所属合并分组键（对齐 Next row->group）：同一分组的本地多行与云端记录一次删净 */
  group: string;
  /** 可提交云端删除的曲库 id（mxid），非曲库曲目为 0 */
  songId: number;
  /** 本机历史中属于该曲目的 historyKey（删除期间新播放产生的新 key 不受影响） */
  localKeys: string[];
  /** 云端删除已确认（本机失败重试时不再重放云端删除） */
  cloudDone: boolean;
}

const BATCH_SIZE = 100;

/**
 * 合并历史的移除状态机（对齐 EchoMusicNext HistoryRecentSource）：
 * - 先按 100 首一批提交云端墓碑（op=0），云端确认后才删除本机记录；
 * - 云端失败不乐观删除、不自动重放，保留剩余批次等待手动重试；
 * - 云端已确认但本机删除失败时，重试只重做本机删除；
 * - 重新选中删除属于新的删除意图，即使旧批次云端已确认也要重新提交云端删除；
 * - 删除期间新播放的同名歌曲（新 historyKey）不受影响。
 */
export const useHistoryRecentStore = defineStore('historyRecent', () => {
  const deleting = ref(false);
  const errorMessage = ref('');
  const removedVersion = ref(0);
  const pendingCount = ref(0);
  const retryAvailable = computed(() => !deleting.value && pendingCount.value > 0);

  let pending: RemovalTarget[] = [];
  let batch: RemovalTarget[] = [];
  let processedCount = 0;
  let operatedAt = 0;
  let cloudWasActive = false;
  let commandEpoch = 0;
  let commandSession: (() => boolean) | null = null;
  let targetBuildSeq = 0;

  const userStore = useUserStore();
  const sessionSources = userSessionSources(userStore);
  const sessionKey = () => sessionSources.map((read) => String(read() ?? '')).join('|');

  const resetDeletion = () => {
    commandEpoch += 1;
    targetBuildSeq += 1;
    pending = [];
    batch = [];
    processedCount = 0;
    operatedAt = 0;
    cloudWasActive = false;
    commandSession = null;
    pendingCount.value = 0;
    deleting.value = false;
    errorMessage.value = '';
  };

  watch(sessionKey, resetDeletion, { flush: 'sync' });

  /**
   * 基于合并分组（与 History 页 mergeRecentHistory 同一函数与分组口径）构建删除目标：
   * 选中一组即带走该组全部本地 historyKey（含同版本历史 view id / 旧 song_key 残留行）与同一个云端 mxid，
   * 并按 group 去重，避免只删内存代表行后重启 hydrate 又冒出 SQLite 残留行。
   *
   * 本地行同时合并存储层全量记录与内存 entries：recordPlay 的内存置顶去重可能把同版本旧行顶出
   * `entries.value`，但旧 song_key 行仍在 SQLite 里；按 historyKey 取并集保证两边都不漏删。
   */
  const buildTargets = async (ids: string[]): Promise<RemovalTarget[]> => {
    const requested = ids.filter((id) => Boolean(id));
    if (!requested.length) return [];
    const historyStore = useHistoryStore();
    const onlineStore = useHistoryOnlineStore();
    const localByKey = new Map<
      string,
      {
        song: (typeof historyStore.entries)[number]['song'];
        lastPlayedAt: number;
        historyKey: string;
      }
    >();
    const rememberLocal = (entry: { song: unknown; lastPlayedAt: number; historyKey: string }) => {
      if (!entry?.song || !entry.historyKey) return;
      const key = entry.historyKey;
      const prev = localByKey.get(key);
      if (!prev || entry.lastPlayedAt >= prev.lastPlayedAt) {
        localByKey.set(key, {
          song: entry.song as (typeof historyStore.entries)[number]['song'],
          lastPlayedAt: Number(entry.lastPlayedAt) || 0,
          historyKey: key,
        });
      }
    };
    for (const entry of historyStore.entries) rememberLocal(entry);

    const storage =
      typeof window !== 'undefined'
        ? (window.electron?.storage as
            { getHistoryEntries?: (payload: unknown) => Promise<unknown> } | undefined)
        : undefined;
    if (storage?.getHistoryEntries) {
      try {
        const saved = await storage.getHistoryEntries({
          accountId: resolveAccountId(useUserStore()),
          offset: 0,
          limit: Number(historyStore.maxEntries) || 1000,
        });
        if (Array.isArray(saved)) {
          for (const item of saved) {
            rememberLocal(item as { song: unknown; lastPlayedAt: number; historyKey: string });
          }
        }
      } catch {
        // 存储读取失败时回退内存已加载条目，不阻塞本地删除。
      }
    }

    const merged = mergeRecentHistory(
      localByKey.size ? [...localByKey.values()] : [],
      onlineStore.cloud.records,
    );
    const selectedGroups = new Set<string>();
    const targets: RemovalTarget[] = [];
    for (const id of requested) {
      const entry = merged.find(
        (item) =>
          !selectedGroups.has(item.group) &&
          (item.group === id ||
            item.id === id ||
            resolveSongId(item.song) === id ||
            (item.songId > 0 && String(item.songId) === id)),
      );
      if (!entry) continue;
      selectedGroups.add(entry.group);
      targets.push({
        id: entry.id,
        group: entry.group,
        songId: entry.songId,
        localKeys: [...new Set(entry.localKeys)],
        cloudDone: false,
      });
    }
    return targets;
  };

  const fail = (message: string) => {
    pending = batch.concat(pending);
    batch = [];
    pendingCount.value = pending.length;
    deleting.value = false;
    errorMessage.value = processedCount
      ? `已处理 ${processedCount} 首，剩余 ${pending.length} 首未完成：${message}`
      : message;
  };

  const localDelete = async (epoch: number): Promise<boolean> => {
    const keys = new Set<string>();
    for (const record of batch) {
      for (const key of record.localKeys) keys.add(key);
    }
    if (keys.size) {
      const historyStore = useHistoryStore();
      const result = await historyStore.removeStoredEntries([...keys]);
      if (epoch !== commandEpoch || (commandSession && !commandSession())) return false;
      if (!result.ok) {
        const cloudAccepted = batch.some((record) => record.songId > 0 && record.cloudDone);
        fail(
          `${
            cloudAccepted ? '云端已处理，本机记录删除失败：' : '删除本机播放历史失败：'
          }${result.error ?? ''}`,
        );
        return false;
      }
    }
    processedCount += batch.length;
    batch = [];
    pendingCount.value = pending.length;
    return true;
  };

  const runNext = async (epoch: number) => {
    const onlineStore = useHistoryOnlineStore();
    while (epoch === commandEpoch) {
      if (commandSession && !commandSession()) return;
      if (!pending.length && !batch.length) {
        const completed = deleting.value;
        deleting.value = false;
        errorMessage.value = '';
        operatedAt = 0;
        pendingCount.value = 0;
        const restoreCloud = cloudWasActive;
        cloudWasActive = false;
        if (restoreCloud) onlineStore.setCloudActive(true);
        if (completed) removedVersion.value += 1;
        return;
      }
      deleting.value = true;
      if (!batch.length) {
        batch = pending.slice(0, BATCH_SIZE);
        pending = pending.slice(batch.length);
        pendingCount.value = pending.length + batch.length;
      }
      const batchIds: number[] = [];
      for (const record of batch) {
        if (record.songId > 0 && !record.cloudDone && !batchIds.includes(record.songId)) {
          batchIds.push(record.songId);
        }
      }
      if (!batchIds.length || !onlineStore.isAuthenticated()) {
        if (!(await localDelete(epoch))) return;
        continue;
      }
      try {
        const response = await removeYouthPlayHistory(batchIds, operatedAt);
        // 整体成功不等于逐条生效：校验 uploaded_mix_ids / upload_result，未全部接受不删本机
        assertYouthHistoryUploadAccepted(response, batchIds, '删除云端播放历史失败');
      } catch (error) {
        if (epoch !== commandEpoch || (commandSession && !commandSession())) return;
        fail(extractCloudErrorMessage(error, '删除云端播放历史失败'));
        return;
      }
      if (epoch !== commandEpoch || (commandSession && !commandSession())) return;
      for (const record of batch) record.cloudDone = true;
      onlineStore.removeAcknowledgedCloud(batchIds, operatedAt);
      if (!(await localDelete(epoch))) return;
    }
  };

  /** 从合并的播放历史中移除指定曲目（同时同步当前账号的云端记录） */
  const removeMany = async (ids: string[]) => {
    if (deleting.value) return;
    const session = captureUserSession(useUserStore());
    const buildSeq = ++targetBuildSeq;
    const selected = await buildTargets(ids);
    if (buildSeq !== targetBuildSeq || !session()) return;
    if (!selected.length) return;
    const onlineStore = useHistoryOnlineStore();
    const hasPendingRetry = pending.length > 0;
    if (hasPendingRetry) {
      // 上次失败仍有待重试批次：按同一分组键合并新选择，不能静默覆盖旧 pending
      const existing = new Map(pending.map((record) => [record.group, record]));
      for (const target of selected) {
        const found = existing.get(target.group);
        if (!found) {
          pending.push(target);
          existing.set(target.group, target);
          continue;
        }
        found.localKeys = [...new Set([...found.localKeys, ...target.localKeys])];
        if (!found.songId && target.songId) found.songId = target.songId;
        // 重新选中删除是新的删除意图：旧批次可能已确认过云端删除，但之后的新播放
        // 会产生新的云端记录，必须重新提交云端删除，不能沿用旧的 cloudDone 回执
        found.cloudDone = false;
      }
    } else {
      pending = selected;
      batch = [];
    }
    processedCount = 0;
    operatedAt = Math.floor(Date.now() / 1000);
    errorMessage.value = '';
    deleting.value = true;
    pendingCount.value = pending.length;
    if (!hasPendingRetry) {
      cloudWasActive = onlineStore.cloud.active;
      if (cloudWasActive) onlineStore.setCloudActive(false);
    } else if (!cloudWasActive && onlineStore.cloud.active) {
      cloudWasActive = true;
      onlineStore.setCloudActive(false);
    }
    const epoch = ++commandEpoch;
    commandSession = captureUserSession(useUserStore());
    await runNext(epoch);
  };

  /** 重试上次失败后剩余的批次（云端已确认的批次只补做本机删除） */
  const retryDeletion = async () => {
    if (deleting.value || !pending.length) return;
    errorMessage.value = '';
    deleting.value = true;
    await runNext(commandEpoch);
  };

  return {
    deleting,
    errorMessage,
    retryAvailable,
    removedVersion,
    removeMany,
    retryDeletion,
    resetDeletion,
  };
});
