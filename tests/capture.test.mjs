import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionRow } from '../src/lib/capture.js';

const BG = [16, 18, 24, 255];
const LINE = [60, 60, 70, 255];
const INK = [230, 230, 230, 255];

/** rows 行、width 列的 RGBA，paint(x, y) 返回该像素颜色。 */
function band(width, rows, paint) {
  const data = new Uint8ClampedArray(width * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < width; x++) data.set(paint(x, y), (y * width + x) * 4);
  }
  return data;
}

const px = (row, x) => [...row.subarray(x * 4, x * 4 + 4)];

test('背景和竖向分隔线原样拉伸', () => {
  const row = extensionRow(band(40, 8, (x) => (x === 10 ? LINE : BG)), 40, 8);
  assert.deepEqual(px(row, 10), LINE);
  assert.deepEqual(px(row, 0), BG);
  assert.deepEqual(px(row, 39), BG);
});

test('底边横穿文字时，文字列改填背景色', () => {
  // 第 20~25 列有一段文字笔画，只出现在底边附近几行
  const data = band(60, 8, (x, y) => (x >= 20 && x < 26 && y >= 5 && (x + y) % 2 ? INK : BG));
  const row = extensionRow(data, 60, 8);
  for (let x = 0; x < 60; x++) assert.deepEqual(px(row, x), BG, `第 ${x} 列`);
});

test('只有一行时退回直接用底边', () => {
  const data = band(4, 1, (x) => (x === 2 ? INK : BG));
  assert.deepEqual(px(extensionRow(data, 4, 1), 2), INK);
});
