// 截图的像素处理。跑在 Service Worker 里——SW 没有 DOM，但有 OffscreenCanvas
// 和 createImageBitmap，拼接和裁剪不需要额外开一个 offscreen 文档。

/** captureVisibleTab 给的是 data: URL，转成 ImageBitmap 才能画。 */
export async function dataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

async function canvasToBlob(canvas, format) {
  const opts = { type: format.mimeType };
  if (format.quality != null) opts.quality = format.quality;
  return canvas.convertToBlob(opts);
}

/**
 * 裁剪：把可见区域截图按选区切出来。
 * 选区是 CSS 像素，截图是设备像素——比例用实际图宽除以视口宽算，
 * 不要直接信 devicePixelRatio：页面缩放、Windows 上的显示缩放都会让两者对不上。
 */
export async function cropCapture(dataUrl, rect, viewportCssWidth, format) {
  const bmp = await dataUrlToBitmap(dataUrl);
  const scale = bmp.width / (viewportCssWidth || bmp.width);
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.max(1, Math.min(Math.round(rect.w * scale), bmp.width - sx));
  const sh = Math.max(1, Math.min(Math.round(rect.h * scale), bmp.height - sy));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close();
  const blob = await canvasToBlob(canvas, format);
  return { blob, width: sw, height: sh };
}

/** 单屏截图：只是把 data URL 转成 Blob，顺带拿到尺寸。 */
export async function encodeCapture(dataUrl, format) {
  const bmp = await dataUrlToBitmap(dataUrl);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  const { width, height } = bmp;
  bmp.close();
  const blob = await canvasToBlob(canvas, format);
  return { blob, width, height };
}

// Chrome 画布单边上限 32767 设备像素，超了 convertToBlob 直接失败
const MAX_CANVAS_SIDE = 32767;

// 判断"这一列是不是背景"看的行数，和容差（每个通道允许的差值，吃掉抗锯齿和轻微渐变）
const EDGE_BAND_ROWS = 8;
const EDGE_TOLERANCE = 6;
// 给非背景列找背景色时，左右各多看这么多列，保证背景在样本里占多数
const BG_SAMPLE_MARGIN = 16;

/**
 * 算出画框延伸时用来纵向拉伸的那一行像素。
 *
 * band 是容器底边往上 rows 行的 RGBA（最后一行就是底边），宽 width。
 * 某一列在这几行里颜色一致，说明是背景或竖向分隔线，照搬底边像素；
 * 不一致说明底边碰到了文字、图片之类的内容，拉伸出来就是竖线拖影——
 * 这些列连成的每一段，改用这段（左右各放宽一点）band 里出现最多的颜色，也就是它的背景色。
 *
 * @returns {Uint8ClampedArray} 一行 RGBA，长度 width * 4
 */
export function extensionRow(band, width, rows) {
  const edge = (rows - 1) * width * 4;
  const row = new Uint8ClampedArray(band.subarray(edge, edge + width * 4));
  if (rows < 2) return row;

  const steady = new Array(width);
  for (let x = 0; x < width; x++) {
    const e = edge + x * 4;
    let ok = true;
    for (let y = 0; y < rows - 1 && ok; y++) {
      const p = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) {
        if (Math.abs(band[p + c] - band[e + c]) > EDGE_TOLERANCE) { ok = false; break; }
      }
    }
    steady[x] = ok;
  }

  for (let x = 0; x < width;) {
    if (steady[x]) { x++; continue; }
    let end = x;
    while (end < width && !steady[end]) end++;
    const from = Math.max(0, x - BG_SAMPLE_MARGIN);
    const to = Math.min(width, end + BG_SAMPLE_MARGIN);
    const counts = new Map();
    let best = 0, bestN = 0;
    for (let y = 0; y < rows; y++) {
      for (let cx = from; cx < to; cx++) {
        const p = (y * width + cx) * 4;
        const key = ((band[p] << 24) | (band[p + 1] << 16) | (band[p + 2] << 8) | band[p + 3]) >>> 0;
        const n = (counts.get(key) || 0) + 1;
        counts.set(key, n);
        if (n > bestN) { best = key; bestN = n; }
      }
    }
    for (let cx = x; cx < end; cx++) {
      const p = cx * 4;
      row[p] = best >>> 24;
      row[p + 1] = (best >>> 16) & 255;
      row[p + 2] = (best >>> 8) & 255;
      row[p + 3] = best & 255;
    }
    x = end;
  }
  return row;
}

