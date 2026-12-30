import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const source = readFileSync(
  new URL('../src/renderer/composables/usePluginUninstallSelection.ts', import.meta.url),
  'utf8',
);
const { code } = transformSync(source, {
  loader: 'ts',
  format: 'cjs',
  target: 'node22',
});

const loadComposable = () => {
  const mod = { exports: {} };
  const localRequire = (id) => (id === 'vue' ? require('vue') : require(id));
  new Function('require', 'module', 'exports', code)(localRequire, mod, mod.exports);
  return mod.exports.usePluginUninstallSelection;
};

const usePluginUninstallSelection = loadComposable();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('声明默认勾选时每次打开按清单重置，用户取消后重开仍恢复默认勾选', async () => {
  const s = usePluginUninstallSelection();
  const preview = { removeData: true, engineNames: ['独占引擎'], removeEngines: true };
  s.resetPreview('p1', async () => preview);
  assert.equal(s.isUninstallPreviewLoading.value, true);
  await tick();
  assert.equal(s.isUninstallPreviewLoading.value, false);
  assert.equal(s.removePluginData.value, true);
  assert.equal(s.removePluginEngines.value, true);
  assert.deepEqual(s.uninstallEngineNames.value, ['独占引擎']);

  // 用户独立取消私有数据勾选，不影响音效引擎勾选。
  s.setRemovePluginData(false);
  assert.equal(s.removePluginData.value, false);
  assert.equal(s.removePluginEngines.value, true);

  // 关闭并重开：按当前插件清单恢复默认勾选，不沿用上次取消。
  s.cancelPreview();
  s.resetPreview('p1', async () => preview);
  await tick();
  assert.equal(s.removePluginData.value, true);
  assert.equal(s.removePluginEngines.value, true);
});

test('未声明 feature 时默认不勾选私有数据，用户手动勾选与取消后重开均按清单复位', async () => {
  const s = usePluginUninstallSelection();
  const preview = { removeData: false, engineNames: [], removeEngines: false };
  s.resetPreview('p.blocked', async () => preview);
  await tick();
  assert.equal(s.removePluginData.value, false);

  s.setRemovePluginData(true);
  assert.equal(s.removePluginData.value, true);
  assert.equal(s.getConfirmedRemoveEngines(), false);

  s.cancelPreview();
  s.resetPreview('p.blocked', async () => preview);
  await tick();
  assert.equal(s.removePluginData.value, false);
});

test('异步预览返回不覆盖用户已手动改选的项', async () => {
  const s = usePluginUninstallSelection();
  let resolveQuery;
  const pending = new Promise((resolve) => {
    resolveQuery = resolve;
  });
  s.resetPreview('p1', () => pending);
  // 用户在预览尚未返回时手动操作复选框。
  s.setRemovePluginData(true);
  s.setRemovePluginEngines(true);
  resolveQuery({ removeData: false, engineNames: ['独占引擎'], removeEngines: false });
  await tick();
  assert.equal(s.removePluginData.value, true);
  assert.equal(s.removePluginEngines.value, true);
  assert.equal(s.getConfirmedRemoveEngines(), true);
});

test('引擎列表为空时不勾选也不提交删除引擎；关闭后在途旧响应被忽略', async () => {
  const s = usePluginUninstallSelection();
  s.resetPreview('p1', async () => ({
    removeData: false,
    engineNames: [],
    removeEngines: true,
  }));
  await tick();
  assert.equal(s.removePluginEngines.value, false);
  assert.equal(s.getConfirmedRemoveEngines(), false);

  let resolveStale;
  const stale = new Promise((resolve) => {
    resolveStale = resolve;
  });
  s.resetPreview('p1', () => stale);
  s.cancelPreview();
  resolveStale({ removeData: true, engineNames: ['旧引擎'], removeEngines: true });
  await tick();
  assert.equal(s.removePluginData.value, false);
  assert.deepEqual(s.uninstallEngineNames.value, []);
  assert.equal(s.isUninstallPreviewLoading.value, false);
});

test('预览查询失败保持默认不删除且结束加载状态', async () => {
  const s = usePluginUninstallSelection();
  s.resetPreview('p1', async () => {
    throw new Error('预览失败');
  });
  await tick();
  assert.equal(s.removePluginData.value, false);
  assert.equal(s.removePluginEngines.value, false);
  assert.equal(s.isUninstallPreviewLoading.value, false);
});
