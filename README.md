# 演练告警面板的字体错位复测与值班图册更新

供面板多分辨率读回使用的本机合成台架与图册交付服务。从 [终端通讯](docs/terminals.md) 可以查来件格式、操作端，以及现有材料各自的作用；核验口径与交付语义见 [图册交付服务](docs/service.md)。

使用 Node.js 22.14.0，无第三方依赖。

- `npm test` 检查本机端口、设备通信、核验与交付逻辑。
- `npm run fixture` 只启动合成台架，并在首行公布各端口。
- `npm run session` 启动台架加交付服务的本地联调：提交图册、切换图页、回采相机与独立触点核验、合格片段交付、换班计划、联合领取、核验端断接与接回核对、重启后重新核验。

用 Ctrl+C 停止。`fixtures/session.json` 描述现场配置和原始来件。

## 布局

- `tools/fixture.mjs` 合成台架（设备协议见 docs/terminals.md）
- `src/transform.mjs` 各分辨率的坐标变换、旋转与校正
- `src/verify.mjs` 可读文字矩形与真实触点区域的绑定核验
- `src/planner.mjs` 换班计划与联合领取决策
- `src/service.mjs` 图册交付服务（操作端）
- `tools/session.mjs` 本地联调演示
