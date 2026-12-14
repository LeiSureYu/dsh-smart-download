# v2.1.0 — DSH 0.3.0 适配：官方工具卡、结构化卡片数据与面板视觉对齐

这一版的主线是 **DSH 0.3.0（0.3.0-rc.1）适配**。0.3 的 Web 端不再拿
`output.render` 的文本当工具卡正文，而是按 `tool.call.toolview` 这个 keyed slot
选择渲染器，卡片数据只认「原始参数 + 结果 content + `presentationMeta`」。
2.1.0 把这条链补齐，同时保留 0.2.x 的完整回退路径。

## 新增

- **兼容范围扩到 0.3 分支**：5 个 `@deepseek-ai/dsh*` peer 与 `engines.dsh` 均追加
  `>=0.3.0-rc.1 <0.4.0-0`，同时保留 0.1.7 / 0.1.8 / 0.2.x 三段。0.2 与 0.3
  双分支并行，没有收窄既有用户群。
- **`output.presentationMeta`（服务端结构化投影）**：`smart_download` 覆盖
  成功 / 失败 / 跳过 / 后台单条 / 后台批量 / 前台批量六种形态，`download_status`
  给出 `total` / `ok` / 前 5 条任务（id、name、pct、status、spd、size）。字段去空，
  投影只读已校验结果，不新增探测或磁盘 I/O。`render` 保留，0.2 与 CLI 继续可用。
- **官方工具卡（`tool.call.toolview`）**：客户端为 `smart_download` 与
  `download_status` 注册 keyed 渲染器。会话内按官方折叠行展示状态点、标题、
  摘要、展开明细（路径 + 打开、大小、方式、sha256、taskId / batchId、任务迷你
  进度条）与原始文本兜底；`useDisclosure` 缺失时退化为本地展开状态。
- **面板视觉对齐 0.3 设计 token**：浮层改用 `--dsw-radius-lg` + `--dsw-shadow-lv2`
  + `--dsw-alias-bg-layer-2`；管理器行 `--dsw-radius-md` + 官方 hover 填充；
  确认框 `--dsw-radius-panel` + `--dsw-shadow-lv3` + 官方遮罩；按钮统一
  `--dsw-radius-sm` / 28px 小按钮几何；状态色改读
  `state-success / state-warn / state-error / state-business-primary`。所有 token
  都带 0.2 兜底值，老宿主不会因缺变量变成空样式。
- **暂停态在浮层里有一档独立颜色**：不再和「进行中」共用蓝色，避免把暂停误读成
  还在跑。

## 修复

- **0.3 的 `dsh-tools` 不再有 `lib/types/json-schema.js` 运行时文件**：测试改为从
  `@deepseek-ai/dsh-tools` 公共入口导入 `validateJsonSchemaValue`，不再按文件路径
  解析。此前这会让 66 项下载执行用例在 0.3 依赖下集体假红。
- **两处 `cancelledByParent` 测试假红**：`awaitFlush` 超时路径与「自动续传仍失败」
  用例在等待期间挂 ref 心跳，避免 Node 因事件循环短暂为空提前结束用例；生产行为
  不变。
- **toolview 的 block 读取全部做可选链与类型兜底**：0.2 宿主没有 `meta`、
  `presentationMeta` 被忽略时，工具卡退化为参数 / 结果文本，不会报错或空白。

## 测试

- `test/compat-manifest.test.ts`：0.3.0-rc.1 / 0.3.0 / 0.3.5 通过、0.4.0-0 拒绝；
  `engines.dsh` 的运行时覆盖同步扩到 0.3。
- `test/presentation-meta.test.ts`（新增）：逐形态锁住 `presentationMeta` 的键契约，
  防止键名漂移后卡片静默变空。
- `test/client.test.ts`：注册断言扩到 5 个 slot（含两个 toolview），完成态颜色
  断言接受 `state-success-primary` 与 0.2 的固定绿回退。
- 全量套件：734 项，731 通过，3 项按条件跳过，0 失败（Node 24 / pnpm 11.22）。

## 升级

- 已装 2.0.0 或更早：在 DSH 的**插件 → 添加插件**里粘贴
  `@leisureyu/dsh-smart-dl@2.1.0`，或执行
  `dsh plugin --profile <profile> add @leisureyu/dsh-smart-dl@2.1.0`，装完重启 DSH。
- 0.2.x 用户升级后行为不变：0.2 不消费 `presentationMeta` 与 `tool.call.toolview`，
  继续走浮层 + 侧边栏管理器。
- 0.3.0 用户首次在会话里看到的是官方折叠工具行；点开行内「打开」可直接定位文件，
  进度仍由右下角浮层轮询，两者数据同源。

完整变更见 [CHANGELOG.md](../CHANGELOG.md) 的 `[2.1.0]` 小节。
