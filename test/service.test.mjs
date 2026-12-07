import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pack, unpack, createBench } from '../tools/fixture.mjs';
import { createAtlasService } from '../src/service.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const { parameters } = fixture;
const settle = (ms = 80) => new Promise((done) => setTimeout(done, ms));

const atlas = {
  id: 'drill-large',
  title: '合成消防演练·大字版',
  font: 'large',
  pages: {
    p0: { labels: [{ text: '练习页', rect: [12, 22, 64, 20] }],
          zones: [{ zone: 'confirm', label: '练习页', rect: [12, 22, 64, 20] }] },
    p1: { labels: [{ text: '训练-开始', rect: [36, 380, 18, 86] }, { text: '训练-确认', rect: [42, 232, 18, 86] }],
          zones: [{ zone: 'begin', label: '训练-开始', rect: [36, 380, 18, 86] },
                  { zone: 'confirm', label: '训练-确认', rect: [42, 232, 18, 86] }] },
    p2: { labels: [{ text: '识图', rect: [60, 200, 60, 24] }],
          zones: [{ zone: 'view', label: '识图', rect: [60, 200, 60, 24] }] },
  },
};

async function setup() {
  const bench = await createBench(fixture);
  const service = await createAtlasService({
    addresses: bench.addresses,
    parameters,
    screens: ['old-screen', 'new-screen'],
    profiles: { 'old-screen': parameters.old, 'new-screen': parameters.new },
    priorDeliveries: [{ post: 'hall-a', panel: 'a', sheet: 'p0', zones: ['confirm'], note: '旧岗位已有图册' }],
    heartbeat: 40,
  });
  return { bench, service };
}

test('提交图册、核验片段、只交付合格部分，重启后需重新核验', async () => {
  const { bench, service } = await setup();
  try {
    const submitted = await service.submitAtlas(atlas);
    assert.equal(submitted.version, 1);
    assert.deepEqual(submitted.receipts, { 'old-screen': 'received', 'new-screen': 'received' });

    const switched = await service.switchPage('new-screen', 'p1');
    assert.equal(switched.receipt, 'received');
    assert.equal(switched.capability.write, 'next-refresh');

    await service.control({ op: 'advance', to: 32 });
    await settle();

    // 设备实际收到的配置与代次可查。
    const { commands } = await service.control({ op: 'commands' });
    const configureOps = commands.filter((c) => c.request.op === 'configure');
    assert.equal(configureOps.length, 2);
    assert.equal(configureOps[0].request.id, 'drill-large#v1');
    assert.equal(configureOps.find((c) => c.device === 'old-screen').boot, 2);

    // 旧屏 p0：读得出但点不对。
    const p0 = service.verify('a', 'p0');
    assert.equal(p0.fragments[0].status, 'misaligned');
    assert.equal(p0.readableNow, true);
    assert.equal(service.issueable('a', 'p0', 'confirm'), false);

    // 新屏 p1：begin 双证齐全，confirm 无来件。
    const p1 = service.verify('b', 'p1');
    assert.equal(p1.status, 'partial');
    assert.equal(p1.fragments[0].status, 'verified');
    assert.equal(p1.fragments[1].status, 'unverified');
    assert.equal(service.issueable('b', 'p1', 'begin'), true);

    // 只把合格的那一部分交给岗位；旧岗位历史记录不被覆盖。
    const first = service.deliver('hall-b', 'b', 'p1');
    assert.deepEqual(first.delivered, ['begin']);
    assert.deepEqual(first.withheld, [{ zone: 'confirm', status: 'unverified' }]);
    const oldPost = service.deliver('hall-a', 'a', 'p0');
    assert.deepEqual(oldPost.delivered, []);
    assert.deepEqual(oldPost.withheld, [{ zone: 'confirm', status: 'misaligned' }]);
    const hallA = service.deliveries.get('hall-a');
    assert.equal(hallA.length, 1);
    assert.equal(hallA[0].historical, true);

    // 现场补采 confirm 真实触点后整页合格。
    await service.control({ op: 'inject', device: 'touch', kind: 'tap',
      body: { panel: 'b', boot: 4, zone: 'confirm', x: 200, y: 50, actualSheet: 'p1' } });
    await settle();
    const again = service.deliver('hall-b', 'b', 'p1');
    assert.equal(again.status, 'qualified');
    assert.deepEqual(again.delivered, ['begin', 'confirm']);
    assert.equal(again.record.evidence.frame, 14);

    // 旧屏整页切换保留旧触点：只采纳切换后证据。
    await service.switchPage('old-screen', 'p0');
    const afterSwitch = service.verify('a', 'p0');
    assert.equal(afterSwitch.touchKept, true);
    assert.equal(afterSwitch.fragments[0].status, 'unverified');

    // 重启后的同一页号仍需实际核验。
    await service.control({ op: 'restart', device: 'old-screen' });
    await settle(300);
    assert.equal(service.verify('a', 'p0').status, 'no-draw');
    assert.ok(service.gaps.some((gap) => gap.device === 'old-screen' && gap.kind === 'generation'));
  } finally {
    await service.close();
    await bench.close();
  }
});

test('断开一个核验端可继续独立页，接回时核实另一名指导员领过的图册', async () => {
  const { bench, service } = await setup();
  try {
    await service.submitAtlas(atlas);
    await service.control({ op: 'advance', to: 32 });
    await service.control({ op: 'inject', device: 'touch', kind: 'tap',
      body: { panel: 'b', boot: 4, zone: 'confirm', x: 200, y: 50, actualSheet: 'p1' } });
    await settle();
    assert.equal(service.deliver('hall-b', 'b', 'p1').status, 'qualified');

    // 断开相机：已证 p1 不受影响，缺相机证据的 p2 无法核验。
    await service.control({ op: 'isolate', device: 'camera' });
    await settle(300);
    assert.equal(service.endpoints().camera, false);
    const offline = service.deliver('hall-b', 'b', 'p1');
    assert.deepEqual(offline.delivered, ['begin', 'confirm']);
    const p2 = service.verify('b', 'p2');
    assert.equal(p2.fragments[0].status, 'unverified');
    assert.ok(p2.degraded.includes('camera'));

    // 另一名指导员在此期间向新屏发过配置、领过另一张图。
    const foreign = createConnection({ port: bench.addresses.devices['new-screen'].port, host: '127.0.0.1' });
    await new Promise((done) => foreign.once('connect', done));
    foreign.write(pack('binary', { op: 'configure', id: 'foreign-atlas#v9', title: '别班图册', pages: {} }));
    const foreignReply = await new Promise((resolve) => {
      const input = unpack('binary', resolve);
      foreign.on('data', (chunk) => input(chunk));
    });
    assert.equal(foreignReply.type, 'received');
    foreign.destroy();
    await service.control({ op: 'inject', device: 'coach', kind: 'coach',
      body: { hall: 'b', claim: 'l9', sheet: 'p2', phase: 'received' } });
    await settle();

    // 接回核验端，核实对方真正领过何种图册和条件。
    await service.control({ op: 'resume', device: 'camera' });
    await settle(300);
    assert.equal(service.endpoints().camera, true);
    const report = await service.reconcile();
    assert.ok(report.unexpectedCommands.some((c) => c.request.id === 'foreign-atlas#v9'));
    assert.ok(report.claimsMatched.some((m) => m.claim.claim === 'l7' && m.record.historical));
    assert.ok(report.unexpectedClaims.some((m) => m.claim.claim === 'l9' && m.claim.sheet === 'p2'));
    assert.equal(report.missingCommands.length, 0);
  } finally {
    await service.close();
    await bench.close();
  }
});
