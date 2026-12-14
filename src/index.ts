/**
 * dsh-smart-dl 插件入口：
 * 注册两个工具：
 * - smart_download：先探测，再按文件大小与 aria2 可用性决定 aria2（4/8 连接）或 curl
 *   回退；支持镜像加速与断点续传，并通过 ProgressReporter 双轨上报进度；
 * - download_status：只读地查询这些下载任务的进度快照。
 *
 * 另外注册浏览器端进度面板所需的 Host RPC 端点（带 Web 界面的 profile 才生效：web / desktop）。
 *
 * 假设：基于 DSH 0.1.7-rc.1 起的 defineTool / ctx.tools.register API，
 * 已在 0.2.0-rc.2（含桌面版）上验证兼容。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as path from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { probeUrl } from './probe.js'
import {
  downloadWithAria2,
  downloadWithCurl,
  getAria2Path,
  isTransientDownloadError,
} from './downloader.js'
import type { Aria2Observation } from './downloader.js'
import { downloadWithAria2Rpc } from './download-rpc.js'
import { aria2RpcMode, DaemonUnavailableError } from './rpc-daemon.js'
import { decide } from './decision.js'
import {
  isSafeTaskId,
  ProgressReporter,
  readTaskRecord,
  STALE_RUNNING_RECORD_MS,
  sweepStaleRunningRecords,
} from './progress.js'
import type { ProgressSession } from './progress.js'
import { applyMirror, isAutoMirror } from './mirror.js'
import { resolveAutoMirror } from './auto-mirror.js'
import type { MirrorProbeOutcome } from './auto-mirror.js'
import { buildRequestHeaders } from './headers.js'
import {
  CHECKSUM_LABELS,
  HASH_VERIFIED_MESSAGE,
  checksumVerifiedMessage,
  describeHashFailure,
  hashFile,
  normalizeChecksum,
  normalizeSha256,
  sha256File,
  verifyChecksum,
  verifySha256,
} from './hash.js'
import type { ChecksumSpec } from './hash.js'
import {
  checkDownloadUrl,
  deriveFilenameFromUrl,
  FALLBACK_FILENAME,
  filenameFromContentDisposition,
  sanitizeFilename,
  withConflictSuffix,
} from './url.js'
import { checkDiskSpace, describeInsufficientSpace } from './disk.js'
import { registerStatusRpc } from './rpc.js'
import { DEFAULT_STATUS_LIMIT, MAX_STATUS_LIMIT, readDownloadStatus } from './status.js'
import {
  clearMarker,
  discardAria2Partial,
  hasAria2ControlFile,
  localFileSize,
  planResume,
  writeMarker,
} from './resume.js'
import { recordThroughput } from './throughput-cache.js'
import { downloadGate, GATE_CAPACITY } from './gate.js'
import { checkProxyParam, redactProxySecret, resolveProxy } from './proxy.js'
import {
  describeMismatch,
  describeSkip,
  normalizeContentEncoding,
  verifySize,
} from './verify.js'
import type { DownloadStatusSnapshot } from './status.js'
import {
  DownloadCancelledError,
  DownloadPausedError,
  isRunning,
  PAUSE_ABORT_REASON,
  parseRetryRequest,
  registerRunningTask,
  setRetryHandler,
  unregisterRunningTask,
} from './tasks.js'
export { DownloadCancelledError, DownloadPausedError } from './tasks.js'
import type { RetryRequest, RetryStartResult } from './tasks.js'
import type {
  BackgroundBatchResult,
  BackgroundSingleResult,
  BatchDownloadResult,
  BatchItemResult,
  DownloadMethod,
  DownloadStatusArgs,
  DownloadTarget,
  IfExistsPolicy,
  RequestHeaders,
  SmartDownloadArgs,
  SmartDownloadOutcome,
  SmartDownloadResult,
  ToolExecutionContext,
} from './types.js'

export const name = 'dsh-smart-dl'
export const inject = ['tools']

/**
 * 完整性校验失败。
 *
 * 单独一个类型，是为了让 aria2 分支的 `catch` 能把它与「传输失败」分开：
 * 产物已经落盘且内容不对时，换 curl 重下同一个地址不会改变结果，只会让
 * 调用方白等一遍（传了 `sha256` 时尤其明显 —— 摘要不符是内容问题，不是
 * 传输问题）。普通 Error 仍然走「aria2 失败 → 回退 curl」那条既有路径。
 */
class IntegrityError extends Error {}

/**
 * 「连接中断但字节已完整」转成功时的完成文案（1.9.3，Issue #21）。
 *
 * 为什么必须自成一案：下载工具的退出码非零历史上**必然**记失败，而 Issue #21
 * 实测出反例 —— 传输尾部断开（curl 56 / 18）时字节可能已经全部落盘（用户的
 * 239 MB 文件 SHA-256 与上游 LFS oid 完全一致，却被记成「100% 失败」）。这条
 * 文案就是让面板与模型能区分「真的失败」与「连接断了、但东西是全的」。
 */
const DISK_COMPLETE_DONE_MSG = '下载完成（连接中断，但落盘字节已完整）'

/**
 * 自动续传重试成功时的完成文案（1.9.3，Issue #21）。
 *
 * 与 curl 回退的「下载完成（curl 回退）」同一风格：完成文案必须说明这次下载
 * 与普通完成有什么不同 —— 这次是失败之后**自动**从断点续传完成的，用户在
 * 面板上看到时不会奇怪「为什么多等了几秒」。
 */
const AUTO_RESUME_DONE_MSG = '下载完成（自动续传）'

/**
 * 自动续传重试前的等待时长（毫秒）。
 *
 * 为什么是 3 秒：进入这条路径前 curl 自己已经用 `--retry 3 --retry-delay 2`
 * 重试过三轮（约 6 秒）都失败了，说明故障不是亚秒级抖动；但 Issue #21 的
 * 场景（代理中继重连）通常在数秒内自愈。3 秒让「探测 → 失败 → 重试」的整条
 * 链路有约 10 秒的自愈窗口，又不至于把一次注定失败的下载拖到不可接受。
 */
const TRANSIENT_RETRY_BACKOFF_MS = 3000

/** 自动续传重试前的运行中说明（写进进度轨道，用户知道在等什么） */
const TRANSIENT_RETRY_NOTE = `连接中断，${Math.round(TRANSIENT_RETRY_BACKOFF_MS / 1000)} 秒后自动续传…`

/**
 * `download_status` 在没有任何任务时的固定文案。
 *
 * 定成常量而不是就地拼串，理由与 `verify.ts` 的跳过文案相同：它现在会被
 * 「读不到目录」的诊断信息**追加**在后面，两段文案必须各自可断言，
 * 不能靠一个模板字符串把两件事混成一件。
 */
export const NO_TASKS_TEXT = 'No download tasks found.'

/**
 * 目录扫描失败时的诊断后缀（没有失败时返回空串）。
 *
 * 为什么必须有：`tasks: []` 本身无法区分「目录读不到」与「确实没有任务」，
 * 而两者的下一步完全相反 —— 前者要去查权限/路径，后者什么都不用做。
 * 这条文案是 `scanFailedDirs` 字段在**模型可见回执**上的落点：只加字段不加
 * 文案的话，模型仍然只会看到那句「No download tasks found.」。
 */
function scanDiagnostic(value: DownloadStatusSnapshot): string {
  const failed = value.scanFailedDirs
  if (!failed || failed.length === 0) return ''
  const lines = failed
    .slice()
    .sort()
    .map((dir) => `- ${dir}`)
    .join('\n')
  // 两个目录都读不到时才说「本次没有扫到任何任务」：只有一个失败时，另一个
  // 目录的扫描结果是可信的，那句结论会与上面列出的任务自相矛盾。
  // 措辞必须说「上面的空列表」—— 这段文案是追加在列表**之后**的。
  const lead = value.ok
    ? '部分进度目录读取失败（下列目录未被扫描）：'
    : '进度目录全部读取失败，本次没有扫到任何任务（上面的空列表不代表真的没有任务）：'
  return `\n${lead}\n${lines}\n下一步：确认这些目录是否存在、是否有读取权限；DSH_HOME 与 DSH_DOWNLOAD_PROGRESS_DIR 会决定它们的落点`
}

/**
 * 生成任务 ID：`dl-<base36 时间>-<4 位随机>`。
 *
 * 批量调用会给每条目各生成一个（P0-5 要求「每条目一个 taskId」），因此抽成
 * 函数而不是留在 execute 里就地拼串。
 */
