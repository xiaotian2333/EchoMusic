import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import * as vue from 'vue';
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc';

const filename = 'src/renderer/views/settings/components/TaskbarLyricSettingsSection.vue';
const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
const script = compileScript(descriptor, { id: 'taskbar-single-line-settings' });
const compiledTemplate = compileTemplate({
  source: descriptor.template.content,
  filename,
  id: 'taskbar-single-line-settings',
  compilerOptions: { bindingMetadata: script.bindings },
});
assert.deepEqual(compiledTemplate.errors, []);

const loadTs = (path, imports = {}) => {
  const module = { exports: {} };
  runInNewContext(transformSync(readFileSync(path, 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    console,
    require: (id) => imports[id] ?? {},
  });
  return module.exports;
};
const sharedTaskbar = loadTs('src/shared/taskbar.ts');

const evaluate = (code, imports, windowObject) => {
  const module = { exports: {} };
  runInNewContext(transformSync(code, { loader: 'ts', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    console,
    window: windowObject,
    require: (id) => {
      if (id === 'vue') return { ...vue, onMounted() {}, onUnmounted() {} };
      if (id in imports) return imports[id];
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });
  return module.exports;
};

const renderTemplate = evaluate(compiledTemplate.code, {}).render;

const mountSection = (initialSettings = {}) => {
  const calls = [];
  const state = {
    enabled: true,
    visible: true,
    settings: { ...sharedTaskbar.DEFAULT_TASKBAR_LYRIC_SETTINGS, ...initialSettings },
  };
  const windowObject = {
    electron: {
      platform: 'win32',
      taskbarLyric: {
        onStateChange: () => () => {},
        getState: async () => state,
        setEnabled: async () => state,
        setSettings: async (patch) => {
          calls.push(patch);
          state.settings = sharedTaskbar.normalizeTaskbarLyricSettings({
            ...state.settings,
            ...patch,
          });
          return state;
        },
      },
    },
  };
  const scriptModule = evaluate(
    script.content,
    {
      '@iconify/vue': { Icon: {} },
      '@/components/ui/Select.vue': { default: {} },
      '@/components/ui/Switch.vue': { default: {} },
      '@/components/ui/Slider.vue': { default: {} },
      '../../../../shared/taskbar': sharedTaskbar,
      '../constants': { sectionTitles: { taskbarLyric: { label: '任务栏歌词', icon: {} } } },
      './SettingsSectionShell.vue': { default: {} },
    },
    windowObject,
  );
  const context = scriptModule.default.setup({}, { expose() {} });
  context.barEnabled.value = true;
  // setup 返回的是 ref 容器，模拟 Vue 对 <script setup> 绑定对象的 proxyRefs 解包。
  const setupBindings = vue.proxyRefs(context);
  const findNodes = () => {
    const result = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      result.push(node);
      if (Array.isArray(node.children)) visit(node.children);
      else if (node.children?.default) visit(node.children.default());
    };
    visit(renderTemplate(setupBindings, [], setupBindings, setupBindings, {}, {}));
    return result;
  };
  return {
    context,
    calls,
    control: (label) => findNodes().find((node) => node.props?.['aria-label'] === label),
  };
};

const propValue = (node, name) =>
  node.props?.[name] ?? node.props?.[name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)];
const triggerChange = (node, value) =>
  (node.props['onUpdate:modelValue'] ?? node.props['onUpdate:model-value'])(value);
const triggerCommit = (node, value) =>
  (node.props.onValueCommit ?? node.props['onValueCommit'])(value);

test('单行模式默认关闭；开启后下发设置、禁用显示翻译开关，关闭后恢复翻译偏好', async () => {
  const section = mountSection({ showTranslation: true });
  assert.equal(section.context.barSettings.value.singleLine, false);
  const singleSwitch = section.control('单行模式');
  assert.ok(singleSwitch, '存在单行模式开关');
  assert.equal(propValue(singleSwitch, 'modelValue'), false);

  const beforeSingle = section.control('显示翻译');
  assert.equal(propValue(beforeSingle, 'disabled'), false);
  assert.equal(propValue(beforeSingle, 'modelValue'), true);
  assert.equal(propValue(section.control('任务栏歌词字号'), 'max'), 22);

  await triggerChange(singleSwitch, true);
  assert.deepEqual({ ...section.calls[0] }, { singleLine: true });
  assert.equal(propValue(section.control('单行模式'), 'modelValue'), true);
  const duringSingle = section.control('显示翻译');
  assert.equal(propValue(duringSingle, 'disabled'), true, '单行模式开启后禁用显示翻译开关');
  assert.equal(propValue(duringSingle, 'modelValue'), false, '单行模式下显示翻译开关呈关闭态');
  const singleSlider = section.control('任务栏歌词字号');
  assert.equal(propValue(singleSlider, 'max'), 48, '单行模式字号上限放宽到 48');

  await triggerCommit(singleSlider, 36);
  assert.equal(section.context.barSettings.value.fontSize, 36);
  assert.equal(propValue(section.control('任务栏歌词字号'), 'modelValue'), 36);

  await triggerChange(section.control('单行模式'), false);
  assert.deepEqual({ ...section.calls.at(-1) }, { singleLine: false });
  const afterSingle = section.control('显示翻译');
  assert.equal(propValue(afterSingle, 'disabled'), false);
  assert.equal(propValue(afterSingle, 'modelValue'), true, '关闭单行后恢复原显示翻译偏好');
  const doubleSlider = section.control('任务栏歌词字号');
  assert.equal(propValue(doubleSlider, 'max'), 22, '关闭单行后滑杆上限恢复 22');
  assert.equal(propValue(doubleSlider, 'modelValue'), 22, '关闭单行后滑杆显示值不超出上限');
  assert.equal(section.context.barSettings.value.fontSize, 36, '大字号偏好保留，不被截断丢失');

  await triggerChange(section.control('单行模式'), true);
  assert.equal(
    propValue(section.control('任务栏歌词字号'), 'modelValue'),
    36,
    '重开单行恢复大字号',
  );
});

test('开启单行前翻译已关闭时，关闭单行后仍保持关闭', async () => {
  const section = mountSection({ showTranslation: false });
  await triggerChange(section.control('单行模式'), true);
  assert.equal(propValue(section.control('显示翻译'), 'modelValue'), false);
  await triggerChange(section.control('单行模式'), false);
  assert.equal(propValue(section.control('显示翻译'), 'modelValue'), false);
});
