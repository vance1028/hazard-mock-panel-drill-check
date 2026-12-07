// 核验口径：把回采相机读到的可读文字矩形，绑定到同一时段真实收到触点
// 事件的区域。只证明读得出但点不对（misaligned）、或能点到却看不全
// （occluded）的片段都不算合格；同名按钮无法归到来件用途时一律不发放。

export function contains(rect, x, y) {
  return x >= rect[0] && x < rect[0] + rect[2] && y >= rect[1] && y < rect[1] + rect[3];
}

export function containsRect(outer, inner) {
  return inner[0] >= outer[0] && inner[1] >= outer[1] &&
    inner[0] + inner[2] <= outer[0] + outer[2] && inner[1] + inner[3] <= outer[1] + outer[3];
}

// 老人模式大字号：可读区域两个方向都要达到最小像素。
export function isReadable(rect, bare) {
  return Boolean(rect) && rect[2] >= bare.minPx && rect[3] >= bare.minPx;
}

// 同名按钮：真实来件必须集中落在与申报坐标一致的那一个候选上，
// 否则无法把来件归到所展示用途，按歧义处理。
function pickRegion(candidates, relevant, intended, bare) {
  if (candidates.length === 0) return { region: null, ambiguous: false };
  if (candidates.length === 1) return { region: candidates[0], ambiguous: false };
  if (!intended || relevant.length === 0) return { region: null, ambiguous: true };
  const need = Math.max(1, Math.ceil(relevant.length * bare.hitMinFraction));
  const winners = candidates.filter((rect) => {
    const hits = relevant.filter((tap) => contains(rect, tap.x, tap.y)).length;
    return hits >= need && containsRect(rect, intended);
  });
  return winners.length === 1
    ? { region: winners[0], ambiguous: false }
    : { region: null, ambiguous: true };
}

// 核验一张图页。输入均为该面板当时的观测：
//   draw         设备收到的配置与实际上屏标记（含面板代次 boot）
//   boxes        回采相机最近一次看到的可读区域
//   taps         独立触点来件（含 actualSheet 与面板代次）
//   requirements 该页要求的文字与触点（labels[i] 绑定 touch[i]）
//   intended     操作员申报坐标换算到帧空间后的矩形（按 zone）
//   since        只采纳此刻之后的证据（整页切换保留旧触点时使用）
export function verifySheet({ sheet, draw, boxes, taps = [], requirements, bare, intended = {}, since = 0 }) {
  const zones = requirements?.touch ?? [];
  const labels = requirements?.labels ?? [];
  const blank = zones.map((zone, i) => ({ zone, label: labels[i] ?? null, status: 'unverified', evidence: {} }));
  const page = { sheet, qualified: false, readableNow: false, touchReal: false, status: 'failing', fragments: blank, evidence: {} };
  if (!requirements || zones.length === 0) {
    page.status = 'no-requirements';
    return page;
  }
  if (!draw) {
    page.status = 'no-draw';
    return page;
  }
  const generation = draw.boot;
  const boxesAt = boxes?.at ?? 0;
  const sameGeneration = taps.filter((tap) => tap.boot === generation && tap.at >= since);
  page.evidence = {
    boot: generation,
    frame: boxes?.frame ?? null,
    drawAt: draw.at,
    boxesAt,
    actual: draw.actual === true,
    staleTaps: sameGeneration.filter((tap) => tap.actualSheet !== sheet).length,
  };
  // 配置回报 actual=false 时，新图要等下一次刷新才真正上屏；
  // 此后相机看到该页且触点来件归到该页，才独立证明已上屏。
  const proven = draw.actual === true ||
    (Boolean(boxes) && sameGeneration.some((tap) => tap.actualSheet === sheet && tap.at >= draw.at));
  if (!proven) {
    page.status = 'not-written';
    return page;
  }
  const regions = boxes?.regions ?? [];
  let verified = 0;
  let allReadable = true;
  page.fragments = zones.map((zone, i) => {
    const label = labels[i] ?? null;
    const candidates = regions.filter((region) => region.label === label).map((region) => region.rect);
    const zoneTaps = sameGeneration.filter((tap) => tap.zone === zone);
    const relevant = zoneTaps.filter((tap) => tap.actualSheet === sheet && tap.at >= boxesAt);
    const stale = zoneTaps.length - relevant.length;
    const want = intended[zone] ?? null;
    const picked = pickRegion(candidates, relevant, want, bare);
    const region = picked.region;
    const covers = Boolean(region) && (!want || containsRect(region, want));
    const readableNow = isReadable(region, bare) && covers;
    const hits = region ? relevant.filter((tap) => contains(region, tap.x, tap.y)).length : 0;
    const total = relevant.length;
    const fraction = total === 0 ? 0 : hits / total;
    let status;
    if (picked.ambiguous) status = 'ambiguous';
    else if (readableNow && total > 0 && fraction >= bare.hitMinFraction) status = 'verified';
    else if (readableNow && total > 0) status = 'misaligned';
    else if (!readableNow && total > 0) status = 'occluded';
    else status = 'unverified';
    if (status === 'verified') verified += 1;
    if (!readableNow) allReadable = false;
    return {
      zone, label, status,
      evidence: { region, hits, total, stale, fraction, frame: boxes?.frame ?? null, boot: generation },
    };
  });
  page.qualified = zones.length > 0 && verified === zones.length;
  page.readableNow = allReadable;
  page.touchReal = page.qualified;
  page.status = page.qualified ? 'qualified' : verified > 0 ? 'partial' : 'failing';
  return page;
}
