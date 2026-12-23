import { computed } from 'vue';
import type { ComputedRef, Ref } from 'vue';
import { useSettingStore } from '@/stores/setting';
import type { LyricsSkinSettings } from '@/plugins/lyricsPage';
import { normalizeLyricSkinSettings } from '../skins/config';

const sameSkinValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (left === null || right === null) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameSkinValue(item, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  return (
    leftKeys.length === Object.keys(rightRecord).length &&
    leftKeys.every((itemKey) => sameSkinValue(leftRecord[itemKey], rightRecord[itemKey]))
  );
};

/**
 * 保留未在本次 defaults 中声明的已存字段。
 * 文本样式设置组件只传 LYRIC_TEXT_STYLE_DEFAULTS，而同一皮肤还存有封面轮播、
 * 动态封面等其它字段；读写时透传这些字段，避免局部设置组件覆盖掉同皮肤其它配置。
 */
const mergePreservedFields = <T extends Record<string, unknown>>(
  defaults: T,
  normalized: T,
  source: Record<string, unknown> | undefined,
): T => {
  if (!source || typeof source !== 'object') return normalized;
  const extra: Record<string, unknown> = {};
  for (const [itemKey, itemValue] of Object.entries(source)) {
    if (!(itemKey in defaults)) extra[itemKey] = itemValue;
  }
  return { ...extra, ...normalized } as T;
};

export interface LyricSkinHandle<T extends Record<string, unknown> = Record<string, unknown>> {
  key: Ref<string>;
  settings: ComputedRef<T>;
  patch: (patch: Partial<T>) => { ok: boolean; errors?: string[] };
  reset: () => void;
}

/**
 * 单个歌词页皮肤的配置句柄。
 * 配置按皮肤隔离存储在设置 store，宿主负责持久化，
 * 页面组件与设置组件共享同一实例，通过 inject(lyricsPageSkinKey) 提供。
 */
export function useLyricSkin<T extends Record<string, unknown> = Record<string, unknown>>(
  skinKey: string | Ref<string>,
  defaults: T,
  validate?: LyricsSkinSettings['validate'],
): LyricSkinHandle<T> {
  const settingStore = useSettingStore();
  const key = computed(() => (typeof skinKey === 'string' ? skinKey : skinKey.value));
  const settings = computed<T>(() => {
    const stored = settingStore.lyricsPageSkinConfigs[key.value];
    return mergePreservedFields(defaults, normalizeLyricSkinSettings(defaults, stored), stored);
  });

  const patch = (patchData: Partial<T>): { ok: boolean; errors?: string[] } => {
    const rawNext = { ...settings.value, ...patchData } as T;
    const result = validate ? validate(rawNext) : true;
    if (result === false) return { ok: false, errors: ['配置校验失败'] };
    if (result && typeof result === 'object' && 'errors' in result) {
      const errors = (result as { errors?: string[] }).errors;
      if (errors?.length) return { ok: false, errors };
    }
    const next = mergePreservedFields(
      defaults,
      normalizeLyricSkinSettings(defaults, rawNext),
      rawNext,
    );
    const overrides: Record<string, unknown> = {};
    for (const [itemKey, itemValue] of Object.entries(next)) {
      if (!sameSkinValue(itemValue, defaults[itemKey as keyof T])) {
        overrides[itemKey] = itemValue;
      }
    }
    if (Object.keys(overrides).length === 0) {
      settingStore.resetLyricSkinConfig(key.value);
    } else {
      settingStore.patchLyricSkinConfig(key.value, overrides);
    }
    return { ok: true };
  };

  const reset = () => settingStore.resetLyricSkinConfig(key.value);

  return { key, settings, patch, reset };
}
