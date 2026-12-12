/**
 * 歌词区域换算：渲染层上报的是「窗口内 CSS 像素」，原生遮挡判定要的是屏幕物理像素。
 *
 * 渲染层是受信任的页面，但坏值（NaN / Infinity / 超大坐标）会让遮挡区域失真，
 * 原生侧 i32 的 x + width 还可能溢出，所以这里统一做有限值校验并夹在本屏矩形内。
 * 无效时返回 null，调用方按「当前没有歌词区域」处理，退回整屏覆盖率判定。
 */
import type { WallpaperLyricRect } from '../../shared/wallpaper';

export interface WallpaperScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const resolveLyricRect = (
  raw: WallpaperLyricRect,
  screenRect: WallpaperScreenRect,
): WallpaperScreenRect | null => {
  const dpr = Number(raw.dpr);
  // dpr 只影响换算比例：取不到或非法时按 1 处理，不能让它把坐标放大成 NaN。
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const left = Number(raw.left);
  const top = Number(raw.top);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  // 宽高为 0 表示当前没有歌词区域；负值同样按没有处理。
  if (width <= 0 || height <= 0) return null;
  // 先按物理像素算出整块矩形，再与屏幕矩形求交：越界的部分裁掉，
  // 完全落在屏幕外（或乘以 dpr 后溢出成 Infinity）时按没有歌词区域处理。
  const x = Math.round(screenRect.x + left * scale);
  const y = Math.round(screenRect.y + top * scale);
  const right = Math.round(screenRect.x + (left + width) * scale);
  const bottom = Math.round(screenRect.y + (top + height) * scale);
  const clippedLeft = Math.max(screenRect.x, x);
  const clippedTop = Math.max(screenRect.y, y);
  const clippedRight = Math.min(screenRect.x + screenRect.width, right);
  const clippedBottom = Math.min(screenRect.y + screenRect.height, bottom);
  if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) return null;
  return {
    x: clippedLeft,
    y: clippedTop,
    width: clippedRight - clippedLeft,
    height: clippedBottom - clippedTop,
  };
};
