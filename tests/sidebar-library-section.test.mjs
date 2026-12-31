import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const sidebarSource = readFileSync(
  new URL('../src/renderer/layouts/Sidebar.vue', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

test('library 分组主标题为「我的音乐」且支持折叠', () => {
  const librarySection = sidebarSource.match(/\{\s*id: 'library',\s*[\s\S]*?items: \[/)?.[0];
  assert.ok(librarySection, '未找到 library 分组定义');
  assert.match(librarySection, /title: '我的音乐',/);
  assert.match(librarySection, /collapsible: true,/);
});

test('侧边栏展开态为 library 分组渲染主标题，窄栏图标不随分组折叠隐藏', () => {
  assert.doesNotMatch(sidebarSource, /v-if="group\.id !== 'library'"/);
  const railGroups = sidebarSource.match(
    /const visibleRailMenuGroups = computed\([\s\S]*?\);/,
  )?.[0];
  assert.ok(railGroups, '未找到 visibleRailMenuGroups 定义');
  assert.doesNotMatch(railGroups, /isSectionCollapsed/);
});

test('侧边栏布局编辑器中 library 分组名与主标题一致', () => {
  const editableGroups = sidebarSource.match(
    /const editableMenuGroups = computed\([\s\S]*?\n\}\);/,
  )?.[0];
  assert.ok(editableGroups, '未找到 editableMenuGroups 定义');
  assert.doesNotMatch(editableGroups, /音乐菜单/);
});
