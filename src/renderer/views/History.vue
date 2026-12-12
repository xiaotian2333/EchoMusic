<script setup lang="ts">
import { useRouteTabs } from '@/composables/useRouteTabs';
import PageStickyHeader from '@/components/ui/PageStickyHeader.vue';
defineOptions({ name: 'history' });
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
  reactive,
  ref,
  watch,
} from 'vue';
import { useRoute } from 'vue-router';
import { usePlaylistStore } from '@/stores/playlist';
import type { Song } from '@/models/song';
import { usePlayerStore } from '@/stores/player';
import { resumeRecordForScope } from '@/stores/player/resume';
import { useSettingStore } from '@/stores/setting';
import { useThemeStore } from '@/stores/theme';
import { createThemedIconCoverUrl } from '@/utils/cover';
import { useHistoryStore, type LocalHistoryEntry } from '@/stores/historyStore';
import { useUserStore } from '@/stores/user';
import { captureUserSession, userSessionSources } from '@/utils/userSession';
import { registerSongContextMenuExtension } from '@/components/music/songContextMenuExtensions';
import SliverHeader from '@/components/music/DetailPageSliverHeader.vue';
import ActionRow from '@/components/music/DetailPageActionRow.vue';
import SongList from '@/components/music/SongList.vue';
import SongListHeader from '@/components/music/SongListHeader.vue';
import SongSearchInput from '@/components/music/SongSearchInput.vue';
import ResumeScopeTable from '@/components/music/ResumeScopeTable.vue';
import BatchActionDrawer from '@/components/music/BatchActionDrawer.vue';
import type { SortField, SortOrder } from '@/components/music/SongListHeader.vue';
import {
  iconClock,
  iconCurrentLocation,
  iconList,
  iconPlay,
  iconSearch,
  iconShare,
  iconTrash,
} from '@/icons';
import { replaceQueueAndPlay } from '@/utils/playback';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import Dialog from '@/components/ui/Dialog.vue';
import { useToastStore } from '@/stores/toast';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import { filterSongsByQuery, sortSongs } from '@/utils/songList';
import { getCurrentSharerName } from '@/utils/share';
import { createHistoryStatsShare } from '@/composables/useHistoryStatsShare';
import Tabs from '@/components/ui/Tabs.vue';
import TabsList from '@/components/ui/TabsList.vue';
import TabsTrigger from '@/components/ui/TabsTrigger.vue';
import TabsContent from '@/components/ui/TabsContent.vue';
import HistoryStatsContent from '@/components/history/stats/HistoryStatsContent.vue';
import { buildHistoryStats, resolveSongId } from '../../shared/historyStats';
import { useStickyTabsLayout } from '@/composables/useStickyTabsLayout';
import { useTabDoubleClickTop, type PageScrollHandle } from '@/composables/useTabDoubleClickTop';

const playlistStore = usePlaylistStore();
const playerStore = usePlayerStore();
const settingStore = useSettingStore();
const toastStore = useToastStore();
const themeStore = useThemeStore();
const historyStore = useHistoryStore();
const route = useRoute();
const userStore = useUserStore();
const metadataActive = ref(true);
let metadataGeneration = 0;
let metadataDisposed = false;
watch(
  [() => historyStore.entries, () => route.name, metadataActive, ...userSessionSources(userStore)],
  () => {
    const generation = ++metadataGeneration;
    if (metadataDisposed || !metadataActive.value || route.name !== 'history') return;
    const ownsSession = captureUserSession(userStore);
    void historyStore.completeMetadata(
      () =>
        !metadataDisposed &&
        metadataActive.value &&
        route.name === 'history' &&
        generation === metadataGeneration &&
        ownsSession(),
    );
  },
  { immediate: true },
);
onActivated(() => {
  metadataActive.value = true;
});
onDeactivated(() => {
  metadataActive.value = false;
  metadataGeneration++;
});

/** 动画状态：切歌置顶时触发列表滚动效果 */
const animatingList = ref(false);
let animTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => historyStore.playRecordVersion,
  () => {
    if (animTimer !== null) clearTimeout(animTimer);
    animatingList.value = false;
    // 在下一帧启动动画，确保 CSS class 被移除后重新应用
    requestAnimationFrame(() => {
      animatingList.value = true;
      animTimer = setTimeout(() => {
        animatingList.value = false;
        animTimer = null;
      }, 300);
    });
  },
);

