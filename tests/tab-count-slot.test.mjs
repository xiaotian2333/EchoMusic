import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const normalize = (source) => source.replace(/\r\n/g, '\n');

test('favorite tabs reserve a fixed minimum slot for every count badge', () => {
  const source = normalize(read('../src/renderer/views/Favorites.vue'));
  const tabsBlock = source.slice(source.indexOf('<TabsList'), source.indexOf('</TabsList>'));
  const slotCount = (tabsBlock.match(/class="count-slot"/g) ?? []).length;
  assert.equal(slotCount, 6, '收藏页六个页签计数都应包裹固定槽位');
  assert.ok(tabsBlock.includes(':count="classificationSongs.length"'));
});

test('plugin tabs keep an empty slot instead of a dash while loading', () => {
  const source = normalize(read('../src/renderer/views/PluginManagement.vue'));
  const tabBlock = source.slice(
    source.indexOf('class="plugin-view-tabs"'),
    source.indexOf('plugin-safe-mode-control'),
  );
  assert.ok(tabBlock.includes('class="count-slot"'));
  assert.ok(
    !tabBlock.includes("'-'") && !tabBlock.includes("'-'"),
    '加载中不应再显示 "-" 导致宽度变化',
  );
  assert.ok(tabBlock.includes(': undefined'));
});

test('count slot style enforces minimum width and badge uses tabular numbers', () => {
  const css = normalize(read('../src/renderer/theme/badges.css'));
  const rule = css.match(/\.count-slot\s*\{([^}]+)\}/);
  assert.ok(rule, '缺少 .count-slot 规则');
  assert.match(rule[1], /min-width:\s*30px/);
  assert.match(rule[1], /flex-shrink:\s*0/);
  assert.match(css, /\.ui-badge,[\s\S]*?font-variant-numeric:\s*tabular-nums/);
});
