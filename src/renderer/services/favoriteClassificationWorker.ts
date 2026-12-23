import type { Song } from '@/models/song';
import type { ClassificationDefinitionData } from '@/api/favoriteClassifications';
import type {
  ClassificationFactEntry,
  ClassificationResult,
} from '@/utils/favoriteClassificationRules';

/** 单 Worker 串行整理，结果由控制器再校验账号与快照代次。 */
export const createFavoriteClassificationWorker = () => {
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<
    number,
    {
      resolve: (result: ClassificationResult) => void;
      reject: (error: Error) => void;
    }
  >();

  const dispose = () => {
    worker?.terminate();
    worker = undefined;
    for (const task of pending.values()) task.reject(new Error('分类整理已取消'));
    pending.clear();
  };

  const classify = (
    source: readonly Song[],
    definition: ClassificationDefinitionData,
    facts: ReadonlyMap<string, ClassificationFactEntry>,
    selectedKey: string,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): Promise<ClassificationResult> =>
    new Promise((resolve, reject) => {
      try {
        if (!worker) {
          worker = new Worker(new URL('./favoriteClassification.worker.ts', import.meta.url), {
            type: 'module',
          });
          worker.onmessage = (
            event: MessageEvent<{
              id: number;
              result?: ClassificationResult;
              error?: string;
            }>,
          ) => {
            const task = pending.get(event.data.id);
            if (!task) return;
            pending.delete(event.data.id);
            if (event.data.result) task.resolve(event.data.result);
            else task.reject(new Error(event.data.error || '智能分类整理失败'));
          };
          worker.onerror = () => dispose();
        }
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        // 歌曲可能来自 Vue 代理；只复制分类所需身份与收藏时间，避免跨线程克隆播放资源。
        worker.postMessage({
          id,
          source: source.map((song) => ({
            id: song.id,
            albumAudioId: song.albumAudioId,
            mixSongId: song.mixSongId,
            collectTime: song.collectTime,
          })),
          definition: JSON.parse(JSON.stringify(definition)),
          facts: new Map(
            Array.from(facts, ([key, value]) => [key, JSON.parse(JSON.stringify(value))]),
          ),
          selectedKey,
          nowSeconds,
        });
      } catch (error) {
        pending.delete(sequence);
        reject(error instanceof Error ? error : new Error('智能分类整理失败'));
      }
    });

  return { classify, dispose };
};
