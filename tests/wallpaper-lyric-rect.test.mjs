import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

// 主进程把渲染层上报的「窗口内 CSS 像素」换算成屏幕物理像素。
// 坏值（NaN/Infinity/超大坐标）不能进原生：遮挡矩形会失真，i32 加法还可能溢出。
function load(file) {
  const module = { exports: {} };
  const source = transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
  }).code;
  new Function('module', 'exports', 'require', source)(module, module.exports, (id) => {
    throw new Error('Unexpected dependency: ' + id);
  });
  return module.exports;
}

const { resolveLyricRect } = load('../src/main/wallpaper/lyricRect.ts');
// 副屏（DIP 原点不为 0）的屏幕矩形：屏幕物理像素口径。
const screen = { x: 1920, y: 0, width: 2560, height: 1440 };
const rect = (left, top, width, height, dpr = 1) => ({ left, top, width, height, dpr });

test('按 dpr 换算到屏幕物理像素并叠加上窗口原点', () => {
  assert.deepEqual(resolveLyricRect(rect(100, 200, 800, 120, 1.5), screen), {
    x: 2070,
    y: 300,
    width: 1200,
    height: 180,
  });
});

test('dpr 非法时按 1 处理，不能把坐标放大成 NaN', () => {
  for (const dpr of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, 'x']) {
    assert.deepEqual(resolveLyricRect(rect(10, 20, 100, 50, dpr), screen), {
      x: 1930,
      y: 20,
      width: 100,
      height: 50,
    });
  }
});

test('宽高为 0 或负数按「没有歌词区域」处理', () => {
  assert.equal(resolveLyricRect(rect(10, 20, 0, 50), screen), null);
  assert.equal(resolveLyricRect(rect(10, 20, 100, 0), screen), null);
  assert.equal(resolveLyricRect(rect(10, 20, -100, 50), screen), null);
});

test('NaN / Infinity 的坐标一律拒绝，避免污染遮挡判定', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(resolveLyricRect(rect(bad, 20, 100, 50), screen), null);
    assert.equal(resolveLyricRect(rect(10, bad, 100, 50), screen), null);
    assert.equal(resolveLyricRect(rect(10, 20, bad, 50), screen), null);
    assert.equal(resolveLyricRect(rect(10, 20, 100, bad), screen), null);
  }
});

test('超出屏幕的部分裁掉，完全落在屏幕外按没有歌词区域处理', () => {
  assert.deepEqual(resolveLyricRect(rect(-100, -50, 300, 200), screen), {
    x: 1920,
    y: 0,
    width: 200,
    height: 150,
  });
  assert.deepEqual(resolveLyricRect(rect(2400, 1000, 800, 800), screen), {
    x: 4320,
    y: 1000,
    width: 160,
    height: 440,
  });
  assert.equal(resolveLyricRect(rect(3000, 10, 100, 50), screen), null);
  assert.equal(resolveLyricRect(rect(-500, 10, 100, 50), screen), null);
});

test('乘 dpr 后溢出成 Infinity 的超大坐标被裁到屏幕矩形内', () => {
  const huge = resolveLyricRect(rect(0, 0, 1e308, 1e308), screen);
  assert.deepEqual(huge, { x: 1920, y: 0, width: 2560, height: 1440 });
});