/**
 * 整页拼接。
 * slices 是 [{ y, dataUrl }]，y 是那一屏实际停下的 CSS 滚动位置。
 * clip 是每一屏里要用的那块（CSS 像素、视口坐标）：滚 window 时是整个视口，
 * 滚内部容器时是容器的内容区。
 *
 * 按实际 y 逐屏往下画，重叠部分由后画的覆盖——页面到底时最后一屏没法再往下滚，
 * 必然和上一屏重叠，这样处理刚好正确，不需要单独算裁剪。
 *
 * 滚内部容器（mode === 'element'）时，容器外面的壳子——顶栏、侧栏、底栏——也要进图，
 * 否则"整页"只剩中间那块内容。做法是把第一屏当成画框：容器上方原样保留，
 * 容器下方的部分推到最底，中间多出来的高度里，容器内容逐屏填进去，
 * 两侧的壳子用容器底边那一行像素往下延伸（侧栏的背景和分隔线自然接上）。
 * 那一行要是正好横穿两侧的文字或图片，直接拉伸会拖出一排竖线，所以先过一遍
 * extensionRow：只有在底边几行里纹丝不动的列才原样拉伸，其余列填背景色。
 *
 * panels 是横跨容器底边的其他滚动区（比如右侧独立滚动的详情面板）。它们在成图里
 * 和主容器一起被撑高，每一屏也各自滚到 slices[i].panelYs[k]，把自己的内容填满撑高后的区域，
 * 不然撑高的那段只有背景色，面板内容被拦腰截断。
 */
