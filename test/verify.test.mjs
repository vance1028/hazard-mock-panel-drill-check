import assert from 'node:assert/strict';
import test from 'node:test';
import { verifySheet } from '../src/verify.mjs';

const bare = { minPx: 16, hitMinFraction: 0.9 };

const p0Draw = { sheet: 'p0', boot: 7, actual: true, at: 3 };
const p0Boxes = { sheet: 'p0', frame: 11, at: 6, regions: [{ label: '练习页', rect: [10, 20, 68, 24] }] };
const p0Req = { labels: ['练习页'], touch: ['confirm'] };

const p1Draw = { sheet: 'p1', boot: 4, actual: false, at: 9 };
const p1Boxes = {
  sheet: 'p1', frame: 14, at: 26,
  regions: [
    { label: '训练-开始', rect: [12, 34, 90, 22] },
    { label: '训练-确认', rect: [160, 40, 90, 22] },
  ],
};
const p1Req = { labels: ['训练-开始', '训练-确认'], touch: ['begin', 'confirm'] };
const p1Intended = { begin: [14, 36, 86, 18], confirm: [162, 42, 86, 18] };

test('读得出但点不对：来件落在可读区外，判 misaligned', () => {
  const result = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [{ zone: 'confirm', x: 74, y: 91, actualSheet: 'p0', boot: 7, at: 25 }],
    requirements: p0Req, bare, intended: { confirm: [12, 22, 64, 20] },
  });
  assert.equal(result.readableNow, true);
  assert.equal(result.touchReal, false);
  assert.equal(result.qualified, false);
  assert.equal(result.fragments[0].status, 'misaligned');
  assert.equal(result.fragments[0].evidence.hits, 0);
});

test('新图未真正上屏：actual=false 且无独立上屏证明，判 not-written', () => {
  const result = verifySheet({
    sheet: 'p1', draw: p1Draw, boxes: null, taps: [], requirements: p1Req, bare,
  });
  assert.equal(result.status, 'not-written');
  assert.equal(result.qualified, false);
});

test('actual=false 之后，相机加同代触点独立证明已上屏', () => {
  const result = verifySheet({
    sheet: 'p1', draw: p1Draw, boxes: p1Boxes,
    taps: [
      { zone: 'prev', x: 42, y: 30, actualSheet: 'p0', boot: 4, at: 15 },
      { zone: 'begin', x: 36, y: 47, actualSheet: 'p1', boot: 4, at: 32 },
    ],
    requirements: p1Req, bare, intended: p1Intended,
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.fragments[0].status, 'verified');
  assert.equal(result.fragments[1].status, 'unverified');
  assert.equal(result.evidence.staleTaps, 1);
});

test('能点到却看不全：可读区不足最小字号或有申报区未被覆盖，判 occluded', () => {
  const small = verifySheet({
    sheet: 'p0', draw: p0Draw,
    boxes: { ...p0Boxes, regions: [{ label: '练习页', rect: [10, 20, 68, 10] }] },
    taps: [{ zone: 'confirm', x: 30, y: 24, actualSheet: 'p0', boot: 7, at: 25 }],
    requirements: p0Req, bare,
  });
  assert.equal(small.fragments[0].status, 'occluded');
  const clipped = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [{ zone: 'confirm', x: 30, y: 30, actualSheet: 'p0', boot: 7, at: 25 }],
    requirements: p0Req, bare, intended: { confirm: [0, 0, 100, 30] },
  });
  assert.equal(clipped.fragments[0].status, 'occluded');
});

test('代次不符的来件不算数：重启后同页号需重新核验', () => {
  const result = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [{ zone: 'confirm', x: 30, y: 30, actualSheet: 'p0', boot: 6, at: 25 }],
    requirements: p0Req, bare,
  });
  assert.equal(result.fragments[0].status, 'unverified');
  assert.equal(result.fragments[0].evidence.total, 0);
});

test('命中比例按 hitMinFraction 判定', () => {
  const tap = (x, y, at) => ({ zone: 'confirm', x, y, actualSheet: 'p0', boot: 7, at });
  const inside = (at) => tap(30, 30, at);
  const outside = (at) => tap(200, 200, at);
  const nineOfTen = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [...Array.from({ length: 9 }, (_, i) => inside(10 + i)), outside(19)],
    requirements: p0Req, bare,
  });
  assert.equal(nineOfTen.fragments[0].status, 'verified');
  const eightOfTen = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [...Array.from({ length: 8 }, (_, i) => inside(10 + i)), outside(18), outside(19)],
    requirements: p0Req, bare,
  });
  assert.equal(eightOfTen.fragments[0].status, 'misaligned');
});

test('两个同名按钮：来件归到申报用途才可发放，否则判歧义', () => {
  const regions = [
    { label: '确认', rect: [10, 20, 68, 24] },
    { label: '确认', rect: [200, 20, 68, 24] },
  ];
  const req = { labels: ['确认'], touch: ['confirm'] };
  const taps = Array.from({ length: 10 }, (_, i) => ({ zone: 'confirm', x: 30, y: 30, actualSheet: 'p0', boot: 7, at: 10 + i }));
  const attributed = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: { ...p0Boxes, regions }, taps,
    requirements: req, bare, intended: { confirm: [12, 22, 64, 20] },
  });
  assert.equal(attributed.fragments[0].status, 'verified');
  assert.deepEqual(attributed.fragments[0].evidence.region, [10, 20, 68, 24]);
  const noIntended = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: { ...p0Boxes, regions }, taps, requirements: req, bare,
  });
  assert.equal(noIntended.fragments[0].status, 'ambiguous');
  const split = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: { ...p0Boxes, regions },
    taps: taps.map((t, i) => (i % 2 ? { ...t, x: 220 } : t)),
    requirements: req, bare, intended: { confirm: [12, 22, 64, 20] },
  });
  assert.equal(split.fragments[0].status, 'ambiguous');
});

test('只采纳切换后来件与当时相机区域', () => {
  const result = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [{ zone: 'confirm', x: 30, y: 30, actualSheet: 'p0', boot: 7, at: 25 }],
    requirements: p0Req, bare, since: 26,
  });
  assert.equal(result.fragments[0].status, 'unverified');
});

test('相机观测之前的来件不绑定到该次观测区域', () => {
  const result = verifySheet({
    sheet: 'p0', draw: p0Draw, boxes: p0Boxes,
    taps: [{ zone: 'confirm', x: 30, y: 30, actualSheet: 'p0', boot: 7, at: 5 }],
    requirements: p0Req, bare,
  });
  assert.equal(result.fragments[0].status, 'unverified');
  assert.equal(result.fragments[0].evidence.total, 0);
});
