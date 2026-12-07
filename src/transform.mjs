// 坐标变换：操作员按图册逻辑空间申报按钮坐标，每台设备按各自分辨率
// 做旋转与校正，换算到回采相机与独立触点回报的帧空间。
// 矩形一律为 [x, y, w, h]，触点与相机区域本就在帧空间，可直接比较。

export function normalizeRotation(rotation) {
  const value = ((rotation % 360) + 360) % 360;
  if (value % 90 !== 0) throw new Error(`不支持的旋转角: ${rotation}`);
  return value;
}

// 逻辑画布尺寸：物理分辨率按旋转角交换宽高。
export function logicalSize(profile) {
  const [w, h] = profile.res;
  return normalizeRotation(profile.rotation ?? 0) % 180 === 0 ? [w, h] : [h, w];
}

// 逻辑空间 → 物理空间（顺时针旋转）。
export function toPhysicalPoint(profile, x, y) {
  const [lw, lh] = logicalSize(profile);
  switch (normalizeRotation(profile.rotation ?? 0)) {
    case 0: return [x, y];
    case 90: return [lh - 1 - y, x];
    case 180: return [lw - 1 - x, lh - 1 - y];
    default: return [y, lw - 1 - x];
  }
}

export function toPhysicalRect(profile, rect) {
  const [x, y, w, h] = rect;
  const [lw, lh] = logicalSize(profile);
  switch (normalizeRotation(profile.rotation ?? 0)) {
    case 0: return [x, y, w, h];
    case 90: return [lh - (y + h), x, h, w];
    case 180: return [lw - (x + w), lh - (y + h), w, h];
    default: return [y, lw - (x + w), h, w];
  }
}

// 分辨率校正：物理空间 → 帧空间，默认恒等。
export function correctPoint(profile, x, y) {
  const { scale = [1, 1], offset = [0, 0] } = profile.correction ?? {};
  return [x * scale[0] + offset[0], y * scale[1] + offset[1]];
}

export function correctRect(profile, rect) {
  const { scale = [1, 1] } = profile.correction ?? {};
  const [x, y] = correctPoint(profile, rect[0], rect[1]);
  return [x, y, rect[2] * scale[0], rect[3] * scale[1]];
}

// 图册逻辑坐标 → 设备帧空间，供下发配置与核验对照使用。
export function toFrameRect(profile, rect) {
  return correctRect(profile, toPhysicalRect(profile, rect));
}

export function toFramePoint(profile, point) {
  const [x, y] = toPhysicalPoint(profile, point[0], point[1]);
  return correctPoint(profile, x, y);
}
