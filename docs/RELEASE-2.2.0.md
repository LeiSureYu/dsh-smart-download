# v2.2.0 — DSH 0.4.0 适配：desktopFiles reveal 与服务键迁移

这一版的主线是 **DSH 0.4.0（0.4.0-alpha.1）适配**。0.4.0 移除了
`remote.session.openWorkspacePath`，把「在文件夹中显示」的原生能力挪到了
`remote:desktopFiles` 命名空间的 `open({ path, action: 'reveal' })`；Cordis 的关联
服务键名分隔符也从 `.` 改成了 `:`。2.2.0 把这条链接上，同时保留 0.2 / 0.3 的
完整回退链。

## 修复

- **0.4.0 的原生 reveal 改走 `remote:desktopFiles.open`**：客户端新增
  `optionalRemote`，优先经 `ctx.get('remote:desktopFiles')` 取可选命名空间
  （不放进必需的 `inject` 数组，老宿主不会因此挂起插件），调用
  `open({ path, action: 'reveal' })`；失败或不可用时回落到 0.3 的
  `remote.session.openWorkspacePath`，仍不可用则继续走服务端 `op:'reveal'`。
- **manifest 补齐 desktopFiles 命名空间所在的包**：`dsh.client.inject` 新增
  `@deepseek-ai/dsh-api-workspace-files`（`remote:desktopFiles` 由它的客户端模块
  挂载，漏声明时命名空间拿不到）。
- **兼容声明扩到 0.4 分支**：`engines.dsh` 与 5 个 `@deepseek-ai/dsh*` peer 追加
  `>=0.4.0-alpha.1 <0.5.0-0`，保留 0.1.7 / 0.1.8 / 0.2.x / 0.3.x 各段；0.4 桌面版
  不再因 `engines.dsh` 被拒绝启动。
- **开发依赖对齐 0.4.0**：`@deepseek-ai/dsh-tools` → `0.4.0-alpha.1`，
  `@deepseek-ai/cordis` → `~4.2.2-alpha.3`，在 0.4.0 类型定义下重新构建 `dist/`。

## 不适用项

0.4.0 的其余破坏性变更不影响本插件：

- `ctx.on/once` 只接受 `EventOptions` 对象 —— 插件未使用 `ctx.on/once`。
- 工具执行器改为 Native/PTC 注册表、移除 `@deepseek-ai/dsh-agent-tool-presentation`
  —— 插件仍使用 `ctx.tools.register(defineTool(...))`，0.4.0 中该接口保持不变。
- 移除 `workflow` / `Ralph` 工具、`AgentFactory.start` 与 `agentCarrier` —— 插件未触及。

## 测试

- `test/compat-manifest.test.ts`：运行时覆盖加入 `0.4.0-alpha.1`；peer 范围用例
  覆盖 `0.4.0-alpha.1` / `0.4.0` / `0.4.5` 并断言拒绝 `0.5.0-0`；manifest 注入
  断言加入 `@deepseek-ai/dsh-api-workspace-files`。
- `test/client.test.ts`：新增两条 0.4.0 reveal 用例 ——
  `ctx.get('remote:desktopFiles').open` 优先于 legacy `remote.session`；以及
  desktopFiles 缺失 → legacy openWorkspacePath → `{ ok:false }` 的回退顺序。
- 全量套件（Node 24.22.3）：736 项，733 通过，3 项按条件跳过，0 失败。

## 升级

- 已装 2.1.0 或更早：在 DSH 的**插件 → 添加插件**里粘贴
  `@leisureyu/dsh-smart-dl@2.2.0`，或执行
  `dsh plugin --profile <profile> add @leisureyu/dsh-smart-dl@2.2.0`，装完重启 DSH。
- 0.4.0 用户：升级后插件不再被 `engines.dsh` 判为不兼容，浮层 / 管理器 / 官方工具卡
  与 0.3 一致；「在文件夹中显示」走 `desktopFiles.open`，命名空间不可用时自动降级。
- 0.2.x / 0.3.x 用户：升级后行为不变，仍走原有 `remote.session` / 服务端回退链。

完整变更见 [CHANGELOG.md](../CHANGELOG.md) 的 `[2.2.0]` 小节。