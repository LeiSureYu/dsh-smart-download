/**
 * 清单兼容性测试：把「插件在 DSH 0.2.0 上不会被前置检查拒绝」这件事
 * 变成可执行的断言，而不是只写在文档里的一句话。
 *
 * 背景：DSH 0.2.0 起，装载一个 bundle 前会先检查它声明的 `peerDependencies`
 * 里所有 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 范围是否匹配当前运行时版本；
 * 不匹配的 **bundle 会被整层跳过**（`skipping profile bundle`），插件一行都不加载。
 * 也就是说：范围写错 = 插件静默消失，`dsh plugin add` 还会在 pnpm 之前直接拒绝。
 *
 * 因此这里断言的是**正向信号**：拿真实的运行时版本去比，必须匹配。
 * 只断言「范围字符串长什么样」是不够的 —— 那样写错了照样绿。
 *
 * 不引入 semver 依赖：DSH 只发布预发布版，下面的比较器专门按
 * 「预发布段逐段比较、且 `-0` 排在正式版之前」的规则实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)

interface Pkg {
  scripts?: Record<string, string>
  version: string
  main?: string
  engines?: Record<string, string>
  dsh?: {
    manifestVersion?: number
    bundle?: { patch?: string | string[] }
    client?: { platform?: string; inject?: string[]; external?: string[] }
  }
  peerDependencies?: Record<string, string>
}

const pkg = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf-8'),
) as Pkg

/** 0.2.0 的运行时版本，也是 DSH 0.2.0 桌面版实际报告的版本。 */
const RUNTIME_0_2_0 = '0.2.0-rc.2'

/** 0.3.0 的运行时版本；0.3 分支必须与 0.2 并行保留。 */
const RUNTIME_0_3_0 = '0.3.0-rc.1'

/** DSH 0.4.0 桌面版当前报告的运行时版本；0.4 分支起始于 alpha.1。 */
const RUNTIME_0_4_0 = '0.4.0-alpha.1'

type Parsed = { nums: [number, number, number]; pre: string[] }

function parse(v: string): Parsed {
  const [core, ...rest] = v.split('-')
  const nums = core.split('.').map((n) => Number(n))
  assert.equal(nums.length, 3, `版本号必须是 x.y.z：${v}`)
  assert.ok(
    nums.every((n) => Number.isInteger(n) && n >= 0),
    `版本号段必须是整数：${v}`,
  )
  return {
    nums: [nums[0], nums[1], nums[2]],
    pre: rest.length > 0 ? rest.join('-').split('.') : [],
  }
}