function makeTaskId(): string {
  return `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 生成批次 ID：`b-<base36 时间>-<4 位随机>`。
 *
 * 单条目调用也生成一个（P0-5 要求「单条目的批次 id 也必须存在且唯一」），
 * 只是**不**出现在单条目返回值里 —— 那条路径的返回结构必须与 1.2.0 逐字段
 * 相同，它是给两条进度轨道做分组标签用的。
 *
 * 前缀特意与任务 ID 不同：两者会在同一批进度记录里并排出现，前缀不同才能一眼
 * 看出哪个是任务、哪个是批次。
 */
function makeBatchId(): string {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 批量结果里每一行的状态标签。
 *
 * 定成常量而不是就地拼串：这三行是模型判断「该不该重试某几条」的唯一依据，
 * 措辞被某处顺手改掉就会与调用方的判断脱节（`failed` 与 `cancelled` 混为一谈
 * 正是 1.0.0 修过的坑，批量不能把它带回来）。
 */
const BATCH_LABEL_OK = '[ok]'
const BATCH_LABEL_SKIPPED = '[skipped]'
const BATCH_LABEL_FAILED = '[failed]'
const BATCH_LABEL_CANCELLED = '[cancelled]'
const BATCH_LABEL_PAUSED = '[paused]'

/**
 * 摘要校验通过时的模型可见标记。
 *
 * `sha256` 是 1.2.0 的旧字段，保持原来的 `(SHA-256 verified)` 逐字不变；
 * 通用 `checksum` 则按实际算法输出，避免把 MD5 说成 SHA-256。
 */
function verifiedNote(item: {
  sha256?: string
  checksum?: string
  checksumAlgorithm?: string
}): string {
  if (item.sha256) return ' (SHA-256 verified)'
  if (!item.checksum) return ''
  const algorithm = item.checksumAlgorithm as keyof typeof CHECKSUM_LABELS | undefined
  const label = algorithm ? CHECKSUM_LABELS[algorithm] : 'checksum'
  return ` (${label} verified)`
}

/**
 * 批量结果的模型可见文案：先给一行汇总，再逐条列出。
 *
 * 为什么必须逐条列出而不是只报「N 条成功 M 条失败」：D4=② 的落点就是「哪条成功、
 * 哪条失败、失败原因」，只给计数的话调用方仍然不知道要不要重试、重试哪一条。
 */
function renderBatch(value: BatchDownloadResult): string {
  const head = `Batch ${value.batch}: ${value.succeeded} succeeded, ${value.failed} failed, ${value.cancelled} cancelled`
  const lines = value.results.map((item) => {
    if (item.success) {
      const via = item.method ? ` via ${item.method}` : ''
      const path = item.path ? ` -> ${item.path}` : ''
      const label = item.skipped === true ? BATCH_LABEL_SKIPPED : BATCH_LABEL_OK
      return `${label} ${item.url}${via}${path}${verifiedNote(item)}`
    }
    // paused 必须先于 cancelled 判定：1.0.0 修过「取消与失败混为一谈」，1.8.0
    // 引入的第三个终态不能在文案上退化回 [failed]（那会诱使调用方把它当错误重试）。
    const label =
      item.paused === true
        ? BATCH_LABEL_PAUSED
        : item.cancelled === true
          ? BATCH_LABEL_CANCELLED
          : BATCH_LABEL_FAILED
    return `${label} ${item.url}${item.error ? `: ${item.error}` : ''}`
  })
  return [head, ...lines].join('\n')
}

/**
 * 判定「后台形态」（1.7.0）。
 *
 * 为什么是类型谓词而不是就地 `'background' in value`：render 的三元链需要把
 * 联合类型**双向**收窄 —— `in` 只收窄真值分支，假值分支仍混着后台两支，后面
 * 访问 `skipped` / `path` 全部报错。谓词把「后台两支」一次性从联合里摘出去，
 * 前台分支保持与 1.2.0 相同的窄化结果。
 */
function isBackgroundResult(
  value: SmartDownloadOutcome,
): value is BackgroundSingleResult | BackgroundBatchResult {
  return 'background' in value && value.background === true
}

/**
 * smart_download 返回值的模型可见文案（output.render 的主体）。
 *
 * 四支形态四条文案：后台两支给「下一步」（拿 taskId / batchId 去 download_status 查），
 * 前台单条目的文案逐字保留（1.2.0 回归项），批量走 renderBatch。
 */
function renderOutcome(value: SmartDownloadOutcome): string {
  if (isBackgroundResult(value)) {
    return 'taskId' in value
      ? `Download started in background (task ${value.taskId}): poll download_status with taskId "${value.taskId}" for progress and final state.`
      : `Batch ${value.batch} started in background (${value.count} entries): poll download_status with batchId "${value.batch}" for per-entry progress.`
  }
  if ('results' in value) return renderBatch(value)
  return value.skipped === true
    ? `Download skipped (already exists): ${value.path}${verifiedNote(value)}${
        value.mirrorSkipped ? ` (${value.mirrorSkipped})` : ''
      }`
    : `Download ${value.success ? 'succeeded' : 'failed'}${
        value.method ? ` via ${value.method}` : ''
      }${
        value.fellback && value.reason ? ` (fallback: ${value.reason})` : ''
      }${value.mirrored ? ' (via mirror)' : ''}${
        value.verifySkipped ? ` (${value.verifySkipped})` : ''
      }${verifiedNote(value)}${
        value.diskCheckSkipped ? ` (${value.diskCheckSkipped})` : ''
      }${value.mirrorSkipped ? ` (${value.mirrorSkipped})` : ''}`
}

/**
 * 结构化卡片元数据（0.3.0 `output.presentationMeta`）。
 *
 * 为什么不能只靠 `render` 的文本：0.3.0 的官方 Web 工具卡按
 * `tool.call.toolview` 选择渲染器，卡片只能从「原始参数 + 结果 content + meta」
 * 推导；中文 UI 不能去解析英文文案（文案是给模型看的，改一个字就会坏）。
 * `presentationMeta` 是官方给业务插件留的结构化投影口，专门解决这件事。
 *
 * 约束：meta 会随会话事件持久化，所以只放卡片真正要显示的短字段；任务列表
 * 截前 5 条，完整清单仍由 `download_status` 的文本/工具结果提供。
 */
type CardMetaValue = string | number | boolean | CardMetaValue[] | { [key: string]: CardMetaValue }

/** 丢掉空字段后的元数据对象；返回类型可直接赋给 `JsonValue`。 */
function cardMeta(fields: Record<string, CardMetaValue | undefined>): { [key: string]: CardMetaValue } {
  const out: { [key: string]: CardMetaValue } = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue
    out[key] = value
  }
  return out
}

/** 卡片标题用的文件名：优先落盘路径，其次 URL 末段。 */
function cardName(preferredPath: string | undefined, url: string | undefined): string {
  if (preferredPath) {
    const base = path.basename(preferredPath)
    if (base !== '') return base
  }
  if (!url) return ''
  try {
    return deriveFilenameFromUrl(url)
  } catch {
    return ''
  }
}

/** smart_download 的卡片元数据（四支形态共用 `kind: 'download'`）。 */
function downloadCardMeta(
  args: SmartDownloadArgs,
  value: SmartDownloadOutcome,
): { [key: string]: CardMetaValue } {
  if (isBackgroundResult(value)) {
    return cardMeta({
      kind: 'download',
      status: 'background',
      name: cardName(
        ('output' in value ? value.output : undefined) ?? args.output,
        ('url' in value ? value.url : undefined) ?? args.url,
      ),
      taskId: 'taskId' in value ? value.taskId : undefined,
      batch: 'batch' in value ? value.batch : undefined,
      count: 'count' in value ? value.count : undefined,
    })
  }
  if ('results' in value) {
    const first = args.targets && args.targets.length === 1 ? args.targets[0] : undefined
    return cardMeta({
      kind: 'download',
      status: 'batch',
      name: first ? cardName(first.output, first.url) : '',
      count: value.results.length,
      succeeded: value.succeeded,
      failed: value.failed,
      cancelled: value.cancelled,
    })
  }
  return cardMeta({
    kind: 'download',
    status: value.skipped === true ? 'skipped' : value.success ? 'success' : 'failed',
    name: cardName(value.path, args.url),
    path: value.path,
    size: value.size,
    method: value.method,
    sha256: value.sha256,
    verifySkipped: value.verifySkipped,
  })
}

/** download_status 的卡片元数据：只带前 5 条任务，完整清单仍在工具文本里。 */
function statusCardMeta(value: DownloadStatusSnapshot): { [key: string]: CardMetaValue } {
  return cardMeta({
    kind: 'status',
    total: value.total,
    ok: value.ok,
    tasks: value.tasks.slice(0, 5).map((task) =>
      cardMeta({
        id: task.id,
        name: task.name,
        pct: task.pct,
        status: task.status,
        spd: task.spd,
        size: task.size,
      }),
    ),
  })
}


export function apply(ctx: Context): void {
  // 启动清扫（1.9.3）：宿主崩溃 / 被杀会留下永远 running 的轨道二记录 —— 面板
  // 显示下载中、删除被 R8 拒、重试被 not-retryable 拒。上一次宿主的进程内注册
  // 表已随进程消失，超过阈值没有更新的 running 记录只可能是残迹（误伤活任务由
  // 活进程的下一条进度写盘自愈：last-write-wins）。静默执行，失败不阻断加载。
  try {
    sweepStaleRunningRecords()
  } catch {
    /* 清扫是清理性质的功能，绝不阻断启动 */
  }
  // 浏览器端进度面板的数据源；纯 CLI profile 下没有 connection 服务时静默跳过。
  registerStatusRpc(ctx)
  // manage 端点的 retry 由这里注入：rpc.ts 不 import index.ts（会成环），
  // 因此通过注册表拿实现。重复 apply 覆盖同一个 handler 是幂等的。
  setRetryHandler((taskId, session) => startRetry(taskId, session))

  ctx.tools.register(
    defineTool({
      name: 'smart_download',
      description:
        'Download a file with multi-threading when possible. It probes the server, then uses bundled aria2 with 4 or 8 connections based on file size, and automatically falls back to single-threaded curl if Range is unsupported, the file is small, or aria2 is unavailable. Resumes an interrupted download when the server supports Range. Pass the checksum printed in the project\'s official documentation as sha256 to verify the downloaded bytes against it, and pass userAgent / referer / headers when that documentation\'s download link needs them. Set mirror to a prefix such as "https://gh-proxy.com/" or to "auto" to accelerate a GitHub download. Pass proxy to route the probe and the download through the same HTTP(S) proxy. Pass targets instead of url to download several files in one call: each entry is verified and reported on its own, a failing entry never discards the entries that succeeded, and maxBandwidth caps the whole call. Pass background: true to start the download and return immediately with a taskId (or a batch id for targets), then poll progress with download_status.',
      parameters: {
        url: {
          type: 'string',
          // 不再是必填：url 与 targets 二选一（见 description）。
          // ⚠️ 这条「二选一」在本轮**没有**在 schema 层表达。表述限定在**当前版本**上，
          // 因为证据只覆盖手上这两个东西的形状（见 test/tool-schema.test.ts 的 DSL 探针用例）：
          // 按当前版本的 `ParameterSchemaSpec` / `parameterSchemaSpecToJsonSchema`，根节点
          // 是一个隐式开放属性表、只产出 `{ type, properties, required? }`，没有 oneOf 槽位。
          // 宿主若把 DSL 扩展出根级 oneOf，这句话就**过时**了（届时应该改这里的实现，
          // 而不是继续引用这段注释）—— 所以不要把它读成「schema 永远表达不了」。
          // 眼下的约束由 execute 的 resolveTargets 强制，因此把后果写进文案：
          // 两个都不给不是「用默认值」，而是被拒绝。
          description:
            'The URL to download. Provide either url (one file) or targets (a batch), not both. Passing both, or neither, is rejected before any request is made.',
        },
        targets: {
          type: 'array',
          description:
            'A batch of files to download in one call. Give either url (one file) or targets (a batch), not both: passing both, or neither, is rejected before any request is made. Every entry shares the other parameters (mirror / userAgent / referer / headers / maxBandwidth), and each entry gets its own output path, verification and progress record. Items run concurrently up to the plugin concurrency limit. A failing entry does not abort the batch: the result reports every entry individually. Maximum 50 entries per call (the progress API reads at most 50 tasks).',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              url: {
                type: 'string',
                required: true,
                description: 'The URL to download for this entry',
              },
              output: {
                type: 'string',
                description: 'Output file path for this entry (optional; derived from the URL otherwise)',
              },
              sha256: {
                type: 'string',
                description: "Optional expected SHA-256 for this entry's bytes",
              },
              checksum: {
                type: 'string',
                description:
                  "Optional expected checksum for this entry's bytes: md5/sha1/sha256/sha512, e.g. \"sha512:<hex>\" or a bare hex digest (the algorithm is inferred from its length). Mutually exclusive with sha256.",
              },
              expectedSize: {
                type: 'integer',
                description:
                  "Optional expected size in bytes for this entry (same semantics as the call-level expectedSize; per-entry wins for that entry).",
              },
              ifExists: {
                type: 'string',
                enum: ['overwrite', 'skip', 'rename'],
                description:
                  'What to do when this entry\'s output file already exists. Defaults to the call-level ifExists (or "overwrite").',
              },
            },
          },
        },
        maxBandwidth: {
          type: 'string',
          description:
            'Optional total bandwidth cap shared by every task in this call, e.g. "2M", "500K" or a plain byte count like "1500000" (K/M/G are 1024-based). With a batch the cap is split across the entries running concurrently, so the whole batch stays under it. Passed to aria2 as --max-overall-download-limit and to curl as --limit-rate. An invalid value is rejected before any request is made.',
        },
        timeoutMs: {
          type: 'integer',
          description:
            `Optional per-entry timeout in milliseconds (${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}; 30 minutes is the cap because this tool is a synchronous call). When an entry exceeds it, that entry is terminated and reported as failed — in a batch the other entries keep running, and entries that already succeeded are never re-labelled. Omit it to wait indefinitely. An out-of-range value is rejected before any request is made.`,
        },
        output: {
          type: 'string',
          description: 'Output file path (optional)',
        },
        mirror: {
          type: 'string',
          description:
            'Optional mirror prefix prepended to the URL, e.g. "https://gh-proxy.com/" or "ghfast.top". Used to accelerate GitHub release downloads. Ignored for non-http(s) URLs. Pass the literal "auto" to let the plugin choose a built-in GitHub mirror that is proven to serve the same file (identical length, and identical ETag whenever the origin sends one); "auto" applies to GitHub hosts only and falls back to the original URL when no candidate can be confirmed.',
        },
        sha256: {
          type: 'string',
          description:
            'Optional expected SHA-256 of the file, e.g. the checksum printed in the project\'s official documentation. Accepts bare hex, "sha256:<hex>", "SHA256(<hex>)" and SRI "sha256-<base64>". The downloaded bytes are hashed and compared; a mismatch fails the download. A byte-length check alone cannot detect a payload that is the right size but the wrong content.',
        },
        checksum: {
          type: 'string',
          description:
            'Optional expected checksum of the file, for projects that publish MD5 / SHA-1 / SHA-512 instead of SHA-256. Accepts "md5:<hex>", "sha1:<hex>", "sha256:<hex>", "sha512:<hex>", or a bare hex digest whose algorithm is inferred from its length (32=md5, 40=sha1, 64=sha256, 128=sha512). Mutually exclusive with sha256. A mismatch fails the download and reports both digests.',
        },
        ifExists: {
          type: 'string',
          enum: ['overwrite', 'skip', 'rename'],
          description:
            'What to do when the output file already exists: "overwrite" (default, replaces it), "skip" (download nothing, return skipped: true; an existing file is still checksum-verified when a checksum was given), or "rename" (save as "name (1).ext" without touching the existing file). Resume is disabled for rename, since continuing into a different filename is never correct.',
        },
        userAgent: {
          type: 'string',
          description:
            'Optional User-Agent header. Used for both the size probe and the download, so the two never disagree.',
        },
        referer: {
          type: 'string',
          description:
            'Optional Referer header. Used for both the size probe and the download.',
        },
        headers: {
          type: 'object',
          additionalProperties: true,
          description:
            'Optional extra request headers as a "Name": "value" map, e.g. {"Authorization": "Bearer …"}. Merged with userAgent / referer, which win on conflicts. Headers the plugin manages itself (Range, Accept-Encoding, Host, …) are rejected.',
        },
        proxy: {
          type: 'string',
          description:
            'Optional HTTP(S) proxy URL for this call, e.g. "http://127.0.0.1:7890". The probe, mirror probing and the download itself all use the same proxy, so the decision is never based on a response the download could not have seen. An explicit proxy wins over the HTTPS_PROXY / HTTP_PROXY / ALL_PROXY environment variables; hosts listed in NO_PROXY connect directly (same semantics as curl). Only http(s) proxies are supported (no SOCKS); an invalid value is rejected before any request is made.',
        },
        expectedSize: {
          type: 'integer',
          description:
            'Optional expected file size in bytes, e.g. the size printed in the project\'s official documentation. When the server declares a length that differs, the call is rejected before downloading; when the server declares no length (or a compressed response), the downloaded bytes are verified against this size instead of skipping verification.',
        },
        background: {
          type: 'boolean',
          description:
            'Run the download in the background. The same pre-flight validation runs first (an invalid argument still fails this call synchronously), then the call returns immediately with a taskId (single) or a batch id plus count (batch) while the download continues in the host process. Poll download_status for progress and final state (batch: pass its batchId). The progress panel and the download manager (cancel / retry) work as usual. Entries whose connection slots are busy are queued; timeoutMs keeps the same 1s..30min range.',
        },
      },
      output: {
        schema: {
          // 两种返回形态互斥：单条目（success/method/...）与批量（batch/results/...）。
          // 用 oneOf 而不是「一个大对象塞两种字段」：后者要么放过拼错的字段，要么让
          // 两种形态互相污染；而「单条目返回结构与 1.2.0 逐字段相同」这条硬约束，
          // 正好由「分支一不认 batch/results」保住。
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                success: { type: 'boolean' },
                path: { type: 'string' },
                method: { type: 'string' },
                size: { type: 'number' },
                fellback: { type: 'boolean' },
                reason: { type: 'string' },
                verifySkipped: { type: 'string' },
                sha256: { type: 'string' },
                checksum: { type: 'string' },
                checksumAlgorithm: { type: 'string' },
                skipped: { type: 'boolean' },
                diskCheckSkipped: { type: 'string' },
                requestedUrl: { type: 'string' },
                mirrored: { type: 'boolean' },
                mirror: { type: 'string' },
                mirrorSkipped: { type: 'string' },
                // 1.7.0：实际使用的代理地址（仅走了代理时出现）
                proxy: { type: 'string' },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                batch: { type: 'string' },
                succeeded: { type: 'integer' },
                failed: { type: 'integer' },
                cancelled: { type: 'integer' },
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      url: { type: 'string' },
                      output: { type: 'string' },
                      success: { type: 'boolean' },
                      cancelled: { type: 'boolean' },
                      // 1.8.0：用户从管理器暂停某一条时该条目带 paused: true
                      // （既非成功也非取消）。同一处陷阱：runBatch 会真的发出
                      // 这个字段，schema 不声明的话整批结果会被宿主校验拒掉。
                      paused: { type: 'boolean' },
                      error: { type: 'string' },
                      method: { type: 'string' },
                      path: { type: 'string' },
                      size: { type: 'number' },
                      fellback: { type: 'boolean' },
                      reason: { type: 'string' },
                      verifySkipped: { type: 'string' },
                      sha256: { type: 'string' },
                      checksum: { type: 'string' },
                      checksumAlgorithm: { type: 'string' },
                      skipped: { type: 'boolean' },
                      diskCheckSkipped: { type: 'string' },
                      requestedUrl: { type: 'string' },
                      mirrored: { type: 'boolean' },
                      mirror: { type: 'string' },
                      mirrorSkipped: { type: 'string' },
                      proxy: { type: 'string' },
                    },
                  },
                },
              },
            },
            {
              // 1.7.0：后台形态（单条目 / 批量共用一支）。「已提交」与「已完成」
              // 是两种语义，字段集与前台两支互斥 —— additionalProperties:false
              // 保证后台结果不会恰好落进前台分支（反之亦然）。
              type: 'object',
              additionalProperties: false,
              properties: {
                success: { type: 'boolean' },
                background: { type: 'boolean' },
                taskId: { type: 'string' },
                url: { type: 'string' },
                output: { type: 'string' },
                batch: { type: 'string' },
                count: { type: 'integer' },
              },
            },
          ],
        },
        render: (_args: SmartDownloadArgs, value: SmartDownloadOutcome) => [
          {
            type: 'text',
            // 四支形态四条文案，主体收在 renderOutcome（后台两支给「下一步」；
            // 前台单条目的文案逐字保留 —— 1.2.0 回归项）。
            text: renderOutcome(value),
          },
        ],
        // 0.3.0 官方 Web 工具卡的字段来源；0.2.x 宿主不认识这个键，会原样忽略。
        presentationMeta: (args: SmartDownloadArgs, value: SmartDownloadOutcome) =>
          downloadCardMeta(args, value),
      },
      async execute(
        args: SmartDownloadArgs,
        exec: ToolExecutionContext,
      ): Promise<SmartDownloadOutcome> {
        // 0a. 带宽上限与单条目超时：非法值都在**发起任何请求之前**拒绝（同一套做法）。
        //     放到后面等于先下了几百 MB 再告诉调用方参数写错了。
        const maxBandwidthBytes = parseMaxBandwidth(args.maxBandwidth)
        const timeoutMs = parseTimeoutMs(args.timeoutMs)

        // 0a-1. proxy 参数（1.7.0）：调用级，在这里校验一次（非法直接拒绝）。
        // 每条目再按各自的原始 URL 解析生效代理（NO_PROXY 逐条判定，见 downloadOneInner）。
        if (args.proxy !== undefined) {
          const outcome = checkProxyParam(args.proxy)
          if (!outcome.ok) throw new Error(`拒绝下载：${outcome.reason}`)
        }

        // 0b. url / targets 二选一；超批量上限也在这里拒绝（都不发请求）。
        const dispatch = resolveTargets(args)
        // 0a-2. background（1.7.0）：非布尔值显式拒绝，而不是 `=== true` 判否后
        // 静默落回前台 —— 调用方要的是「立即返回」，静默降级成同步等待与意图相反。
        if (args.background !== undefined && typeof args.background !== 'boolean') {
          throw new Error(
            `拒绝下载：background 必须是布尔值（收到 ${JSON.stringify(args.background)}）`,
          )
        }
        const background = args.background === true

        const header = exec.agent?.session?.header
        const session: ProgressSession = { id: header?.id, cwd: header?.cwd }
        const shared = {
          exec,
          session,
          mirror: args.mirror,
          userAgent: args.userAgent,
          referer: args.referer,
          headers: args.headers,
          timeoutMs,
          proxyParam: args.proxy,
        }

        // 1. 单条目：与 1.2.0 完全同一条路径（同一个 downloadOne，抛错照抛）
        if (dispatch.kind === 'single') {
          const singleCtx: ItemContext = {
            ...shared,
            batchId: makeBatchId(),
            maxBandwidthBytes,
          }
          if (!background) return downloadOne(dispatch.item, singleCtx)
          return startBackgroundSingle(dispatch.item, singleCtx, args.output)
        }

        // 2. 批量：窗口 = 全局闸门容量（1.7.0 起与闸门同源，见 src/gate.ts ——
        //    没有后台任务时两者本来相等，行为与 1.6.0 完全相同；有后台任务时
        //    闸门保证「批内 + 后台」合计仍不越过连接预算）。
        //    失败/取消逐条返回（D4=②）
        // 实际并发位：条目比窗口少时按条目数算 —— 否则 2 条的批次也按窗口份分带宽，
        // 用户给的上限会被白白用掉不到四分之一。
        const workers = Math.min(GATE_CAPACITY, dispatch.targets.length)
        const batchId = makeBatchId()
        // 带宽上限是**一批内共享**的，因此按实际并发位均分：一批的合计吞吐不会超过
        // 用户给的那个数。这里不需要任何跨调用状态 —— smart_download 未声明
        // isConcurrencySafe，DSH 保证同一时刻只有一个调用在跑（exclusive）。
        const perItem =
          maxBandwidthBytes === undefined
            ? undefined
            : Math.max(1, Math.floor(maxBandwidthBytes / workers))
        const batchCtx: ItemContext = {
          ...shared,
          batchId,
          maxBandwidthBytes: perItem,
        }
        if (!background) {
          const results = await runBatch(dispatch.targets, batchCtx, workers)
          return {
            batch: batchId,
            results,
            succeeded: results.filter((item) => item.success).length,
            failed: results.filter((item) => !item.success && item.cancelled !== true).length,
            cancelled: results.filter((item) => item.cancelled === true).length,
          }
        }
        return startBackgroundBatch(dispatch.targets, batchCtx, workers, batchId)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'download_status',
      description:
        'Query the progress of downloads started by smart_download. Returns a read-only snapshot of recent tasks (id, percentage, status, speed, ETA) read from the plugin progress directories. Pass taskId to look up one task, batchId to list the tasks of one call (a background batch returns this id), or omit both to list the most recent ones.',
      parameters: {
        taskId: {
          type: 'string',
          description:
            'Optional task id returned by an earlier download; omit to list recent tasks',
        },
        batchId: {
          type: 'string',
          description:
            'Optional batch id to list only the tasks of one call. Background batch calls return this id; when both taskId and batchId are given both conditions must match. "total" counts the filtered set before the limit is applied.',
        },
        limit: {
          type: 'integer',
          description: `Maximum number of tasks to return (default ${DEFAULT_STATUS_LIMIT})`,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            taskDir: { type: 'string' },
            downloadDir: { type: 'string' },
            total: { type: 'integer' },
            // 可选：只在真的有目录读不到时出现（见 status.ts 的字段注释）。
            // 它的存在与否就是「读不到」与「没有任务」之间的区分信号。
            scanFailedDirs: { type: 'array', items: { type: 'string' } },
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  pct: { type: 'integer' },
                  msg: { type: 'string' },
                  status: { type: 'string' },
                  spd: { type: 'string' },
                  eta: { type: 'string' },
                  // 1.3.0：批次 ID。tasks 项是 additionalProperties:false，
                  // 少了这一行，任何带批次 ID 的任务都会让 tool 输出校验失败。
                  batch: { type: 'string' },
                  // 1.4.0：输出路径与产物指纹。同一处陷阱：tasks 项是
                  // additionalProperties:false，StatusSnapshot 里多出这三个字段
                  // 而 schema 没补，下载管理器要用的任务就会让 tool 输出校验失败。
                  outPath: { type: 'string' },
                  size: { type: 'number' },
                  fileMtimeMs: { type: 'number' },
                  // 1.9.3（Issue #21）：产物当前的落盘字节数（0 = 没有可读文件）。
                  // 同一处陷阱：没有这行，核对过磁盘的任务会让 tool 输出校验失败。
                  diskSize: { type: 'integer' },
                  updatedAt: { type: 'number' },
                },
              },
            },
          },
        },
        render: (_args: DownloadStatusArgs, value: DownloadStatusSnapshot) => [
          {
            type: 'text',
            // 为什么把「读不到」的提示拼在文案后面而不是替换掉列表：这两种信息
            // 可以同时成立 —— 一个目录读不到、另一个目录里仍有任务。替换掉列表
            // 会让调用方以为「什么都没有」，而其实手上就有可用的任务快照。
            text:
              (value.tasks.length === 0
                ? NO_TASKS_TEXT
                : value.tasks
                    .map(
                      (t) =>
                        `${t.name || t.id}: ${t.pct}% (${t.status})${t.spd ? ` ${t.spd}` : ''}${
                          t.eta ? ` eta ${t.eta}` : ''
                        }`,
                    )
                    .join('\n')) + scanDiagnostic(value),
          },
        ],
        // 0.3.0 官方 Web 工具卡的字段来源；0.2.x 宿主不认识这个键，会原样忽略。
        presentationMeta: (_args: DownloadStatusArgs, value: DownloadStatusSnapshot) =>
          statusCardMeta(value),
      },
      async execute(
        args: DownloadStatusArgs,
        exec: ToolExecutionContext,
      ): Promise<DownloadStatusSnapshot> {
        // 纯只读：不写文件、不联网。
        // 带上会话上下文，才能扫到本次会话写在 <cwd>/.dsh-progress/<id>/ 的轨道一；
        // 拿不到会话时退化为只扫轨道二（与 0.5.0 之前的行为一致）。
        const header = exec.agent?.session?.header
        const session: ProgressSession = { id: header?.id, cwd: header?.cwd }
        return readDownloadStatus(args.limit, args.taskId, session, args.batchId)
      },
    }),
  )
}

/* ===================== P0-6：单条目执行 + 批量编排两层 ===================== */

/**
 * 单条目下载所需的共享上下文。
 *
 * 一次调用里所有条目共用同一份（镜像 / 请求头 / 批次 ID / 带宽上限），因此它按
 * **调用**构造一次，而不是每条目各造一次 —— 否则「共享」就只停在注释里。
 */
interface ItemContext {
  /** 工具执行上下文（取消信号与会话都从这里来） */
  exec: ToolExecutionContext
  /** 会话上下文（轨道一的落点） */
  session: ProgressSession
  /** 本条目的批次 ID */
  batchId: string
  /** 镜像前缀（整批共享） */
  mirror?: string
  /** 请求头原料（整批共享；由 downloadOne 内部合成并校验，保持单条目错误顺序不变） */
  userAgent?: string
  referer?: string
  headers?: Record<string, unknown>
  /**
   * 该条目可用的带宽上限（字节/秒），缺省表示不限速。
   * 单条目 = 总上限；批量 = 总上限 ÷ 批内并发数（见 execute 里的分配）。
   */
  maxBandwidthBytes?: number
  /**
   * 单条目的超时（毫秒），缺省表示不超时。
   *
   * 为什么是**条目级**而不是调用级：路线 A 是同步调用，一个卡死的条目会把整批拖住；
   * 条目级超时只终止它自己，同批其它条目照常跑（见 downloadOne 里的信号合并）。
   */
  timeoutMs?: number
  /**
   * 复用已有 taskId（1.6.0：重试时原地刷新同一条记录）。
   * 缺省时由 downloadOne 生成新 id。
   */
  taskIdOverride?: string
  /**
   * 本条目自己的取消手柄（1.6.0）。
   *
   * 为什么不能只靠 exec.signal：面板的「取消这一条」必须只终止一条，
   * 而同一次工具调用的 exec.signal 是整批共享的。这里保留一个条目级
   * controller，并在 downloadOne 里与 exec.signal / 超时信号合并。
   */
  controller?: AbortController
  /**
   * 重试元数据（1.6.0）。缺省时由 downloadOne 按条目构造并落盘；
   * 从面板重试时直接复用磁盘上读回的那一份，避免二次推导改变路径。
   */
  request?: RetryRequest
  /**
   * `proxy` 参数（1.7.0）。**调用方已在 execute 的 preflight 阶段校验过**的
   * 代理地址；这里只透传，不再校验。每条目按自己的原始 URL 解析生效代理
   * （NO_PROXY 逐条判定），解析收在 downloadOneInner 里。
   */
  proxyParam?: string
  /**
   * 后台模式（1.7.0）的开工回调：条目**真正开始跑**（拿到闸门槽位、建好
   * ProgressReporter）时以该 reporter 调用一次。后台 execute 用它等待「第一条
   * 进度记录落盘」，保证 `download_status(taskId)` 在返回之后立即可查。
   * 前台路径不设置 —— 行为与 1.6.0 逐字段相同。
   */
  onStarted?: (reporter: ProgressReporter) => void
}

/** 批量里的一个条目（与 DownloadTarget 同构，内部别名，便于单条目复用同一条路径）。 */
interface DownloadItem {
  url: string
  output?: string
  sha256?: string
  checksum?: string
  expectedSize?: number
  ifExists?: IfExistsPolicy
}

/**
 * 下载单个条目（原 execute 主体，逐字保留其校验顺序与失败语义）。
 *
 * 为什么把这些行原样搬出来而不是在批量里另写一份：单条目路径的返回结构与文案
 * 必须与 1.2.0 逐字段相同，唯一能保证这点的办法就是**同一条代码路径**。批量只是
 * 在它外面加了一层「逐条收集结果」的编排。
 *
 * 失败时抛错（与单条目语义一致）；批量编排负责把抛错变成逐条结果。
 */
function buildRetryRequest(item: DownloadItem, ctx: ItemContext): RetryRequest {
  const output = item.output === undefined ? undefined : path.resolve(item.output)
  return {
    url: item.url,
    ...(output === undefined ? {} : { output }),
    ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
    ...(item.checksum === undefined ? {} : { checksum: item.checksum }),
    ...(item.expectedSize === undefined ? {} : { expectedSize: item.expectedSize }),
    ...(item.ifExists === undefined ? {} : { ifExists: item.ifExists }),
    ...(ctx.mirror === undefined ? {} : { mirror: ctx.mirror }),
    // 代理不是凭证，可以落盘（与 mirror 同级）：重试时若不带上，走显式代理
    // 的任务会静默变直连。环境变量派生的代理不会进这里 —— 重试时重新解析，
    // 拿到的永远是当时的最新配置。
    ...(ctx.proxyParam === undefined ? {} : { proxy: ctx.proxyParam }),
    ...(ctx.maxBandwidthBytes === undefined
      ? {}
      : { maxBandwidthBytes: ctx.maxBandwidthBytes }),
    ...(ctx.timeoutMs === undefined ? {} : { timeoutMs: ctx.timeoutMs }),
    ...(ctx.batchId === undefined ? {} : { batchId: ctx.batchId }),
  }
}

/**
 * 下载单个条目。
 *
 * 这一层只做三件事：定 taskId、登记进程内取消手柄、确保无论成功/失败/同步抛错
 * 都会注销。真正的下载主体在 `downloadOneInner` 里。
 *
 * 为什么登记必须发生在 URL 校验之前：面板可能在你点取消的同一瞬间才拿到这条
 * 任务的记录，若登记晚于探测，取消请求会得到 `not-running`，而任务其实马上
 * 就要开始跑。先登记、后校验，最坏情况只是多一次会被立即注销的登记。
 */
async function downloadOne(item: DownloadItem, ctx: ItemContext): Promise<SmartDownloadResult> {
  const taskId = ctx.taskIdOverride ?? makeTaskId()
  const controller = ctx.controller ?? new AbortController()
  const request = ctx.request ?? buildRetryRequest(item, ctx)
  registerRunningTask(taskId, controller, request)
  try {
    return await downloadOneInner(item, {
      ...ctx,
      taskIdOverride: taskId,
      controller,
      request,
    })
  } finally {
    unregisterRunningTask(taskId)
  }
}

/**
 * 条目级 preflight：所有「不需要网络、不需要探测」的参数校验收口在这里。
 *
 * 为什么单独一层（1.7.0）：同一份校验有两个消费方 ——
 * - **前台路径**：下载主体的第一步，非法值就地抛错（与 1.6.0 的语义完全一致）；
 * - **后台路径**：必须在启动后台任务之前同步跑一遍 —— 后台任务的异常只进进度
 *   轨道，而 reporter 在校验之后才创建，校验失败时**没有任何进度可写**，任务会
 *   「看起来提交了，实际上哪也没去」。校验前移后，非法入参仍然在工具调用处
 *   同步抛错，能开进后台的条目必然能写出进度。
 *
 * 两个消费方跑**同一个**函数（而不是抄两份）：校验规则与文案只写一处，
 * 漂移风险为零。
 */
function preflight(
  item: DownloadItem,
  ctx: ItemContext,
): {
  requestHeaders: RequestHeaders
  ifExists: IfExistsPolicy
  expectedSha256?: string
  expectedChecksum?: ChecksumSpec
  expectedSize?: number
} {
  // 0. 协议白名单：URL 可能来自模型读到的任意页面，必须先收紧到 http(s)。
  // 实测（0.4.1）file:// 会被 curl 接受并复制本地文件到目标路径。
  const checked = checkDownloadUrl(item.url)
  if (!checked.ok) {
    throw new Error(`拒绝下载：${checked.reason}`)
  }

  // 0a. output 的原始字符串同样不许有控制字符（1.9.3）：带自定义请求头时
  // aria2 走 stdin input-file，`  out=<basename>` 一行一行解析 —— basename
  // 并不吞掉 `\n`，`output: "x\n  header=..."` 就能往本次下载注入任意
  // per-download 选项（实测 header 注入成功）。路径里带控制字符本身就不是
  // 合法意图，门口拦下。
  if (item.output !== undefined && /[\u0000-\u001f\u007f]/.test(item.output)) {
    throw new Error('拒绝下载：output 含有控制字符 —— 无法作为安全的输出路径')
  }

  // 0b. 期望摘要：不合法就地拒绝。等到下载完才发现「没法校验」，
  // 等于白下几百 MB 之后才告诉调用方参数写错了。
  if (item.sha256 !== undefined && item.checksum !== undefined) {
    throw new Error(
      '拒绝下载：sha256 与 checksum 只能二选一 —— 前者专用于 SHA-256，后者可指定任意受支持算法；' +
        '两个都给会让「该信哪个摘要」有两种答案',
    )
  }
  let expectedSha256: string | undefined
  if (item.sha256 !== undefined) {
    const normalized = normalizeSha256(item.sha256)
    if (!normalized) {
      throw new Error(
        `拒绝下载：sha256 不是合法的 SHA-256 摘要（${JSON.stringify(item.sha256)}）` +
          '；接受 64 位十六进制、sha256:<hex>、SHA256(<hex>) 或 SRI 的 sha256-<base64>',
      )
    }
    expectedSha256 = normalized
  }
  let expectedChecksum: ChecksumSpec | undefined
  if (item.checksum !== undefined) {
    const normalized = normalizeChecksum(item.checksum)
    if (!normalized) {
      throw new Error(
        `拒绝下载：checksum 不是合法的摘要（${JSON.stringify(item.checksum)}）` +
          '；接受裸十六进制（32=md5、40=sha1、64=sha256、128=sha512）、' +
          'md5:/sha1:/sha256:/sha512: 前缀，或 sha256-/sha512- 的 SRI 写法',
      )
    }
    expectedChecksum = normalized
  }

  // 0b-1. expectedSize（1.7.0）：正整数，其余拒绝。schema 层只表达「是什么类型」，
  // 越界值由这里挡（与 maxBandwidth / timeoutMs 同一套做法：非法值在发请求之前拒绝）。
  let expectedSize: number | undefined
  if (item.expectedSize !== undefined) {
    const value = Number(item.expectedSize)
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(
        `拒绝下载：expectedSize 必须是正整数字节数（收到 ${JSON.stringify(item.expectedSize)}）`,
      )
    }
    expectedSize = value
  }

  // 0c. 同名文件策略：三个值之外一律拒绝，避免把拼错的值静默当成 overwrite。
  const ifExists: IfExistsPolicy = item.ifExists ?? 'overwrite'
  if (ifExists !== 'overwrite' && ifExists !== 'skip' && ifExists !== 'rename') {
    throw new Error(
      `拒绝下载：ifExists 必须是 overwrite / skip / rename 之一（收到 ${JSON.stringify(item.ifExists)}）`,
    )
  }

  // 0d. 请求头：UA / Referer / 自定义合成一份，探测与下载共用同一份。
  // 两边不一致会让探测结论与真实下载错位（见 src/headers.ts 文件头）。
  const headerResult = buildRequestHeaders({
    userAgent: ctx.userAgent,
    referer: ctx.referer,
    headers: ctx.headers,
  })
  if (!headerResult.ok) {
    throw new Error(`拒绝下载：${headerResult.reason}`)
  }

  return {
    requestHeaders: headerResult.headers,
    ifExists,
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    ...(expectedChecksum === undefined ? {} : { expectedChecksum }),
    ...(expectedSize === undefined ? {} : { expectedSize }),
  }
}

/**
 * 单条目下载的编排入口：preflight → 代理解析 → 全局闸门 → 下载主体。
 *
 * 全局闸门（1.7.0）：所有条目（前台 / 后台 / 重试）开工前先拿槽位。容量与批内
 * 窗口同源（src/gate.ts），因此「没有后台任务」时前台批量与单条目的行为与 1.6.0
 * 完全相同 —— 批量窗口宽度本来就等于闸门容量。为什么放在 preflight 之后：
 * 非法参数要立刻拒绝，不该在闸门口排队等一个注定失败的调用。
 */
async function downloadOneInner(item: DownloadItem, ctx: ItemContext): Promise<SmartDownloadResult> {
  const pre = preflight(item, ctx)

  // 0e. 代理解析（1.7.0）：每条目解析一次 —— NO_PROXY 按条目的**原始主机**判定，
  // 同一批里完全可能有的条目直连、有的走代理。探测与下载共用同一个解析结果
  // （见 src/proxy.ts 文件头：三层不一致正是这个特性要修的静默降级）。
  const proxy = resolveProxy(item.url, ctx.proxyParam).proxyUrl ?? undefined

  const releaseGate = await downloadGate.acquire()
  try {
    return await downloadOneStarted(item, ctx, pre, proxy)
  } finally {
    releaseGate()
  }
}

/** 下载主体（拿到闸门槽位之后才执行；入参全部来自 preflight 与代理解析）。 */
async function downloadOneStarted(
  item: DownloadItem,
  ctx: ItemContext,
  pre: {
    requestHeaders: RequestHeaders
    ifExists: IfExistsPolicy
    expectedSha256?: string
    expectedChecksum?: ChecksumSpec
    expectedSize?: number
  },
  proxy: string | undefined,
): Promise<SmartDownloadResult> {
  const { requestHeaders, ifExists, expectedSha256, expectedChecksum, expectedSize } = pre

  // 1. 镜像：显式前缀走拼接；`auto` 必须先拿到原始地址的指纹才能挑候选，
  //    因此自动模式的解析推迟到探测之后（见下方 2b）。
  const autoMirrorRequested = isAutoMirror(ctx.mirror)
  let requestedUrl = autoMirrorRequested ? item.url : applyMirror(item.url, ctx.mirror)
  let mirrored = requestedUrl !== item.url
  let mirrorPrefix: string | undefined
  let mirrorSkipped: string | undefined

  // 输出文件名始终按原始 URL 推导，避免把镜像域名带进文件名。
  // 探测前只能按 URL 猜一个临时名；真实文件名可能只在 Content-Disposition 里，
  // 因此探测完成后会重新确定最终路径（见下方 2c）。
  //
  // 1.4.0：这里就把路径**解析成绝对路径**，后续所有消费点（aria2 的 `-o`、
  // 建目录、续传指纹、校验、以及记录进进度文件的 outPath）共用同一个字符串。
  // 为什么必须在这里定死：子进程**没有**指定 cwd（见 downloader.ts 的 spawn），
  // 相对路径的含义取决于 Host 进程的 cwd —— 完成时再 resolve 一次，一旦 cwd
  // 变了就会指向另一个文件，而下载管理器会拿这个路径去删除。解析一次、复用，
  // 是这个风险唯一的收口点。`resolve` 对已经是绝对路径的输入是幂等的。
  const provisionalPath = path.resolve(item.output ?? deriveFilenameFromUrl(item.url))
  const taskId = ctx.taskIdOverride ?? makeTaskId()
  const retryRequest = ctx.request ?? buildRetryRequest(item, ctx)
  // 会话上下文（轨道一的落点）由**调用**构造一次并放在 ctx 里：每一批的条目
  // 共用同一份，条目之间不会出现「同一批写了两个会话目录」的分叉。
  const reporter = new ProgressReporter(
    taskId,
    provisionalPath,
    ctx.session,
    ctx.batchId,
    provisionalPath,
    retryRequest,
  )

  // 后台模式（1.7.0）：开工即回调，后台启动方据此等到「第一条进度记录落盘」
  // 再返回，保证 download_status(taskId) 在调用返回后立即可查。前台路径不设置
  // 该钩子，行为与 1.6.0 逐字段相同。
  ctx.onStarted?.(reporter)

  // 单条目的超时信号：与整批信号合并（AbortSignal.any），因此超时只终止这一条，
  // 同批其它条目照常跑。为什么不用 Promise.race：子进程必须**真的**被结束
  // （runProcess 的 SIGTERM → SIGKILL 兜底），race 只会让调用方提前返回、把进程留在后台。
  const controller = ctx.controller ?? new AbortController()
  const itemSignal = controller.signal
  const timeoutSignal =
    ctx.timeoutMs === undefined ? undefined : AbortSignal.timeout(ctx.timeoutMs)
  const signals = [ctx.exec.signal, itemSignal, timeoutSignal].filter(
    (value): value is AbortSignal => value !== undefined,
  )
  const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
  const timeoutMessage = ctx.timeoutMs === undefined ? '' : describeTimeout(ctx.timeoutMs)

  /**
   * 这一条被中止时的原因分类。
   *
   * 判定顺序是刻意的：两个信号同时成立时「用户按了取消」是更准确的原因（超时只是
   * 兜底），先判超时会让用户以为自己没按过取消。
   */
  /**
   * 这一条被中止时的原因分类（1.8.0 起含 paused）。
   *
   * 判定顺序是刻意的：暂停用 abort(reason) 的哨兵精确匹配 —— 普通取消不带
   * reason（reason 是 AbortError DOMException），绝不会撞上；两个信号同时
   * 成立时「用户按了取消」仍优先于超时兜底。
   */
  const abortOutcome = (): 'cancelled' | 'paused' | 'timeout' | 'failed' =>
    itemSignal.reason === PAUSE_ABORT_REASON || ctx.exec.signal.reason === PAUSE_ABORT_REASON
      ? 'paused'
      : ctx.exec.signal.aborted || itemSignal.aborted
        ? 'cancelled'
        : timeoutSignal?.aborted === true
          ? 'timeout'
          : 'failed'

  /**
   * 中止（取消 / 超时）的唯一收口：写**一次**终态记录，返回要抛出的错误。
   *
   * 为什么需要收口：探测、aria2、curl 三段都可能中止，外层兜底也会调它 —— 各写各的
   * 会把同一件事在两张轨道上记两遍。为什么超时抛专门的错误类型：runBatch 据此把这一条
   * 标成**失败**（超时不是用户取消，两者在面板上是两个状态）。
   */
  let abortRecorded: Promise<never> | undefined
  const finishAborted = (err: unknown): Promise<never> => {
    abortRecorded ??= (async (): Promise<never> => {
      if (abortOutcome() === 'paused') {
        // 半包与旁车指纹照常保留：继续 = 对 paused 行的重试，由既有
        // planResume() 指纹核对兜底（与「失败后续传」完全同一条路径）。
        reporter.paused('已暂停：可从下载管理器继续')
        await reporter.awaitFlush()
        throw new DownloadPausedError('已暂停：下载被用户暂停')
      }
      if (abortOutcome() === 'timeout') {
        reporter.fail(timeoutMessage)
        await reporter.awaitFlush()
        throw new DownloadTimeoutError(timeoutMessage)
      }
      reporter.cancel()
      await reporter.awaitFlush()
      throw new DownloadCancelledError(
        err instanceof Error && /取消|abort/i.test(err.message)
          ? err.message
          : '已取消：下载被用户中止',
      )
    })()
    return abortRecorded
  }

  // 2. 探测目标 URL（自动镜像模式下，这一步探测的就是原始地址）
  reporter.report(0, '探测中…')
  let probe: Awaited<ReturnType<typeof probeUrl>>
  try {
    probe = await probeUrl(requestedUrl, signal, { headers: requestHeaders, proxy })
  } catch (err) {
    // 探测阶段也可能被取消/超时：不兜住的话该任务会在两张轨道上永远停在 running
    // （面板要等 10 分钟才会忽略它），而它其实已经结束了。
    if (abortOutcome() !== 'failed') return await finishAborted(err)
    // 探测失败同样要有终态（1.7.0 收口）：只 throw 的话前台调用方看得到错误，
    // 但进度轨道永远停在「探测中」，批量里这一行的面板会一直转圈。
    const message = err instanceof Error ? err.message : String(err)
    reporter.fail(`探测失败：${message}`)
    await reporter.awaitFlush()
    throw err
  }

  // 2b. 自动镜像：候选必须被**证实与原地址同源**才采用 —— 长度完全一致，
  //     且原始地址给了 ETag 时候选也必须给出相等的 ETag。任何一条不满足
  //     就退回原始地址：宁可慢，也不接受一个无法证实的来源。
  //     三条「不启用」的路径与判定都收在 resolveAutoMirror 里，便于单测。
  if (autoMirrorRequested) {
    let resolution: Awaited<ReturnType<typeof resolveAutoMirror>>
    try {
      resolution = await resolveAutoMirror(
        item.url,
        { contentLength: probe.contentLength, etag: probe.etag },
        async (candidateUrl): Promise<MirrorProbeOutcome> => {
          const candidateProbe = await probeUrl(candidateUrl, signal, {
            headers: requestHeaders,
            proxy,
          })
          return {
            ok: candidateProbe.contentLength !== undefined,
            contentLength: candidateProbe.contentLength,
            etag: candidateProbe.etag,
          }
        },
      )
    } catch (err) {
      // 候选镜像的探测同样可能被取消/超时打断（这里会连起好几个 5s 超时的请求）
      if (abortOutcome() !== 'failed') return await finishAborted(err)
      // 与主探测同一条收口：异常路径也要有终态，不让轨道停在「探测中」
      const message = err instanceof Error ? err.message : String(err)
      reporter.fail(`镜像解析失败：${message}`)
      await reporter.awaitFlush()
      throw err
    }
    requestedUrl = resolution.url
    mirrored = resolution.mirrored
    mirrorPrefix = resolution.mirror
    mirrorSkipped = resolution.skipped
    if (resolution.reason) reporter.report(0, resolution.reason)
  }

  // 2c-0. expectedSize 对账（1.7.0）：远端声明了长度且与调用方给的不等时，在发
  // 任何下载请求之前拒绝 —— 两种「应该多大」打架，说明地址与文档至少一个过期了；
  // 硬下只会白跑一趟，而且没人说得清该信哪个大小。自动镜像已被证实与原地址等长，
  // 因此这里的对账对镜像下载同样成立。
  if (
    expectedSize !== undefined &&
    probe.contentLength !== undefined &&
    probe.contentLength !== expectedSize
  ) {
    const message =
      `拒绝下载：远端声明 ${probe.contentLength} 字节，与调用方声明的 expectedSize（${expectedSize} 字节）不一致` +
      ' —— 地址与官方文档至少一个已过期，请核对后再试'
    reporter.fail(message)
    await reporter.awaitFlush()
    throw new Error(message)
  }

  // 探测可能拿不到文件大小（HEAD 失败 / 超时 / chunked 无 Content-Length）。
  // dsh-tools 会把含 undefined 的结果判为非法 JSON 并抛 ToolOutputError，
  // 因此 size 只在有值时出现（见下方各 return 的条件展开）。
  const sizeField =
    probe.contentLength === undefined ? {} : { size: probe.contentLength }

  // 2c. 最终落盘路径：探测之后才可能知道真实文件名（Content-Disposition）。
  //
  // 显式 output 永远优先；否则先看服务器给的文件名，再回落到 URL 推导。
  // Content-Disposition 完全由服务器控制，必须先净化成单个路径段 ——
  // 否则 `filename="../../x"` 会把文件写到输出目录之外。
  let outputPath = provisionalPath
  if (item.output !== undefined) {
    outputPath = path.resolve(item.output)
  } else {
    const urlName = deriveFilenameFromUrl(item.url)
    const headerName = filenameFromContentDisposition(probe.contentDisposition)
    const safeHeaderName = headerName === undefined ? undefined : sanitizeFilename(headerName)
    const chosen =
      safeHeaderName && safeHeaderName !== FALLBACK_FILENAME
        ? safeHeaderName
        : urlName !== FALLBACK_FILENAME
          ? urlName
          : (safeHeaderName ?? urlName)
    outputPath = path.resolve(chosen)
  }

  // rename：从 1 开始找第一个不存在的候选名，绝不覆盖已有文件。
  // 同时禁用续传：半包属于另一个文件名，接着写只会拼出错误内容。
  if (ifExists === 'rename') {
    const dir = path.dirname(outputPath)
    const name = path.basename(outputPath)
    let index = 1
    while (existsSync(outputPath)) {
      outputPath = path.join(dir, withConflictSuffix(name, index))
      index += 1
    }
  }

  // 探测期间 reporter 用的是临时名；这里修正为最终名与最终绝对路径，
  // 否则面板 / download_status 会显示一个从未落盘的文件名。
  // label 与 1.4.x 一样保留完整路径（进度面板与既有测试都按它核对产物归属）。
  reporter.setTarget(outputPath, outputPath)

  // 完整性校验：下载工具退出码 0 只代表「它认为完成了」，不代表字节数对
  // （服务器提前断开、镜像返回 200 的错误页、磁盘写满…都不会有非零退出码）。
  // 校验失败一律抛错，并且**不**清除旁车指纹 —— 保留它，下次才有得比。
  //
  // 两层校验，各自独立：
  //   1. 落盘字节数 vs 远端声明长度（`verifySize`）—— 挡得住截断与多发，
  //      挡不住「等长但内容不同」；
  //   2. 调用方给的 SHA-256（`verifySha256`）—— 逐字节内容证明，且不依赖
  //      任何远端信息，因此第 1 层「跳过」时它依然能给出确定结论。
  //
  // 返回 `verifySkipped` 是「没有做字节数校验」的说明文案（没有跳过时为
  // 空串）：0.9.0 之前跳过与通过共用 `{ kind: 'ok' }`，调用方无从区分，
  // 于是「压根没测」的下载和「测过且一致」的下载长得一模一样。
  const assertIntegrity = async (
    completionPrefix = '下载完成',
  ): Promise<{
    verifySkipped: string
    sha256?: string
    checksum?: string
    checksumAlgorithm?: string
  }> => {
    // 字节数校验的基准（1.7.0）：调用方给了 expectedSize 时以它为准 —— 它是对
    // 「未压缩落盘字节数」的承诺，与远端是否声明长度、是否返回压缩编码都无关
    // （与远端声明的对账已在 2c-0 完成，两者不会打架）。没给时维持原样：
    // 远端声明长度 + 压缩编码判定，与 1.6.0 逐字段相同。
    const outcome = verifySize(
      localFileSize(outputPath),
      expectedSize ?? probe.contentLength,
      expectedSize !== undefined ? undefined : probe.contentEncoding,
    )
    if (outcome.kind === 'mismatch') {
      const message = describeMismatch(outcome, expectedSize !== undefined ? 'caller' : 'remote')
      reporter.fail(message)
      await reporter.awaitFlush()
      throw new IntegrityError(message)
    }
    // 正向记录：跳过不是静默。终态文案必须写明「没做字节数校验」，
    // 否则它在进度面板与 download_status 里会与「校验通过」长得一样。
    const note = outcome.kind === 'skipped' ? describeSkip(outcome) : ''

    if (expectedSha256 !== undefined) {
      const hashOutcome = verifySha256(expectedSha256, await sha256File(outputPath))
      if (hashOutcome.kind !== 'ok') {
        // 文案映射收在 hash.ts 里（见 describeHashFailure 的注释）：
        // 这里不再有自己的分支，两条失败路径都由那个纯函数覆盖。
        const message = describeHashFailure(hashOutcome)
        reporter.fail(message)
        await reporter.awaitFlush()
        throw new IntegrityError(message)
      }
      // 内容已逐字节核对：终态写明「已校验」，并且**不**再报「未做字节数
      // 校验」—— 长度那层即便跳过，内容也已经验过了，再报只会误导。
      reporter.done(`${completionPrefix}（${HASH_VERIFIED_MESSAGE}）`)
      await reporter.awaitFlush()
      return { verifySkipped: '', sha256: hashOutcome.digest }
    }

    if (expectedChecksum !== undefined) {
      const actual = await hashFile(outputPath, expectedChecksum.algorithm)
      const hashOutcome = verifyChecksum(expectedChecksum, actual)
      if (hashOutcome.kind !== 'ok') {
        const message = describeHashFailure(hashOutcome)
        reporter.fail(message)
        await reporter.awaitFlush()
        throw new IntegrityError(message)
      }
      reporter.done(`${completionPrefix}（${checksumVerifiedMessage(expectedChecksum)}）`)
      await reporter.awaitFlush()
      return {
        verifySkipped: '',
        checksum: hashOutcome.digest,
        checksumAlgorithm: expectedChecksum.algorithm,
      }
    }

    if (note) {
      reporter.done(`${completionPrefix}（${note}）`)
      await reporter.awaitFlush()
    }
    return { verifySkipped: note }
  }

  // 三个成功出口共用一份返回构造：字段顺序与条件展开只写一次，
  // 避免「某条路径忘了带 sha256 / mirrorSkipped」这类静默缺失。
  const successResult = (
    method: DownloadMethod,
    fellback: boolean,
    reason: string,
    integrity: {
      verifySkipped: string
      sha256?: string
      checksum?: string
      checksumAlgorithm?: string
    },
  ): SmartDownloadResult => ({
    requestedUrl,
    mirrored,
    ...(mirrorPrefix ? { mirror: mirrorPrefix } : {}),
    ...(mirrorSkipped ? { mirrorSkipped } : {}),
    // 代理（1.7.0）：只有确实走了代理时才出现该字段 —— 「没配代理」是常态，
    // 常态不占字段位（与 mirror / mirrorSkipped 同一口径）。
    ...(proxy !== undefined ? { proxy: redactProxySecret(proxy) } : {}),
    success: true,
    path: outputPath,
    method,
    ...sizeField,
    fellback,
    reason,
    ...(integrity.verifySkipped ? { verifySkipped: integrity.verifySkipped } : {}),
    ...(integrity.sha256 ? { sha256: integrity.sha256 } : {}),
    ...(integrity.checksum ? { checksum: integrity.checksum } : {}),
    ...(integrity.checksumAlgorithm
      ? { checksumAlgorithm: integrity.checksumAlgorithm }
      : {}),
    ...(diskCheckSkipped ? { diskCheckSkipped } : {}),
  })

  // 3. ifExists=skip：目标已存在时不再发下载请求。
  //
  // 有摘要时仍然校验已有文件 —— 「跳过下载」不等于「放弃验证」。校验失败
  // 必须抛错并保留原文件，不能把一个坏文件报成 skipped 成功。
  if (ifExists === 'skip' && existsSync(outputPath)) {
    // 「跳过下载」不等于「放弃验证」：摘要与 expectedSize（1.7.0 起三者一视同仁）
    // 任一给出时都校验已有文件 —— 校验失败照样抛错并保留原文件，不能把一个坏
    // 文件报成 skipped 成功。
    const integrity =
      expectedSha256 !== undefined || expectedChecksum !== undefined || expectedSize !== undefined
        ? await assertIntegrity('文件已存在（已跳过下载）')
        : { verifySkipped: '' }
    if (expectedSha256 === undefined && expectedChecksum === undefined) {
      // assertIntegrity 只在「校验了内容哈希」时自己写终态；expectedSize 只验
      // 字节数、终态仍由这里写（与「什么都没传」的既有路径同一条）。
      reporter.done('下载跳过（文件已存在）')
      await reporter.awaitFlush()
    }
    return {
      requestedUrl,
      mirrored,
      ...(mirrorPrefix ? { mirror: mirrorPrefix } : {}),
      ...(mirrorSkipped ? { mirrorSkipped } : {}),
      ...(proxy !== undefined ? { proxy: redactProxySecret(proxy) } : {}),
      success: true,
      path: outputPath,
      ...sizeField,
      fellback: false,
      skipped: true,
      ...(integrity.verifySkipped ? { verifySkipped: integrity.verifySkipped } : {}),
      ...(integrity.sha256 ? { sha256: integrity.sha256 } : {}),
      ...(integrity.checksum ? { checksum: integrity.checksum } : {}),
      ...(integrity.checksumAlgorithm
        ? { checksumAlgorithm: integrity.checksumAlgorithm }
        : {}),
    }
  }

  // 4. 磁盘空间预检：大小已知且响应未被压缩时才有意义（压缩后长度与落盘
  // 字节数不可比）。statfs 不可用只记录原因，不阻断下载。
  let diskCheckSkipped: string | undefined
  if (probe.contentLength !== undefined && normalizeContentEncoding(probe.contentEncoding) === undefined) {
    await mkdir(path.dirname(outputPath), { recursive: true })
    const disk = await checkDiskSpace(path.dirname(outputPath), probe.contentLength)
    if (disk.checked && !disk.ok) {
      const message = describeInsufficientSpace(disk.free, disk.required)
      reporter.fail(message)
      await reporter.awaitFlush()
      throw new Error(message)
    }
    if (!disk.checked) diskCheckSkipped = disk.reason
  }

  // 是否启用断点续传（0.6.0 起前置一层安全校验）。
  // 仅凭「服务器支持 Range」就续传是不够的：curl -C - 与 aria2 -c 都只看
  // 本地文件长度，实测在「远端变小」「等长但内容变了」两种场景下都是退出码
  // 0 而文件是错的。planResume() 会比对远端长度与 ETag / Last-Modified，
  // 无法证实同源时删掉本地半包全量重下（详见 src/resume.ts）。
  const resumePlan = planResume(
    outputPath,
    probe,
    probe.supportsMultiThread && ifExists !== 'rename',
  )
  const resume = resumePlan.resume
  if (resumePlan.discarded) {
    reporter.report(0, resumePlan.reason)
  }
  // 记下本次远端资源的指纹：此后留下的任何半包都对应这个指纹，
  // 下次续传时才有得比（否则只能靠长度，挡不住「等长但内容变了」）。
  // 下载失败时刻意保留，成功完成时才清除。
  if (probe.contentLength !== undefined) writeMarker(outputPath, probe)

  // 2.5 失败定案收口（1.9.3，Issue #21）：「传输失败」不再直接等于「字节没下全」。
  //
  // Issue #21 实测：代理中继在传输尾部断开，curl 先报 56（此时 239 MB 已全部
  // 落盘，SHA-256 与上游 LFS oid 一致），随后 --retry 的重连全部撞上已死的中继
  // 端口报 7，最终以 7 收场。此前的失败分支不看磁盘，把这种「连接断了、但东西
  // 是全的」的任务记成 failed，而且是永远 —— 记录不会再被复核。
  //
  // curl 失败的终局收成一条路径（aria2 回退失败与 curl 直连失败共用），顺序刻意：
  //   ① 落盘字节已完整 → 按成功收尾（先于重试：字节都全了，重试毫无意义）；
  //   ② 瞬时连接故障（退出码表见 downloader.ts）→ 退避后**自动续传一次**；
  //   ③ 仍然失败 → 按失败定案，但记录带上落盘字节真相（已落盘 X / 应为 Y）。
  // 取消 / 超时 / 暂停在进入这条路径之前已被 finishAborted 收走，语义不变。
  // 「来源信息」跟走全程：无论哪条出路 method 恒为 curl，fellback / reason
  // 保留调用点的语义（aria2 回退而来的下载，成功后依然要说清它是回退来的）。

  /**
   * 失败记录的落盘事实补充（Issue #21 建议 1）。
   *
   * 失败任务的百分比只是断连瞬间的快照，面板上「57% 失败」回答不了「盘上到底
   * 有多少」—— 把字节真相写进失败文案，用户与模型不用再手工 stat 一遍。
   * 文件不存在（比如第一次建连就失败）时不加尾巴，保持原文案干净。
   */
  const describeDiskBytes = (): string => {
    const local = localFileSize(outputPath)
    if (local === null || local <= 0) return ''
    const expectedBytes = expectedSize ?? probe.contentLength
    if (expectedBytes === undefined) {
      return `已落盘 ${local} 字节（远端未声明长度，无法判断是否完整）`
    }
    // local === expectedBytes 的情形永远走不到这里（①已按成功收尾）；
    // local > expectedBytes 同样如实记录，不擅自声明完整。
    const resumeHint = local < expectedBytes ? '，半包与旁车指纹已保留，可续传' : ''
    return `已落盘 ${local} / ${expectedBytes} 字节${resumeHint}`
  }

  /**
   * 「字节已完整」判定与收尾：与成功路径的 assertIntegrity 用**同一**把尺子
   * （verifySize + 同样的基准来源与压缩编码豁免），因此这里的「完整」与正常
   * 完成路径宣称的「完整」永远是同一个结论。非 ok（含 skipped：没有基准可比）
   * 返回 null —— 不确定的事不冒充确定，失败语义原样保留。
   */
  const settleCompleteFromDisk = async (
    via: { fellback: boolean; reason: string },
  ): Promise<SmartDownloadResult | null> => {
    const outcome = verifySize(
      localFileSize(outputPath),
      expectedSize ?? probe.contentLength,
      expectedSize !== undefined ? undefined : probe.contentEncoding,
    )
    if (outcome.kind !== 'ok') return null
    // 字节完整：按完成收尾。终态记录必须由这里显式写出（与 finishCurlSuccess
    // 同一条纪律）—— assertIntegrity 只在「哈希已校验」或「跳过了字节数校验」
    // 时才自己写 done，「字节对、没给摘要」这条最常见的路它什么都不写，不补
    // 这一行的话记录会永远停在最后一次运行中状态。给了摘要时 assertIntegrity
    // 会再写一条带「已校验」的完成记录覆盖它，与成功路径的行为一致。
    reporter.done(DISK_COMPLETE_DONE_MSG)
    await reporter.awaitFlush()
    // 走与成功路径完全相同的完整性校验（调用方给了摘要时这是唯一的内容级证据）。
    // 摘要不符时 assertIntegrity 已写失败终态并抛 IntegrityError，这里直接透传：
    // 内容不对是字节本身的问题，换一次连接不会改变服务器给的字节，重试毫无
    // 意义 —— 让「内容不对」盖过「连接断了」。
    const integrity = await assertIntegrity(DISK_COMPLETE_DONE_MSG)
    clearMarker(outputPath)
    return successResult('curl', via.fellback, via.reason, integrity)
  }

  /** curl 成功的统一收尾（直接成功 / aria2 回退成功 / 自动续传成功共用一条尾巴）。 */
  const finishCurlSuccess = async (
    doneMsg: string,
    via: { fellback: boolean; reason: string },
  ): Promise<SmartDownloadResult> => {
    reporter.done(doneMsg)
    // 进度写盘已异步化（src/progress.ts），终态记录必须落盘后再返回，
    // 否则 download_status / 轨道一读取方会看到上一次的中间状态。
    await reporter.awaitFlush()
    const integrity = await assertIntegrity()
    clearMarker(outputPath)
    return successResult('curl', via.fellback, via.reason, integrity)
  }

  /**
   * curl 失败的终局收口：① 字节完整 → 成功；② 瞬时故障 → 退避后自动续传一次；
   * ③ 仍失败 → 定案失败（记录带落盘真相）。
   *
   * 自动续传恰好一次：重试调用发生在本函数体内，重试自身再失败直接落入 ③，
   * 不存在递归。重试复用本次运行的 planResume 结论 —— 旁车指纹在开工前已经与
   * 远端核对过，两次尝试之间远端资源不会变化，续传语义与首次尝试完全一致。
   */
  const settleCurlFailure = async (
    firstErr: unknown,
    via: { fellback: boolean; reason: string },
  ): Promise<SmartDownloadResult> => {
    // ① 先看磁盘（先于重试）：字节都全了，连接错误只是收尾噪声。
    const settled = await settleCompleteFromDisk(via)
    if (settled !== null) return settled

    let err = firstErr
    // ② 瞬时连接故障：退避后自动续传一次（Issue #21 建议 2）。等待进度保持
    //    当前百分比（note，不归零）—— 半包还在，当前进度就是真实进度。
    if (isTransientDownloadError(err)) {
      reporter.note(TRANSIENT_RETRY_NOTE)
      await delayAbortable(TRANSIENT_RETRY_BACKOFF_MS, signal)
      // 等待期间被取消 / 超时：按中止收口，不再开子进程。
      if (abortOutcome() !== 'failed') return await finishAborted(err)
      try {
        await downloadWithCurl(
          requestedUrl,
          outputPath,
          signal,
          reporter,
          resume,
          requestHeaders,
          ctx.maxBandwidthBytes,
          proxy,
        )
        return await finishCurlSuccess(AUTO_RESUME_DONE_MSG, via)
      } catch (retryErr) {
        if (abortOutcome() !== 'failed') return await finishAborted(retryErr)
        err = retryErr
        // 重试可能已经把字节送完才断（Issue #21 的原始形态）：再给磁盘核对一次机会。
        const retrySettled = await settleCompleteFromDisk(via)
        if (retrySettled !== null) return retrySettled
      }
    }

    // ③ 失败定案：保留 0.9.0 以来的文案规则（失败文案是**真正**抛出的那个错误），
    //    并把落盘事实补进记录。抛出的错误保持原样 —— 记录与结果里已经各有一份
    //    带落盘真相的文案，错误对象再包一层只会让测试与调用方更难匹配。
    const message = err instanceof Error ? err.message : String(err)
    const diskNote = describeDiskBytes()
    reporter.fail(diskNote === '' ? message : `${message}（${diskNote}）`)
    await reporter.awaitFlush()
    throw err
  }

  // 3. 决策：按文件大小与 aria2 可用性选择方式 / 并发
  const aria2Path = getAria2Path()
  // 第 4 个入参是**历史吞吐缓存**：P1-2 的读侧。必须在这里传进去 —— t24 之前漏了它，
  // 于是写入侧写了、读侧实现了，却从来没有人喂过数据，抬档在真实调用里一次都没发生过
  // （对外宣称的 P1「按历史吞吐抬档」随之完全失效）。
  // 键用 `requestedUrl`（镜像已解析后的地址）：缓存按主机 + 端口分桶，而写入侧
  // （recordObservedThroughput）用的也是同一个地址 —— 读写两边必须同键，否则永远命中不了。
  const decision = decide(probe, aria2Path !== null, {}, { url: requestedUrl })

  if (decision.method === 'aria2' && aria2Path) {
    // 4. aria2 路径（2.0.0 起默认 RPC 优先，spawn 为 daemon 层失败的后备）
    //
    // 降级矩阵（DSH_SMARTDL_ARIA2_RPC，详见 rpc-daemon.ts 的 aria2RpcMode）：
    // - auto（缺省）：RPC → daemon 层失败（起不来 / 失联）→ spawn 从 .aria2 控制
    //   文件断点接续一次 → 仍失败走 curl；
    // - on：RPC only —— daemon 层失败按 aria2 失败处理（走 curl，不再动 spawn），
    //   调试 RPC 路径用；
    // - off：spawn only（2.0.0 之前的行为）。
    // aria2 级下载错误（404 / 磁盘满等确定性错误）在两种模式下都直接走 curl：
    // spawn 重试同一个错误只会白费一遍 `-m 3` 内部重试。
    //
    // 这是 1.9.0 的既定设计，但 1.9.0–1.9.3 的两个 RPC 模块从未被 import（勘误见
    // CHANGELOG / rpc-daemon.ts 文件头）—— 2.0.0 在修复审计发现的三个隐患之后
    // 才接线：daemon 崩溃检测、secret 下 argv、pause/remove 的完成竞态。
    const runAria2 = async (): Promise<Aria2Observation | undefined> => {
      const mode = aria2RpcMode()
      const spawnDownload = (): Promise<Aria2Observation | undefined> =>
        downloadWithAria2(
          aria2Path,
          requestedUrl,
          outputPath,
          decision.concurrency,
          signal,
          reporter,
          // `resume` 必须显式传（1.2.0 修正）：此前这里漏传、走的是默认值
          // true，等于 `planResume()` 的结论对 aria2 完全不起作用。它至今
          // 没暴露成缺陷，只是因为「判定不能续传时必然先删掉本地半包」，
          // 于是 `-c` 恰好落在一个不存在的文件上 —— 这是巧合，不是设计。
          resume,
          requestHeaders,
          ctx.maxBandwidthBytes,
          proxy,
        )
      if (mode === 'off') return spawnDownload()
      try {
        return await downloadWithAria2Rpc({
          url: requestedUrl,
          outputPath,
          concurrency: decision.concurrency,
          signal,
          reporter,
          resume,
          headers: requestHeaders,
          maxDownloadLimitBytes: ctx.maxBandwidthBytes,
          proxy,
        })
      } catch (err) {
        // 暂停 / 取消是终态语义，不是「daemon 层失败」——原样上抛
        if (err instanceof DownloadPausedError || err instanceof DownloadCancelledError) throw err
        // auto 模式下只有 daemon 层失败才值得动用 spawn（.aria2 控制文件在盘上，
        // spawn 的 -c 会从断点接续）；aria2 级下载错误重试 spawn 没有意义
        if (err instanceof DaemonUnavailableError && mode === 'auto') {
          reporter.note('aria2 RPC daemon 不可用，回退 spawn 方式续传…')
          return spawnDownload()
        }
        throw err
      }
    }


    reporter.report(0, `启动 aria2（${decision.concurrency} 连接）…`)
    try {
      const observation = await runAria2()
      reporter.done()
      // 进度写盘已异步化（src/progress.ts），终态记录必须落盘后再返回，
      // 否则 download_status / 轨道一读取方会看到上一次的中间状态。
      await reporter.awaitFlush()
      const integrity = await assertIntegrity()
      clearMarker(outputPath)
      // 观测值写进吞吐缓存（P1-2 写入侧）：**放在完整性校验通过之后**。
      // 校验失败说明这次的字节不可信（服务器给了错误页 / 连接被截断），那种速度不代表
      // 这台主机的能力 —— 进中位数就是污染。
      recordObservedThroughput(requestedUrl, observation)
      return successResult('aria2', false, decision.reason, integrity)
    } catch (err) {
      const aria2Message = err instanceof Error ? err.message : String(err)
      // 取消与失败必须分开上报（1.0.0 修正）：二者在面板与
      // download_status 里是两个不同状态，混成一个会让用户以为「下载坏了」，
      // 而实际上是他自己按了取消。另外 signal 已经 abort 时再回退 curl
      // 只会立刻再失败一次，白白多跑一趟子进程；**超时同理** —— 回退等于把
      // 同一份等待再花一遍，因此超时也走这条「不回退」的路，只是终态记成失败。
      if (abortOutcome() !== 'failed') return await finishAborted(err)
      // 完整性校验失败**不**回退 curl（1.2.0 修正，见 IntegrityError）：
      // 产物已经落盘且内容不对，换一个下载器重下同一个地址不会改变结果。
      if (err instanceof IntegrityError) throw err
      // aria2 失败，降级到 curl
      reporter.report(0, 'aria2 失败，回退 curl…')
      // ⚠️ aria2 的半包不能被 curl 续传（1.9.3 实测坐实，改动前务必先读）：
      // aria2 分片写入 —— 未完成分片之间是零字节空洞，文件长度只反映写得最远的
      // 分片。实测：64MB 8 连接中途硬杀，落盘 92% 但内部有 35MB 空洞。curl 的
      // -C - 只看长度，接着这种半包续传会拼出「长度对、内容错」的文件，与 0.6.0
      // 的续传教训同类，且字节数校验拦不住（长度恰好对）。判据是 .aria2 控制
      // 文件的存在性：在 = aria2 真的写过分片，必须整体丢弃后全量重下（只有
      // aria2 能按分片续它，而走到回退说明 aria2 刚刚失败）；不在 = aria2 一个
      // 字节都没碰，磁盘上仍是 planResume 批准过的连续前缀，维持原 resume 决定。
      // 见 src/resume.ts 的 discardAria2Partial。
      let curlResume = resume
      if (hasAria2ControlFile(outputPath)) {
        discardAria2Partial(outputPath)
        curlResume = false
        // 此刻半包真的没了，0% 是准确值（与 note() 的「不归零」不冲突：
        // 那里保的是还在盘上的半包，这里删的就是半包）
        reporter.report(0, 'aria2 半包为分片写入（内部有空洞），curl 无法安全续传，已删除后全量重下')
      }
      // 必须传合并后的 signal：这里原来传的是 ctx.exec.signal，导致
      // 条目级取消与 timeoutMs 在 aria2 → curl 回退这一路径上完全失效。
      try {
        await downloadWithCurl(
          requestedUrl,
          outputPath,
          signal,
          reporter,
          curlResume,
          requestHeaders,
          ctx.maxBandwidthBytes,
          proxy,
        )
        return await finishCurlSuccess('下载完成（curl 回退）', {
          fellback: true,
          reason: `aria2 失败: ${aria2Message}`,
        })
      } catch (curlErr) {
        // 取消 → cancelled、超时 → failed（超时不是用户取消）；两者都不再回退。
        if (abortOutcome() !== 'failed') return await finishAborted(curlErr)
        // 失败文案必须是**真正**抛出的那个错误：curl 也失败时，用户要看到
        // 的是 curl 的失败原因；aria2 的原因已经在上面作为回退理由记录了。
        // 0.9.0 之前这里传的是 aria2Message，进度里写着 aria2 的错，抛出的
        // 却是 curlErr —— 排查时会对不上。终局收口（落盘核对 / 自动续传 /
        // 带落盘真相的失败定案）与 curl 直连路径共用同一条 settleCurlFailure。
        return await settleCurlFailure(curlErr, {
          fellback: true,
          reason: `aria2 失败: ${aria2Message}`,
        })
      }
    }
  }

  // 5. 决策为 curl（不支持 Range / 文件小 / aria2 缺失）
  reporter.report(0, `使用 curl：${decision.reason}`)
  try {
    await downloadWithCurl(
      requestedUrl,
      outputPath,
      signal,
      reporter,
      resume,
      requestHeaders,
      ctx.maxBandwidthBytes,
      proxy,
    )
    return await finishCurlSuccess('下载完成', {
      fellback: decision.fellback,
      reason: decision.reason,
    })
  } catch (err) {
    // 取消 → cancelled、超时 → failed（超时不是用户取消，见 finishAborted）
    if (abortOutcome() !== 'failed') return await finishAborted(err)
    return await settleCurlFailure(err, {
      fellback: decision.fellback,
      reason: decision.reason,
    })
  }
}

/**
 * 「批内连接预算」与「窗口宽度」的推导（1.7.0 起收口在 src/gate.ts）：
 *
 *   进程内连接预算 = 单条目最高档 × 2（= 16）
 *   闸门容量 = 预算 ÷ 单条目可能占用的连接数（每条 ≤ 8）→ 2
 *
 * 1.6.0 及之前，这条推导只约束**一批**（batchWindow）；1.7.0 起后台任务可以与
 * 前台调用并存，约束升级为**进程内** —— 所有条目开工前先拿全局闸门的槽位。
 * 容量与批内窗口是同一个数：没有后台任务时行为与 1.6.0 完全相同，有后台任务时
 * 「批内 + 后台」合计仍不越过连接预算。完整推导与「为什么是两倍」见 src/gate.ts。
 */

/**
 * 后台批量里「preflight 就不合格」的条目：补一条 failed 进度记录，不影响其余条目。
 *
 * 为什么需要它（与 cancelTarget 同一条理由）：批量「一条失败不影响其余」是既定
 * 语义，后台批量不能因为换了个启动方式就把它改成「一个坏条目否决整批」；但
 * reporter 在 preflight 之后才创建，直接开工会在轨道上凭空消失。这里为不合格的
 * 条目造一个独立 taskId（与 cancelTarget 同构），把拒绝原因写进终态。
 */
async function failTarget(target: DownloadItem, ctx: ItemContext, message: string): Promise<void> {
  const output = targetOutputPath(target)
  const taskId = makeTaskId()
  const request = buildRetryRequest(target, ctx)
  const reporter = new ProgressReporter(
    taskId,
    output,
    ctx.session,
    ctx.batchId,
    output === '' ? undefined : path.resolve(output),
    request,
  )
  reporter.fail(message)
  await reporter.awaitFlush()
}

/**
 * 后台启动单个条目（1.7.0）。
 *
 * 三个关键点：
 * - **exec 用独立的 controller**：工具调用的 exec.signal 在调用结束后的语义由宿主
 *   决定，而后台下载必须活过这次调用 —— 与 startRetry 同一套做法（1.6.0）。
 *   取消走管理端点的进程内注册表（registerRunningTask），与前台一致；
 * - **preflight 在启动前同步跑一遍**：非法入参在这里抛错（工具调用直接失败），
 *   而不是留下一个无声失败的后台任务；
 * - **返回前等第一条进度记录落盘**（onStarted 钩子 + awaitFlush）：保证
 *   `download_status(taskId)` 在调用返回后立即可查，而不是「查了个寂寞」。
 *   闸门被占满时条目还在排队，记录要等开工才出现 —— 这是排队语义，写进了参数说明。
 */
async function startBackgroundSingle(
  item: DownloadItem,
  ctx: ItemContext,
  outputArg: string | undefined,
): Promise<BackgroundSingleResult> {
  preflight(item, ctx)
  const taskId = makeTaskId()
  const controller = new AbortController()
  const exec: ToolExecutionContext = {
    signal: controller.signal,
    agent: { session: { header: { id: ctx.session.id, cwd: ctx.session.cwd } } },
  }
  const reporters: ProgressReporter[] = []
  void downloadOne(item, {
    ...ctx,
    exec,
    taskIdOverride: taskId,
    controller,
    onStarted: (reporter) => {
      reporters.push(reporter)
    },
  }).catch(() => {
    // 后台任务的失败已经写进进度记录（含 preflight 之后的每条失败路径）；
    // 这里再抛只会变成未处理的 rejection。
  })
  // setImmediate 跨过 downloadOne 的整条启动微任务链（preflight → 闸门 → reporter
  // → onStarted），之后 flush 才有东西可等。
  await new Promise<void>((resolve) => setImmediate(resolve))
  await Promise.all(reporters.map((reporter) => reporter.awaitFlush()))
  return {
    success: true,
    background: true,
    taskId,
    url: item.url,
    ...(outputArg === undefined ? {} : { output: path.resolve(outputArg) }),
  }
}

/**
 * 后台启动一批（1.7.0）。
 *
 * 与后台单条目同构，多一层「不合格条目落轨」：preflight 失败的条目补一条
 * failed 记录（见 failTarget），其余照常开工 —— 前台批量「一条失败不影响其余」
 * 的语义在后台同样成立。返回值只带批次 ID：条目的 taskId 在各条目开工时才生成，
 * 未开工的条目还没有 ID，给一个缺尾巴的列表等于谎报；`download_status(batchId)`
 * 是可靠的整批句柄。
 */
async function startBackgroundBatch(
  targets: DownloadTarget[],
  ctx: ItemContext,
  workers: number,
  batchId: string,
): Promise<BackgroundBatchResult> {
  const runnable: DownloadItem[] = []
  for (const target of targets) {
    try {
      preflight(target, ctx)
      runnable.push(target)
    } catch (err) {
      await failTarget(target, ctx, err instanceof Error ? err.message : String(err))
    }
  }
  const controller = new AbortController()
  const exec: ToolExecutionContext = {
    signal: controller.signal,
    agent: { session: { header: { id: ctx.session.id, cwd: ctx.session.cwd } } },
  }
  const reporters: ProgressReporter[] = []
  void runBatch(runnable, {
    ...ctx,
    exec,
    onStarted: (reporter) => {
      reporters.push(reporter)
    },
  }, workers).catch(() => {
    // 同 startBackgroundSingle：失败已落轨，不再向上抛。
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await Promise.all(reporters.map((reporter) => reporter.awaitFlush()))
  return { success: true, background: true, batch: batchId, count: targets.length }
}

/** 批量上限：与进度读取端的 MAX_STATUS_LIMIT 对齐，理由见 resolveTargets。 */
const MAX_BATCH_TARGETS = MAX_STATUS_LIMIT

/** url 与 targets 同时给出时的拒绝文案（固定文案，便于断言）。 */
const BOTH_URL_AND_TARGETS =
  '拒绝下载：url 与 targets 只能二选一 —— url 下载单个文件，targets 一次下载一批；两个都给会让「到底下了什么」有两种答案'

/** 两个都没给时的拒绝文案。 */
const NEITHER_URL_NOR_TARGETS =
  '拒绝下载：必须提供 url（下载单个文件）或 targets（一次下载一批）'

/** 批量被整批取消时，未完成条目的固定原因文案。 */
const BATCH_CANCELLED =
  '已取消：整批调用被取消，该条目未完成（已完成条目的结果不受影响）'

/**
 * 归一化本次调用的目标：单条目返回 { kind:'single' }，批量返回 { kind:'batch' }。
 *
 * 三条拒绝路径都在**发起任何请求之前**：同时给 url 与 targets、两个都不给、超过
 * 批量上限。为什么超限要显式拒绝而不是截断：download_status 一次最多只读 50 条
 * （MAX_STATUS_LIMIT），静默丢掉尾巴会让「下过了但查不到」变成无从解释的现象；
 * 分批同样是明确的选择，但由调用方决定分几批更合适。
 */
function resolveTargets(
  args: SmartDownloadArgs,
): { kind: 'single'; item: DownloadItem } | { kind: 'batch'; targets: DownloadTarget[] } {
  const hasUrl = args.url !== undefined
  const hasTargets = args.targets !== undefined
  if (hasUrl && hasTargets) throw new Error(BOTH_URL_AND_TARGETS)
  if (!hasUrl && !hasTargets) throw new Error(NEITHER_URL_NOR_TARGETS)
  if (!hasTargets) {
    return {
      kind: 'single',
      item: {
        url: args.url as string,
        output: args.output,
        sha256: args.sha256,
        checksum: args.checksum,
        expectedSize: args.expectedSize,
        ifExists: args.ifExists,
      },
    }
  }
  if (args.checksum !== undefined) {
    throw new Error(
      '拒绝下载：checksum 是单条目参数，不能与 targets 一起给；' +
        '请把摘要写进对应条目（targets[i].checksum），避免「这一批共用哪个摘要」的歧义',
    )
  }
  const targets = args.targets as DownloadTarget[]
  if (targets.length === 0) {
    throw new Error('拒绝下载：targets 是空数组 —— 要么给出至少一个条目，要么改用 url 下载单个文件')
  }
  if (targets.length > MAX_BATCH_TARGETS) {
    throw new Error(
      `拒绝下载：targets 有 ${targets.length} 条，超过单批上限 ${MAX_BATCH_TARGETS} 条` +
        '（进度读取端一次最多读这么多，再多就会「下过了但查不到」）。请拆成多批调用',
    )
  }
  return {
    kind: 'batch',
    targets: targets.map((target) => ({
      ...target,
      ifExists: target.ifExists ?? args.ifExists,
    })),
  }
}

/**
 * 解析带宽上限（字节/秒）。
 *
 * 接受裸字节数或 K / M / G 后缀（1024 进制），大小写不敏感。为什么不直接把
 * "2M" 交给 aria2 / curl：它们对非法值是**静默忽略**（命令行不报错、只是不限速），
 * 用户会以为限了速。因此这里严格校验，非法值在发起任何请求之前抛错。
 *
 * @param raw 调用方给的值（可能什么都不是）
 * @returns 字节/秒；未提供时返回 undefined（表示不限速）
 */
function parseMaxBandwidth(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const text = raw.trim()
  const match = /^(\d+)([KMGkmg]?)$/.exec(text)
  if (!match) {
    throw new Error(
      `拒绝下载：maxBandwidth 不是合法的带宽值（${JSON.stringify(raw)}）` +
        '；接受正整数加可选单位后缀（K/M/G，1024 进制），例如 "2M"、"500K"、"1500000"',
    )
  }
  const base = Number(match[1])
  const unit = (match[2] ?? '').toUpperCase()
  const factor = unit === 'K' ? 1024 : unit === 'M' ? 1024 * 1024 : unit === 'G' ? 1024 ** 3 : 1
  const bytes = base * factor
  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`拒绝下载：maxBandwidth 必须大于 0（${JSON.stringify(raw)}）`)
  }
  return bytes
}

/**
 * 单条目超时的下限：一秒以下的超时只会把正常下载误杀（探测 + 建连都不止这个量级）。
 */
const MIN_TIMEOUT_MS = 1_000

/**
 * 单条目超时的上限（保守上限）。
 *
 * 为什么定在 30 分钟：路线 A（D1）是同步调用，一个卡死的条目会占住一个批内并发位、
 * 并让整批调用一直不返回。30 分钟足够覆盖常见的大文件（1GB @ 1MB/s ≈ 17 分钟），
 * 而更长的等待说明用户需要「先返回、后台继续」的形态 —— 那个形态 D1 明确不做，
 * 所以宁可让它在这里失败，也不要挂住整个会话。
 */
const MAX_TIMEOUT_MS = 30 * 60 * 1000

/**
 * 超时的固定文案。
 *
 * 做成函数（而不是就地拼串）：同一句话会出现在两张进度轨道与逐条结果里，措辞一旦
 * 各写一份就会漂移，而它正是调用方判断「这条为什么没成功、要不要重跑」的依据。
 */
function describeTimeout(timeoutMs: number): string {
  return `下载超时：${timeoutMs}ms 内没有完成（已终止这一条；半包与旁车指纹保留，重跑会先核对同源再续传）`
}

/**
 * 超时专用的错误类型。
 *
 * 为什么不能靠文案区分：runBatch 要据此把这一条标成**失败**（超时不是用户取消，
 * 两者在面板上是两个状态），一旦改成匹配文案，某次措辞调整就会让它静默退化成「取消」。
 */
class DownloadTimeoutError extends Error {}

/**
 * 取消专用的错误类型（1.6.0）。
 *
 * 与超时同理：runBatch 必须把「用户取消」与「下载失败」分成两种结果，而
 * exec.signal 是整批共享的 —— 条目级取消（面板上点某一条的取消）不会让
 * exec.signal 变成 aborted，只靠那个信号判断会把取消误报成失败。
 */
// DownloadCancelledError 本体同样在 src/tasks.ts；此处不再重复定义。

/**
 * 暂停专用的错误类型（1.8.0）。
 *
/**
 * 解析单条目超时（毫秒）。
 *
 * 与 maxBandwidth 同一套做法：非法值在**发起任何请求之前**抛错 —— aria2 / curl 对
 * 非法参数是静默忽略的，交给它们等于「用户以为设了超时，其实没有」。
 * 为什么是闭区间而不是「大于 0 就行」：上限来自路线 A 的既有取舍（见 MAX_TIMEOUT_MS），
 * 下限挡住「把正常下载误杀」。
 *
 * @param raw 调用方给的值（可能什么都不是）
 * @returns 毫秒数；未提供时返回 undefined（表示不设超时）
 */
function parseTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new Error(
      `拒绝下载：timeoutMs 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 之间的整数毫秒（收到 ${JSON.stringify(raw)}）` +
        '；缺省表示不设超时（单个条目可能一直挂着，而路线 A 是同步调用，建议批量时显式传它）',
    )
  }
  return value
}

/**
 * 可中止的退避等待（1.9.3，自动续传用）。
 *
 * resolve 不代表「时间到了」，也可能代表「已中止」—— 调用方在等待结束后必须
 * 用 abortOutcome() 复核再继续，不能把 resolve 当成「可以开工」的信号。
 *
 * 为什么不用 timers/promises 的 AbortSignal-aware 计时器：那些方案在 abort 时
 * 以 **reject** 结束，调用方还得区分「超时拒绝」与「用户取消」两种拒绝；这里
 * 把中止折叠成普通 resolve，让「继续 / 收口」的判定全部收在 abortOutcome()
 * 一处（与探测、aria2、curl 三段的中止判定同一条规则）。
 */
function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    // 与进度落盘的等待计时器同一纪律：不阻止进程退出（见 progress.ts 的 timeoutAfter）
    timer.unref?.()
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 把一次 aria2 观测写进吞吐缓存（P1-2 的**写入侧**；读侧见 src/decision.ts 的 `decide`）。
 *
 * 什么时候写 —— 判定规则，逐条都有理由：
 *   - **只有下载成功**：调用点在完整性校验通过之后，失败 / 取消 / 超时的条目走不到这里
 *     （它们的字节没下完，那个「速度」不代表这台主机的能力，进中位数就是污染）；
 *   - **只有 aria2**：`cn`（实际有效连接数）是 aria2 摘要独有的字段，curl 路径拿不到它；
 *     curl 的进度解析也只给出百分比、没有字节速率 —— 硬要写就只能编一个数字，那不是观测；
 *   - **只有真的观测到速度**：`observation === undefined` 表示一次摘要都没解析出速度
 *     （下载太快、输出被改），没有数字可写。
 *
 * 为什么写失败不用在这里处理：`recordThroughput()` 内部吞掉所有异常（与 `writeMarker()`
 * 同构）—— 缓存是优化而不是功能，目录只读 / 磁盘满 / 记录损坏都不该让成功的下载变成失败。
 *
 * 这是 1.3.0 起**唯一**的写入点：t20 交付时缓存零调用点，本项把闭环补上。
 */
function recordObservedThroughput(url: string, observation: Aria2Observation | undefined): void {
  if (observation === undefined) return
  recordThroughput({
    url,
    throughput: observation.throughput,
    concurrency: observation.concurrency,
    cn: observation.cn,
  })
}

/**
 * 该条目最终会落到哪个路径（失败时也要答得出来，因此对非法 URL 兜底成空串）。
 *
 * 1.4.0：与单条目路径同样解析成**绝对路径**。理由不是风格统一，而是同一份
 * 「相对路径的含义取决于进程 cwd」的坑：批量结果里报相对路径、而实际落盘用的是
 * 绝对路径，调用方复制 `output` 去删除/打开时就会指到别的地方。
 * 兜底空串保持空串（`path.resolve('')` 会变成 cwd，那是个危险的“看起来有值”）。
 */
function targetOutputPath(target: DownloadItem): string {
  try {
    const raw = target.output ?? deriveFilenameFromUrl(target.url)
    return raw === '' ? '' : path.resolve(raw)
  } catch {
    return ''
  }
}

/** 把一次成功结果压成逐条结果。 */
function toItemResult(target: DownloadItem, value: SmartDownloadResult): BatchItemResult {
  return {
    url: target.url,
    // 最终路径可能来自 Content-Disposition / rename，不能再用入参重新推导，
    // 否则批量结果的 output 会指向一个从未落盘的文件。
    output: value.path,
    success: true,
    ...(value.method ? { method: value.method } : {}),
    path: value.path,
    ...(value.size !== undefined ? { size: value.size } : {}),
    ...(value.fellback ? { fellback: value.fellback } : {}),
    ...(value.reason ? { reason: value.reason } : {}),
    ...(value.verifySkipped ? { verifySkipped: value.verifySkipped } : {}),
    ...(value.sha256 ? { sha256: value.sha256 } : {}),
    ...(value.checksum ? { checksum: value.checksum } : {}),
    ...(value.checksumAlgorithm ? { checksumAlgorithm: value.checksumAlgorithm } : {}),
    ...(value.skipped ? { skipped: value.skipped } : {}),
    ...(value.diskCheckSkipped ? { diskCheckSkipped: value.diskCheckSkipped } : {}),
    ...(value.requestedUrl ? { requestedUrl: value.requestedUrl } : {}),
    ...(value.mirrored ? { mirrored: value.mirrored } : {}),
    ...(value.mirror ? { mirror: value.mirror } : {}),
    ...(value.mirrorSkipped ? { mirrorSkipped: value.mirrorSkipped } : {}),
    ...(value.proxy ? { proxy: value.proxy } : {}),
  }
}

/** 把一次失败压成逐条结果（原因逐条可见，这是 D4=② 的全部意义）。 */
function toFailedItem(target: DownloadItem, message: string, cancelled: boolean): BatchItemResult {
  return {
    url: target.url,
    output: targetOutputPath(target),
    success: false,
    ...(cancelled ? { cancelled: true } : {}),
    error: message,
  }
}

/**
 * 未开工的条目被整批取消时补一条取消记录。
 *
 * 为什么要为「还没开始」的条目也写进度：不写的话它在两条轨道上都不存在，面板与
 * download_status 只能看到「这一批里有 3 条，另外 2 条去哪了」—— 取消的条目恰恰是
 * 最需要被看见的（与 1.0.0 把取消和失败分开上报是同一条理由）。
 */
async function cancelTarget(target: DownloadItem, ctx: ItemContext): Promise<BatchItemResult> {
  const output = targetOutputPath(target)
  // 未开工的条目也要能定位到产物：这里同样把路径解析成绝对路径再交给 reporter
  // （它只接受绝对路径，相对路径会被忽略）。`output` 可能是空串（URL 非法），
  // 那种情况下不传，记录里就不会出现 outPath —— 管理端点据此只允许「删除记录」。
  const taskId = makeTaskId()
  const request = buildRetryRequest(target, ctx)
  const reporter = new ProgressReporter(
    taskId,
    output,
    ctx.session,
    ctx.batchId,
    output === '' ? undefined : path.resolve(output),
    request,
  )
  reporter.cancel()
  await reporter.awaitFlush()
  return toFailedItem(target, BATCH_CANCELLED, true)
}

/**
 * 批量编排：滑动窗口并发，逐条收集结果。
 *
 * 为什么是滑动窗口而不是「固定分成 N 组」：组里最慢的一条会拖住整组，而批量里各
 * 条目耗时天然差很多（小文件与大文件混在一起）。窗口让空闲的并发位立刻接上下一条。
 *
 * 失败不进 throw：除「入参不合法」（在 execute 里已经抛过）之外，任何单条失败都
 * 只影响它自己那一行结果。已完成条目的结果永远不会被改成失败。
 */
async function runBatch(
  targets: DownloadTarget[],
  ctx: ItemContext,
  limit: number,
): Promise<BatchItemResult[]> {
  const results: BatchItemResult[] = new Array(targets.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= targets.length) return
      const target = targets[index] as DownloadItem
      // 整批已取消：不再开工，但必须留下「这条被取消」的记录（见 cancelTarget）
      if (ctx.exec.signal.aborted) {
        results[index] = await cancelTarget(target, ctx)
        continue
      }
      try {
        results[index] = toItemResult(target, await downloadOne(target, ctx))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // 与单条目路径的中止判定同语义：signal 已 abort 时这条是「取消」而不是
        // 「失败」，不能混成一个状态。**超时例外**：它只终止这一条、整批信号并没有
        // abort，因此必须记成失败（用户没有按取消）。**暂停例外同理**：暂停的
        // 那一条记 paused，既不是取消也不是失败（1.8.0）。
        if (err instanceof DownloadPausedError) {
          results[index] = { ...toFailedItem(target, message, false), paused: true }
          continue
        }
        const cancelled =
          err instanceof DownloadTimeoutError
            ? false
            : err instanceof DownloadCancelledError || ctx.exec.signal.aborted
        results[index] = toFailedItem(target, message, cancelled)
      }
    }
  }
  const workers = Math.max(1, Math.min(limit, targets.length))
  await Promise.all(Array.from({ length: workers }, worker))
  return results
}

/**
 * 从面板重试一条已结束（failed / cancelled）的任务（1.6.0）。
 *
 * 关键取舍：
 * - **复用原 taskId**：面板按 id 渲染行，换一个新 id 会让「重试的那一条」变成
 *   列表里的另一条记录，用户看到的是重复项而不是原地刷新；
 * - **不携带原请求头**：任务文件里从不保存 Authorization / Cookie（见 tasks.ts
 *   文件头），所以重试是一个「干净」的请求。需要鉴权的地址会因此失败 —— 这是
 *   刻意的安全取舍，UI 与 README 都写明了；
 * - **后台启动**：这里返回 `started:true` 表示已经开始跑，不等待下载完成。
 *   RPC 是给面板按钮用的，不能把一次几十分钟的下载挂在 HTTP 请求上。
 *
 * 失败原因用固定的 `reason` 枚举表达（running / unknown / not-retryable /
 * no-request），客户端据此给不同文案，而不是只显示一句「失败」。
 */
export function startRetry(
  taskId: string,
  session?: ProgressSession,
): RetryStartResult {
  if (!isSafeTaskId(taskId)) {
    return { started: false, taskId, reason: 'unknown' }
  }
  if (isRunning(taskId)) {
    return { started: false, taskId, reason: 'running' }
  }
  const task = readDownloadStatus(1, taskId, session).tasks[0]
  if (!task) return { started: false, taskId, reason: 'unknown' }
  // paused（1.8.0）与 failed / cancelled 同列：继续 = 在原记录上从断点重新发起，
  // 复用与失败重试完全相同的一条代码路径（planResume 指纹核对兜底）。
  if (task.status !== 'failed' && task.status !== 'cancelled' && task.status !== 'paused') {
    // running 的豁免（1.9.3）：不在本进程注册表（isRunning 已在上面排除）
    // 且记录超过阈值没有更新 —— 这是宿主中断留下的残迹（或共享 DSH_HOME 的
    // 另一个实例没来得及被启动清扫覆盖），重试 = 从半包继续，与 failed 的
    // 续传完全同一条路径；没过期的 running 才是真的还在跑。
    const staleRunning =
      task.status === 'running' &&
      !isRunning(taskId) &&
      Date.now() - task.updatedAt > STALE_RUNNING_RECORD_MS
    if (!staleRunning) return { started: false, taskId, reason: 'not-retryable' }
  }
  const record = readTaskRecord(taskId, session)
  const request = parseRetryRequest(record?.request, task.outPath)
  if (!request) return { started: false, taskId, reason: 'no-request' }
  if (!checkDownloadUrl(request.url).ok) {
    return { started: false, taskId, reason: 'not-retryable' }
  }
  // 摘要在这里先校验：parseRetryRequest 只保证字段形状，不保证摘要是合法摘要。
  // 否则会出现「返回 started:true，随后立刻在 downloadOne 里同步失败，而记录
  // 还是旧的那条」—— 用户点了一次重试，什么都没发生。
  if (request.sha256 !== undefined && !normalizeSha256(request.sha256)) {
    return { started: false, taskId, reason: 'not-retryable' }
  }
  if (request.checksum !== undefined && !normalizeChecksum(request.checksum)) {
    return { started: false, taskId, reason: 'not-retryable' }
  }
  // 代理（1.7.0）与摘要同一套纪律：记录里的 proxy 形状上像就行了吗？不 ——
  // 非法代理开跑必然失败，而失败会写进这条任务记录，看起来像「服务器坏了」。
  // 在这里提前判 not-retryable，与摘要的预校验同一条理由。
  if (request.proxy !== undefined && !checkProxyParam(request.proxy).ok) {
    return { started: false, taskId, reason: 'not-retryable' }
  }

  const output = request.output ?? (task.outPath !== '' ? task.outPath : undefined)
  const item: DownloadItem = {
    url: request.url,
    ...(output === undefined ? {} : { output }),
    ...(request.sha256 === undefined ? {} : { sha256: request.sha256 }),
    ...(request.checksum === undefined ? {} : { checksum: request.checksum }),
    // expectedSize 必须跟走（1.9.3 修正）：parseRetryRequest 持久化了它、
    // RetryRequest 的类型注释也写着「重试时同样参与字节数校验」，但这里此前
    // 没带上 —— 从管理器重试一条带 expectedSize 的任务会静默失去字节数校验
    // （以及 2c-0 的远端长度对账），与首次下载的校验强度不一致。
    ...(request.expectedSize === undefined ? {} : { expectedSize: request.expectedSize }),
    ...(request.ifExists === undefined ? {} : { ifExists: request.ifExists }),
  }
  const controller = new AbortController()
  const exec: ToolExecutionContext = {
    signal: controller.signal,
    agent: {
      session: {
        header: { id: session?.id, cwd: session?.cwd },
      },
    },
  }
  void downloadOne(item, {
    exec,
    session: session ?? {},
    batchId: request.batchId ?? makeBatchId(),
    mirror: request.mirror,
    proxyParam: request.proxy,
    maxBandwidthBytes: request.maxBandwidthBytes,
    timeoutMs: request.timeoutMs,
    taskIdOverride: taskId,
    controller,
    request,
  }).catch(() => {
    // 后台任务的失败已经写进进度记录；这里再抛只会变成未处理的 rejection。
  })
  return { started: true, taskId }
}