const searchQuery = ref('');
const showBatchDrawer = ref(false);
const showClearDialog = ref(false);
const confirmClear = () => {
  if (!showClearDialog.value || songCount.value === 0) return;
  historyStore.clear();
  showClearDialog.value = false;
  toastStore.success('播放历史已清空');
};

const songListRef = ref<{ scrollToActive?: () => Promise<boolean> } | null>(null);
const sliverHeaderRef = ref<{ currentHeight?: number } | null>(null);
const { tabsTop, tabsMinHeight } = useStickyTabsLayout(sliverHeaderRef);
const sortField = ref<SortField | null>(null);
const sortOrder = ref<SortOrder>(null);
const {
  state: { tab: activeTab },
  select: selectTabs,
} = useRouteTabs({ tab: ['songs', 'album', 'audiobook', 'artist', 'playlist', 'stats'] });
const historyStatsRef = ref<{ $el: HTMLElement } | null>(null);

const handleTabChange = (value: string | number) => {
  const next = String(value);
  void selectTabs({ tab: next });
};

const pageScrollRef = ref<PageScrollHandle | null>(null);
const { onTabPointerDown, onTabDoubleClick } = useTabDoubleClickTop(() => pageScrollRef.value);

/** 四张续播表各自的行数，用来渲染 tab 角标。 */
const resumeCounts = computed(() => {
  const counts: Record<'album' | 'audiobook' | 'artist' | 'playlist', number> = {
    album: 0,
    audiobook: 0,
    artist: 0,
    playlist: 0,
  };
  playerStore.resumeScopes.forEach((scope) => {
    const record = resumeRecordForScope(playerStore.$state, scope);
    if (!record || record.position <= 0) return;
    counts[scope.kind] += 1;
  });
  return counts;
});

type ResumeKind = 'album' | 'audiobook' | 'artist' | 'playlist';

const RESUME_KINDS: ResumeKind[] = ['album', 'audiobook', 'artist', 'playlist'];

/** 四个续播 tab 的称呼、hero 描述与计数单位。 */
const RESUME_TAB_META: Record<ResumeKind, { label: string; description: string; unit: string }> = {
  album: {
    label: '专辑',
    description: '记录专辑页的播放进度，一点即回。',
    unit: '张专辑',
  },
  audiobook: {
    label: '有声',
    description: '记录有声页的播放进度，一点即回。',
    unit: '张有声',
  },
  artist: {
    label: '歌手',
    description: '记录歌手页的播放进度，一点即回。',
    unit: '位歌手',
  },
  playlist: {
    label: '歌单',
    description: '记录歌单页的播放进度，一点即回。',
    unit: '个歌单',
  },
};

const resumeKind = computed<ResumeKind | null>(() =>
  RESUME_KINDS.includes(activeTab.value as ResumeKind) ? (activeTab.value as ResumeKind) : null,
);

/** 每个续播 tab 各记一份搜索词，切 tab 不会互相冲掉。 */
const resumeQueries = reactive<Record<ResumeKind, string>>({
  album: '',
  audiobook: '',
  artist: '',
  playlist: '',
});

const resumeQuery = computed({
  get: () => (resumeKind.value ? resumeQueries[resumeKind.value] : ''),
  set: (value: string) => {
    if (resumeKind.value) resumeQueries[resumeKind.value] = value;
  },
});

const albumTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const audiobookTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const artistTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);
const playlistTableRef = ref<InstanceType<typeof ResumeScopeTable> | null>(null);

const activeResumeTable = computed(() => {
  if (resumeKind.value === 'album') return albumTableRef.value;
  if (resumeKind.value === 'audiobook') return audiobookTableRef.value;
  if (resumeKind.value === 'artist') return artistTableRef.value;
  if (resumeKind.value === 'playlist') return playlistTableRef.value;
  return null;
});

const resumeHero = computed(() => {
  const kind = resumeKind.value;
  if (!kind) return null;
  return {
    description: RESUME_TAB_META[kind].description,
    unit: RESUME_TAB_META[kind].unit,
    count: resumeCounts.value[kind],
  };
});

const resumeEmpty = computed(
  () => resumeKind.value !== null && resumeCounts.value[resumeKind.value] === 0,
);

const openResumeBatch = () => {
  activeResumeTable.value?.openBatch();
};

const openResumeClearDialog = () => {
  activeResumeTable.value?.openClearDialog();
};

