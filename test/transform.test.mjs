import assert from 'node:assert/strict';
import test from 'node:test';
import { logicalSize, toPhysicalPoint, toPhysicalRect, correctRect, toFrameRect } from '../src/transform.mjs';

test('不旋转时逻辑与物理坐标一致', () => {
  const profile = { res: [320, 240], rotation: 0 };
  assert.deepEqual(logicalSize(profile), [320, 240]);
  assert.deepEqual(toPhysicalPoint(profile, 74, 91), [74, 91]);
  assert.deepEqual(toPhysicalRect(profile, [10, 20, 68, 24]), [10, 20, 68, 24]);
});

test('旋转 90°：逻辑画布换到物理空间，角点与矩形一致', () => {
  const profile = { res: [480, 320], rotation: 90 };
  assert.deepEqual(logicalSize(profile), [320, 480]);
  // 逻辑左上 → 物理右上；逻辑右下 → 物理左下。
  assert.deepEqual(toPhysicalPoint(profile, 0, 0), [479, 0]);
  assert.deepEqual(toPhysicalPoint(profile, 319, 479), [0, 319]);
  // 新屏并排两项在逻辑空间是竖排，旋转后并排显示。
  assert.deepEqual(toPhysicalRect(profile, [36, 380, 18, 86]), [14, 36, 86, 18]);
  assert.deepEqual(toPhysicalRect(profile, [42, 232, 18, 86]), [162, 42, 86, 18]);
});

test('旋转 180° 与 270°', () => {
  const upside = { res: [320, 240], rotation: 180 };
  assert.deepEqual(toPhysicalPoint(upside, 0, 0), [319, 239]);
  assert.deepEqual(toPhysicalRect(upside, [10, 20, 30, 40]), [280, 180, 30, 40]);
  assert.deepEqual(toPhysicalRect(upside, toPhysicalRect(upside, [10, 20, 30, 40])), [10, 20, 30, 40]);
  const side = { res: [480, 320], rotation: 270 };
  assert.deepEqual(toPhysicalPoint(side, 0, 0), [0, 319]);
  assert.deepEqual(toPhysicalRect(side, [0, 0, 10, 20]), [0, 310, 20, 10]);
});

test('分辨率校正：缩放与偏移在旋转之后生效', () => {
  const profile = { res: [320, 240], rotation: 90, correction: { scale: [2, 1], offset: [10, 0] } };
  assert.deepEqual(correctRect(profile, [300, 0, 20, 10]), [610, 0, 40, 10]);
  assert.deepEqual(toFrameRect(profile, [0, 0, 10, 20]), [610, 0, 40, 10]);
});

test('非法旋转角直接报错', () => {
  assert.throws(() => toPhysicalRect({ res: [320, 240], rotation: 45 }, [0, 0, 1, 1]), /旋转角/);
});
