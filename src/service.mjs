import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { pack, unpack } from '../tools/fixture.mjs';
import { toFrameRect } from './transform.mjs';
import { verifySheet } from './verify.mjs';
import { planShiftChange, planJointCheckout } from './planner.mjs';

const host = '127.0.0.1';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// 面板能力差异：旧屏整页切换但保留旧触点；新屏可移动触点，
// 但新图真正写到屏上需要下一次刷新。
const defaultCapabilities = {
  'old-screen': { touch: 'kept', write: 'immediate' },
  'new-screen': { touch: 'movable', write: 'next-refresh' },
};

export class AtlasService {
  constructor({
    addresses,
    parameters = {},
    profiles = {},
    capabilities = {},
    screens,
    verifyEndpoints = { camera: 'camera', touch: 'touch' },
    priorDeliveries = [],
    heartbeat = 60,
    replyTimeout = 800,
  }) {
    this.addresses = addresses;
    this.parameters = parameters;
    this.profiles = profiles;
    this.capabilities = { ...defaultCapabilities, ...capabilities };
    this.screens = screens ?? Object.keys(addresses.devices);
    this.verifyEndpoints = verifyEndpoints;
    this.requirements = parameters.pageRequirements ?? {};
    this.bare = parameters.bare ?? { minPx: 16, hitMinFraction: 0.9 };
    this.heartbeat = heartbeat;
    this.replyTimeout = replyTimeout;
    this.now = 0;
    this.closing = false;
    this.counter = 0;

    this.draws = new Map();       // panel → Map(sheet → 观测)
    this.boxes = new Map();       // sheet → 相机最近一次观测
    this.taps = new Map();        // panel → [触点来件]
    this.claims = [];             // 指导员端回报
    this.atlases = new Map();     // id → { atlas, version }
    this.deliveries = new Map();  // post → [交付记录]，只追加不覆盖
    this.sent = [];               // 本服务发出的请求（供接回核对）
    this.switches = new Map();    // device → { sheet, at, capability }
    this.gaps = [];               // 代次变化与历史缺口
    this.devices = new Map();
    for (const record of priorDeliveries) {
      const list = this.deliveries.get(record.post) ?? [];
      list.push({ ...record, historical: true });
      this.deliveries.set(record.post, list);
    }
  }

  async start() {
    const socket = createConnection({ port: this.addresses.controller, host });
    socket.on('error', () => {});
    await once(socket, 'connect');
    this.controller = { socket, pending: null };
    this.controllerQueue = Promise.resolve();
    socket.on('data', unpack('line', (msg) => {
      const pending = this.controller.pending;
      this.controller.pending = null;
      pending?.resolve(msg);
    }));
    socket.on('close', () => {
      const pending = this.controller.pending;
      this.controller.pending = null;
      pending?.reject(new Error('控制端断开'));
    });
    const ready = [];
    for (const [id, info] of Object.entries(this.addresses.devices)) {
      const dev = {
        id, mode: info.mode, port: info.port, online: false,
        boot: null, lastIndex: 0, pending: new Map(), socket: null, udp: null,
        ready: null, readyTimer: null,
      };
      this.devices.set(id, dev);
      ready.push(new Promise((resolve, reject) => {
        dev.ready = resolve;
        dev.readyTimer = setTimeout(() => reject(new Error(`设备未就绪: ${id}`)), 3000);
      }));
      this.#linkLoop(dev);
    }
    await Promise.all(ready);
  }

  async close() {
    this.closing = true;
    for (const dev of this.devices.values()) {
      if (dev.readyTimer) clearTimeout(dev.readyTimer);
      this.#rejectPending(dev, new Error('服务关闭'));
      dev.socket?.destroy();
      dev.udp?.close();
    }
    this.controller?.socket.destroy();
    await sleep(1);
  }

  // ---- 链路维护 -------------------------------------------------------