const locateResumeCurrent = () => {
  activeResumeTable.value?.locateCurrent();
};

const resumeSecondaryActions = computed(() => [
  {
    icon: iconList,
    label: '批量',
    onTap: openResumeBatch,
    disabled: resumeEmpty.value,
  },
  {
    icon: iconTrash,
    label: '清空历史',
    onTap: openResumeClearDialog,
    disabled: resumeEmpty.value,
  },
]);

const resumeSearchPlaceholder = computed(() =>
  resumeKind.value ? `搜索${RESUME_TAB_META[resumeKind.value].label}...` : '搜索...',
);

const mapLocalEntryToSong = (entry: LocalHistoryEntry): Song => ({
  ...entry.song,
  lastPlayedAt: entry.lastPlayedAt,
  playCount: entry.playCount,
  historyKey: entry.historyKey,
});

// 只展示本地历史
const songs = computed(() => historyStore.entries.map(mapLocalEntryToSong));

const activeSongId = computed(() => playerStore.currentTrackId ?? undefined);

// 统计快照：逐行对齐 EchoMusicNext buildStats 的口径（见 src/shared/historyStats.ts）
// 已记录时长取独立聚合的终身累计，不随历史裁剪/删除/清空变化
const historyStats = computed(() =>
  buildHistoryStats(historyStore.entries, historyStore.listenedTotalMs),
);
// 按 loadState 判加载中：没有 storage / 读失败时 hydrated 永远是 false，
// 拿 hydrated 当判据会让统计区永久停在骨架屏。
const statsLoading = computed(
  () =>
    historyStore.entries.length === 0 &&
    (historyStore.loadState === 'idle' || historyStore.loadState === 'loading'),
);
const statsErrorMessage = computed(() =>
  historyStore.loadState === 'unavailable' ? '本地存储不可用，暂时读不到播放历史' : '',
);
const retryStats = () => {
  void historyStore.hydrate();
};

/** 播放统计区中的歌曲（hero「再听一次」与 Top 歌曲 tile 共用） */
const playStatSong = async (id: string) => {
  const entry = historyStore.entries.find((item) => resolveSongId(item.song) === id);
  if (!entry) return;
  await replaceQueueAndPlay(playlistStore, playerStore, [entry.song], 0, entry.song, {
    queueId: 'queue:history',
    title: '播放历史',
    subtitle: '',
    type: 'history',
    dynamic: false,
  });
};

const songCount = computed(() => songs.value.length);
const displayedCountLabel = computed(() => `${songCount.value}`);
const openClearDialog = () => {
  if (songCount.value === 0) return;
  showClearDialog.value = true;
};
const historySecondaryActions = computed(() => [
  {
    icon: iconTrash,
    label: '清空历史',
    onTap: openClearDialog,
    disabled: songCount.value === 0,
  },
]);

const historyCoverUrl = computed(() => createThemedIconCoverUrl(themeStore.sourceColor, iconClock));

const handleSort = (field: SortField) => {
  if (sortField.value === field) {
    if (sortOrder.value === 'asc') {
      sortOrder.value = 'desc';
    } else if (sortOrder.value === 'desc') {
      sortField.value = null;
      sortOrder.value = null;
    }
  } else {
    sortField.value = field;
    sortOrder.value = 'asc';
  }
};

const sortedSongs = computed(() => {
  return sortSongs(songs.value, sortField.value, sortOrder.value, {
    indexSource: songs.value,
  });
});
const displayedSongs = computed(() => filterSongsByQuery(sortedSongs.value, searchQuery.value));

const handleSongDoubleTapPlay = async (song: Song) => {
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, song, {
    queueId: 'queue:history',
    title: '播放历史',
    subtitle: '',
    type: 'history',
    dynamic: false,
  });
};

const handlePlayAll = async () => {
  const queueSongs = displayedSongs.value.slice() as Song[];
  if (queueSongs.length === 0) return;
  await replaceQueueAndPlay(playlistStore, playerStore, queueSongs, 0, undefined, {
    queueId: 'queue:history',
    title: '播放历史',
    subtitle: '',
    type: 'history',
    dynamic: false,
  });
};

const openBatchDrawer = () => {
  if (songs.value.length === 0) return;
  showBatchDrawer.value = true;
};

