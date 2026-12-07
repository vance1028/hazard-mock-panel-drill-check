// 换班与联合领取的决策。全部为纯函数，输入显式给出，便于联调重放。

// 临到换班收到新字号要求，场地只有一块实地标定框：
//   old-first  先给旧屏做针对性简化大字图册，已走到该位的学员继续完整一课，
//              新设备另一页触点稍后核对；
//   new-first  先为新屏做整页位置验证，旧屏已具备完整写证的独立页交岗继续，
//              不承诺全部内容；
//   defer      标定框时段不足，本班不再上新内容，已证旧页继续在岗。
export function planShiftChange({
  now,
  frame,
  studentsWaiting = 'old',
  pendingNewPages = [],
  keepRunning = [],
  devices = { old: 'old-screen', new: 'new-screen' },
}) {
  const slotEnd = frame.slot[1];
  const oldFeasible = now + frame.oldMins <= slotEnd;
  const newFeasible = now + frame.newMins <= slotEnd;
  let choice;
  if (studentsWaiting === 'old' && oldFeasible) choice = 'old-first';
  else if (studentsWaiting === 'new' && newFeasible) choice = 'new-first';
  else if (oldFeasible) choice = 'old-first';
  else if (newFeasible) choice = 'new-first';
  else choice = 'defer';

  const steps = [];
  const recheck = [];
  const notes = [];
  if (choice === 'old-first') {
    steps.push({ device: devices.old, action: 'calibrate+simplified-large-atlas', start: now, end: now + frame.oldMins });
    notes.push('旧屏先做针对性简化大字图册，已走到该位的学员继续完整一课');
    for (const sheet of pendingNewPages) {
      recheck.push({ device: devices.new, sheet, reason: '新设备另一页触点稍后核对' });
    }
  } else if (choice === 'new-first') {
    steps.push({ device: devices.new, action: 'full-page-position-verify', start: now, end: now + frame.newMins });
    notes.push('新屏先做整页位置验证；旧屏已具备完整写证的独立页交岗继续，不承诺全部内容');
  } else {
    notes.push('标定框时段不足，本班不再上新内容；已证旧页继续在岗，其余稍后核对');
  }
  return { choice, steps, recheck, keepRunning, notes, feasible: { old: oldFeasible, new: newFeasible } };
}

// 同一张图册两台联合领取：按可读性、真实触点与当班预计练习时间，
// 给出实际能开始练习的图页，以及从哪一张重新检查。
// 已证旧页仍在岗时不必停全部设备（keepRunning 原样带出）。
export function planJointCheckout({ sheets, verify = {}, minutes = {}, pickup, keepRunning = [] }) {
  const start = [];
  const deferred = [];
  const schedule = [];
  let recheckFrom = null;
  let cursor = pickup.at;
  for (const sheet of sheets) {
    if (recheckFrom) {
      deferred.push({ sheet, reason: `等待 ${recheckFrom} 重新检查后接续` });
      continue;
    }
    const state = verify[sheet] ?? {};
    if (!state.qualified) {
      recheckFrom = sheet;
      continue;
    }
    const need = minutes[sheet] ?? 0;
    if (cursor + need > pickup.latest) {
      deferred.push({ sheet, reason: '当班预计练习时间不足' });
      continue;
    }
    start.push(sheet);
    schedule.push({ sheet, start: cursor, end: cursor + need });
    cursor += need;
  }
  const notes = [];
  if (keepRunning.length) notes.push('可独立使用的已证旧页仍在岗，不必停全部设备');
  if (recheckFrom) notes.push(`从 ${recheckFrom} 重新检查，后续图页暂缓发放`);
  return { start, recheckFrom, deferred, keepRunning, schedule, notes };
}