export async function stitchFullPage(slices, { mode, totalH, viewW, viewH, clip, panels = [] }, format) {
  if (!slices.length) throw new Error('没有可拼接的截图');
  clip ||= { x: 0, y: 0, w: viewW, h: viewH };

  const first = await dataUrlToBitmap(slices[0].dataUrl);
  // 比例用实际图宽 ÷ 视口宽，不信 devicePixelRatio
  const scale = first.width / (viewW || first.width);
  const sx = Math.max(0, Math.round(clip.x * scale));
  const sy = Math.max(0, Math.round(clip.y * scale));
  const sw = Math.max(1, Math.min(Math.round(clip.w * scale), first.width - sx));
  const sh = Math.max(1, Math.min(Math.round(clip.h * scale), first.height - sy));

  const framed = mode === 'element';
  // 容器内容比一屏多出来的高度：画框就是被它撑高的
  const extra = framed ? Math.max(0, Math.round(totalH * scale) - sh) : 0;
  const outW = framed ? first.width : sw;
  const outH = Math.max(1, Math.min(
    framed ? first.height + extra : Math.round(totalH * scale),
    MAX_CANVAS_SIDE,
  ));
  // 容器内容在成图里的落点
  const ox = framed ? sx : 0;
  const oy = framed ? sy : 0;

  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  let strip = null;

  if (framed) {
    const below = first.height - (sy + sh);   // 容器下方壳子的高度
    ctx.drawImage(first, 0, 0, first.width, sy + sh, 0, 0, first.width, sy + sh);
    if (extra > 0) {
      const rows = Math.min(EDGE_BAND_ROWS, sy + sh);
      const probe = new OffscreenCanvas(first.width, rows);
      const pctx = probe.getContext('2d', { willReadFrequently: true });
      pctx.drawImage(first, 0, sy + sh - rows, first.width, rows, 0, 0, first.width, rows);
      const band = pctx.getImageData(0, 0, first.width, rows).data;
      strip = new OffscreenCanvas(first.width, 1);
      strip.getContext('2d').putImageData(
        new ImageData(extensionRow(band, first.width, rows), first.width, 1), 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(strip, 0, 0, first.width, 1, 0, sy + sh, first.width, extra);
      ctx.imageSmoothingEnabled = true;
    }
    if (below > 0) {
      ctx.drawImage(first, 0, sy + sh, first.width, below, 0, sy + sh + extra, first.width, below);
    }
  }

  // 侧面板在成图里的区域：原位置往下撑高 extra。先铺一层背景（内容不够填满时露出来的是它）
  const boxes = framed && extra > 0 ? panels.map((p) => {
    const px = Math.max(0, Math.round(p.clip.x * scale));
    const py = Math.max(0, Math.round(p.clip.y * scale));
    const pw = Math.max(1, Math.min(Math.round(p.clip.w * scale), first.width - px));
    const ph = Math.max(1, Math.min(Math.round(p.clip.h * scale), first.height - py));
    return { px, py, pw, ph, outH: ph + extra };
  }) : [];
  for (const b of boxes) {
    ctx.imageSmoothingEnabled = false;
    if (strip) ctx.drawImage(strip, b.px, 0, b.pw, 1, b.px, b.py, b.pw, b.outH);
    ctx.imageSmoothingEnabled = true;
  }

  for (let i = 0; i < slices.length; i++) {
    const bmp = i === 0 ? first : await dataUrlToBitmap(slices[i].dataUrl);
    const dy = oy + Math.round(slices[i].y * scale);
    // 最后一屏可能比剩余高度还高，画超出去也没关系，canvas 会自己裁掉
    ctx.drawImage(bmp, sx, sy, sw, sh, ox, dy, sw, sh);
    boxes.forEach((b, k) => {
      const py = slices[i].panelYs?.[k] ?? 0;
      // 面板下面还有壳子（按钮、底边），超出撑高区域的部分必须裁掉，不能盖上去
      ctx.save();
      ctx.beginPath();
      ctx.rect(b.px, b.py, b.pw, b.outH);
      ctx.clip();
      ctx.drawImage(bmp, b.px, b.py, b.pw, b.ph, b.px, b.py + Math.round(py * scale), b.pw, b.ph);
      ctx.restore();
    });
    bmp.close();
  }

  const blob = await canvasToBlob(canvas, format);
  return { blob, width: outW, height: outH, sliceCount: slices.length };
}

/**
 * 把 CSS 像素的选区换算成视频帧里的裁剪框。
 *
 * 两个必须处理的约束：
 * 1. 选区是页面 CSS 像素，视频帧是设备像素，而且 tabCapture 还可能按 maxWidth 降采样过。
 *    比例只能用「实际帧宽 ÷ 视口 CSS 宽」算，devicePixelRatio 不可信。
 * 2. VideoFrame 的 visibleRect 在 I420 这类色度二次采样格式下要求坐标和尺寸都是偶数，
 *    传奇数会直接抛 TypeError，整条录制就断了。
 *
 * @param {{width:number,height:number}} frame 视频帧的实际像素尺寸
 * @param {{x:number,y:number,w:number,h:number}} rect 选区（CSS 像素）
 * @param {number} viewportCssWidth 选区所在视口的 CSS 宽度
 */
export function cropBox(frame, rect, viewportCssWidth) {
  const fw = Math.max(2, Math.floor(frame.width));
  const fh = Math.max(2, Math.floor(frame.height));
  const scale = viewportCssWidth > 0 ? fw / viewportCssWidth : 1;

  const floorEven = (n) => Math.max(0, Math.floor(n / 2) * 2);
  const clampEven = (n, max) => Math.max(2, Math.min(floorEven(n), floorEven(max)));

  let x = floorEven(Math.max(0, rect.x) * scale);
  let y = floorEven(Math.max(0, rect.y) * scale);
  // 起点先夹进画面，至少给裁剪框留 2px
  x = Math.min(x, floorEven(fw - 2));
  y = Math.min(y, floorEven(fh - 2));

  const width = clampEven(Math.max(2, rect.w) * scale, fw - x);
  const height = clampEven(Math.max(2, rect.h) * scale, fh - y);
  return { x, y, width, height };
}