const handleBatchRemove = (selected: Song[]) => {
  const keys = selected.map((s) => s.historyKey).filter(Boolean) as string[];
  if (keys.length > 0) {
    historyStore.removeEntries(keys);
  }
  toastStore.actionCompleted(`已从播放历史移除 ${selected.length} 首`);
};

// 定位当前播放：被搜索词过滤掉时先清空搜索词再滚；真的不在历史里才提示一句
const handleLocate = async () => {
  const currentId = String(playerStore.currentTrackId ?? '');
  if (!currentId) return;
  if (!songs.value.some((song) => String(song.id) === currentId)) {
    toastStore.info('当前播放不在播放历史里');
    return;
  }
  if (searchQuery.value && !displayedSongs.value.some((song) => String(song.id) === currentId)) {
    searchQuery.value = '';
    await nextTick();
  }
  const reached = await songListRef.value?.scrollToActive?.();
  if (!reached) toastStore.info('当前播放不在播放历史里');
};

const { sharingStats, handleShareStats } = createHistoryStatsShare({
  historyStatsRef,
  toastStore,
  themeStore,
  getSharerName: getCurrentSharerName,
});

const statsSecondaryActions = computed(() => [
  {
    icon: iconShare,
    label: '分享',
    onTap: handleShareStats,
    disabled: sharingStats.value,
  },
]);

let unregisterContextMenu: (() => void) | null = null;

onMounted(() => {
  void historyStore.hydrate();
  unregisterContextMenu = registerSongContextMenuExtension({
    id: 'history-remove-song',
    label: '从播放历史中移除',
    order: 1000,
    danger: true,
    visible: () => route.name === 'history',
    onSelect: (song: Song) => {
      if (song.historyKey) historyStore.removeEntry(song.historyKey);
    },
  });
});

onUnmounted(() => {
  metadataDisposed = true;
  metadataGeneration++;
  unregisterContextMenu?.();
  if (animTimer) clearTimeout(animTimer);
});
</script>