/** 语义化版本比较：正式版 > 同号预发布版；预发布段逐段比较（数字按数值）。 */
function cmp(a: Parsed, b: Parsed): number {
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1
    if (nx) return -1
    if (ny) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * 判断版本是否落在 DSH 那种 `||` 分隔的元组范围里。
 * 每个元组由若干比较符子句组成，子句之间是「与」，元组之间是「或」。
 */
function satisfies(version: string, range: string): boolean {
  const v = parse(version)
  return range.split('||').some((tuple) => {
    const clauses = tuple.trim().split(/\s+/).filter(Boolean)
    assert.ok(clauses.length > 0, `空的范围元组：${range}`)
    return clauses.every((clause) => {
      const m = /^(>=|<=|>|<|=)?(.+)$/.exec(clause)
      assert.ok(m, `无法解析的范围子句：${clause}`)
      const op = m[1] ?? '='
      const c = cmp(v, parse(m[2]))
      if (op === '>=') return c >= 0
      if (op === '>') return c > 0
      if (op === '<=') return c <= 0
      if (op === '<') return c < 0
      return c === 0
    })
  })
}

// ── 比较器自身的正向断言：先证明它会判否，再看它判是 ──────────────────────────

test('compat: 版本比较器本身能区分预发布与正式版', () => {
  // 若比较器永远返回 true，下面这些断言会失败 —— 这是防止测试自己退化成空壳
  const range = '>=0.2.0-rc.1 <0.3.0-0'
  assert.equal(satisfies('0.2.0-rc.1', range), true)
  assert.equal(satisfies('0.2.0-rc.2', range), true)
  assert.equal(satisfies('0.2.0', range), true)
  assert.equal(satisfies('0.2.9', range), true)
  assert.equal(satisfies('0.3.0-0', range), false) // 上界是排他
  assert.equal(satisfies('0.1.9', range), false)
  // 关键语义：0.2.0-rc.2 < 0.2.0，正式版必须也能被 <0.3.0-0 放进来
  assert.equal(cmp(parse('0.2.0-rc.2'), parse('0.2.0')) < 0, true)
})

// ── 清单本身 ────────────────────────────────────────────────────────────────

test('compat: dsh.manifestVersion 声明为 1', () => {
  assert.equal(pkg.dsh?.manifestVersion, 1)
})

test('compat: engines.dsh 声明了兼容范围（纯声明，不参与前置检查）', () => {
  const range = pkg.engines?.dsh
  assert.ok(typeof range === 'string' && range.length > 0, '缺少 engines.dsh')
  // 声明应当覆盖当前运行时，否则这份声明就是错的
  assert.equal(
    satisfies(RUNTIME_0_2_0, range),
    true,
    `engines.dsh 未覆盖 ${RUNTIME_0_2_0}：${range}`,
  )
  assert.equal(
    satisfies(RUNTIME_0_3_0, range),
    true,
    `engines.dsh 未覆盖 ${RUNTIME_0_3_0}：${range}`,
  )
  assert.equal(
    satisfies(RUNTIME_0_4_0, range),
    true,
    `engines.dsh 未覆盖 ${RUNTIME_0_4_0}：${range}`,
  )
})

test('compat: 每个 @deepseek-ai/dsh* peer 范围都放行 0.2.0-rc.2', () => {
  const peers = pkg.peerDependencies ?? {}
  const dshPeers = Object.entries(peers).filter(
    ([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'),
  )
  // 下限保护：这条断言必须真的检查到了包，否则改名后会自动变成空检查
  assert.ok(
    dshPeers.length >= 4,
    `应至少有 4 个 @deepseek-ai/dsh* peer，实际 ${dshPeers.length}`,
  )
  for (const [name, range] of dshPeers) {
    assert.equal(
      satisfies(RUNTIME_0_2_0, range),
      true,
      `${name} 的范围未覆盖 ${RUNTIME_0_2_0}：${range}`,
    )
  }
})

test('compat: peer 范围同时覆盖 0.1.7 / 0.1.8 / 0.2.x / 0.3.x / 0.4.x 五个分支', () => {
  const peers = pkg.peerDependencies ?? {}
  const dshPeers = Object.entries(peers).filter(([name]) =>
    name.startsWith('@deepseek-ai/dsh-'),
  )
  const cases = [
    '0.1.7-rc.1',
    '0.1.8-rc.1',
    '0.2.0-rc.1',
    '0.2.0',
    '0.2.5',
    '0.3.0-rc.1',
    '0.3.0',
    '0.3.5',
    '0.4.0-alpha.1',
    '0.4.0',
    '0.4.5',
  ]
  for (const [name, range] of dshPeers) {
    for (const v of cases) {
      assert.equal(satisfies(v, range), true, `${name} 未覆盖 ${v}：${range}`)
    }
    // 下个预发布分支必须是明确排除的，否则「不兼容」这件事被无意中承诺掉了
    assert.equal(satisfies('0.5.0-0', range), false, `${name} 意外放行 0.5.0-0`)
  }
})

test('compat: 客户端清单只用平台基线，不额外声明 external', () => {
  // 桌面版与 web profile 都按 platform: 'web' 消费客户端脚本；
  // 客户端脚本唯一的 require('react') 属于平台基线，无需写进 external。
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.dsh?.client?.external, undefined)
  // 正向断言：客户端脚本用到的每个命名空间都必须**在清单里声明** ——
  // 光在代码里写 `inject: ['remote.session', 'layout']` 不够，manifest 才决定
  // 插件能不能拿到它们。漏声明时 ctx.remote.session 是 undefined，
  // 「在文件夹中显示」会静默失败（用户实机反馈的正是这个）。
  const inject = pkg.dsh?.client?.inject ?? []
  for (const needed of [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-ui-slots',
    // remote.session 的两半：客户端代理 + 宿主服务
    // remotes 自己依赖 gateway（它的 inject 里声明了，且 immediately:true）
    '@deepseek-ai/dsh-api-gateway',
    '@deepseek-ai/dsh-api-remotes',
    '@deepseek-ai/dsh-api-session-controller',
    // 0.4.0 的「在文件夹中显示」走 remote:desktopFiles（open action reveal），
    // 该命名空间由 workspace-files 的客户端模块挂载
    '@deepseek-ai/dsh-api-workspace-files',
    // ctx.layout.selectPanel（面板开合）
    '@deepseek-ai/dsh-client-ui-layout',
  ]) {
    assert.ok(
      inject.includes(needed),
      `客户端清单必须声明 ${needed}：代码里用到的命名空间靠 manifest 才能拿到`,
    )
  }
})

test('compat: 从 Git 仓库地址安装无需构建脚本，dist 已在仓库里', () => {
  // DSH 0.2.0 自带 pnpm 11，git 依赖一旦有 prepare 就会被
  // ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED 拒绝；而 allowBuilds 的 key 是
  // `<name>@git+<url>#<commit-sha>`，用户无法预先填写，批准这条路走不通。
  // 所以从仓库地址安装不能依赖 prepare，dist/ 必须提交进仓库。
  const scripts = pkg.scripts ?? {}
  assert.equal(scripts.prepare, undefined)
  // 发布时仍然要构建，否则 tarball 里会是旧的 dist
  assert.ok(typeof scripts.prepublishOnly === 'string')
  assert.ok(scripts.prepublishOnly.includes('build'))
  // 正向断言：main 指向的产物在仓库里真实存在，装完即可加载
  const main = pkg.main
  assert.ok(typeof main === 'string' && main.length > 0)
  assert.ok(existsSync(resolve(root, main)), `main 指向的文件不存在：${main}`)
  // 构建入口本身也要存在，否则重新构建无从谈起
  assert.ok(typeof scripts.build === 'string' && scripts.build.includes('tsc'))
})

test('compat: bundle patch 仍然指向仓库里的 cordis.patch.yml', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
})

test('发布包内容：只带面向用户的文件，内部规划/评审文档不随包发出', () => {
  // 用 npm **自己的**打包结果做断言，而不是只检查 `files` 字段：
  // 到底会发出哪些文件由 npm 的匹配规则决定，只有真 pack 一次才知道。
  //
  // 为什么是单串命令而不是 `spawnSync('npm', [args], { shell })`（1.7.0 收口）：
  // Node 24 起「args 数组 + shell: true」触发 DEP0190 弃用告警（参数不被转义、
  // 只做拼接）。这里改传**单个命令字符串** —— 参数全是本测试写死的字面量、
  // 没有任何用户输入，拼接没有注入面；POSIX 走 /bin/sh、Windows 走 cmd.exe，
  // npm（.cmd）两者都能找到。
  const out = spawnSync('npm pack --dry-run --json', {
    cwd: root,
    encoding: 'utf8',
    // 单串命令必须配 shell: true —— POSIX 上不写 shell 会把整串当成一个
    // 可执行文件名（spike #5.5 在 ubuntu 上实测 ENOENT）。shell 下参数全是
    // 本测试写死的字面量，无注入面；POSIX 走 /bin/sh、Windows 走 cmd.exe，
    // npm 两者都能找到。
    shell: true,
  })
  assert.equal(out.status, 0, `npm pack --dry-run 失败：${out.stderr || out.error?.message || ''}`)
  // npm 11 的 `--json` 顶层是**数组**，npm 12 改成**按包名索引的对象** —— 两种都接受。
  // 为什么必须兼容：CI 的 publish job 会 `npm install -g npm@latest`，check job 用 runner
  // 自带的版本，同一份代码要同时面对两个大版本（v1.4.1 就是这样在 publish job 上挂的）。
  // 形状都不认识时**明确失败**，绝不静默当成「空清单」—— 那会让下面的断言恒真。
  const raw = out.stdout.slice(Math.max(0, out.stdout.search(/[[{]/)))
  const parsed: unknown = JSON.parse(raw)
  const entry = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed as object)[0]) as
    | { files?: Array<{ path: string }> }
    | undefined
  assert.ok(
    entry && Array.isArray(entry.files),
    `npm pack --json 的输出形状不认识（顶层是 ${Array.isArray(parsed) ? '数组' : typeof parsed}）`,
  )
  const paths = entry.files.map((f) => f.path)

  // 正向：该在的必须在（用户装完要能加载、要能看到说明）
  for (const required of [
    'dist/index.js',
    'dist/client.js',
    'dist/rpc.js',
    'cordis.patch.yml',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
  ]) {
    assert.ok(paths.includes(required), `发布包必须包含 ${required}`)
  }
  // 面向用户的文档要一起发（README 里引用了它们）
  for (const doc of [
    'docs/ARCHITECTURE.md',
    'docs/COMPATIBILITY.md',
    'docs/SECURITY.md',
    'docs/TROUBLESHOOTING.md',
  ]) {
    assert.ok(paths.includes(doc), `面向用户的文档必须包含 ${doc}`)
  }

  // 反向：内部工作记录（规划 / 评审 / 调研 / 验证 / 路线图）一律不得出现 ——
  // 它们是开发过程记录，用户不需要，白占几百 KB。
  const internal = paths.filter((p) => /^docs\/(PLAN|REVIEW|SPIKE|VERIFY|ROADMAP)/.test(p))
  assert.deepEqual(internal, [], `内部规划/评审文档不得随包发布：${internal.join('、')}`)
})