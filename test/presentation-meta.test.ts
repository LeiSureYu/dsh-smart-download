/**
 * `output.presentationMeta` 的结构契约（DSH 0.3.0）。
 *
 * 0.3.0 的官方工具卡只认「原始参数 + 结果 content + presentationMeta」，
 * 不再解析 `render` 的英文文案。这里锁住两件事：
 *
 * 1. 两个工具都必须提供 `presentationMeta` —— 缺了它，0.3 的卡片会退化成一坨文本；
 * 2. 投影里的键是**稳定契约**：客户端 toolview 直接按这些键取值，键名漂移
 *    不会报错，只会让卡片静默变空。因此这里按形态逐字段断言，而不是「有对象就行」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/index.js'

interface RegisteredTool {
  name: string
  output: {
    presentationMeta?: (args: unknown, value: unknown) => Record<string, unknown>
  }
}

/** 用桩 ctx 取出插件注册的工具定义（与 execute.test.ts 同一套最小 ctx）。 */
function loadTools(): RegisteredTool[] {
  const tools: RegisteredTool[] = []
  const ctx = {
    tools: {
      register: (tool: RegisteredTool) => {
        tools.push(tool)
      },
    },
    inject: () => undefined,
  }
  apply(ctx as never)
  return tools
}

function metaOf(name: string): (args: unknown, value: unknown) => Record<string, unknown> {
  const tool = loadTools().find((item) => item.name === name)
  assert.ok(tool, `应注册 ${name}`)
  assert.equal(typeof tool.output.presentationMeta, 'function', `${name} 必须提供 presentationMeta`)
  return tool.output.presentationMeta as (args: unknown, value: unknown) => Record<string, unknown>
}

const DOWNLOAD_ARGS = { url: 'https://example.com/releases/tool-1.4.0.zip' }
/** 跨平台落盘路径：本用例要断言「从路径取 basename」，不能写死 Windows 分隔符。 */
const OUT_PATH = process.platform === 'win32'
  ? 'D:\\Downloads\\tool-1.4.0.zip'
  : '/tmp/tool-1.4.0.zip'
const OUT_NAME = 'tool-1.4.0.zip'

test('presentationMeta: 单条成功 -> 文件名、路径、大小、方式', () => {
  const meta = metaOf('smart_download')(DOWNLOAD_ARGS, {
    success: true,
    path: OUT_PATH,
    method: 'aria2',
    size: 123456,
    fellback: false,
    requestedUrl: DOWNLOAD_ARGS.url,
    mirrored: false,
  })
  assert.deepEqual(meta, {
    kind: 'download',
    status: 'success',
    name: OUT_NAME,
    path: OUT_PATH,
    size: 123456,
    method: 'aria2',
  })
})

test('presentationMeta: 失败与跳过是两种状态，不混成 success=false', () => {
  const failed = metaOf('smart_download')(DOWNLOAD_ARGS, {
    success: false,
    path: OUT_PATH,
    fellback: false,
    requestedUrl: DOWNLOAD_ARGS.url,
    mirrored: false,
  })
  assert.equal(failed.status, 'failed')

  const skipped = metaOf('smart_download')(DOWNLOAD_ARGS, {
    success: true,
    path: OUT_PATH,
    fellback: false,
    skipped: true,
    requestedUrl: DOWNLOAD_ARGS.url,
    mirrored: false,
  })
  assert.equal(skipped.status, 'skipped')
})

test('presentationMeta: sha256 通过时带上摘要（卡片据此显示「已校验」）', () => {
  const meta = metaOf('smart_download')(DOWNLOAD_ARGS, {
    success: true,
    path: '/tmp/tool.zip',
    method: 'curl',
    sha256: 'a'.repeat(64),
    fellback: false,
    requestedUrl: DOWNLOAD_ARGS.url,
    mirrored: false,
  })
  assert.equal(meta.sha256, 'a'.repeat(64))
})

test('presentationMeta: 后台单条 -> taskId；后台批量 -> batch + count', () => {
  const single = metaOf('smart_download')(DOWNLOAD_ARGS, {
    success: true,
    background: true,
    taskId: 'task-42',
    url: DOWNLOAD_ARGS.url,
  })
  assert.deepEqual(single, {
    kind: 'download',
    status: 'background',
    name: 'tool-1.4.0.zip',
    taskId: 'task-42',
  })

  const batch = metaOf('smart_download')(
    { targets: [{ url: DOWNLOAD_ARGS.url }, { url: 'https://example.com/b.zip' }] },
    { success: true, background: true, batch: 'batch-7', count: 2 },
  )
  assert.deepEqual(batch, {
    kind: 'download',
    status: 'background',
    batch: 'batch-7',
    count: 2,
  })
})

test('presentationMeta: 前台批量 -> 成功/失败/取消三档计数', () => {
  const meta = metaOf('smart_download')(
    { targets: [{ url: DOWNLOAD_ARGS.url }, { url: 'https://example.com/b.zip' }] },
    {
      results: [
        { url: DOWNLOAD_ARGS.url, output: '/tmp/a.zip', success: true },
        { url: 'https://example.com/b.zip', output: '/tmp/b.zip', success: false },
      ],
      succeeded: 1,
      failed: 1,
      cancelled: 0,
    },
  )
  assert.equal(meta.status, 'batch')
  assert.equal(meta.count, 2)
  assert.equal(meta.succeeded, 1)
  assert.equal(meta.failed, 1)
  assert.equal(meta.cancelled, 0)
})

test('presentationMeta: 状态查询只投影前 5 条，空字段不落库', () => {
  const tasks = Array.from({ length: 7 }, (_, index) => ({
    id: `t${index}`,
    name: `file-${index}.bin`,
    pct: index * 10,
    status: index === 6 ? 'failed' : 'running',
    spd: index === 0 ? undefined : '1.2MiB/s',
    size: index === 0 ? undefined : 1024 * (index + 1),
  }))
  const meta = metaOf('download_status')({}, { total: 7, ok: 3, tasks })

  assert.equal(meta.kind, 'status')
  assert.equal(meta.total, 7)
  assert.equal(meta.ok, 3)
  const projected = meta.tasks as Array<Record<string, unknown>>
  assert.equal(projected.length, 5, '只投影前 5 条，完整清单仍在工具文本里')
  assert.deepEqual(projected[0], {
    id: 't0',
    name: 'file-0.bin',
    pct: 0,
    status: 'running',
  })
  assert.equal(projected[1]?.spd, '1.2MiB/s')
  assert.equal(projected[1]?.size, 2048)
})