<template>
  <PageScrollContainer ref="pageScrollRef" class="history-view-container">
    <div class="history-view bg-bg-main min-h-full">
      <SliverHeader
        ref="sliverHeaderRef"
        typeLabel="HISTORY"
        title="最近播放"
        :coverUrl="historyCoverUrl"
        :hasDetails="true"
        distribute-details
        :expandedHeight="176"
        :collapsedHeight="56"
      >
        <template #details>
          <div class="contents">
            <div class="text-[13px] font-semibold text-text-secondary">
              {{
                resumeHero
                  ? resumeHero.description
                  : '记录过往播放轨迹，快速回溯曾听过的歌曲与内容。'
              }}
            </div>
            <div
              class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[11px] font-semibold text-text-secondary"
            >
              <div class="inline-flex items-center gap-1.5">
                <Icon :icon="resumeHero ? iconClock : iconPlay" width="12" height="12" />
                <span>
                  {{
                    resumeHero
                      ? `${resumeHero.count} ${resumeHero.unit}`
                      : `${displayedCountLabel} 首歌曲`
                  }}
                </span>
              </div>
            </div>
          </div>
        </template>

        <template #actions>
          <ActionRow
            v-if="activeTab === 'songs'"
            :playDisabled="songCount === 0"
            :batchDisabled="songCount === 0"
            :secondaryActions="historySecondaryActions"
            @play="handlePlayAll"
            @batch="openBatchDrawer"
          />
          <ActionRow
            v-else-if="resumeKind"
            :showPlaybackActions="false"
            :secondaryActions="resumeSecondaryActions"
          />
          <ActionRow
            v-else
            :showPlaybackActions="false"
            :secondaryActions="statsSecondaryActions"
          />
        </template>

        <template #collapsed-actions>
          <template v-if="activeTab === 'songs'">
            <Button
              variant="unstyled"
              size="icon"
              :disabled="songCount === 0"
              @click="handlePlayAll"
              class="action-icon hover:bg-[var(--control-hover-bg)] text-primary-text"
            >
              <Icon :icon="iconPlay" width="20" height="20" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              :disabled="songCount === 0"
              @click="openBatchDrawer"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            >
              <Icon :icon="iconList" width="18" height="18" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              :disabled="songCount === 0"
              @click="openClearDialog"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              tooltip="清空播放历史"
              aria-label="清空播放历史"
            >
              <Icon :icon="iconTrash" width="18" height="18" />
            </Button>
          </template>

          <template v-else-if="resumeKind">
            <Button
              variant="unstyled"
              size="icon"
              :disabled="resumeEmpty"
              @click="openResumeBatch"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              tooltip="批量操作"
              aria-label="批量操作"
            >
              <Icon :icon="iconList" width="18" height="18" />
            </Button>
            <Button
              variant="unstyled"
              size="icon"
              :disabled="resumeEmpty"
              @click="openResumeClearDialog"
              class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
              tooltip="清空历史"
              aria-label="清空历史"
            >
              <Icon :icon="iconTrash" width="18" height="18" />
            </Button>
          </template>

          <Button
            v-else
            variant="unstyled"
            size="icon"
            :disabled="sharingStats"
            @click="handleShareStats"
            class="action-icon hover:bg-[var(--control-hover-bg)] icon-action"
            tooltip="分享听歌统计"
            aria-label="分享听歌统计"
          >
            <Icon :icon="iconShare" width="18" height="18" />
          </Button>
        </template>
      </SliverHeader>

      <BatchActionDrawer
        v-model:open="showBatchDrawer"
        :songs="songs"
        item-key-field="historyKey"
        source-id="history"
        remove-context="history"
        :on-batch-remove="handleBatchRemove"
      />

      <Tabs
        :model-value="activeTab"
        class="w-full"
        :style="{ minHeight: tabsMinHeight }"
        @update:model-value="handleTabChange"
      >
        <PageStickyHeader
          class="song-list-sticky sticky z-110 bg-bg-main"
          :style="{ top: `${tabsTop}px` }"
        >
          <div class="px-6">
            <div class="border-b border-[var(--border-subtle)]">
              <div class="flex items-center justify-between h-14">
                <TabsList
                  class="bg-transparent border-none gap-8"
                  @pointerdown="onTabPointerDown"
                  @dblclick="onTabDoubleClick"
                >
                  <TabsTrigger value="songs">
                    <span class="badge-label">歌曲 <Badge :count="displayedCountLabel" /></span>
                  </TabsTrigger>
                  <TabsTrigger value="album">
                    <span class="badge-label"> 专辑 <Badge :count="resumeCounts.album" /> </span>
                  </TabsTrigger>
                  <TabsTrigger value="audiobook">
                    <span class="badge-label">
                      有声 <Badge :count="resumeCounts.audiobook" />
                    </span>
                  </TabsTrigger>
                  <TabsTrigger value="artist">
                    <span class="badge-label"> 歌手 <Badge :count="resumeCounts.artist" /> </span>
                  </TabsTrigger>
                  <TabsTrigger value="playlist">
                    <span class="badge-label"> 歌单 <Badge :count="resumeCounts.playlist" /> </span>
                  </TabsTrigger>
                  <TabsTrigger value="stats">
                    <span class="relative">统计</span>
                  </TabsTrigger>
                </TabsList>

                <div v-if="activeTab === 'songs' || resumeKind" class="flex items-center gap-2">
                  <SongSearchInput
                    v-if="!resumeKind"
                    v-model="searchQuery"
                    :disabled="songCount === 0"
                  />
                  <SongSearchInput
                    v-else
                    v-model="resumeQuery"
                    :placeholder="resumeSearchPlaceholder"
                    :disabled="resumeEmpty"
                  />
                  <Button
                    variant="unstyled"
                    size="icon"
                    :disabled="resumeKind ? resumeEmpty : songCount === 0"
                    @click="resumeKind ? locateResumeCurrent() : handleLocate()"
                    class="action-icon song-locate-btn"
                    tooltip="定位当前播放"
                  >
                    <Icon :icon="iconCurrentLocation" width="16" height="16" />
                  </Button>
                </div>
                <div
                  v-else-if="activeTab === 'stats'"
                  class="hidden sm:flex items-center gap-1.5 text-[12px] font-semibold text-text-secondary"
                >
                  <Icon :icon="iconClock" width="14" height="14" />
                  <span>最近 {{ historyStats.latestPlayedLabel }}</span>
                </div>
              </div>
            </div>
          </div>

          <SongListHeader
            v-if="activeTab === 'songs'"
            :sortField="sortField"
            :sortOrder="sortOrder"
            :showCover="true"
            paddingClass="px-6"
            @sort="handleSort"
          />
        </PageStickyHeader>

        <div class="pb-12">
          <TabsContent value="songs" class="px-6">
            <div
              v-if="songCount === 0"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconClock" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">暂无播放历史</div>
              <div class="mt-2 text-[13px] font-medium text-text-secondary">
                最近播放的歌曲会展示在这里
              </div>
            </div>
            <div
              v-else-if="displayedSongs.length === 0"
              class="history-empty flex flex-col items-center justify-center py-24 text-center"
            >
              <div
                class="w-16 h-16 rounded-card bg-primary/10 text-primary-text flex items-center justify-center mb-4"
              >
                <Icon :icon="iconSearch" width="28" height="28" />
              </div>
              <div class="text-[18px] font-semibold text-text-main">未找到相关歌曲</div>
              <div class="mt-2 text-[13px] font-medium text-text-secondary">换个关键词试试</div>
            </div>
            <div
              v-else
              class="history-song-list-wrapper"
              :class="{ 'is-scrolling-in': animatingList }"
            >
              <SongList
                ref="songListRef"
                :songs="displayedSongs"
                :contextSongs="sortedSongs"
                :promotedKey="historyStore.promotedKey"
                :removingKeys="historyStore.removingKeys"
                itemKeyField="historyKey"
                :searchQuery="searchQuery"
                :disableInternalFilter="true"
                :activeId="activeSongId"
                :showCover="true"
                :queueOptions="{
                  queueId: 'queue:history',
                  title: '播放历史',
                  subtitle: '',
                  type: 'history',
                  dynamic: false,
                }"
                :enableDefaultDoubleTapPlay="true"
                :onSongDoubleTapPlay="
                  settingStore.playbackQueueMode === 'context' ? handleSongDoubleTapPlay : undefined
                "
              />
            </div>
          </TabsContent>

          <TabsContent value="album" class="px-6">
            <ResumeScopeTable
              ref="albumTableRef"
              kind="album"
              :search-query="resumeQueries.album"
            />
          </TabsContent>

          <TabsContent value="audiobook" class="px-6">
            <ResumeScopeTable
              ref="audiobookTableRef"
              kind="audiobook"
              :search-query="resumeQueries.audiobook"
            />
          </TabsContent>

          <TabsContent value="artist" class="px-6">
            <ResumeScopeTable
              ref="artistTableRef"
              kind="artist"
              :search-query="resumeQueries.artist"
            />
          </TabsContent>

          <TabsContent value="playlist" class="px-6">
            <ResumeScopeTable
              ref="playlistTableRef"
              kind="playlist"
              :search-query="resumeQueries.playlist"
            />
          </TabsContent>

          <TabsContent value="stats" class="px-6 pt-5">
            <HistoryStatsContent
              ref="historyStatsRef"
              :stats="historyStats"
              :loading="statsLoading"
              :error-message="statsErrorMessage"
              @play="playStatSong"
              @retry="retryStats"
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  </PageScrollContainer>

  <Dialog
    v-model:open="showClearDialog"
    title="清空播放历史"
    description="确认清空全部本地播放历史？此操作不可撤销。"
  >
    <template #footer>
      <div class="flex justify-end gap-3">
        <Button variant="danger" size="default" :disabled="songCount === 0" @click="confirmClear">
          确认清空
        </Button>
        <Button variant="outline" size="default" @click="showClearDialog = false"> 取消 </Button>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
@reference "@/style.css";

.history-empty {
  min-height: 320px;
}

/* 切歌置顶滚动动画 */
.history-song-list-wrapper {
  overflow: hidden;
}

.history-song-list-wrapper.is-scrolling-in {
  animation: historyListScrollIn 280ms cubic-bezier(0.33, 0, 0.2, 1);
}

/* 分享导出固定动画最终态，避免离屏布局与栅格化时读到过渡中的样式。 */
.stats-content.is-share-capture {
  padding-bottom: 0;
}

.stats-content.is-share-capture :deep(.stats-enter) {
  opacity: 1 !important;
  animation: none !important;
}

/* 克隆节点重新插入文档会让 CSS 动画重播：时钟指针须直接呈现最终比例，避免截到半高 */
.stats-content.is-share-capture :deep(.hour-bar-fill) {
  animation: none !important;
}

.stats-content.is-share-capture :deep(*) {
  animation: none !important;
  transition: none !important;
}

.stats-content.is-share-capture :deep(.hero-play),
.stats-content.is-share-capture :deep(.tile-hover-play) {
  display: none;
}

@keyframes historyListScrollIn {
  from {
    transform: translateY(-52px);
    opacity: 0.92;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}
</style>
