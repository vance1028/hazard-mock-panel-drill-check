// 本地联调：合成台架 + 图册交付服务的完整演练。
// 覆盖提交图册、切换图页、回采相机与独立触点核验、合格片段交付、
// 换班计划、联合领取、核验端断接与接回核对、重启后重新核验。
import { readFile } from 'node:fs/promises';
import { createBench } from './fixture.mjs';
import { createAtlasService } from '../src/service.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const { parameters } = fixture;
const line = (text) => process.stdout.write(text + '\n');
const settle = (ms = 60) => new Promise((done) => setTimeout(done, ms));

const bench = await createBench(fixture);
const service = await createAtlasService({
  addresses: bench.addresses,
  parameters,
  screens: ['old-screen', 'new-screen'],
  profiles: { 'old-screen': parameters.old, 'new-screen': parameters.new },
  priorDeliveries: [{ post: 'hall-a', panel: 'a', sheet: 'p0', zones: ['confirm'], note: '旧岗位已有图册与当时观察' }],
  heartbeat: 40,
});

const advance = async (to) => { await service.control({ op: 'advance', to }); await settle(); };
const fragment = (result, zone) => result.fragments.find((f) => f.zone === zone);

try {
  line(`台架端口: ${JSON.stringify(bench.addresses)}`);

  // 1. 提交新的合成图册：此前没有出现的标题与按钮坐标也可发给现场。
  const atlas = {
    id: 'drill-large',
    title: '合成消防演练·大字版',
    font: 'large',
    pages: {
      p0: { labels: [{ text: '练习页', rect: [12, 22, 64, 20] }],
            zones: [{ zone: 'confirm', label: '练习页', rect: [12, 22, 64, 20] }] },
      // 新屏旋转 90°，操作员按逻辑画布申报，服务换算到各设备帧空间。
      p1: { labels: [{ text: '训练-开始', rect: [36, 380, 18, 86] }, { text: '训练-确认', rect: [42, 232, 18, 86] }],
            zones: [{ zone: 'begin', label: '训练-开始', rect: [36, 380, 18, 86] },
                    { zone: 'confirm', label: '训练-确认', rect: [42, 232, 18, 86] }] },
      p2: { labels: [{ text: '识图', rect: [60, 200, 60, 24] }],
            zones: [{ zone: 'view', label: '识图', rect: [60, 200, 60, 24] }] },
    },
  };
  const submitted = await service.submitAtlas(atlas);
  line(`提交图册 ${atlas.id} v${submitted.version}: ${JSON.stringify(submitted.receipts)}（received 只证明接到请求）`);

  // 2. 切换新屏图页：可移动触点，但新图真正写到屏上需要下一次刷新。
  const switched = await service.switchPage('new-screen', 'p1');
  line(`切换 new-screen → p1: ${switched.receipt}，能力 ${JSON.stringify(switched.capability)}`);

  // 3. 按现场来件逐步核验。
  await advance(6);
  line(`t=6  旧屏 p0 已上屏、相机读到文字；触点尚无来件: ${fragment(service.verify('a', 'p0'), 'confirm').status}`);
  await advance(9);
  line(`t=9  新屏 p1 配置已收但 actual=false: ${service.verify('b', 'p1').status}（新图待下次刷新上屏）`);
  await advance(15);
  line('t=15 触点落在旧页 p0（prev），证明新屏当时仍显示旧图');
  await advance(19);
  line('t=19 指导员端回报：hall a 领到 p0（claim l7）');
  await advance(25);
  const p0 = service.verify('a', 'p0');
  line(`t=25 旧屏 p0 confirm: ${fragment(p0, 'confirm').status}（读得出但点不对，来件落在可读区外）`);
  await advance(26);

  // 4. 临到换班收到新字号要求，只有一块实地标定框。
  const plan = service.planShiftChange({ now: 30, studentsWaiting: 'old', pendingNewPages: ['p2'] });
  line(`换班计划(now=30): ${plan.choice} ${JSON.stringify(plan.steps)}；${plan.notes.join('；')}`);

  await advance(32);
  const p1 = service.verify('b', 'p1');
  line(`t=32 新屏 p1: begin=${fragment(p1, 'begin').status} confirm=${fragment(p1, 'confirm').status} → ${p1.status}`);

  // 5. 只把合格的那一部分实际交给对应岗位。
  const first = service.deliver('hall-b', 'b', 'p1');
  line(`交付 hall-b p1: 合格 [${first.delivered}]，暂扣 ${JSON.stringify(first.withheld)}`);
  const oldPost = service.deliver('hall-a', 'a', 'p0');
  line(`交付 hall-a p0: 合格 [${oldPost.delivered}]，暂扣 ${JSON.stringify(oldPost.withheld)}（历史 p0 记录保留不覆盖）`);

  // 6. 现场补采 confirm 真实触点，整页合格后重新交付。
  await service.control({ op: 'inject', device: 'touch', kind: 'tap',
    body: { panel: 'b', boot: 4, zone: 'confirm', x: 200, y: 50, actualSheet: 'p1' } });
  await settle();
  const again = service.deliver('hall-b', 'b', 'p1');
  line(`补采后交付 hall-b p1: 合格 [${again.delivered}] → ${again.status}`);

  // 7. 旧屏整页切换保留旧触点：切换后来件不足，需重新核验。
  await service.switchPage('old-screen', 'p0');
  const afterSwitch = service.verify('a', 'p0');
  line(`旧屏切页(保留旧触点)后 p0 confirm: ${fragment(afterSwitch, 'confirm').status}（只采纳切换后证据）`);

  // 8. 同一张图册两台联合领取。
  const checkout = service.planJointCheckout({
    sheets: ['p1', 'p2'],
    verify: { p1: service.verify('b', 'p1'), p2: service.verify('b', 'p2') },
    minutes: { p1: parameters.frame.newMins, p2: parameters.frame.newMins },
  });
  line(`联合领取: 可开始 [${checkout.start}]，从 ${checkout.recheckFrom} 重新检查；在岗旧页 ${JSON.stringify(checkout.keepRunning)}`);

  // 9. 断开一个核验端：不受影响的独立页继续实办。
  await service.control({ op: 'isolate', device: 'camera' });
  await settle(300);
  const offline = service.deliver('hall-b', 'b', 'p1');
  line(`相机断开(${JSON.stringify(service.endpoints())}): 已证 p1 继续交付 [${offline.delivered}]；p2 核验 ${service.verify('b', 'p2').status}`);

  // 10. 接回时核实另一名指导员真正领过何种图册和条件。
  await service.control({ op: 'resume', device: 'camera' });
  await settle(300);
  const report = await service.reconcile();
  line(`接回核对: 指导员回报吻合 ${report.claimsMatched.length} 项，异常来件 ${report.unexpectedCommands.length} 项，异常领取 ${report.unexpectedClaims.length} 项`);

  // 11. 重启后的同一页号仍需实际核验。
  await service.control({ op: 'restart', device: 'old-screen' });
  await settle(300);
  line(`旧屏重启后 p0: ${service.verify('a', 'p0').status}（同页号需重新核验）`);
} finally {
  await service.close();
  await bench.close();
}
