import { ref } from 'vue';
import type { PluginUninstallPreviewOptions } from '../../shared/plugins';

/**
 * 插件卸载确认框的勾选状态：
 * - 每次打开按插件当前清单声明与独占引擎情况重置，不沿用上一次的取消/改选结果；
 * - 异步预览返回时不覆盖用户已手动改选的选项；
 * - 确认卸载始终以用户最终勾选值为准，两项默认勾选互不影响。
 */
export const usePluginUninstallSelection = () => {
  const removePluginData = ref(false);
  const removePluginEngines = ref(false);
  const uninstallEngineNames = ref<string[]>([]);
  const isUninstallPreviewLoading = ref(false);
  let revision = 0;
  let dataTouched = false;
  let enginesTouched = false;

  const resetPreview = (
    pluginId: string,
    query?: (id: string) => Promise<PluginUninstallPreviewOptions>,
  ) => {
    const current = ++revision;
    dataTouched = false;
    enginesTouched = false;
    removePluginData.value = false;
    removePluginEngines.value = false;
    uninstallEngineNames.value = [];
    isUninstallPreviewLoading.value = Boolean(query);
    if (!query) return;
    void query(pluginId)
      .then((info) => {
        if (current !== revision) return;
        uninstallEngineNames.value = info.engineNames;
        if (!dataTouched) removePluginData.value = info.removeData;
        if (!enginesTouched) {
          removePluginEngines.value = info.engineNames.length > 0 && info.removeEngines;
        }
      })
      .catch(() => {
        // 查询预览失败时保持默认不删除，不影响插件本身卸载。
      })
      .finally(() => {
        if (current === revision) isUninstallPreviewLoading.value = false;
      });
  };

  /** 弹窗关闭时使在途预览失效，避免迟到响应污染下次打开的状态。 */
  const cancelPreview = () => {
    revision += 1;
    isUninstallPreviewLoading.value = false;
  };

  const setRemovePluginData = (value: boolean) => {
    dataTouched = true;
    removePluginData.value = value;
  };

  const setRemovePluginEngines = (value: boolean) => {
    enginesTouched = true;
    removePluginEngines.value = value;
  };

  const getConfirmedRemoveEngines = () =>
    uninstallEngineNames.value.length > 0 && removePluginEngines.value;

  return {
    removePluginData,
    removePluginEngines,
    uninstallEngineNames,
    isUninstallPreviewLoading,
    resetPreview,
    cancelPreview,
    setRemovePluginData,
    setRemovePluginEngines,
    getConfirmedRemoveEngines,
  };
};