  #nextId(prefix) {
    return `${prefix}#${++this.counter}`;
  }

  #notifyReady(dev) {
    if (!dev.ready) return;
    clearTimeout(dev.readyTimer);
    dev.ready();
    dev.ready = null;
  }

  #rejectPending(dev, error) {
    for (const pending of dev.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    dev.pending.clear();
  }

  #linkLoop(dev) {
    (async () => {
      while (!this.closing) {
        try {
          if (dev.mode === 'udp') await this.#udpLink(dev);
          else await this.#tcpLink(dev);
        } catch {
          // 断线稍后重试。
        }
        dev.online = false;
        if (!this.closing) await sleep(this.heartbeat);
      }
    })();
  }

  async #tcpLink(dev) {
    const socket = createConnection({ port: dev.port, host });
    socket.on('error', () => {});
    dev.socket = socket;
    try {
      await once(socket, 'connect');
      const closed = once(socket, 'close');
      const input = unpack(dev.mode, (msg) => this.#onMessage(dev, msg));
      socket.on('data', (chunk) => {
        try { input(chunk); } catch { socket.destroy(); }
      });
      await this.#request(dev, { op: 'hello', id: this.#nextId('hello') });
      await this.#catchUp(dev);
      dev.online = true;
      this.#notifyReady(dev);
      await closed;
    } finally {
      dev.socket = null;
      this.#rejectPending(dev, new Error('连接断开'));
      socket.destroy();
    }
  }

  async #udpLink(dev) {
    if (!dev.udp) {
      dev.udp = createSocket('udp4');
      dev.udp.on('error', () => {});
      dev.udp.on('message', (data) => {
        try { this.#onMessage(dev, JSON.parse(data.toString('utf8'))); } catch { /* 忽略坏报文 */ }
      });
    }
    for (;;) {
      // listen 兼作心跳：核验端被隔离后注册会被丢弃，超时即判离线。
      await this.#request(dev, { op: 'listen', id: this.#nextId('listen') }, this.heartbeat * 3);
      if (!dev.online) {
        await this.#catchUp(dev);
        dev.online = true;
        this.#notifyReady(dev);
      }
      await sleep(this.heartbeat);
    }
  }

  #send(dev, object) {
    const buffer = pack(dev.mode, object);
    if (dev.mode === 'udp') dev.udp.send(buffer, dev.port, host);
    else if (dev.socket) dev.socket.write(buffer);
    else throw new Error(`设备未连接: ${dev.id}`);
  }

  #request(dev, object, timeout = this.replyTimeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        dev.pending.delete(object.id);
        reject(new Error(`等待设备回应超时: ${object.id}`));
      }, timeout);
      dev.pending.set(object.id, { resolve, reject, timer });
      try { this.#send(dev, object); } catch (error) {
        clearTimeout(timer);
        dev.pending.delete(object.id);
        reject(error);
      }
    });
  }

  #onMessage(dev, msg) {
    if (msg.kind) {
      this.#onEvent(dev, msg);
      return;
    }
    const pending = dev.pending.get(msg.id);
    if (pending) {
      dev.pending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(msg);
    }
  }

  async #catchUp(dev) {
    const reply = await this.#request(dev, {
      op: 'read', id: this.#nextId('read'),
      boot: dev.boot ?? undefined, after: dev.lastIndex,
    });
    if (dev.boot !== null && reply.boot !== dev.boot) this.#onGeneration(dev, reply.boot);
    else if (reply.gap && dev.boot !== null) {
      this.gaps.push({ device: dev.id, boot: reply.boot, at: this.now, kind: 'history-gap' });
    }
    dev.boot = reply.boot;
    for (const event of reply.events ?? []) this.#onEvent(dev, event);
  }

  // 重启后的同一页号仍需实际核验：丢弃该设备来源的旧代次证据。
  #onGeneration(dev, boot) {
    this.gaps.push({ device: dev.id, from: dev.boot, to: boot, at: this.now, kind: 'generation' });
    dev.lastIndex = 0;
    for (const sheets of this.draws.values()) {
      for (const [sheet, draw] of sheets) if (draw.device === dev.id) sheets.delete(sheet);
    }
    for (const [panel, taps] of this.taps) {
      this.taps.set(panel, taps.filter((tap) => tap.device !== dev.id));
    }
    for (const [sheet, boxes] of this.boxes) {
      if (boxes.device === dev.id) this.boxes.delete(sheet);
    }
    this.claims = this.claims.filter((claim) => claim.device !== dev.id);
  }

  #onEvent(dev, msg) {
    if (dev.boot !== null && msg.boot !== dev.boot) this.#onGeneration(dev, msg.boot);
    if (msg.index <= dev.lastIndex) return;
    dev.lastIndex = msg.index;
    dev.boot = msg.boot;
    this.now = Math.max(this.now, msg.at);
    const body = { ...msg.body };
    if (msg.kind === 'draw') {
      if (!this.draws.has(body.panel)) this.draws.set(body.panel, new Map());
      this.draws.get(body.panel).set(body.sheet, { ...body, device: dev.id, deviceBoot: msg.boot, at: msg.at });
    } else if (msg.kind === 'boxes') {
      const prev = this.boxes.get(body.sheet);
      if (!prev || prev.at <= msg.at) this.boxes.set(body.sheet, { ...body, device: dev.id, at: msg.at });
    } else if (msg.kind === 'tap') {
      const list = this.taps.get(body.panel) ?? [];
      list.push({ ...body, device: dev.id, at: msg.at });
      if (list.length > 500) list.shift();
      this.taps.set(body.panel, list);
    } else if (msg.kind === 'coach') {
      this.claims.push({ ...body, device: dev.id, at: msg.at });
    }
  }

  // ---- 现场控制端 -----------------------------------------------------

  control(operation) {
    const run = this.controllerQueue.then(() => this.#controlOnce(operation));
    this.controllerQueue = run.catch(() => {});
    return run;
  }

  #controlOnce(operation) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.controller.pending = null;
        reject(new Error('控制端回应超时'));
      }, this.replyTimeout);
      this.controller.pending = {
        resolve: (msg) => {
          clearTimeout(timer);
          if (msg.type === 'advance') this.now = Math.max(this.now, msg.at);
          resolve(msg);
        },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      this.controller.socket.write(pack('line', operation));
    });
  }

  // ---- 操作端 ---------------------------------------------------------

  // 提交新的合成图册：此前没有出现的图册标题与按钮坐标也可发给现场。
  // 按每台设备的分辨率做坐标变换后下发；received 只证明接到请求。
  async submitAtlas(atlas, { devices } = {}) {
    if (!atlas || typeof atlas.id !== 'string' || !atlas.id) throw new Error('图册缺少 id');
    if (!atlas.pages || typeof atlas.pages !== 'object') throw new Error('图册缺少 pages');
    const version = (this.atlases.get(atlas.id)?.version ?? 0) + 1;
    this.atlases.set(atlas.id, { atlas, version });
    const receipts = {};
    for (const deviceId of devices ?? this.screens) {
      const dev = this.devices.get(deviceId);
      if (!dev || !dev.online) {
        receipts[deviceId] = 'offline';
        continue;
      }
      const profile = this.profiles[deviceId];
      const pages = {};
      for (const [sheet, page] of Object.entries(atlas.pages)) {
        pages[sheet] = {
          labels: page.labels,
          zones: (page.zones ?? []).map((zone) => ({
            ...zone,
            frameRect: profile && zone.rect ? toFrameRect(profile, zone.rect) : zone.rect ?? null,
          })),
        };
      }
      const id = `${atlas.id}#v${version}`;
      try {
        const receipt = await this.#request(dev, {
          op: 'configure', id, title: atlas.title ?? null,
          font: atlas.font ?? null, version, pages,
        });
        this.sent.push({ device: deviceId, id, op: 'configure', at: this.now, boot: receipt.boot });
        receipts[deviceId] = receipt.type;
      } catch {
        receipts[deviceId] = 'timeout';
      }
    }
    return { version, receipts };
  }

  // 切换设备图页。保留旧触点的面板，切换后只采纳切换后的证据；
  // 写入需下次刷新的面板，由上屏证明（相机+触点）决定是否可核验。
  async switchPage(deviceId, sheet) {
    const dev = this.devices.get(deviceId);
    if (!dev) throw new Error(`未知设备: ${deviceId}`);
    if (!dev.online) throw new Error(`设备不在线: ${deviceId}`);
    const capability = this.capabilities[deviceId] ?? {};
    const id = this.#nextId(`switch:${sheet}`);
    const receipt = await this.#request(dev, { op: 'switch', id, sheet });
    this.sent.push({ device: deviceId, id, op: 'switch', sheet, at: this.now, boot: receipt.boot });
    this.switches.set(deviceId, { sheet, at: this.now, capability });
    return { receipt: receipt.type, capability };
  }

  #deviceForPanel(panel) {
    const sheets = this.draws.get(panel);
    if (!sheets) return null;
    for (const record of sheets.values()) return record.device;
    return null;
  }

  #requirementsFor(sheet) {
    let found = null;
    for (const { atlas, version } of this.atlases.values()) {
      const page = atlas.pages?.[sheet];
      if (page && (!found || version > found.version)) found = { page, version };
    }
    if (found) {
      const zones = (found.page.zones ?? found.page.touch ?? []).map((z) => (typeof z === 'string' ? z : z.zone));
      const labels = zones.map((zone, i) => {
        const entry = (found.page.zones ?? [])[i];
        if (entry && typeof entry === 'object' && entry.label) return entry.label;
        const label = found.page.labels?.[i];
        return typeof label === 'string' ? label : label?.text ?? null;
      });
      return { labels, touch: zones };
    }
    const req = this.requirements[sheet];
    return req ? { labels: req.labels, touch: req.touch } : null;
  }

  #intendedFor(deviceId, sheet) {
    const profile = this.profiles[deviceId];
    if (!profile) return {};
    let found = null;
    for (const { atlas, version } of this.atlases.values()) {
      const page = atlas.pages?.[sheet];
      if (page && (!found || version > found.version)) found = { page, version };
    }
    const intended = {};
    for (const zone of found?.page.zones ?? []) {
      if (zone && typeof zone === 'object' && zone.rect) intended[zone.zone] = toFrameRect(profile, zone.rect);
    }
    return intended;
  }

  // 用回采相机和独立触点核验一张图页。
  verify(panel, sheet) {
    const deviceId = this.#deviceForPanel(panel);
    const switchInfo = deviceId ? this.switches.get(deviceId) : null;
    const since = switchInfo?.sheet === sheet ? switchInfo.at : 0;
    const draw = this.draws.get(panel)?.get(sheet);
    const storedBoxes = this.boxes.get(sheet);
    const boxes = storedBoxes && storedBoxes.at >= since ? storedBoxes : undefined;
    const result = verifySheet({
      sheet, draw, boxes,
      taps: this.taps.get(panel) ?? [],
      requirements: this.#requirementsFor(sheet),
      bare: this.bare,
      intended: this.#intendedFor(deviceId, sheet),
      since,
    });
    result.panel = panel;
    result.device = deviceId;
    const degraded = [];
    if (!this.devices.get(this.verifyEndpoints.camera)?.online) degraded.push('camera');
    if (!this.devices.get(this.verifyEndpoints.touch)?.online) degraded.push('touch');
    if (degraded.length) result.degraded = degraded;
    if (switchInfo?.sheet === sheet && switchInfo.capability.touch === 'kept') result.touchKept = true;
    return result;
  }

  // 两个同名按钮只有在现场可读且实际来件归到所展示用途时才可发放。
  issueable(panel, sheet, zone) {
    const result = this.verify(panel, sheet);
    return result.fragments.find((f) => f.zone === zone)?.status === 'verified';
  }

  // 把合格的那一部分实际交给对应岗位。交付记录只追加不覆盖，
  // 旧岗位原来已有的图册与当时观察结果保留。
  deliver(post, panel, sheet) {
    const result = this.verify(panel, sheet);
    const delivered = result.fragments.filter((f) => f.status === 'verified').map((f) => f.zone);
    const withheld = result.fragments.filter((f) => f.status !== 'verified')
      .map((f) => ({ zone: f.zone, status: f.status }));
    let record = null;
    if (delivered.length) {
      const current = [...this.atlases.entries()].at(-1);
      record = {
        post, panel, sheet, zones: delivered,
        atlas: current?.[0] ?? null,
        version: current?.[1].version ?? null,
        font: this.profiles[result.device]?.font ?? current?.[1].atlas.font ?? null,
        at: this.now,
        evidence: result.evidence,
        historical: false,
      };
      const list = this.deliveries.get(post) ?? [];
      list.push(record);
      this.deliveries.set(post, list);
    }
    return { post, panel, sheet, status: result.status, delivered, withheld, record };
  }

  // 接回核验端后，核实另一名指导员真正领过何种图册和条件：
  // 对照设备实际收到的请求、指导员端回报与本服务的交付记录。
  async reconcile() {
    const reply = await this.control({ op: 'commands' });
    const commands = reply.commands ?? [];
    const ownIds = new Set(this.sent.map((s) => s.id));
    const unexpectedCommands = commands.filter((c) => !ownIds.has(c.request?.id));
    const missingCommands = this.sent.filter((s) => !commands.some((c) => c.request?.id === s.id));
    const records = [...this.deliveries.values()].flat();
    const claimsMatched = [];
    const unexpectedClaims = [];
    for (const claim of this.claims) {
      const hit = records.find((r) => r.sheet === claim.sheet);
      (hit ? claimsMatched : unexpectedClaims).push({ claim, record: hit ?? null });
    }
    const claimedSheets = new Set(this.claims.map((c) => c.sheet));
    const unclaimed = records.filter((r) => !r.historical && !claimedSheets.has(r.sheet));
    return { commands, unexpectedCommands, missingCommands, claimsMatched, unexpectedClaims, unclaimed, gaps: this.gaps };
  }

  // ---- 换班与联合领取 -------------------------------------------------

  #keepRunning() {
    const out = [];
    for (const [post, records] of this.deliveries) {
      for (const record of records) if (record.historical) out.push({ post, sheet: record.sheet });
    }
    return out;
  }

  planShiftChange(input = {}) {
    return planShiftChange({ frame: this.parameters.frame, keepRunning: this.#keepRunning(), ...input });
  }

  planJointCheckout(input = {}) {
    return planJointCheckout({ pickup: this.parameters.pickup, keepRunning: this.#keepRunning(), ...input });
  }

  endpoints() {
    return Object.fromEntries([...this.devices].map(([id, dev]) => [id, dev.online]));
  }
}

export async function createAtlasService(options) {
  const service = new AtlasService(options);
  await service.start();
  return service;
}
