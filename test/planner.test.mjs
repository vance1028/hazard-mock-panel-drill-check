import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { planShiftChange, planJointCheckout } from '../src/planner.mjs';

const { parameters } = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const frame = parameters.frame;

test('换班：学员在旧屏且旧屏时段可行，先给旧屏简化大字图册', () => {
  const plan = planShiftChange({ now: 30, frame, studentsWaiting: 'old', pendingNewPages: ['p2'] });
  assert.equal(plan.choice, 'old-first');
  assert.deepEqual(plan.steps, [{ device: 'old-screen', action: 'calibrate+simplified-large-atlas', start: 30, end: 44 }]);
  assert.deepEqual(plan.recheck, [{ device: 'new-screen', sheet: 'p2', reason: '新设备另一页触点稍后核对' }]);
});

test('换班：学员在新屏且两者皆可行时，先为新屏做整页位置验证', () => {
  const plan = planShiftChange({ now: 28, frame, studentsWaiting: 'new' });
  assert.equal(plan.choice, 'new-first');
  assert.deepEqual(plan.steps, [{ device: 'new-screen', action: 'full-page-position-verify', start: 28, end: 44 }]);
  assert.ok(plan.notes.join().includes('不承诺全部内容'));
});

test('换班：标定框时段不足则本班不上新内容，已证旧页继续在岗', () => {
  const keepRunning = [{ post: 'hall-a', sheet: 'p0' }];
  const plan = planShiftChange({ now: 38, frame, keepRunning });
  assert.equal(plan.choice, 'defer');
  assert.deepEqual(plan.steps, []);
  assert.deepEqual(plan.keepRunning, keepRunning);
  assert.deepEqual(plan.feasible, { old: false, new: false });
});

test('联合领取：合格且时间够的图页可开始，未合格的指出从哪张重检', () => {
  const plan = planJointCheckout({
    sheets: ['p1', 'p2'],
    verify: { p1: { qualified: true }, p2: { qualified: false } },
    minutes: { p1: frame.newMins, p2: frame.newMins },
    pickup: parameters.pickup,
    keepRunning: [{ post: 'hall-a', sheet: 'p0' }],
  });
  assert.deepEqual(plan.start, ['p1']);
  assert.deepEqual(plan.schedule, [{ sheet: 'p1', start: 40, end: 56 }]);
  assert.equal(plan.recheckFrom, 'p2');
  assert.ok(plan.notes.join().includes('不必停全部设备'));
});

test('联合领取：全部合格时按当班预计练习时间截断', () => {
  const plan = planJointCheckout({
    sheets: ['p1', 'p2'],
    verify: { p1: { qualified: true }, p2: { qualified: true } },
    minutes: { p1: frame.newMins, p2: frame.newMins },
    pickup: parameters.pickup,
  });
  assert.deepEqual(plan.start, ['p1']);
  assert.equal(plan.recheckFrom, null);
  assert.deepEqual(plan.deferred, [{ sheet: 'p2', reason: '当班预计练习时间不足' }]);
});

test('联合领取：首图未合格则后续图页暂缓，等待重检后接续', () => {
  const plan = planJointCheckout({
    sheets: ['p1', 'p2'],
    verify: { p1: { qualified: false }, p2: { qualified: true } },
    minutes: { p1: frame.newMins, p2: frame.newMins },
    pickup: parameters.pickup,
  });
  assert.deepEqual(plan.start, []);
  assert.equal(plan.recheckFrom, 'p1');
  assert.deepEqual(plan.deferred, [{ sheet: 'p2', reason: '等待 p1 重新检查后接续' }]);
});
