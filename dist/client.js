/**
 * dsh-smart-dl — browser half.
 *
 * A frame-wide progress pill in the `shell.overlay` list slot: it polls the
 * Host RPC endpoint `smartdl.status` (registered by `src/rpc.ts`) and renders
 * the live state of the downloads started by `smart_download`.
 *
 * This file is a CLASSIC script, not an ES module: the DSH web shell loads
 * plugin bundles through `window.__ModuleLoader__.load({ id, factory })` and
 * hands the factory a `require` restricted to the shipped module whitelist
 * (react, react/jsx-runtime, ...). It is copied verbatim into `dist/` by the
 * build script — no bundler, no JSX (plain `React.createElement`).
 */
window.__ModuleLoader__.load({
	id: '@leisureyu/dsh-smart-dl',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
		const react = require('react');

		/** Dictionary namespace owned by this plugin. */
		const NS = 'smartdl';
		/** Shared API carrier path; must match `API_PATH` in src/rpc.ts. */
		const API_PATH = '/api';
		/** Endpoint owned by src/rpc.ts. */
		const STATUS_ENDPOINT = 'smartdl.status';
		/**
		 * Endpoint owned by src/rpc.ts (t31): the download manager's read/write face.
		 *
		 * One endpoint with an `op` discriminator, exactly like the design note in
		 * `docs/PLAN-DLMANAGER.md` §4.3 — a second endpoint name would buy nothing
		 * and double the route surface. Ops: `inspect` (does the file still exist,
		 * and is it still the one we downloaded), `forget` (drop the record),
		 * `delete` (drop the record and, when confirmed, the file too).
		 */
		const MANAGE_ENDPOINT = 'smartdl.manage';
		/**
		 * Sidebar entry + main-panel id.
		 *
		 * Deliberately namespaced: `plugins` / `settings` are the Host's own panel
		 * ids, and `main` is a **keyed** slot — a collision would either throw on
		 * `selectPanel` or silently replace someone else's page.
		 */
		const PANEL_ID = 'smartdl.downloads';
		/**
		 * How many tasks the pill asks for.
		 *
		 * 50 = the Host's `MAX_STATUS_LIMIT` (src/status.ts): asking for more is
		 * silently clamped there, so a larger number here would only look like it
		 * did something. A batch call (路线 A) can finish more than 5 tasks in one
		 * turn, and the point of stopping at 5 was that the panel could not show
		 * more than a handful — the panel now caps its own height and scrolls,
		 * so the request no longer has to be the thing that hides tasks.
		 */
		const STATUS_LIMIT = 50;
		/** Poll cadence while the panel is mounted. */
		const POLL_INTERVAL_MS = 2000;
		/**
		 * 官方 0.3 设计 token 的本地别名。
		 *
		 * DSH 0.3 把视觉语言收成了一套 token（圆角 xs/sm/md/lg/xl/panel，阴影
		 * lv1/lv2/lv3，交互填充与语义色）。插件的客户端 bundle 只能 require
		 * react，不能引 `@deepseek-ai/dsh-client-ui-primitives`，所以这里只读取
		 * 宿主已经挂在 :root 上的 CSS 变量 —— 不自己发明数值，也不假设主题明暗。
		 * 每个 var() 都带一个 0.2 时代的兜底值：老宿主没有这些 token 时，
		 * 面板仍按原来的样子渲染，不会变成一堆空值。
		 */
		const RADIUS_XS = 'var(--dsw-radius-xs, 4px)';
		const RADIUS_SM = 'var(--dsw-radius-sm, 8px)';
		const RADIUS_MD = 'var(--dsw-radius-md, 12px)';
		const RADIUS_LG = 'var(--dsw-radius-lg, 16px)';
		const RADIUS_PANEL = 'var(--dsw-radius-panel, 20px)';
		const SHADOW_LV2 =
			'var(--dsw-shadow-lv2, 0 4px 12px 0 rgba(0, 0, 0, 0.02), 0 2px 8px 0 rgba(0, 0, 0, 0.04))';
		const SHADOW_LV3 =
			'var(--dsw-shadow-lv3, 0 0 1px 0 rgba(0, 0, 0, 0.2), 0 0 4px 0 rgba(0, 0, 0, 0.02), 0 12px 32px 0 rgba(0, 0, 0, 0.08))';
		/** 二级表面：浮层与对话框都用它，随主题变（浅色近白 / 深色近黑）。 */
		const SURFACE_LAYER_2 =
			'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform, #ffffff))';
		/** 官方 hover 填充（浅色 6% / 深色 8%）。 */
		const INTERACTIVE_HOVER = 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.08))';
		/** 焦点/选中态：0.3 里 label-primary 已成单色，业务强调色另有 token。 */
		const FOCUS_COLOR =
			'var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary, #2563eb))';
		const GHOST_ACTIVE_FILL =
			'var(--dsw-alias-button-ghost-active-fill, rgba(127,127,127,0.12))';
		const GHOST_ACTIVE_BORDER =
			'var(--dsw-alias-button-ghost-active-border, var(--dsw-alias-border-l3, rgba(127,127,127,0.24)))';
		const ERROR_COLOR =
			'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error, #dc2626))';
		const SUCCESS_COLOR = 'var(--dsw-alias-state-success-primary, #16a34a)';
		const WARN_COLOR = 'var(--dsw-alias-state-warn-primary, #b45309)';
		/**
		 * How long a *single* finished row stays in the compact auto view, so the
		 * user sees the outcome of a task that ended while others keep running.
		 *
		 * Kept separate from `AUTO_HIDE_DONE_MS` on purpose: this one is per row
		 * (a receipt among live rows), the other is the whole panel's lifetime
		 * after everything settled. They happen to share the value 5s because the
		 * user asked for "a few seconds after it finishes" for both, but a later
		 * tweak to one must not silently move the other — hence two names.
		 */
		const FINISHED_HOLD_MS = 5000;
		/**
		 * How long the auto layer keeps showing after **every** task settled
		 * (user decision: it used to be 30s, now 5s).
		 *
		 * Measured from the newest `updatedAt`: the reporter writes a terminal
		 * record when a task ends, so "newest update" is when the last task
		 * finished. See FINISHED_HOLD_MS for why this is not the same constant.
		 */
		const AUTO_HIDE_DONE_MS = 5000;
		/**
		 * 批量合流窗口：一批同时结束的任务只响一次。
		 *
		 * 1 秒 ≈ 半个轮询周期（POLL_INTERVAL_MS = 2000），批量下载的多条通常在
		 * 同一个 tick 里一起变成终态；窗口内再来一条不会另响一声，只把音色升级
		 * 成失败（见 createTerminalAnnouncer）。
		 */
		const SOUND_COALESCE_MS = 1000;
		/** 静音开关的存储键；值 '1' = 静音。 */
		const MUTE_STORAGE_KEY = 'dsh-smart-dl.muted';
		/**
		 * 两段合成音的参数。刻意在**四个维度**上都不像对方，隔着一台笔记本的
		 * 小喇叭也分得清：
		 *
		 *   成功（sine，上行 E5 → B5，每音 110ms，峰值 0.05）
		 *     —— 正弦最干净、上行的收尾是「松开」的感觉；短而轻，不打扰。
		 *   失败（triangle，下行 G4 → C4，每音 170ms，峰值 0.06）
		 *     —— 三角波谐波更多、音更「糙」；下行 + 每个音拖长 55% 表达
		 *        「没成，希望你来看一眼」。
		 *
		 * 只用 OscillatorNode + GainNode（各音自带包络，避免开断的咔哒声），
		 * 不引入任何音频资源：客户端插件以单个 dist/client.js 下发，加资源就得
		 * 再开一条下发通道。
		 */
		const SOUND_PROFILES = {
			success: { wave: 'sine', notes: [659.25, 987.77], noteMs: 110, peak: 0.05 },
			failure: { wave: 'triangle', notes: [392.0, 261.63], noteMs: 170, peak: 0.06 },
		};
		/**
		 * Cap on the panel body height. 50 rows would otherwise grow taller than
		 * the viewport; the cap keeps the pill a pill and lets the rows scroll.
		 */
		const PANEL_MAX_HEIGHT = 260;
		/**
		 * Failure text kept in full on one line. It is rendered in a wrapping
		 * block (not an ellipsis row), so this only guards against a runaway
		 * stderr blob pushing the progress bar off screen.
		 */
		const FAILURE_TEXT_LIMIT = 240;
		/**
		 * The status word `ProgressReporter.fail()` puts in front of the reason
		 * (`src/progress.ts`). It is stripped for display because the row already
		 * says 失败 and the two words together read as "Failed: 失败: …".
		 */
		const FAILED_MSG_PREFIX = '失败:';
		/**
		 * A task still marked `running` whose progress file has not been touched
		 * for this long is treated as dead: the DSH process that owned it is gone
		 * (crash, killed turn, machine restart), so showing it forever would leave
		 * a permanently stuck pill. The reporter writes on every whole-percent
		 * change, which even a slow transfer hits far more often than this, so a
		 * file this quiet means nothing is driving it anymore.
		 */
		const STALE_RUNNING_MS = 10 * 60 * 1000;
		/** Overlay entry id; also the React key and the CSS class suffix. */
		const ENTRY_ID = 'smartdl.progress';
		/**
		 * Header entry id. **Removed in the download-manager rework (t32)**: the
		 * session header was the wrong place — a download manager is a global,
		 * cross-session concern, and the sidebar is where the Host puts those
		 * (jobs / plugins / settings). Kept as a named constant so the removal is
		 * one line and greppable, rather than a silently vanished string.
		 */
		const ENTRY_BUTTON_ID = 'smartdl.progress-entry';

		const zh = {
			'title': '下载任务',
			'running': '下载中',
			'completed': '已完成',
			'failed': '失败',
			'cancelled': '已取消',
			'paused': '已暂停',
			'eta': '剩余 {eta}',
			'untitled': '未命名任务',
			'entry': '下载面板',
			'close': '关闭下载面板',
			'empty': '暂无下载任务',
			'emptyHint': '用 smart_download 下载文件后，记录会出现在这里；下载过程中右下角也会显示实时进度。',
			'filterAll': '全部',
			'filterRunning': '下载中',
			'filterDone': '已完成',
			'filterProblem': '失败/取消',
			'searchPlaceholder': '搜索文件名',
			'selectAll': '全选',
			'selectedCount': '已选 {n} 条',
			'batchDelete': '删除 {n} 条记录',
			'batchDeleting': '删除中…',
			'batchDone': '已删除 {n} 条记录',
			'batchPartial': '删掉 {ok} 条，{fail} 条没删掉（记录仍在）',
			'emptyFiltered': '没有符合筛选条件的记录',
			'clearFilter': '清除筛选',
			'sound': '完成提示音',
			/* ---- t32 下载管理器 ---- */
			'panel': '下载管理',
			'panelClose': '返回会话',
			'reveal': '在文件夹中显示',
			'revealDisabled': '文件已不在原位置',
			'revealFailed': '打不开文件夹位置（宿主未提供 remote.session，或路径已不可用）',
			'deleteRecord': '删除',
			'confirmTitle': '删除这条下载记录？',
			'confirmRecordOnly': '只删除记录',
			'confirmWithFile': '同时删除本地文件',
			'confirmCancel': '取消',
			'confirmIrreversible': '删除本地文件不可恢复，不进回收站。',
			'confirmPath': '路径',
			'confirmSize': '大小',
			'confirmPresenceMissing': '文件已不在原位置（可能被移动或重命名），只能删除记录。',
			'confirmPresenceChanged': '文件与下载完成时不一致（大小或修改时间已变），只能删除记录。',
			'confirmPresenceBlocked': '该路径不是普通文件（目录或符号链接），只能删除记录。',
			'confirmPresenceUnknown': '这条记录没有保存输出路径（更早版本的任务），只能删除记录。',
			'presenceMissing': '文件已移走',
			'presenceChanged': '文件已改变',
			'presenceBlocked': '路径不可删',
			'presenceUnknown': '无路径记录',
			'presencePresent': '文件在原位',
			'updatedAt': '最近更新',
			'sizeUnknown': '大小未知',
			'deleteReasonGone': '本地文件已不在原位置（记录已删除）',
			'deleteReasonBusy': '本地文件暂时无法删除（可能正被占用，或磁盘只读）',
			'deleteReasonDenied': '本地文件删除被拒绝（权限不足）',
			'deleteReasonIsDir': '该路径是目录，不能按文件删除',
			'deleteReasonIsLink': '该路径是符号链接，为安全起见不删除',
			'deleteReasonChanged': '本地文件与下载完成时不一致（可能已被替换），为安全起见不删除',
			'deleteReasonNoPath': '这条记录没有保存输出路径，只能删除记录',
			'deleteReasonRunning': '下载仍在进行，未删除',
			/* ---- 1.6.0 取消 / 重试 ---- */
			'cancel': '取消下载',
			'cancelling': '正在取消…',
			'cancelRequested': '已请求取消，正在停止下载…',
			/* ---- 1.8.0 暂停 / 继续 ---- */
			'pause': '暂停',
			'pausing': '正在暂停…',
			'pauseRequested': '已暂停，半包已保留；点「重试」即可从断点继续',
			'retryAll': '重试全部失败',
			'retryAllStarted': '已对全部可重试的失败项发起重试',
			'retryAllNone': '当前没有可重试的失败项',
			'cancelUnknown': '找不到这条任务，可能记录已被删除',
			'cancelNotRunning': '这条任务已经不在运行中',
			'retry': '重试',
			'retrying': '正在重试…',
			'retryStarted': '已重新开始下载',
			'retryRunning': '这条任务正在下载中，无需重试',
			'retryUnknown': '找不到这条任务，可能记录已被删除',
			'retryNotRetryable': '只有失败、已取消或已暂停的任务可以重试',
			'retryNoRequest': '这条记录没有保存原始下载信息（可能来自旧版本），请重新调用 smart_download',
			'retryUnavailable': '当前宿主没有提供重试能力，请重新调用 smart_download',
			'actionFailed': '操作失败',
			/* ---- 0.3.0 官方工具卡 ---- */
			'paused': '已暂停',
			'toolDownload': '下载',
			'toolDownloadStatus': '下载进度',
			'toolBatch': '批量下载',
			'toolBackground': '后台下载',
			'toolSuccess': '已完成',
			'toolFailed': '失败',
			'toolSkipped': '已跳过',
			'toolRunning': '进行中',
			'toolTasks': '{n} 个任务',
			'toolNoTasks': '没有下载任务',
			'toolPath': '保存路径',
			'toolSize': '大小',
			'toolMethod': '方式',
			'toolTaskId': '任务 ID',
			'toolBatchId': '批次 ID',
			'toolOpen': '打开文件',
			'toolExpand': '展开详情',
			'toolCollapse': '收起详情',
			'toolChecksum': '校验',
			'toolNoOutput': '没有可显示的输出',
			'toolScanFailed': '部分目录读取失败',
		};

		const en = {
			'title': 'Downloads',
			'running': 'Downloading',
			'completed': 'Completed',
			'failed': 'Failed',
			'cancelled': 'Cancelled',
			'eta': 'ETA {eta}',
			'untitled': 'Untitled task',
			'entry': 'Download panel',
			'close': 'Close download panel',
			'empty': 'No downloads yet',
			'emptyHint': 'Files you download with smart_download show up here; live progress also appears in the bottom-right corner while a download runs.',
			'filterAll': 'All',
			'filterRunning': 'Downloading',
			'filterDone': 'Completed',
			'filterProblem': 'Failed/Cancelled',
			'searchPlaceholder': 'Search file name',
			'selectAll': 'Select all',
			'selectedCount': '{n} selected',
			'batchDelete': 'Delete {n} records',
			'batchDeleting': 'Deleting…',
			'batchDone': 'Deleted {n} records',
			'batchPartial': 'Deleted {ok}; {fail} could not be deleted (records kept)',
			'emptyFiltered': 'No records match this filter',
			'clearFilter': 'Clear filter',
			'sound': 'Completion sound',
			/* ---- t32 download manager ---- */
			'panel': 'Downloads',
			'panelClose': 'Back to chat',
			'reveal': 'Show in folder',
			'revealDisabled': 'File is no longer where it was downloaded',
			'revealFailed': 'Could not show it in a folder (the host has no remote.session, or the path is unusable)',
			'deleteRecord': 'Delete',
			'confirmTitle': 'Delete this download record?',
			'confirmRecordOnly': 'Delete record only',
			'confirmWithFile': 'Also delete the local file',
			'confirmCancel': 'Cancel',
			'confirmIrreversible': 'Deleting the local file is permanent — it does not go to the recycle bin.',
			'confirmPath': 'Path',
			'confirmSize': 'Size',
			'confirmPresenceMissing': 'The file is no longer at its original location (moved or renamed); only the record can be deleted.',
			'confirmPresenceChanged': 'The file no longer matches what was downloaded (size or mtime changed); only the record can be deleted.',
			'confirmPresenceBlocked': 'That path is not a regular file (a directory or a symlink); only the record can be deleted.',
			'confirmPresenceUnknown': 'This record has no saved output path (from an earlier version); only the record can be deleted.',
			'presenceMissing': 'file moved',
			'presenceChanged': 'file changed',
			'presenceBlocked': 'path not deletable',
			'presenceUnknown': 'no path recorded',
			'presencePresent': 'file in place',
			'updatedAt': 'Last update',
			'sizeUnknown': 'size unknown',
			'deleteReasonGone': 'The local file is no longer where it was (record deleted)',
			'deleteReasonBusy': 'The local file could not be deleted right now (it may be in use, or the disk is read-only)',
			'deleteReasonDenied': 'Deleting the local file was denied (insufficient permissions)',
			'deleteReasonIsDir': 'That path is a directory and cannot be deleted as a file',
			'deleteReasonIsLink': 'That path is a symbolic link; for safety it was not deleted',
			'deleteReasonChanged': 'The local file no longer matches what was downloaded (it may have been replaced); for safety it was not deleted',
			'deleteReasonNoPath': 'This record has no saved output path; only the record could be deleted',
			'deleteReasonRunning': 'The download is still running; nothing was deleted',
			/* ---- 1.6.0 cancel / retry ---- */
			'cancel': 'Cancel download',
			'cancelling': 'Cancelling…',
			'cancelRequested': 'Cancellation requested; stopping the download…',
			/* ---- 1.8.0 pause / resume ---- */
			'pause': 'Pause download',
			'pausing': 'Pausing…',
			'pauseRequested': 'Paused; partial file kept — press "Retry" to resume from the breakpoint',
			'retryAll': 'Retry failed',
			'retryAllStarted': 'Retry started for every retryable failure',
			'retryAllNone': 'No retryable failures right now',
			'cancelUnknown': 'That task could not be found; its record may have been deleted',
			'cancelNotRunning': 'That task is no longer running',
			'retry': 'Retry',
			'retrying': 'Retrying…',
			'retryStarted': 'Download restarted',
			'retryRunning': 'That task is already downloading; no retry is needed',
			'retryUnknown': 'That task could not be found; its record may have been deleted',
			'retryNotRetryable': 'Only failed, cancelled or paused tasks can be retried',
			'retryNoRequest': 'This record has no saved request information (it may predate retry support); call smart_download again',
			'retryUnavailable': 'The host does not provide retry support; call smart_download again',
			'actionFailed': 'Action failed',
			/* ---- 0.3.0 official tool cards ---- */
			'paused': 'Paused',
			'toolDownload': 'Download',
			'toolDownloadStatus': 'Download status',
			'toolBatch': 'Batch download',
			'toolBackground': 'Background download',
			'toolSuccess': 'Completed',
			'toolFailed': 'Failed',
			'toolSkipped': 'Skipped',
			'toolRunning': 'In progress',
			'toolTasks': '{n} tasks',
			'toolNoTasks': 'No download tasks',
			'toolPath': 'Path',
			'toolSize': 'Size',
			'toolMethod': 'Method',
			'toolTaskId': 'Task ID',
			'toolBatchId': 'Batch ID',
			'toolOpen': 'Open file',
			'toolExpand': 'Expand details',
			'toolCollapse': 'Collapse details',
			'toolChecksum': 'Checksum',
			'toolNoOutput': 'No output to display',
			'toolScanFailed': 'Some directories could not be read',
		};

		/**
		 * Required services (cordis fiber inject).
		 *
		 * `remote.session` is kept for hosts up to DSH 0.3.x: there it carries
		 * `openWorkspacePath({ path, action: 'reveal' })`, which the Host maps to
		 * `explorer.exe /select,<file>` on Windows, `open -R` on macOS and
		 * `xdg-open <dir>` on Linux.
		 *
		 * DSH 0.4.0 removed `openWorkspacePath` from the session namespace and
		 * moved native reveal to the `desktopFiles` Remote namespace:
		 * `remote:desktopFiles.open({ path, action: 'reveal' })`. That namespace
		 * is optional, so it is resolved through `ctx.get` instead of being put
		 * in `inject` — a hard dependency would park this plugin on older hosts
		 * that do not register it.
		 *
		 * `layout` is what opens/closes the panel (`selectPanel(id)`).
		 *
		 * All of them are read defensively at the call site: a profile without
		 * them degrades to "no reveal button" / "no panel", never to a crash.
		 */
		const inject = ['slots', 'locale', 'connection', 'remote.session', 'layout'];

		/**
		 * Resolve an optional Remote namespace without requiring it in `inject`.
		 *
		 * 0.4.0 registers namespaces as colon-separated Cordis services
		 * (`remote:desktopFiles`), while older shells expose the same object on
		 * `ctx.remote.<name>`. `ctx.get` reads a service without an inject
		 * requirement; both paths are guarded so a missing service or a host
		 * that blocks undeclared access degrades to `undefined`.
		 *
		 * @param ctx - client root context.
		 * @param name - Remote namespace name (`desktopFiles` / `session`).
		 * @returns the namespace service, or undefined when unavailable.
		 */
		function optionalRemote(ctx, name) {
			try {
				if (typeof ctx.get === 'function') {
					const service = ctx.get('remote:' + name);
					if (service) return service;
				}
			} catch {
				// Fall through to the legacy property path.
			}
			try {
				return ctx.remote ? ctx.remote[name] : undefined;
			} catch {
				return undefined;
			}
		}

		/** Statuses rendered as a live bar; the rest are receipts. */
		function isLive(task, now) {
			return task.status === 'running' && now - task.updatedAt < STALE_RUNNING_MS;
		}

		/** Keep a finished task on screen briefly so the user sees the outcome. */
		function isRecentReceipt(task, now) {
			return task.status !== 'running' && now - task.updatedAt < FINISHED_HOLD_MS;
		}

		/**
		 * A task that is no longer worth watching in the auto view: terminal, or
		 * `running` but stale (its writer is gone, see STALE_RUNNING_MS).
		 */
		function isSettled(task, now) {
			return !isLive(task, now);
		}

		/** Newest `updatedAt` in the snapshot (0 when there is nothing). */
		function newestUpdate(tasks) {
			let newest = 0;
			for (const task of tasks) {
				if (task.updatedAt > newest) newest = task.updatedAt;
			}
			return newest;
		}

		/**
		 * Can the local file still be deleted *together with* the record?
		 *
		 * The rule is the user's own: "取决于下载好的东西还在不在原文件夹…
		 * 如果移走便只有删除记录". So the answer comes straight from the Host's
		 * `inspect` verdict, and only `present` earns the destructive option:
		 *
		 *   present  → both options (the file is there and it is still ours)
		 *   missing  → record only (moved / renamed / deleted)
		 *   changed  → record only (size or mtime moved: that is someone else's
		 *              file now, and deleting it would be destroying data we do
		 *              not own — the Host refuses it too, R6)
		 *   blocked  → record only (a directory or a symlink sits at that path)
		 *   unknown  → record only (an older record with no saved path)
		 *
		 * Written as a whitelist of one rather than a blacklist of four on
		 * purpose: a future sixth verdict must fail closed, and the next reader
		 * does not have to enumerate which failures were thought of.
		 *
		 * @param presence - the Host's `inspect.presence` value
		 * @returns whether "also delete the local file" may be offered
		 */
		function canDeleteLocalFile(presence) {
			return presence === 'present';
		}

		/**
		 * May the row offer "show in folder"?
		 *
		 * Needs an absolute path to reveal. `missing` still gets the button —
		 * the file may have been moved elsewhere and revealing its *recorded*
		 * path is still the best pointer we have — but a record with no path at
		 * all cannot be revealed, so that one is disabled.
		 */
		function canReveal(task, presence) {
			const outPath = typeof task.outPath === 'string' ? task.outPath : '';
			return outPath !== '' && presence !== 'unknown';
		}

		/** The one-line presence badge for a row (already localized by the caller). */
		function presenceKey(presence) {
			switch (presence) {
				case 'present':
					return 'presencePresent';
				case 'missing':
					return 'presenceMissing';
				case 'changed':
					return 'presenceChanged';
				case 'blocked':
					return 'presenceBlocked';
				default:
					return 'presenceUnknown';
			}
		}

		/**
		 * 每一行/每一段的**语义色**。
		 *
		 * 为什么集中在这里而不是写在各个 style 里：颜色是「状态」的另一种说法，
		 * 散落到行、进度条、徽标三处就会各自漂移（改一处忘两处）。
		 *
		 * 0.3 起宿主提供了真正的语义 token（state-success / state-warn /
		 * state-error / state-business）。这里优先读它们，读不到再退回 0.2 时代
		 * 的可见档位 —— 于是同一份客户端在 0.2 / 0.3 上都不会出现「完成态和
		 * 取消态一样灰」的问题。
		 *
		 * @param kind `'task'` 取任务状态色；`'presence'` 取产物状态色
		 * @param value 状态值
		 * @returns CSS 颜色字符串
		 */
		function semanticColor(kind, value) {
			if (kind === 'task') {
				switch (value) {
					case 'completed':
						return SUCCESS_COLOR;
					case 'failed':
						return ERROR_COLOR;
					case 'cancelled':
						return 'var(--dsw-alias-label-secondary, #8a8f98)';
					case 'paused':
						// 暂停既非失败（红）也非取消（灰），一眼区分「等会儿继续」
						return WARN_COLOR;
					default:
						// running 及其它：业务强调色（进行中）
						return FOCUS_COLOR;
				}
			}
			switch (value) {
				case 'present':
					// 原位 = 好事，与任务「完成」同一档绿
					return SUCCESS_COLOR;
				case 'missing':
				case 'changed':
					// 需要用户注意，但不是错误：琥珀色
					return WARN_COLOR;
				case 'blocked':
					return ERROR_COLOR;
				default:
					return 'var(--dsw-alias-label-secondary, #8a8f98)';
			}
		}

		/** 进度百分比（0-100 的整数，脏数据一律夹到区间内，不渲染 NaN）。 */
		function pctOf(task) {
			const raw = Number(task && task.pct);
			if (!Number.isFinite(raw)) return 0;
			return Math.min(100, Math.max(0, Math.round(raw)));
		}

		/** Why "also delete the local file" is unavailable, or null when it is. */
		function presenceBlockerKey(presence) {
			switch (presence) {
				case 'missing':
					return 'confirmPresenceMissing';
				case 'changed':
					return 'confirmPresenceChanged';
				case 'blocked':
					return 'confirmPresenceBlocked';
				case 'unknown':
					return 'confirmPresenceUnknown';
				default:
					return null;
			}
		}

		/**
		 * Map the Host's `delete` `reason` (the frozen contract set in
		 * `src/rpc.ts` `DeleteReason`) onto a dictionary key.
		 *
		 * Why a mapping instead of the value itself: the reason codes are
		 * Host-side snake/case words (`is-dir`, `no-path`), while the dictionary
		 * keys are camelCase product copy — the two must not be coupled by
		 * string identity, or renaming one silently breaks the other.
		 *
		 * @param reason the `reason` from `smartdl.manage` `op:'delete'`
		 * @returns dictionary key, or `null` for an unknown reason (caller falls
		 *   back to the generic "action failed" copy — an unknown reason must
		 *   never render as an empty string)
		 */
		function deleteReasonKey(reason) {
			switch (reason) {
				case 'gone': return 'deleteReasonGone';
				case 'busy': return 'deleteReasonBusy';
				case 'denied': return 'deleteReasonDenied';
				case 'is-dir': return 'deleteReasonIsDir';
				case 'is-link': return 'deleteReasonIsLink';
				case 'changed': return 'deleteReasonChanged';
				case 'no-path': return 'deleteReasonNoPath';
				case 'running': return 'deleteReasonRunning';
				default: return null;
			}
		}

		/**
		 * Human text for a handled-but-not-deleted outcome.
		 *
		 * `smartdl.manage` answers `{ ok: true, value: { fileDeleted, reason,
		 * errorCode } }` — `ok` means "the request was processed", NOT "the file
		 * is gone". When `fileDeleted` is false the row must stay and the user
		 * must be told why (PANEL-DL-1), with the specific cause (PANEL-DL-2)
		 * rather than a generic "action failed".
		 *
		 * @param value the `result.value` of a `manage` reply
		 * @param t the dictionary lookup
		 * @returns localized one-line text; empty string when there is nothing
		 *   meaningful to say
		 */
		function deleteFailureText(value, t) {
			if (!value) return '';
			const key = deleteReasonKey(value.reason);
			const base = key ? t(key) : t('actionFailed');
			const code = typeof value.errorCode === 'string' && value.errorCode !== '' ? value.errorCode : '';
			return code === '' ? base : `${base}（${code}）`;
		}

		/**
		 * 打开失败的具体文案（复用删除原因那套字典键：都是「这个文件现在是什么状态」）。
		 */
		function revealFailureText(value, t) {
			if (!value) return t('revealFailed');
			const key = deleteReasonKey(value.reason);
			return key ? t(key) : t('revealFailed');
		}

		/**
		 * Map a `cancel` refusal onto dictionary copy.
		 *
		 * `cancelled:false` is a valid answer, not a transport error: the Host is
		 * saying the task already finished (or the id is unknown). Keeping the
		 * two reasons distinct is what lets the row tell the user which one it is.
		 */
		function cancelFailureText(value, t) {
			const reason = value && value.reason;
			if (reason === 'unknown') return t('cancelUnknown');
			if (reason === 'not-running') {
				const state = value && typeof value.state === 'string' ? value.state : '';
				return state === '' ? t('cancelNotRunning') : `${t('cancelNotRunning')}（${state}）`;
			}
			return t('actionFailed');
		}

		/** Map a `retry` refusal onto dictionary copy (reason set is frozen in rpc.ts). */
		function retryFailureText(value, t) {
			const reason = value && value.reason;
			switch (reason) {
				case 'running': return t('retryRunning');
				case 'unknown': return t('retryUnknown');
				case 'not-retryable': return t('retryNotRetryable');
				case 'no-request': return t('retryNoRequest');
				case 'unavailable': return t('retryUnavailable');
				default: return t('actionFailed');
			}
		}

		/** Human byte size; falls back to the caller's "unknown" copy. */
		function formatBytes(bytes, unknownText) {
			const n = Number(bytes);
			if (!Number.isFinite(n) || n <= 0) return unknownText;
			if (n < 1024) return `${String(n)} B`;
			const units = ['KB', 'MB', 'GB', 'TB'];
			let value = n / 1024;
			let unit = 0;
			while (value >= 1024 && unit < units.length - 1) {
				value /= 1024;
				unit += 1;
			}
			return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
		}

		/**
		 * Short local timestamp for a manager row (`MM-DD HH:mm`).
		 *
		 * 为什么手写而不用 `toLocaleString()`：列表每行都要一个时间，而 locale
		 * 格式随浏览器设置变（`2026/10/12 下午2:40`、`10/12/26, 2:40 PM`…），
		 * 既撑不住行宽也没法在测试里断言一个固定值。`MM-DD HH:mm` 与本仓库其它
		 * 地方的紧凑单位（`5.0 MB`、`4m51s`）同一种风格。
		 *
		 * @param ms epoch 毫秒；非法/缺省返回空串（调用方据此不渲染该 span）
		 */
		function formatShortTime(ms) {
			if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
			const d = new Date(ms);
			const pad = (n) => String(n).padStart(2, '0');
			return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		}

		/**
		 * Rows the *auto* layer shows: live tasks plus just-finished receipts.
		 * Deliberately bounded — this is the "don't interrupt, and get out of the
		 * way quickly" view (see AUTO_HIDE_DONE_MS / FINISHED_HOLD_MS).
		 */
		function autoRows(tasks, now) {
			return tasks.filter((task) => isLive(task, now) || isRecentReceipt(task, now));
		}

		/**
		 * Does the auto layer want to be on screen at all?
		 *
		 * True while something is live; after everything settled it stays up for
		 * AUTO_HIDE_DONE_MS measured from the newest update, then goes away.
		 * A snapshot with nothing in it is never auto-visible.
		 */
		function autoVisible(tasks, now) {
			if (tasks.length === 0) return false;
			if (tasks.some((task) => isLive(task, now))) return true;
			return now - newestUpdate(tasks) < AUTO_HIDE_DONE_MS;
		}

		/**
		 * Rows the *opened* panel shows: **all** tasks the Host returned (up to
		 * STATUS_LIMIT), regardless of how long ago they finished. This is the
		 * whole point of the entry button — "I downloaded it earlier, let me look
		 * at what happened" must work after the receipt window has passed.
		 * Running first, then the rest newest-first.
		 */
		function panelRows(tasks, now) {
			const running = [];
			const settled = [];
			for (const task of tasks) {
				(isLive(task, now) ? running : settled).push(task);
			}
			const byNewest = (a, b) => b.updatedAt - a.updatedAt;
			running.sort(byNewest);
			settled.sort(byNewest);
			return running.concat(settled);
		}

		/** 页面 window（测试/非浏览器环境可能没有）。 */
		function pageWindow() {
			try {
				return typeof window === 'undefined' ? null : window;
			} catch {
				return null;
			}
		}

		/** 浏览器存储；隐私模式或禁用 cookie 时 `localStorage` 取用会抛，退化成 null。 */
		function pageStorage() {
			try {
				const win = pageWindow();
				return win && win.localStorage ? win.localStorage : null;
			} catch {
				return null;
			}
		}

		/** 读静音开关。默认 **false（开着）**，理由见 README/报告。 */
		function readMuted(storage) {
			try {
				return Boolean(storage) && storage.getItem(MUTE_STORAGE_KEY) === '1';
			} catch {
				return false;
			}
		}

		/** 写静音开关；写不进去（隐私模式、配额满）只影响「记住」，开关本页仍生效。 */
		function writeMuted(storage, muted) {
			try {
				if (storage) storage.setItem(MUTE_STORAGE_KEY, muted ? '1' : '0');
			} catch {
				// 记不住就算了，绝不把异常抛到面板渲染路径上。
			}
		}

		const LAST_DELETE_STORAGE_KEY = 'dsh-smart-dl.last-delete';

		/**
		 * 上一次删除用的是哪个选项（`'record'` | `'file'`）。
		 *
		 * 为什么记这个：删除是高频操作，而确认框的两个按钮每次都要重新选一遍 ——
		 * 连删几条时，那一步选择是纯重复劳动。记住它并把它设为确认框的**默认焦点**
		 * （Enter 即确认），刹车仍在（对话框还在、内容仍展示），但路径从三次点击
		 * 变成两次按键。
		 */
		function readLastDelete(storage) {
			try {
				return storage && storage.getItem(LAST_DELETE_STORAGE_KEY) === 'file' ? 'file' : 'record';
			} catch {
				return 'record';
			}
		}

		function writeLastDelete(storage, value) {
			try {
				if (storage && (value === 'file' || value === 'record')) {
					storage.setItem(LAST_DELETE_STORAGE_KEY, value);
				}
			} catch {
				// 记不住就算了。
			}
		}

		/**
		 * 合成提示音播放器。
		 *
		 * 自动播放策略（硬约束）：页面在无用户交互前创建/唤醒 AudioContext 会被
		 * 挂起，非手势回调里的 `resume()` 会被拒绝。所以上下文**只在首次用户交互**
		 * （pointerdown / keydown，capture 阶段、once）时创建并 resume，之后一直复用；
		 * 每次播放新建一个上下文既浪费、也必然被拒绝。
		 *
		 * 任何一步失败都静默吞掉：声音不值得让面板报错或卡住。
		 * @param win - 页面 window；为空时整个播放器退化成 no-op。
		 */
		function createSoundPlayer(win) {
			let context = null;
			let unlocked = false;

			const ensure = () => {
				if (!win) return null;
				try {
					const Ctor = win.AudioContext || win.webkitAudioContext;
					if (typeof Ctor !== 'function') return null;
					if (context === null) context = new Ctor();
					if (context.state !== 'running' && typeof context.resume === 'function') {
						const resumed = context.resume();
						// 被策略拒绝会是一个 rejected promise：必须兜住，否则变成
						// unhandled rejection（面板没事，控制台很脏）。
						if (resumed && typeof resumed.catch === 'function') resumed.catch(() => undefined);
					}
					return context;
				} catch {
					return null;
				}
			};

			return {
				/** 首次用户交互时唤醒（一次性）。 */
				unlock() {
					if (unlocked) return;
					unlocked = true;
					ensure();
				},
				/**
				 * 播一段音。用户从未交互过（`unlocked` 为假）时什么都不做 ——
				 * 那种情况下浏览器本来也不会让我们出声。
				 */
				play(kind) {
					const profile = SOUND_PROFILES[kind];
					if (!profile || !unlocked) return;
					const ctx = ensure();
					if (!ctx || ctx.state !== 'running') return;
					try {
						const start = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
						const gain = ctx.createGain();
						gain.connect(ctx.destination);
						let at = start;
						for (const freq of profile.notes) {
							const duration = profile.noteMs / 1000;
							const osc = ctx.createOscillator();
							osc.type = profile.wave;
							osc.frequency.setValueAtTime(freq, at);
							osc.connect(gain);
							// 每个音自己的包络：15ms 淡入 + 指数淡出。直接开断会有咔哒声。
							gain.gain.setValueAtTime(0.0001, at);
							gain.gain.linearRampToValueAtTime(profile.peak, at + 0.015);
							gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
							osc.start(at);
							osc.stop(at + duration);
							at += duration;
						}
					} catch {
						// 播放失败绝不影响面板渲染或轮询。
					}
				},
			};
		}

		/** 终态 → 音色。cancelled 不在其中：用户自己取消的，不需要提醒。 */
		function terminalSound(status) {
			if (status === 'completed') return 'success';
			if (status === 'failed') return 'failure';
			return null;
		}

		/**
		 * 终态播报器：去重 + 合流。
		 *
		 * 去重键 = `id:status:updatedAt`。任务 id 是每次下载新生成的（见
		 * src/progress.ts），但**重试会复用同一个 id**（startRetry 的设计：面板
		 * 原地刷新而不是另起一行）—— 所以「同一 id 再次进入同一个终态」是常态
		 * 而不是万一。只拼 status 的话，失败 → 重试 → 再失败就永远静音；把
		 * updatedAt（每次终态落盘都会刷新，src/progress.ts toTaskFile）拼进键里，
		 * 重试后的新一轮终态才能再响一次。
		 *
		 * **首屏只播种、不播报**：刷新页面后第一份快照里那些早就结束的历史任务，
		 * 一条都不该响 —— 用户没有在等它们，全播一遍是最吵的做法。
		 *
		 * 合流：窗口（SOUND_COALESCE_MS）内到达的多个终态合成一次；窗口内只要出现
		 * 失败就升级成失败音（需要被听见的是失败）。
		 * @param play - 真正发声的回调（已含静音判断）。
		 */
		function createTerminalAnnouncer(play) {
			const seen = new Set();
			let primed = false;
			let pending = null;
			let timer = null;

			const flush = () => {
				const kind = pending;
				pending = null;
				timer = null;
				if (kind !== null) play(kind);
			};

			return {
				observe(tasks) {
					const fresh = [];
					for (const task of tasks) {
						const kind = terminalSound(task.status);
						if (kind === null) continue;
						const key =
							String(task.id || '') + ':' + task.status + ':' + String(task.updatedAt || 0);
						if (seen.has(key)) continue;
						seen.add(key);
						fresh.push(kind);
					}
					if (!primed) {
						primed = true;
						return;
					}
					if (fresh.length === 0) return;
					const kind = fresh.indexOf('failure') >= 0 ? 'failure' : 'success';
					if (timer !== null) {
						// 窗口内又来一条：不新开计时器，只把音色升级成失败。
						if (kind === 'failure') pending = 'failure';
						return;
					}
					pending = kind;
					timer = setTimeout(flush, SOUND_COALESCE_MS);
				},
				/** 卸载时清掉待响的那一声（插件被停用后不该再出声）。 */
				dispose() {
					if (timer !== null) clearTimeout(timer);
					timer = null;
					pending = null;
				},
			};
		}

		/**
		 * Cross-slot panel state.
		 *
		 * The entry button lives in `conversation.session.header.actions` while
		 * the panel lives in `shell.overlay` — two different slots, so they cannot
		 * share React state. This little store is the shared truth; both
		 * components subscribe to it (via `useState` + `useEffect`, which exist in
		 * every React the shell ships) and re-render on change.
		 *
		 * Two independent visibility semantics are kept **separate on purpose**:
		 *   - `userOpen`  : the user pressed the entry button. Wins over
		 *                   everything; only the × (or a second press) clears it.
		 *   - `autoHidden`: the user closed the *auto* panel. It suppresses the
		 *                   auto layer until something genuinely new happens (a
		 *                   task id never seen before) or the user opens it again.
		 * Collapsing these into one boolean is what makes a "close" button either
		 * useless during a download (it pops back) or permanent (a new download
		 * never appears).
		 *
		 * It also owns the mute switch: the audio side never learns about storage,
		 * and a muted session still marks terminal tasks as announced (so turning
		 * the sound back on cannot replay old completions).
		 * @param hooks - `{ play }`: 发声回调（未注入时等于静音）。
		 */
		function createPanelStore(hooks) {
			const play = hooks && hooks.play ? hooks.play : () => undefined;
			const storage = pageStorage();
			const listeners = new Set();
			let tasks = null;
			let now = Date.now();
			let userOpen = false;
			let autoHidden = false;
			let muted = readMuted(storage);
			/**
			 * Per-task Host verdicts from `smartdl.manage` `op:'inspect'`, keyed by
			 * task id: `{ presence, outPath, size }`.
			 *
			 * Why it lives in the store rather than in each row component: the
			 * sidebar entry, the overlay pill and the manager page all need the
			 * same answer to "can this row delete its file", and three copies of
			 * an `inspect` result would drift the moment one of them refreshed.
			 * Absent entry = "not inspected yet", which the UI treats as
			 * conservative (no destructive option until the Host has answered).
			 */
			/** 当前会话 { id, cwd }：由浮层 pill 写入，供 manage 定位会话隔离的轨道一。轨道一路径是 <cwd>/.dsh-progress/<session.id>/，没有 session 就解析不出来——那正是「文件删得掉、记录删不掉」的根因（status 带 session 所以看得到行，manage 不带所以只扫到轨道二）。 */
			let session = null;
			const presence = new Map();
			const seenIds = new Set();
			const announcer = createTerminalAnnouncer((kind) => {
				if (muted) return;
				play(kind);
			});

			const snapshot = () => ({ tasks, now, userOpen, autoHidden, muted, presence });
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			const open = () => {
				userOpen = true;
				emit();
			};
			/** × / second press of the entry button. */
			const close = () => {
				userOpen = false;
				autoHidden = true;
				emit();
			};
			const setMuted = (next) => {
				muted = next === true;
				writeMuted(storage, muted);
				emit();
			};
			/** Record one `inspect` verdict (the manager page is the only writer). */
			const setPresence = (taskId, verdict) => {
				if (typeof taskId !== 'string' || taskId === '') return;
				presence.set(taskId, verdict);
				emit();
			};
			/**
			 * Drop a task's cached verdict. Called after `forget` / `delete`: the
			 * record is gone, so a stale verdict would keep answering questions
			 * about a row that no longer exists.
			 */
			const clearPresence = (taskId) => {
				if (presence.delete(taskId)) emit();
			};

			return {
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				getSnapshot: snapshot,
			setSession(next) {
				const id = next && next.id;
				const cwd = next && next.cwd;
				session = typeof id === 'string' && typeof cwd === 'string' && id !== '' && cwd !== '' ? { id: id, cwd: cwd } : null;
			},
			/** 给 manage 端点用：没有会话时返回 null（宿主会退回只扫轨道二）。 */
			getSession() {
				return session;
			},
				/**
				 * Feed a fresh Host snapshot in. A task id we have never seen
				 * means a new download started: that is the one event that
				 * re-arms the auto layer after the user closed it.
				 *
				 * 已知边界（PANEL-R2，t27 审查记录；**既有设计、不是缺陷**）：
				 * `seenIds` 只增不减，判据是「这个 id 有没有见过」，而不是「这条任务此刻
				 * 是否还在活动」。所以万一 task id 被复用，关掉之后的同一条任务再进终态
				 * 也不会把自动层重新武装。当前不会发生（id 里带随机段，见 src/progress.ts）；
				 * 真要改，先想清楚「新任务」到底该按什么判定 —— 按 id + 终态组合，还是按
				 * 「本轮新出现的活动任务」。
				 */
				publish(nextTasks) {
					let hasNew = false;
					for (const task of nextTasks) {
						const id = String(task.id || '');
						if (id !== '' && !seenIds.has(id)) {
							seenIds.add(id);
							hasNew = true;
						}
					}
					tasks = nextTasks;
					now = Date.now();
					if (hasNew) autoHidden = false;
					// 播报器照常记账（即使静音）：这样重新打开声音时不会把旧的
					// 完成事件补播一遍。
					announcer.observe(nextTasks);
					emit();
				},
				open: open,
				close: close,
				// 不用 `this`：调用点是 UI 事件（`onClick: () => store.toggle()`），
				// 一旦将来有人把它解构成裸函数（`const { toggle } = store`），
				// `this` 就是 undefined —— 关闭按钮会静默失效。
				toggle: () => (userOpen ? close() : open()),
				setMuted: setMuted,
				toggleMuted: () => setMuted(!muted),
				setPresence: setPresence,
				clearPresence: clearPresence,
				/** 插件卸载：清掉待响的一声。 */
				dispose: () => announcer.dispose(),
			};
		}

		/**
		 * What the panel should render right now, derived from the store.
		 * Exported shape: `{ visible, opened, rows }` — `opened` also decides the
		 * a11y role (a user-opened panel is a dialog, the auto one a status line).
		 */
		function panelView(state) {
			if (state.tasks === null) return { visible: false, opened: false, rows: [] };
			const tasks = state.tasks;
			const opened = state.userOpen;
			const visible = opened || (!state.autoHidden && autoVisible(tasks, state.now));
			if (!visible) return { visible: false, opened: opened, rows: [] };
			return {
				visible: true,
				opened: opened,
				rows: opened ? panelRows(tasks, state.now) : autoRows(tasks, state.now),
			};
		}

		/**
		 * Pick the display label: the human-readable task name when the Host has
		 * one (the output file name), else the status message, else the id.
		 * Long paths are trimmed to their basename.
		 */
		function shortLabel(task) {
			const raw = (task.name || task.msg || task.id || '').trim();
			if (raw === '') return '';
			const base = raw.split(/[\\/]/).pop() || raw;
			return base.length > 48 ? base.slice(0, 45) + '…' : base;
		}

		/**
		 * The text a hover `title` should carry: the whole untrimmed name.
		 *
		 * 返回值可能是空串 —— 那时**不挂 `title`**。空 `title` 会让浏览器弹出
		 * 一个空白气泡，看起来像界面坏了；不挂属性则完全没有提示。
		 */
		function fullLabel(task) {
			return (task.name || task.msg || task.id || '').trim();
		}

		/**
		 * 失败 / 取消原因，供面板正文显示。
		 *
		 * 为什么不再只放在 `title` 里：悬停提示在触屏上根本够不到，键盘用户也要
		 * 先聚焦才看得到，而失败原因恰恰是唯一需要立刻读到的东西。
		 *
		 * 三种情况返回空串（= 不渲染那一行），都不是「丢信息」：
		 * - 状态不是 failed / cancelled：已完成的任务没有「原因」可讲；
		 * - `msg` 与行标签逐字相同：轨道二（自有 JSON 格式）没有独立的状态文案，
		 *   落到 `msg` 里的就是任务名，再显示一遍纯属重复；
		 * - `msg` 以「失败:」开头、而冒号后面的内容就是行标签：同上，这是
		 *   `ProgressReporter.fail(name)` 的形态。
		 * 因此去掉可确定的重复前缀后仍与标签相同，才算重复。
		 *
		 * @param task 一条任务快照
		 * @param label 该行已经显示的文字（shortLabel 的结果）
		 * @returns 要显示的失败原因，或空串
		 */
		function failureReason(task, label) {
			if (task.status !== 'failed' && task.status !== 'cancelled') return '';
			let text = (task.msg || '').trim();
			if (text.startsWith(FAILED_MSG_PREFIX)) {
				text = text.slice(FAILED_MSG_PREFIX.length).trim();
			}
			if (text === '' || text === label.trim()) return '';
			return text.length > FAILURE_TEXT_LIMIT
				? text.slice(0, FAILURE_TEXT_LIMIT - 1) + '…'
				: text;
		}

		const TONE = {
			running: { bar: FOCUS_COLOR, text: 'var(--dsw-alias-label-primary, #1f2329)' },
			completed: { bar: SUCCESS_COLOR, text: 'var(--dsw-alias-label-primary, #1f2329)' },
			failed: { bar: ERROR_COLOR, text: ERROR_COLOR },
			cancelled: {
				bar: 'var(--dsw-alias-label-tertiary, #9ca3af)',
				text: 'var(--dsw-alias-label-tertiary, #9ca3af)',
			},
			paused: { bar: WARN_COLOR, text: WARN_COLOR },
		};

		/** One task row: label, percentage, bar, speed/ETA. */
		function TaskRow({ task, t }) {
			const tone = TONE[task.status] || TONE.running;
			const pct = Math.max(0, Math.min(100, Math.round(task.pct || 0)));
			const label = shortLabel(task) || t('untitled');
			const title = fullLabel(task);
			const reason = failureReason(task, label);
			const meta = [];
			if (task.spd) meta.push(task.spd);
			if (task.eta && task.status === 'running') meta.push(t('eta', { eta: task.eta }));
			if (task.status === 'completed') meta.push(t('completed'));
			if (task.status === 'failed') meta.push(t('failed'));
			if (task.status === 'cancelled') meta.push(t('cancelled'));
			if (task.status === 'paused') meta.push(t('paused'));

			return react.createElement(
				'div',
				{ style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
				react.createElement(
					'div',
					{ style: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 } },
					react.createElement(
						'span',
						{
							// title 只挂完整名字（不挂 msg）：悬停要看的是被省略号截断的
							// 那个名字，而不是屏幕正文里已经有的那句话。
							...(title ? { title: title } : {}),
							style: {
								flex: '1 1 auto',
								minWidth: 0,
								overflow: 'hidden',
								textOverflow: 'ellipsis',
								whiteSpace: 'nowrap',
								fontSize: 12,
								lineHeight: '16px',
								color: tone.text,
							},
						},
						label,
					),
					react.createElement(
						'span',
						{
							style: {
								flex: 'none',
								fontSize: 12,
								lineHeight: '16px',
								fontVariantNumeric: 'tabular-nums',
								color: 'var(--dsw-alias-label-secondary, #6b7280)',
							},
						},
						pct + '%',
					),
				),
				react.createElement(
					'div',
					{
						role: 'progressbar',
						'aria-valuenow': pct,
						'aria-valuemin': 0,
						'aria-valuemax': 100,
						// 屏幕阅读器念进度条时把原因一起念出来：失败原因现在虽然进了
						// 正文，但那是个独立的兄弟节点，读屏不会自动把它和进度条关联。
						'aria-valuetext': reason ? pct + '% — ' + reason : pct + '%',
						'aria-label': label,
						style: {
							height: 4,
							borderRadius: 2,
							overflow: 'hidden',
							background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.18))',
						},
					},
					react.createElement('div', {
						style: {
							width: pct + '%',
							height: '100%',
							borderRadius: 2,
							background: tone.bar,
							transition: 'width 240ms ease-out',
						},
					}),
				),
				meta.length > 0 &&
					react.createElement(
						'div',
						{
							style: {
								fontSize: 11,
								lineHeight: '14px',
								color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
								fontVariantNumeric: 'tabular-nums',
							},
						},
						meta.join(' · '),
					),
				// 失败原因独立成行（不进 meta 拼接、不截断成省略号）：这行的存在本身
				// 就是「为什么会失败」，用 `title` 悬停只能算把它藏起来。
				reason !== '' &&
					react.createElement(
						'div',
						{
							style: {
								fontSize: 11,
								lineHeight: '15px',
								// 用 error 色而非 tertiary：正文里这行是唯一需要被立刻看到的
								color: tone.text,
								whiteSpace: 'pre-wrap',
								overflowWrap: 'anywhere',
							},
						},
						reason,
					),
			);
		}

		/**
		 * Find the session currently occupying the main view. The Host writes
		 * task-progress records into `<session.cwd>/.dsh-progress/<session.id>/`,
		 * and only that session's panel will ever read them, so the pill must tell
		 * the Host which session it is asking about.
		 *
		 * `retainedBy.mainView` is the same signal dsh-client-ui-layout uses to
		 * pick the frame's active session (`ui-layout/lib/client.js`).
		 * @param state - the `useSessions` snapshot (`{ byId }`).
		 * @returns the session row, or undefined when no main session exists.
		 */
		function mainSession(state) {
			const byId = state && state.byId;
			if (!byId) return undefined;
			for (const id of Object.keys(byId)) {
				const row = byId[id];
				if (row && (row.retainedBy && row.retainedBy.mainView ? row.retainedBy.mainView : 0) > 0) return row;
			}
			return undefined;
		}

		/**
		 * Selector-hook fallback for shells that do not expose `useSessions`.
		 * It still calls exactly one React hook (`useMemo`), so the component's
		 * hook order and count are identical whether or not the shell provides
		 * the real hook — swapping between the two never breaks the Rules of
		 * Hooks.
		 * @param selector - a snapshot selector; receives `undefined` here.
		 * @returns the selector applied to an empty snapshot.
		 */
		function useNoSessions(selector) {
			return react.useMemo(() => selector(undefined), []);
		}

		/**
		 * The `shell.overlay` entry: the panel itself.
		 *
		 * It polls the Host (the one and only poller — the header button reads the
		 * same store instead of asking again) and feeds every snapshot into the
		 * shared store. Visibility is *derived* from the store, never a plain
		 * boolean: auto layer (something live, or recently finished) plus whatever
		 * the user explicitly opened.
		 * @param props - the injected status caller and store, the locale seat, and
		 *   the framework's `useSessions` hook (absent on older shells).
		 * @returns the panel, or null when no rule wants it on screen.
		 */
		function SmartDlProgressPill({ requestStatus, panelStore, t, useSessions }) {
			// `revision` only exists to re-render this component when the *other*
			// slot (the entry button) changes the store; the data itself is read
			// straight out of the store below.
			const [, setRevision] = react.useState(0);
			// Read the active session id through the framework hook. Hooks must be
			// called unconditionally, so fall back to `useNoSessions` when the
			// shell does not expose `useSessions` (older hosts): the pill then asks
			// for an unfiltered snapshot, which is exactly the previous behaviour.
			const useSessionsHook = useSessions || useNoSessions;
			const sessionId = useSessionsHook((state) => {
				const session = mainSession(state);
				return session ? session.id : undefined;
			});
			const sessionCwd = useSessionsHook((state) => {
				const session = mainSession(state);
				return session ? session.cwd : undefined;
			});

			react.useEffect(
				() => panelStore.subscribe(() => setRevision((n) => n + 1)),
				[panelStore],
			);

			react.useEffect(() => {
				let cancelled = false;
				let timer = null;
				const controller = new AbortController();
				const tick = async () => {
					try {
						const payload = { limit: STATUS_LIMIT };
						// Only send a session the Host can validate; without one the
						// Host falls back to scanning just the JSON track.
						if (sessionId && sessionCwd) payload.session = { id: sessionId, cwd: sessionCwd };
					panelStore.setSession(payload.session);
					// 无条件写：会话消失时也要清掉，否则 manage 会带着过期的 session。
						const result = await requestStatus(payload, controller.signal);
						if (cancelled) return;
						if (result && result.ok && result.value && Array.isArray(result.value.tasks)) {
							panelStore.publish(result.value.tasks);
							setRevision((n) => n + 1);
						}
					} catch {
						// Transport hiccup: keep the last snapshot instead of flickering.
					}
				};
				tick();
				timer = setInterval(tick, POLL_INTERVAL_MS);
				return () => {
					cancelled = true;
					if (timer !== null) clearInterval(timer);
					controller.abort();
				};
			}, [requestStatus, sessionId, sessionCwd]);

			const state = panelStore.getSnapshot();
			const view = panelView(state);
			if (!view.visible) return null;

			return react.createElement(
				'div',
				{
					'data-dsh-smart-dl': 'progress',
					// 用户主动打开时是「一个可以关掉的窗口」（dialog），自动浮现时
					// 只是状态播报（status）—— 两种语义在 DOM 上也应当分得开，
					// 读屏用户才知道自己面对的是哪一个。
					role: view.opened ? 'dialog' : 'status',
					...(view.opened ? { 'aria-modal': false } : {}),
					'aria-label': t('title'),
					'aria-live': 'polite',
					style: {
						position: 'fixed',
						right: 16,
						bottom: 16,
						zIndex: 30,
						width: 280,
						maxWidth: 'calc(100vw - 32px)',
						display: 'flex',
						flexDirection: 'column',
						gap: 10,
						padding: '10px 12px',
						border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
						borderRadius: RADIUS_LG,
						background: SURFACE_LAYER_2,
						boxShadow: SHADOW_LV2,
						pointerEvents: 'auto',
						// STATUS_LIMIT 提到 50 之后，一次批量可能同时有多行；封顶高度
						// 让面板继续是「角落里的一个 pill」，超出的行改为内部滚动。
						maxHeight: PANEL_MAX_HEIGHT,
						overflowY: 'auto',
					},
				},
				react.createElement(
					'div',
					{
						style: {
							display: 'flex',
							alignItems: 'center',
							gap: 8,
						},
					},
					react.createElement(
						'span',
						{
							style: {
								flex: '1 1 auto',
								fontSize: 11,
								lineHeight: '14px',
								fontWeight: 600,
								letterSpacing: '0.02em',
								textTransform: 'uppercase',
								color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
							},
						},
						t('title'),
					),
					// × 关闭：既关掉用户打开的那一层，也压住自动层（否则下载还在跑时
					// 关掉会被下一轮轮询立刻弹回来，按钮等于没用）。
					react.createElement(
						'button',
						{
							type: 'button',
							'data-dsh-smart-dl': 'close',
							// 只给 aria-label、不给 title：面板里 `title` 的含义已经被
							// 「行内被省略号截断的全名」占满（见 TaskRow 的注释），再加一个
							// 悬停气泡会让「哪些元素挂 title」变得说不清。
							'aria-label': t('close'),
							onClick: () => panelStore.close(),
							onMouseEnter: (event) => {
								const el = event.currentTarget;
								if (el) el.style.background = INTERACTIVE_HOVER;
							},
							onMouseLeave: (event) => {
								const el = event.currentTarget;
								if (el) el.style.background = 'transparent';
							},
							style: {
								flex: 'none',
								width: 20,
								height: 20,
								lineHeight: '16px',
								padding: 0,
								border: 'none',
								borderRadius: RADIUS_SM,
								cursor: 'pointer',
								background: 'transparent',
								color: 'var(--dsw-alias-label-secondary, #6b7280)',
								fontSize: 14,
								transition: 'background 120ms ease',
							},
						},
						'×',
					),
				),
				view.rows.length === 0
					? react.createElement(
							'div',
							{
								style: {
									fontSize: 12,
									lineHeight: '16px',
									color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
								},
							},
							t('empty'),
						)
					: view.rows.map((task) =>
							react.createElement(TaskRow, { key: task.id, task: task, t: t }),
						),
				// 静音开关只出现在**用户打开**的面板里：自动浮现的那几秒是
				// 「播报」，不是「设置」；在浮层里塞开关会让人误触。
				view.opened
					? react.createElement(
							'label',
							{
								style: {
									display: 'flex',
									alignItems: 'center',
									gap: 6,
									fontSize: 12,
									lineHeight: '16px',
									cursor: 'pointer',
									color: 'var(--dsw-alias-label-secondary, #6b7280)',
								},
							},
							react.createElement('input', {
								type: 'checkbox',
								'data-dsh-smart-dl': 'sound-toggle',
								'aria-label': t('sound'),
								checked: !state.muted,
								onChange: () => panelStore.toggleMuted(),
								style: { margin: 0 },
							}),
							t('sound'),
						)
					: null,
			);
		}

		/**
		 * 0.3.0 官方工具卡。
		 *
		 * 0.3.0 的会话不再消费工具自己的 `output.render` 文本，而是按
		 * `tool.call.toolview` 的 key 选择渲染器；业务插件注册自己的 key 后，
		 * 工具调用在会话里就是一张和官方工具行同构的卡片，而不是一段 JSON。
		 *
		 * 这里刻意不引 `@deepseek-ai/dsh-client-ui-primitives`：client.js 的
		 * `require` 只开放 react 等少数模块（见上方 inject 注释），用官方
		 * token + 24px 行的几何自己画，才能在 0.2/0.3 两个宿主上都安全加载。
		 *
		 * 数据来源优先级：`block.meta`（服务端 `presentationMeta`）> 调用参数 >
		 * 结果文本。**不解析英文 render 文案** —— 那是给模型看的，改一个字就会坏。
		 */
		const TOOL_ROW_MONO =
			'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

		/** 工具卡的状态色：官方没有 success 语义 token，绿色与面板保持同一值。 */
		function toolStatusColor(tone) {
			switch (tone) {
				case 'success':
					return SUCCESS_COLOR;
				case 'failed':
					return ERROR_COLOR;
				case 'running':
					return FOCUS_COLOR;
				default:
					return 'var(--dsw-alias-label-secondary, #8a8f98)';
			}
		}

		/** 结果 meta（`presentationMeta` 的投影）；不是对象时按「没有」处理。 */
		function toolMeta(block) {
			const meta = block && block.meta;
			return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
		}

		/** 安全读一个 PartialArguments 字符串字段。 */
		function toolArgsText(block, key) {
			const args = block && block.args;
			if (!args || typeof args.text !== 'function') return '';
			try {
				const value = args.text(key);
				return typeof value === 'string' ? value : '';
			} catch {
				return '';
			}
		}

		/** 安全读一个已完成的 PartialArguments 非字符串字段。 */
		function toolArgsValue(block, key) {
			const args = block && block.args;
			if (!args || typeof args.value !== 'function') return undefined;
			try {
				return args.value(key);
			} catch {
				return undefined;
			}
		}

		function toolArgsTargetCount(block) {
			const value = toolArgsValue(block, 'targets');
			return Array.isArray(value) ? value.length : 0;
		}

		/** URL 末段文件名；解析失败返回空串。 */
		function toolUrlFileName(url) {
			if (typeof url !== 'string' || url === '') return '';
			try {
				const last = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
				return decodeURIComponent(last);
			} catch {
				return '';
			}
		}

		/** 参数里的文件名：优先 output，其次单 URL，批量不给名字（标题用「批量下载」）。 */
		function toolArgsFileName(block) {
			const output = toolArgsText(block, 'output');
			if (output !== '') return output.split(/[\\/]/).pop() || '';
			return toolUrlFileName(toolArgsText(block, 'url'));
		}

		/** 工具结果里的纯文本块（content 里可能混图片，只取 text）。 */
		function toolContentText(block) {
			const content = block && Array.isArray(block.content) ? block.content : [];
			return content
				.map((part) =>
					part && part.type === 'text' && typeof part.text === 'string' ? part.text : '',
				)
				.filter((part) => part !== '')
				.join('\n');
		}

		/** 把状态映射成四档语义色；未知状态在结束后按中性处理。 */
		function toolStatusTone(status, settled) {
			if (status === 'success' || status === 'completed') return 'success';
			if (status === 'failed') return 'failed';
			if (status === 'skipped' || status === 'cancelled') return 'muted';
			if (status === 'background' || status === 'batch' || status === 'running') return 'running';
			return settled ? 'muted' : 'running';
		}

		/** 用非空片段拼一行摘要（顺序：状态、大小、方式…）。 */
		function toolJoinSummary(parts) {
			return parts.filter((part) => typeof part === 'string' && part !== '').join(' · ');
		}

		/** 卡片标题：下载看文件名，状态查询看固定标题。 */
		function toolCardTitle(kind, meta, block, t) {
			if (kind === 'status') return t('toolDownloadStatus');
			const name =
				(meta && typeof meta.name === 'string' && meta.name !== '' ? meta.name : '') ||
				toolArgsFileName(block);
			if (name !== '') return `${t('toolDownload')} ${name}`;
			if (meta && meta.status === 'batch') return t('toolBatch');
			return t('toolDownload');
		}

		/** 折叠态摘要：不展开也能判断这条调用成没成、下了多大。 */
		function toolCardSummary(kind, meta, block, t, settled, failed, text) {
			if (!settled) {
				const count = toolArgsTargetCount(block);
				return count > 1 ? t('toolTasks').replace('{n}', String(count)) : t('toolRunning');
			}
			if (failed) return t('toolFailed');
			if (!meta) {
				const first = (text || '').split('\n').find((line) => line.trim() !== '') || '';
				return first === ''
					? t('toolNoOutput')
					: first.length > 72
						? first.slice(0, 69) + '…'
						: first;
			}
			if (kind === 'status') {
				const total = Number(meta.total);
				if (!Number.isFinite(total) || total <= 0) return t('toolNoTasks');
				return t('toolTasks').replace('{n}', String(total));
			}
			switch (meta.status) {
				case 'success':
					return toolJoinSummary([
						t('toolSuccess'),
						meta.size !== undefined ? formatBytes(meta.size, '') : '',
						typeof meta.method === 'string' ? meta.method : '',
					]);
				case 'failed':
					return t('toolFailed');
				case 'skipped':
					return t('toolSkipped');
				case 'background':
					return toolJoinSummary([
						t('toolBackground'),
						typeof meta.taskId === 'string' ? meta.taskId : '',
						typeof meta.batch === 'string' ? meta.batch : '',
					]);
				case 'batch': {
					const succeeded = Number(meta.succeeded);
					const count = Number(meta.count);
					return Number.isFinite(succeeded) && Number.isFinite(count)
						? `${t('toolSuccess')} ${String(succeeded)}/${String(count)}`
						: t('toolBatch');
				}
				default:
					return '';
			}
		}

		/** 一行 label/value 明细（官方卡片展开区的两列网格）。 */
		function toolDetailRow(key, label, value, t) {
			void t;
			return react.createElement(
				'div',
				{
					key,
					style: {
						display: 'grid',
						gridTemplateColumns: '64px minmax(0, 1fr)',
						gap: 10,
						padding: '2px 0',
						alignItems: 'start',
					},
				},
				react.createElement(
					'span',
					{ style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #9ca3af)' } },
					label,
				),
				react.createElement(
					'span',
					{
						style: {
							fontSize: 12,
							color: 'var(--dsw-alias-label-secondary, #6b7280)',
							minWidth: 0,
							wordBreak: 'break-all',
						},
					},
					value,
				),
			);
		}

		/** `download_status` 展开区的一条任务：名字、状态、百分比、迷你进度条。 */
		function toolStatusTaskRow(task, t) {
			const pct = Math.min(100, Math.max(0, Math.round(Number(task.pct) || 0)));
			const status = typeof task.status === 'string' ? task.status : 'running';
			const label = status === 'completed' ? 'completed' : status;
			const color = toolStatusColor(toolStatusTone(status, true));
			return react.createElement(
				'div',
				{
					key: String(task.id || task.name || ''),
					style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '2px 0' },
				},
				react.createElement(
					'span',
					{
						style: {
							flex: '1 1 auto',
							minWidth: 0,
							overflow: 'hidden',
							textOverflow: 'ellipsis',
							whiteSpace: 'nowrap',
							fontSize: 12,
							color: 'var(--dsw-alias-label-primary, #111827)',
						},
						title: typeof task.name === 'string' ? task.name : undefined,
					},
					typeof task.name === 'string' && task.name !== ''
						? task.name
						: String(task.id || ''),
				),
				react.createElement(
					'span',
					{
						style: {
							flex: 'none',
							fontSize: 11,
							color,
							fontVariantNumeric: 'tabular-nums',
						},
					},
					t(label),
				),
				react.createElement(
					'span',
					{
						style: {
							flex: 'none',
							width: 32,
							fontSize: 11,
							color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
							textAlign: 'right',
							fontVariantNumeric: 'tabular-nums',
						},
					},
					`${String(pct)}%`,
				),
				react.createElement(
					'div',
					{
						'aria-hidden': true,
						style: {
							flex: 'none',
							width: 40,
							height: 3,
							borderRadius: 999,
							background: 'var(--dsw-alias-bg-skeleton, rgba(127,127,127,0.18))',
							overflow: 'hidden',
						},
					},
					react.createElement('div', {
						style: {
							width: `${String(pct)}%`,
							height: '100%',
							borderRadius: 999,
							background: color,
						},
					}),
				),
			);
		}

		/**
		 * 两个工具的共用卡片外壳。
		 *
		 * @param props - `tool.call.toolview` 的 owner props，外加 `kind`。
		 * @returns 官方 24px 行的折叠/展开结构。
		 */
		function SmartDlToolRow(props) {
			const { phase, block, t, kind, openFile } = props;
			// 宿主没有提供 useDisclosure（例如测试夹具）时退化为本地状态：
			// 卡片仍可展开，不因缺一个 hook 就变成死行。
			const disclosure =
				typeof props.useDisclosure === 'function' ? props.useDisclosure() : null;
			const [localExpanded, setLocalExpanded] = react.useState(false);
			const [hovered, setHovered] = react.useState(false);
			const expanded = disclosure ? Boolean(disclosure.expanded) : localExpanded;
			const toggle = () => {
				if (disclosure && typeof disclosure.toggle === 'function') disclosure.toggle();
				else setLocalExpanded((value) => !value);
			};

			const meta = toolMeta(block);
			const settled = phase === 'result';
			const failed = Boolean(block && block.isError === true);
			const text = toolContentText(block);
			const status = kind === 'status' ? '' : meta && typeof meta.status === 'string' ? meta.status : '';
			const tone = toolStatusTone(status, settled);
			const color = toolStatusColor(failed ? 'failed' : tone);
			const title = toolCardTitle(kind, meta, block, t);
			const summary = toolCardSummary(kind, meta, block, t, settled, failed, text);
			const bodyId =
				block && typeof block.callId === 'string' ? `dsh-smartdl-tool-${block.callId}` : undefined;

			const details = [];
			const rawParts = [];
			if (kind === 'status') {
				const tasks = meta && Array.isArray(meta.tasks) ? meta.tasks : [];
				if (tasks.length > 0) {
					details.push(
						react.createElement(
							'div',
							{ key: 'tasks', style: { display: 'flex', flexDirection: 'column' } },
							tasks.map((task) => toolStatusTaskRow(task || {}, t)),
						),
					);
				}
				if (text !== '' && (meta === null || meta.ok === false || tasks.length === 0)) {
					rawParts.push(text);
				}
			} else if (meta) {
				if (typeof meta.path === 'string' && meta.path !== '') {
					details.push(
						toolDetailRow(
							'path',
							t('toolPath'),
							react.createElement(
								'div',
								{
									style: {
										display: 'flex',
										alignItems: 'flex-start',
										gap: 8,
										minWidth: 0,
									},
								},
								react.createElement(
									'span',
									{
										style: {
											minWidth: 0,
											wordBreak: 'break-all',
											fontFamily: TOOL_ROW_MONO,
											fontSize: 11.5,
										},
									},
									meta.path,
								),
								typeof openFile === 'function'
									? react.createElement(
											'button',
											{
												type: 'button',
												'data-dsh-smart-dl': 'tool-open',
												onClick: () => openFile(meta.path),
												style: {
													flex: 'none',
													cursor: 'pointer',
													fontSize: 11,
													lineHeight: '16px',
													padding: '1px 6px',
													borderRadius: RADIUS_SM,
													border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
													background: 'transparent',
													color: 'var(--dsw-alias-label-secondary, #6b7280)',
												},
											},
											t('toolOpen'),
										)
									: null,
							),
							t,
						),
					);
				}
				if (meta.size !== undefined) {
					details.push(
						toolDetailRow('size', t('toolSize'), formatBytes(meta.size, t('sizeUnknown')), t),
					);
				}
				if (typeof meta.method === 'string' && meta.method !== '') {
					details.push(toolDetailRow('method', t('toolMethod'), meta.method, t));
				}
				if (typeof meta.sha256 === 'string' && meta.sha256 !== '') {
					details.push(toolDetailRow('sha256', t('toolChecksum'), meta.sha256, t));
				}
				if (typeof meta.taskId === 'string' && meta.taskId !== '') {
					details.push(toolDetailRow('task', t('toolTaskId'), meta.taskId, t));
				}
				if (typeof meta.batch === 'string' && meta.batch !== '') {
					details.push(toolDetailRow('batch', t('toolBatchId'), meta.batch, t));
				}
				if (meta.status === 'batch') {
					const count = Number(meta.count);
					const succeeded = Number(meta.succeeded);
					const failedCount = Number(meta.failed);
					if (Number.isFinite(count)) {
						details.push(
							toolDetailRow(
								'batch-count',
								t('toolTasks').replace('{n}', ''),
								[
									`${String(succeeded)}/${String(count)}`,
									Number.isFinite(failedCount) ? `${t('toolFailed')} ${String(failedCount)}` : '',
								]
									.filter((part) => part !== '')
									.join(' · '),
								t,
							),
						);
					}
					rawParts.push(text);
				}
				if (meta.status === 'failed' || failed) rawParts.push(text);
			} else if (text !== '') {
				rawParts.push(text);
			}

			return react.createElement(
				'div',
				{
					'data-dsh-smart-dl': kind === 'status' ? 'tool-status' : 'tool-download',
					style: { margin: '2px 0', borderRadius: RADIUS_MD, color: 'var(--dsw-alias-label-primary, #111827)' },
				},
				react.createElement(
					'button',
					{
						type: 'button',
						'data-dsh-smart-dl': 'tool-toggle',
						'aria-expanded': expanded,
						'aria-controls': bodyId,
						'aria-label': expanded ? t('toolCollapse') : t('toolExpand'),
						onClick: toggle,
						onMouseEnter: () => setHovered(true),
						onMouseLeave: () => setHovered(false),
						style: {
							display: 'flex',
							alignItems: 'center',
							gap: 8,
							width: '100%',
							minHeight: 24,
							padding: '0 6px',
							border: 'none',
							borderRadius: RADIUS_SM,
							background: hovered ? INTERACTIVE_HOVER : 'transparent',
							color: 'inherit',
							font: 'inherit',
							textAlign: 'left',
							cursor: 'pointer',
						},
					},
					react.createElement('span', {
						'aria-hidden': true,
						style: {
							flex: 'none',
							width: 6,
							height: 6,
							borderRadius: '50%',
							background: color,
						},
					}),
					react.createElement(
						'span',
						{
							style: {
								flex: '0 1 auto',
								minWidth: 0,
								maxWidth: '58%',
								overflow: 'hidden',
								textOverflow: 'ellipsis',
								whiteSpace: 'nowrap',
								fontSize: 13,
								fontWeight: 400,
							},
							title,
						},
						title,
					),
					summary !== ''
						? react.createElement(
								'span',
								{
									style: {
										flex: '0 1 auto',
										minWidth: 0,
										overflow: 'hidden',
										textOverflow: 'ellipsis',
										whiteSpace: 'nowrap',
										fontSize: 13,
										color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
									},
								},
								summary,
							)
						: null,
					react.createElement('span', { style: { flex: '1 1 auto' } }),
					react.createElement(
						'svg',
						{
							width: 12,
							height: 12,
							viewBox: '0 0 24 24',
							fill: 'none',
							stroke: 'currentColor',
							strokeWidth: 1.8,
							strokeLinecap: 'round',
							strokeLinejoin: 'round',
							'aria-hidden': true,
							style: {
								flex: 'none',
								opacity: 0.55,
								transform: `rotate(${expanded ? '90' : '0'}deg)`,
								transition: 'transform 120ms ease',
							},
						},
						react.createElement('path', { d: 'M9 18l6-6-6-6' }),
					),
				),
				expanded
					? react.createElement(
							'div',
							{
								key: 'body',
								id: bodyId,
								'data-dsh-smart-dl': 'tool-body',
								style: {
									display: 'flex',
									flexDirection: 'column',
									gap: 6,
									margin: '4px 0 2px 22px',
									padding: '0 0 0 8px',
									borderLeft:
										'0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
								},
							},
							details.length > 0
								? react.createElement(
										'div',
										{ key: 'details', style: { display: 'flex', flexDirection: 'column' } },
										details,
									)
								: null,
							rawParts.length > 0
								? react.createElement(
										'pre',
										{
											key: 'raw',
											style: {
												margin: 0,
												padding: '6px 8px',
												borderRadius: RADIUS_SM,
												background: 'var(--dsw-alias-bg-skeleton, rgba(127,127,127,0.08))',
												color: 'var(--dsw-alias-label-secondary, #6b7280)',
												fontFamily: TOOL_ROW_MONO,
												fontSize: 11,
												lineHeight: 1.55,
												whiteSpace: 'pre-wrap',
												wordBreak: 'break-word',
											},
										},
										rawParts.join('\n'),
									)
								: null,
						)
					: null,
			);
		}

		/** `smart_download` 的官方工具卡。 */
		function SmartDownloadToolRow(props) {
			return react.createElement(SmartDlToolRow, Object.assign({}, props, { kind: 'download' }));
		}

		/** `download_status` 的官方工具卡。 */
		function SmartDownloadStatusToolRow(props) {
			return react.createElement(SmartDlToolRow, Object.assign({}, props, { kind: 'status' }));
		}

		/**
		 * The `sidebar.panellist` glyph.
		 *
		 * Why this component is almost empty: the sidebar renders the button
		 * itself — its own `PanelRow` builds the `<button>` with the click
		 * handler, `aria-label`, `aria-current` and the active state, and hands
		 * us only `{ size, active }` to draw with (`dsh-client-ui-sidebar/lib/
		 * client.js:173-199`; the plugin manager's icon is likewise a bare
		 * `({ size }) => jsx(Icon…, { size })`). Writing our own `onClick` here
		 * would be dead code, and re-declaring the a11y attributes would fight
		 * the shell's.
		 *
		 * Inline SVG on purpose (no new dependency, no bundled asset): our
		 * client.js is a hand-written classic script whose `require` is limited
		 * to a small whitelist, and the official primitives package is not
		 * known to be in it — see PLAN-DLMANAGER §1.5.
		 *
		 * @param props - `{ size, active }` from the sidebar row.
		 * @returns the glyph.
		 */
		function SmartDlSidebarIcon({ size, active }) {
			const px = typeof size === 'number' && size > 0 ? size : 18;
			return react.createElement(
				'svg',
				{
					width: px,
					height: px,
					viewBox: '0 0 24 24',
					fill: 'none',
					stroke: 'currentColor',
					strokeWidth: 1.6,
					strokeLinecap: 'round',
					strokeLinejoin: 'round',
					'aria-hidden': true,
					focusable: false,
					// The sidebar picks the colour; we only follow `active` for the
					// one thing an icon legitimately owns — which glyph to draw.
					style: { display: 'block' },
				},
				// A download tray: the arrow into the tray is the "incoming" half,
				// the tray the "already here" half. One shape, both meanings.
				react.createElement('path', { key: 'arrow', d: 'M12 3v11' }),
				react.createElement('path', { key: 'head', d: 'M8 10l4 4 4-4' }),
				react.createElement('path', { key: 'tray', d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }),
				active === true
					? react.createElement('path', { key: 'active', d: 'M12 3v11', strokeWidth: 2.2 })
					: null,
			);
		}

		/**
		 * One manager row: what it is, where it went, and the two things you can
		 * do about it.
		 *
		 * `presence` is read from the shared store (filled by `inspect`), never
		 * computed here: the verdict needs an `lstat` on the Host, and guessing
		 * it in the browser would be exactly the kind of "looks right, isn't"
		 * this project keeps getting bitten by. With no verdict yet the row is
		 * conservative — no destructive option.
		 *
		 * @param props - the task, the locale seat, and the row's callbacks.
		 * @returns the row element.
		 */
		function SmartDlManagerRow({
			task,
			t,
			presence,
			onReveal,
			onDelete,
			onPause,
			onCancel,
			onRetry,
			busy,
			actionsDisabled,
			checked,
			onToggle,
		}) {
			// Delete 键：焦点在本行时打开确认框（不是直接删——不可逆操作的刹车仍在）。
			const onRowKeyDown = (event) => {
				if (event.key !== 'Delete') return;
				// 行级动作在途时不允许再打开删除确认：取消 / 重试还没落定时
				// 删除可能与它抢同一条记录，用户会看到「删掉的文件又回来了」。
				if (actionsDisabled === true) return;
				event.preventDefault();
				onDelete(task);
			};
			void onRowKeyDown;
			const label = shortLabel(task) || t('untitled');
			const state = panelStore_PresenceOf(presence, task.id);
			const deletable = canDeleteLocalFile(state.presence);
			const revealable = canReveal(task, state.presence);
			const blocker = presenceBlockerKey(state.presence);
			// 行内「时间」：没有可展示的时间戳时整个 span 不渲染（不留一个空位）
			const when = formatShortTime(task.updatedAt);

			const pct = pctOf(task);
			const statusColor = semanticColor('task', task.status);
			const presenceColor = semanticColor('presence', state.presence);
			// 取消只对**正在跑**的任务有意义；重试只对失败 / 已取消有意义。
			// 其余状态不渲染按钮，而不是渲染一个永远置灰的按钮：管理器里每条
			// 记录都要扫一眼，恒定无效的控件只是噪声。
			const canCancel = task.status === 'running';
			const canPause = task.status === 'running';
			const canRetry =
				task.status === 'failed' || task.status === 'cancelled' || task.status === 'paused';
			const isBusy = busy === true;
			// 只允许一条行级动作在途。别的行在这期间必须**禁用**，否则点击会被
			// `acting !== null` 静默吞掉（看起来像按钮坏了）。但只有当前行显示
			// 「正在取消 / 正在重试」—— 把全局禁用当成 busy 会让所有行都变成
			// 「正在重试」，那是假的。
			const blocked = actionsDisabled === true || isBusy;

			return react.createElement(
				'div',
				{
					'data-dsh-smart-dl': 'manager-row',
					'data-task-id': task.id,
					tabIndex: 0,
					onKeyDown: onRowKeyDown,
					style: {
						display: 'flex',
						flexDirection: 'column',
						gap: 8,
						padding: '12px 14px',
						border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
						borderRadius: RADIUS_MD,
						// hover / 键盘聚焦都给可见反馈：Delete 键是行级操作，
						// 用户必须能看见「焦点现在在哪一行」，否则会误删别的文件。
						transition: 'border-color 120ms ease, background 120ms ease',
						background: 'var(--dsw-alias-bg-layer, transparent)',
					},
					onMouseEnter: (event) => {
						const el = event.currentTarget;
						if (el) el.style.background = INTERACTIVE_HOVER;
					},
					onMouseLeave: (event) => {
						const el = event.currentTarget;
						if (el) el.style.background = 'var(--dsw-alias-bg-layer, transparent)';
					},
					onFocus: (event) => {
						const el = event.currentTarget;
						if (el) el.style.borderColor = FOCUS_COLOR;
					},
					onBlur: (event) => {
						const el = event.currentTarget;
						if (el) el.style.borderColor = '';
					},
				},
				react.createElement(
					'div',
					{ style: { display: 'flex', alignItems: 'center', gap: 8 } },
					react.createElement('input', {
						type: 'checkbox',
						'data-dsh-smart-dl': 'row-check',
						'data-task-id': task.id,
						// 逐行勾选框的可达性标签必须能区分行（读屏用户逐行 Tab 时
						// 听到 N 个「全选」无从分辨），用任务名兜底 id。
						'aria-label': String(task.name || task.id || ''),
						checked: Boolean(checked),
						onChange: () => {
							if (typeof onToggle === 'function') onToggle(task.id);
						},
						style: { flex: 'none', cursor: 'pointer' },
					}),
					// 状态色点：比文字更早进入视线（一眼扫出哪条失败/在进行）
					react.createElement('span', {
						key: 'dot',
						'data-dsh-smart-dl': 'status-dot',
						style: {
							flex: 'none',
							width: 8,
							height: 8,
							borderRadius: '50%',
							background: statusColor,
						},
						title: t(task.status === 'completed' ? 'completed' : task.status),
					}),
					react.createElement(
						'span',
						{
							key: 'name',
							style: { flex: '1 1 auto', fontWeight: 600, fontSize: 13, wordBreak: 'break-all' },
							title: fullLabel(task) || undefined,
						},
						label,
					),
					react.createElement(
						'span',
						{
							key: 'pct',
							'data-dsh-smart-dl': 'pct',
							style: { flex: 'none', fontSize: 11, opacity: 0.75, fontVariantNumeric: 'tabular-nums' },
						},
						`${String(pct)}%`,
					),
				),
				// 进度条：3px 高、圆角、按状态着色；0% 时也不塌陷（保留 1px 轨道）
				react.createElement(
					'div',
					{
						key: 'bar',
						style: {
							height: 3,
							borderRadius: 999,
							background: 'var(--dsw-alias-bg-skeleton, rgba(127,127,127,0.18))',
							overflow: 'hidden',
						},
					},
					react.createElement('div', {
						'data-dsh-smart-dl': 'progress-bar',
						style: {
							width: `${pct}%`,
							height: '100%',
							borderRadius: 999,
							background: statusColor,
						},
					}),
				),
				react.createElement(
					'div',
					{ style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 11 } },
					react.createElement(
						'span',
						{ key: 'status', style: { color: statusColor, fontWeight: 600 } },
						t(task.status === 'completed' ? 'completed' : task.status),
					),
					state.size !== undefined && state.size !== null
						? react.createElement('span', { key: 'size', style: { opacity: 0.75 } }, formatBytes(state.size, t('sizeUnknown')))
						: null,
					// 速度：只在**还有速度可报**时出现（进度的 spd 是 aria2/curl 摘要里
					// 解析出来的瞬时值，完成/失败后就不再有）—— 与浮层行同一约定。
					task.spd
						? react.createElement(
								'span',
								{
									key: 'spd',
									'data-dsh-smart-dl': 'speed',
									style: { opacity: 0.75, fontVariantNumeric: 'tabular-nums' },
								},
								task.spd,
							)
						: null,
					// ETA 只在下载中才有意义：已完成的任务报「剩余 0s」是噪声。
					task.eta && task.status === 'running'
						? react.createElement(
								'span',
								{
									key: 'eta',
									'data-dsh-smart-dl': 'eta',
									style: { opacity: 0.75, fontVariantNumeric: 'tabular-nums' },
								},
								t('eta', { eta: task.eta }),
							)
						: null,
					when !== ''
						? react.createElement(
								'span',
								{ key: 'time', 'data-dsh-smart-dl': 'updated-at', style: { opacity: 0.75 }, title: t('updatedAt') },
								when,
							)
						: null,
					// presence 徽标：独立成块（此前与状态文字混排，扫不出来）
					react.createElement(
						'span',
						{
							key: 'presence',
							'data-dsh-smart-dl': 'presence',
							style: {
								padding: '1px 6px',
								borderRadius: 999,
								fontSize: 10,
								color: presenceColor,
								border: `1px solid ${presenceColor}`,
								opacity: 0.9,
							},
						},
						t(presenceKey(state.presence)),
					),
				),
				react.createElement(
					'div',
					{ style: { display: 'flex', gap: 8, marginTop: 2 } },
					react.createElement(
						'button',
						{
							type: 'button',
							'data-dsh-smart-dl': 'reveal',
							'aria-label': t('reveal'),
							disabled: !revealable,
							title: revealable ? t('reveal') : t('revealDisabled'),
							onClick: () => onReveal(task),
							style: {
								cursor: revealable ? 'pointer' : 'default',
								fontSize: 12,
								height: 28, lineHeight: '18px', padding: '0 10px',
								borderRadius: RADIUS_SM,
								border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
								background: 'transparent',
								color: 'var(--dsw-alias-label-secondary, #8a8f98)',
								opacity: revealable ? 1 : 0.45,
							},
						},
						t('reveal'),
					),
					react.createElement(
						'button',
						{
							type: 'button',
							'data-dsh-smart-dl': 'delete',
							'aria-label': t('deleteRecord'),
							disabled: blocked,
							onClick: () => onDelete(task),
							style: {
								cursor: blocked ? 'default' : 'pointer',
								fontSize: 12,
								height: 28, lineHeight: '18px', padding: '0 10px',
								borderRadius: RADIUS_SM,
								// 删除是破坏性操作：描边用 error 色但不填充，
								// 保持「可点但不诱导」的分寸。
								border: `1px solid ${ERROR_COLOR}`,
								background: 'transparent',
								color: ERROR_COLOR,
								opacity: blocked ? 0.45 : 0.9,
							},
						},
						t('deleteRecord'),
					),
					canPause
						? react.createElement(
								'button',
								{
									type: 'button',
									'data-dsh-smart-dl': 'pause',
									'aria-label': t('pause'),
									disabled: blocked,
									title: isBusy ? t('pausing') : t('pause'),
									onClick: () => {
										if (typeof onPause === 'function') onPause(task);
									},
									style: {
										cursor: blocked ? 'default' : 'pointer',
										fontSize: 12,
										height: 28, lineHeight: '18px', padding: '0 10px',
										borderRadius: RADIUS_SM,
										border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
										background: 'transparent',
										color: 'var(--dsw-alias-label-secondary, #8a8f98)',
										opacity: blocked ? 0.45 : 1,
									},
								},
								isBusy ? t('pausing') : t('pause'),
							)
						: null,
					canCancel
						? react.createElement(
								'button',
								{
									type: 'button',
									'data-dsh-smart-dl': 'cancel',
									'aria-label': t('cancel'),
									disabled: blocked,
									title: isBusy ? t('cancelling') : t('cancel'),
									onClick: () => {
										if (typeof onCancel === 'function') onCancel(task);
									},
									style: {
										cursor: blocked ? 'default' : 'pointer',
										fontSize: 12,
										height: 28, lineHeight: '18px', padding: '0 10px',
										borderRadius: RADIUS_SM,
										border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
										background: 'transparent',
										color: 'var(--dsw-alias-label-secondary, #8a8f98)',
										opacity: blocked ? 0.45 : 1,
									},
								},
								isBusy ? t('cancelling') : t('cancel'),
							)
						: null,
					canRetry
						? react.createElement(
								'button',
								{
									type: 'button',
									'data-dsh-smart-dl': 'retry',
									'aria-label': t('retry'),
									disabled: blocked,
									title: isBusy ? t('retrying') : t('retry'),
									onClick: () => {
										if (typeof onRetry === 'function') onRetry(task);
									},
									style: {
										cursor: blocked ? 'default' : 'pointer',
										fontSize: 12,
										height: 28, lineHeight: '18px', padding: '0 10px',
										borderRadius: RADIUS_SM,
										border: `1px solid ${FOCUS_COLOR}`,
										background: 'transparent',
										color: FOCUS_COLOR,
										opacity: blocked ? 0.45 : 1,
									},
								},
								isBusy ? t('retrying') : t('retry'),
							)
						: null,
				),
				// Why the destructive option is missing, when it is. Silence here
				// reads as "the button is broken"; one line reads as "by design".
				blocker === null && deletable
					? null
					: react.createElement(
							'div',
							{ style: { fontSize: 11, opacity: 0.75 } },
							blocker === null ? null : t(blocker),
						),
			);
		}

		/** Read one task's cached verdict out of the store's presence map. */
		function panelStore_PresenceOf(presence, taskId) {
			const hit = presence instanceof Map ? presence.get(String(taskId)) : undefined;
			if (!hit) return { presence: 'unknown', outPath: '', size: undefined };
			return {
				presence: typeof hit.presence === 'string' ? hit.presence : 'unknown',
				outPath: typeof hit.outPath === 'string' ? hit.outPath : '',
				size: typeof hit.size === 'number' ? hit.size : undefined,
			};
		}

		/**
		 * The delete confirmation.
		 *
		 * Two rules it exists to enforce, both from the user:
		 *   1. show the **full absolute path** and the size — a destructive
		 *      action must never be confirmed against a truncated label;
		 *   2. offer "also delete the local file" **only** when the Host says the
		 *      file is still there and still ours (`presence === 'present'`),
		 *      otherwise only the record can go ("如果移走便只有删除记录").
		 *
		 * It also states plainly that deleting the file is permanent and skips
		 * the recycle bin — there is no trash service in this runtime, so the
		 * confirmation is the only warning the user gets.
		 *
		 * @param props - the task, its verdict, the locale seat, and callbacks.
		 * @returns the dialog element.
		 */
		/** 官方 28px 小按钮（Button.module.css 的 .sm）的本地等价样式。 */
		function smallButtonStyle(color, outline) {
			return {
				display: 'inline-flex',
				alignItems: 'center',
				justifyContent: 'center',
				height: 28,
				padding: '0 12px',
				boxSizing: 'border-box',
				border: outline ? `1px solid ${color}` : 'none',
				borderRadius: RADIUS_SM,
				background: 'transparent',
				color,
				fontSize: 12,
				lineHeight: '18px',
				cursor: 'pointer',
				transition: 'background 120ms ease',
			};
		}

		/** 悬停填充：与官方的 interactive-bg-hover 同一档；离开时回到常态底色。 */
		function hoverFill(event, enabled, idle) {
			const el = event.currentTarget;
			if (el) el.style.background = enabled ? INTERACTIVE_HOVER : idle === undefined ? 'transparent' : idle;
		}

		function SmartDlConfirmDialog({ task, t, verdict, onRecordOnly, onWithFile, onCancel, defaultAction }) {
			const deletable = canDeleteLocalFile(verdict.presence);
			const blocker = presenceBlockerKey(verdict.presence);
			const outPath = verdict.outPath !== '' ? verdict.outPath : '(no path recorded)';

			return react.createElement(
				'div',
				{
					'data-dsh-smart-dl': 'confirm',
					role: 'dialog',
					'aria-modal': true,
					'aria-label': t('confirmTitle'),
					style: {
						position: 'fixed',
						inset: 0,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						background: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.32))',
						backdropFilter: 'var(--dsw-mask-blur, none)',
						zIndex: 40,
					},
				},
				react.createElement(
					'div',
					{
						style: {
							width: 420,
							maxWidth: 'calc(100vw - 32px)',
							display: 'flex',
							flexDirection: 'column',
							gap: 12,
							padding: 24,
							boxSizing: 'border-box',
							borderRadius: RADIUS_PANEL,
							background: SURFACE_LAYER_2,
							boxShadow: SHADOW_LV3,
						},
					},
					react.createElement(
						'div',
						{ style: { fontWeight: 500, fontSize: 16, lineHeight: '24px' } },
						t('confirmTitle'),
					),
					react.createElement(
						'div',
						{
							style: {
								fontSize: 14,
								lineHeight: '22px',
								color: 'var(--dsw-alias-label-secondary, #6b7280)',
								wordBreak: 'break-all',
							},
						},
						`${t('confirmPath')}: ${outPath}`,
					),
					react.createElement(
						'div',
						{
							style: {
								fontSize: 14,
								lineHeight: '22px',
								color: 'var(--dsw-alias-label-secondary, #6b7280)',
							},
						},
						`${t('confirmSize')}: ${formatBytes(verdict.size, t('sizeUnknown'))}`,
					),
					blocker === null
						? null
						: react.createElement(
								'div',
								{
									key: 'why',
									style: {
										fontSize: 14,
										lineHeight: '22px',
										color: 'var(--dsw-alias-label-secondary, #6b7280)',
									},
								},
								t(blocker),
							),
					react.createElement(
						'div',
						{ style: { fontSize: 12, lineHeight: '18px', color: WARN_COLOR } },
						t('confirmIrreversible'),
					),
					react.createElement(
						'div',
						{ style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
						react.createElement(
							'button',
							{
								type: 'button',
								'data-dsh-smart-dl': 'confirm-cancel',
								onClick: onCancel,
								onMouseEnter: (event) => hoverFill(event, true),
								onMouseLeave: (event) => hoverFill(event, false),
								style: smallButtonStyle('var(--dsw-alias-label-secondary, #6b7280)', false),
							},
							t('confirmCancel'),
						),
						react.createElement(
							'button',
							{
								type: 'button',
								'data-dsh-smart-dl': 'confirm-record-only',
								onClick: onRecordOnly,
				// 默认焦点 = 上次用的选项（Enter 即确认）。file 不可用时焦点仍落在这。
							autoFocus: defaultAction === 'file' && deletable ? false : true,
							onMouseEnter: (event) => hoverFill(event, true),
							onMouseLeave: (event) => hoverFill(event, false),
							style: smallButtonStyle('var(--dsw-alias-label-primary, #111827)', false),
							},
							t('confirmRecordOnly'),
						),
						deletable
							? react.createElement(
									'button',
									{
										type: 'button',
										'data-dsh-smart-dl': 'confirm-with-file',
										onClick: onWithFile,
										autoFocus: defaultAction === 'file' && deletable,
										onMouseEnter: (event) => hoverFill(event, true),
										onMouseLeave: (event) => hoverFill(event, false),
										style: smallButtonStyle(ERROR_COLOR, true),
									},
									t('confirmWithFile'),
								)
							: null,
					),
				),
			);
		}

		/**
		 * The manager page: the whole main area, one row per download.
		 *
		 * Registered as a **keyed** `main` slot, which is what makes it a page
		 * rather than a floating card — the Host swaps the conversation out for
		 * it (`selectPanel(PANEL_ID)` opens, `selectPanel(null)` goes back).
		 * That is the plugin-manager shape, and it is what the user asked for
		 * ("占满主区的一页").
		 *
		 * It does **not** poll: the overlay pill is the single poller and feeds
		 * the shared store, so a page open for two minutes costs the same Host
		 * traffic as a pill sitting in the corner. `inspect` is called once per
		 * task when the page mounts, and again after any operation that could
		 * have changed the file.
		 *
		 * @param props - the shared store, the manage caller, and the locale seat.
		 * @returns the page element.
		 */
		function SmartDlManagerPage({ panelStore, manage, reveal, t, onClose, storage: storageProp }) {
			const [, setRevision] = react.useState(0);
			react.useEffect(
				() => panelStore.subscribe(() => setRevision((n) => n + 1)),
				[panelStore],
			);
			// 记住上次的删除选项：删除是高频操作，确认框的两个按钮每次重选是纯重复
			// 劳动。记住它并作为确认框的默认焦点（Enter 即确认），刹车仍在（对话框
			// 还在、内容仍展示），但路径从三次点击变成两次按键。
			const storage = storageProp !== undefined ? storageProp : pageStorage();
			const lastDelete = readLastDelete(storage);
			// The task awaiting confirmation, kept as local UI state: it is one
			// interaction's worth of data, not something any other slot needs.
			const [pending, setPending] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			// 筛选 / 搜索 / 多选：都是「这一页怎么看」的局部状态，别的插槽不需要。
			const [filter, setFilter] = react.useState('all');
			const [query, setQuery] = react.useState('');
			const [checked, setChecked] = react.useState([]);
			const [batching, setBatching] = react.useState(false);
			// 正在执行的行级动作（取消 / 重试）。只允许一条在途：这两个操作都会
			// 改变同一条任务的运行态，连点两次没有第二种合理解释。
			const [acting, setActing] = react.useState(null);

			const state = panelStore.getSnapshot();
			const tasks = state.tasks === null ? [] : state.tasks;

			/** 任务属于哪个筛选桶。未知状态一律归到「全部」以外的其它桶之外。 */
			const bucketOf = (task) => {
				if (task.status === 'completed') return 'done';
				// paused 归入「失败/取消」桶：它是需要用户介入的未完成任务，
				// 和失败/取消出现在同一个「要看一眼」的清单里。
				if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'paused') return 'problem';
				return 'running';
			};

			/**
			 * 当前可见的行（筛选 + 搜索之后）。
			 *
			 * 为什么先筛选再搜索：搜索只在「用户正在看的那部分」里过滤，否则
			 * 「下载中 + 搜 foo」会冒出一堆已完成的旧记录，反直觉。
			 */
			const visible = tasks.filter((task) => {
				if (filter !== 'all' && bucketOf(task) !== filter) return false;
				const q = query.trim().toLowerCase();
				if (q === '') return true;
				return String(shortLabel(task) || '').toLowerCase().includes(q);
			});
			const counts = {
				all: tasks.length,
				running: tasks.filter((t) => bucketOf(t) === 'running').length,
				done: tasks.filter((t) => bucketOf(t) === 'done').length,
				problem: tasks.filter((t) => bucketOf(t) === 'problem').length,
			};
			// 多选只在「当前可见」里生效：全选选的是筛出来的那些，不是全部任务 ——
			// 否则用户在「失败」筛选下点全选，会连看不见的完成记录一起删掉。
			const visibleIds = visible.map((task) => task.id);
			const checkedVisible = checked.filter((id) => visibleIds.includes(id));
			const allChecked = visible.length > 0 && checkedVisible.length === visible.length;

			const toggleChecked = (id) => {
				setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev.concat([id])));
			};
			const toggleAll = () => {
				if (allChecked) {
					setChecked(checked.filter((id) => !visibleIds.includes(id)));
				} else {
					// 只写**可见**的 id：选择范围本身就是筛选结果，不再靠 checkedVisible 兜底。
					setChecked(visibleIds);
				}
			};

			/**
			 * 批量删除记录 —— **只删记录，绝不删本地文件**。
			 *
			 * 为什么批量不提供「连文件一起删」：一次误选就是多个文件永久消失
			 * （不进回收站），这个不对称的代价太大。要删文件就逐行进确认框，
			 * 那里有完整路径、大小与不可恢复声明。
			 */
			const batchDelete = async () => {
				const ids = checkedVisible.slice();
				if (ids.length === 0) return;
				setBatching(true);
				let ok = 0;
				let fail = 0;
				for (const id of ids) {
					try {
						const result = await manage({ op: 'forget', taskId: id });
						const value = result && result.ok ? result.value : null;
						const removed = value && Array.isArray(value.recordRemoved) ? value.recordRemoved : [];
						if (removed.length > 0) {
							ok += 1;
							panelStore.clearPresence(id);
						} else {
							// 删不掉的那条**留在列表里**（它的记录还在磁盘上），
							// 用户因此还看得见、还能重试 —— 而不是「以为删了」。
							fail += 1;
						}
					} catch {
						fail += 1;
					}
				}
				// 函数式更新：批量循环期间用户仍可勾选/取消勾选其它行，不能用
				// 渲染时的 checked 快照覆盖掉那些变更。
				setChecked((prev) => prev.filter((id) => !ids.includes(id)));
				setBatching(false);
				await inspectAll();
				if (fail === 0) {
					setNotice(t('batchDone').replace('{n}', String(ok)));
				} else {
					setNotice(
						t('batchPartial').replace('{ok}', String(ok)).replace('{fail}', String(fail)),
					);
				}
			};

			/** Refresh every row's verdict. Cheap on purpose: one call per task. */
			const inspectAll = async () => {
				for (const task of tasks) {
					try {
						const result = await manage({ op: 'inspect', taskId: task.id });
						if (result && result.ok) panelStore.setPresence(task.id, result.value);
					} catch {
						// One bad row must not blank the page; the row keeps its
						// conservative "unknown" verdict and stays deletable by
						// record only.
					}
				}
			};

			// 任务 id 集合的稳定签名：管理页可能在第一次轮询落库之前就打开
			// （state.tasks === null -> tasks = []），只在挂载时 inspect 一轮的话，
			// 之后从 store 到达的行永远拿不到 presence 判定（徽标恒为 unknown、
			// 「在文件夹中显示」恒置灰）。依赖 id 签名 —— 行集变化时补一轮；
			// 行内状态变化不触发（presence 针对的是文件在不在磁盘）。
			const taskIdsSignature = tasks.map((task) => task.id).join('|');
			react.useEffect(() => {
				void inspectAll();
				// eslint-disable-next-line react-hooks/exhaustive-deps
			}, [taskIdsSignature]);

			const revealTask = async (task) => {
				const verdict = panelStore_PresenceOf(state.presence, task.id);
				const outPath = verdict.outPath !== '' ? verdict.outPath : task.outPath;
				if (typeof outPath !== 'string' || outPath === '') return;
				// ① 首选宿主能力：remote:desktopFiles（0.4.0）或 remote.session
				// （≤0.3）可用时由宿主原生定位（选中文件）。
				try {
					const result = await reveal(outPath);
					// `reveal` 在「没有命名空间」「方法已移除」「抛错」「宿主拒绝」
					// 四种情况下都是 **返回 { ok:false }** 而不是抛异常 ——
					// 只看 try/catch 会让「点了没反应」变成静默失败。
					if (result && result.ok !== false) return;
				} catch {
					// 落到 ②
				}
				// ② 降级：让**宿主进程**去开文件管理器（服务端 op:'reveal'）。
				// 0.4.0 已从 remote.session 移除 openWorkspacePath，若 desktopFiles
				// 也不可用，服务端仍能起子进程（explorer /select, 等），路径只来自
				// 插件自己的记录并走同一套校验，所以安全性和 ① 一样。
				try {
					const result = await manage({ op: 'reveal', taskId: task.id });
					const value = result && result.ok ? result.value : null;
					if (value && value.revealed === true) return;
					setNotice(value ? revealFailureText(value, t) : t('revealFailed'));
				} catch {
					setNotice(t('revealFailed'));
				}
			};

			const remove = async (task, withFile) => {
				setPending(null);
				let result = null;
				try {
					// `confirm` 只在该为 true 时出现：forget 的契约里没有这个字段，
					// 多带一个 `confirm:false` 只会让服务端多一个「为什么在这里」的疑问。
					const body = withFile
						? { op: 'delete', taskId: task.id, confirm: true }
						: { op: 'forget', taskId: task.id };
					result = await manage(body);
				} catch {
					setNotice(t('actionFailed'));
					return;
				}
				// PANEL-DL-1：`ok` 的语义是「请求被处理」，不是「文件已删」——
				// busy/denied/changed/is-dir/is-link/running 这些失败也返回
				// ok:true + fileDeleted:false。所以不能再用 ok 分支「删没删」，
				// 必须看 value 里到底删了什么：记录删了才允许行消失。
				const value = result && result.ok ? result.value : null;
				const recordRemoved = value && Array.isArray(value.recordRemoved) ? value.recordRemoved : [];
				if (!value || recordRemoved.length === 0) {
					// 请求被处理了，但记录没删成（busy/denied/changed/is-dir/is-link/
					// running）：行必须留着（它还指向一个真实的产物），并把服务端
					// 给出的具体原因告诉用户，而不是一句笼统的「操作失败」。
					setNotice(deleteFailureText(value, t) || t('actionFailed'));
					return;
				}
				panelStore.clearPresence(task.id);
				// Force the shared snapshot to refresh: the record is gone,
				// and the pill's next poll may be up to 2 seconds away.
				panelStore.publish(tasks.filter((row) => row.id !== task.id));
				await inspectAll();
				// 记住这次用的是哪个选项，下次确认框默认焦点就在它上。
				writeLastDelete(storage, withFile ? 'file' : 'record');
				// PANEL-DL-2：记录已删但产物没删成时（只在 withFile 的竞态下可能，
				// 例如点击后文件被移走），也要说清楚——记录没了但文件还在磁盘上。
				if (withFile && value.fileDeleted === false) {
					setNotice(deleteFailureText(value, t));
				}
			};

			/**
			 * 取消一条正在跑的任务。
			 *
			 * 不发 `confirm`：取消不是不可逆操作（最多损失未完成的进度），
			 * 而删除产物仍走确认框。成功只代表 Host 已发出 abort；真正的
			 * cancelled 终态由下一次状态轮询呈现。
			 */
			const cancelTask = async (task) => {
				if (acting !== null) return;
				setActing({ id: task.id, op: 'cancel' });
				try {
					const result = await manage({ op: 'cancel', taskId: task.id });
					const value = result && result.ok ? result.value : null;
					if (value && value.cancelled === true) {
						setNotice(t('cancelRequested'));
					} else {
						setNotice(cancelFailureText(value, t));
					}
				} catch {
					setNotice(t('actionFailed'));
				} finally {
					setActing(null);
				}
			};

			/**
			 * 暂停一条正在跑的任务（1.8.0）。
			 *
			 * 不发 confirm：暂停是可逆操作（半包与指纹保留，「重试」即继续）。
			 * 成功只代表 Host 已发出带暂停 reason 的 abort；paused 终态由下一次
			 * 状态轮询呈现。
			 */
			const pauseTask = async (task) => {
				if (acting !== null) return;
				setActing({ id: task.id, op: 'pause' });
				try {
					const result = await manage({ op: 'pause', taskId: task.id });
					const value = result && result.ok ? result.value : null;
					if (value && value.paused === true) {
						setNotice(t('pauseRequested'));
					} else {
						setNotice(cancelFailureText(value, t));
					}
				} catch {
					setNotice(t('actionFailed'));
				} finally {
					setActing(null);
				}
			};

			/**
			 * 重试一条失败 / 已取消的任务。
			 *
			 * 同样不发 `confirm`：它只会在**原有记录**上重新发起下载，
			 * 不改动已有产物（是否覆盖仍由记录里的 ifExists 决定）。
			 */
			const retryTask = async (task) => {
				if (acting !== null) return false;
				setActing({ id: task.id, op: 'retry' });
				try {
					const result = await manage({ op: 'retry', taskId: task.id });
					const value = result && result.ok ? result.value : null;
					if (value && value.started === true) {
						setNotice(t('retryStarted'));
						return true;
					}
					setNotice(retryFailureText(value, t));
					return false;
				} catch {
					setNotice(t('actionFailed'));
					return false;
				} finally {
					setActing(null);
				}
			};

			/**
			 * 重试全部失败项（1.8.0）：对当前任务列表里所有
			 * failed / cancelled / paused 的行顺序调用既有单行 retry。
			 *
			 * 为什么客户端循环而不是服务端批量 op：startRetry 的白名单与
			 * 元数据校验逐条生效，N 次调用没有第二种语义；批量 op 反而要重造
			 * 一套聚合错误报告。顺序执行保证「行级动作在途互斥」的既有纪律。
			 */
			const retryAllFailed = async () => {
				if (acting !== null) return;
				const targets = tasks.filter(
					(task) => task.status === 'failed' || task.status === 'cancelled' || task.status === 'paused',
				);
				if (targets.length === 0) {
					setNotice(t('retryAllNone'));
					return;
				}
				let started = 0;
				for (const task of targets) {
					// retryTask 返回是否真的启动：全被拒（如全部 no-request）时不能
					// 再报「已对全部可重试的失败项发起重试」—— 那是谎报。
					if (await retryTask(task)) started += 1;
				}
				setNotice(t(started > 0 ? 'retryAllStarted' : 'retryAllNone'));
			};

			return react.createElement(
				'div',
				{
					'data-dsh-smart-dl': 'manager',
					style: {
						display: 'flex',
						flexDirection: 'column',
					flex: '1 1 auto',
						gap: 12,
						height: '100%',
						padding: 16,
						boxSizing: 'border-box',
						overflowY: 'auto',
					},
				},
				react.createElement(
					'div',
					{ style: { display: 'flex', alignItems: 'center', gap: 8 } },
					react.createElement(
						'span',
						{ style: { flex: '1 1 auto', fontWeight: 500, fontSize: 16, lineHeight: '24px' } },
						t('panel'),
					),
					react.createElement(
						'button',
						{
							type: 'button',
							'data-dsh-smart-dl': 'manager-close',
							'aria-label': t('panelClose'),
							onClick: () => {
								setPending(null);
								if (typeof onClose === 'function') onClose();
							},
							onMouseEnter: (event) => hoverFill(event, true),
							onMouseLeave: (event) => hoverFill(event, false),
							style: smallButtonStyle('var(--dsw-alias-label-secondary, #6b7280)', false),
						},
						t('panelClose'),
					),
				),
				react.createElement(
					'div',
					{ style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
					// 筛选 tab（带计数：不看数字不知道哪一类有多少）
					...[
						['all', 'filterAll'],
						['running', 'filterRunning'],
						['done', 'filterDone'],
						['problem', 'filterProblem'],
					].map(([key, labelKey]) => {
						const active = filter === key;
						return react.createElement(
							'button',
							{
								key: key,
								type: 'button',
								'data-dsh-smart-dl': `filter-${key}`,
								onClick: () => {
									setFilter(key);
									setChecked([]);
								},
								onMouseEnter: (event) => hoverFill(event, true),
								onMouseLeave: (event) => hoverFill(event, false, active ? GHOST_ACTIVE_FILL : 'transparent'),
								style: {
									cursor: 'pointer',
									fontSize: 12,
									lineHeight: '18px',
									height: 28,
									padding: '0 10px',
									borderRadius: 999,
									border: active ? 'none' : '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
									boxShadow: active ? `inset 0 0 0 1px ${GHOST_ACTIVE_BORDER}` : 'none',
									color: active
										? 'var(--dsw-alias-label-primary, #111827)'
										: 'var(--dsw-alias-label-secondary, #8a8f98)',
									background: active ? GHOST_ACTIVE_FILL : 'transparent',
									fontWeight: active ? 500 : 400,
									transition: 'background 120ms ease, color 120ms ease',
								},
							},
							`${t(labelKey)} ${counts[key]}`,
						);
					}),
					react.createElement(
						'button',
						{
							key: 'retry-all',
							type: 'button',
							'data-dsh-smart-dl': 'retry-all',
							onClick: () => {
								if (typeof retryAllFailed === 'function') retryAllFailed();
							},
							onMouseEnter: (event) => hoverFill(event, true),
							onMouseLeave: (event) => hoverFill(event, false),
							style: {
								cursor: 'pointer',
								fontSize: 12,
								lineHeight: '18px',
								height: 28,
								padding: '0 10px',
								borderRadius: 999,
								border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.24))',
								color: 'var(--dsw-alias-label-primary, #111827)',
								background: 'transparent',
								transition: 'background 120ms ease',
							},
						},
						t('retryAll'),
					),
					react.createElement('input', {
						key: 'search',
						type: 'search',
						'data-dsh-smart-dl': 'search',
						value: query,
						placeholder: t('searchPlaceholder'),
						onChange: (event) => setQuery(String(event.target.value ?? '')),
						style: {
							flex: '1 1 160px',
							minWidth: 120,
							height: 32,
							boxSizing: 'border-box',
							fontSize: 14,
							lineHeight: '22px',
							padding: '0 10px',
							borderRadius: RADIUS_MD,
							border: '0.5px solid var(--dsw-alias-border-l4, rgba(127,127,127,0.24))',
							background: 'var(--dsw-alias-bg-layer-1, transparent)',
							color: 'var(--dsw-alias-label-primary, #111827)',
							outline: 'none',
						},
					}),
					// 全选：只作用于「当前筛出来的那些」
					react.createElement(
						'label',
						{
							key: 'select-all',
							style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, opacity: 0.8 },
						},
						react.createElement('input', {
							type: 'checkbox',
							'data-dsh-smart-dl': 'select-all',
							checked: allChecked,
							onChange: toggleAll,
						}),
						t('selectAll'),
					),
				),
				// 批量操作条：只在有选中时出现（不给一个永远灰着的按钮）
				checkedVisible.length === 0
					? null
					: react.createElement(
							'div',
							{
								key: 'batch',
								'data-dsh-smart-dl': 'batch-bar',
								style: {
									display: 'flex',
									alignItems: 'center',
									gap: 8,
									padding: '6px 10px',
									borderRadius: RADIUS_SM,
									background: 'var(--dsw-alias-bg-skeleton, rgba(127,127,127,0.12))',
									fontSize: 12,
								},
							},
							react.createElement(
								'span',
								{ style: { flex: '1 1 auto' } },
								t('selectedCount').replace('{n}', String(checkedVisible.length)),
							),
							react.createElement(
								'button',
								{
									type: 'button',
									'data-dsh-smart-dl': 'batch-delete',
									disabled: batching,
									onClick: () => {
										void batchDelete();
									},
									style: {
										cursor: batching ? 'default' : 'pointer',
										fontSize: 12,
										height: 28, lineHeight: '18px', padding: '0 10px',
										borderRadius: RADIUS_SM,
										border: `1px solid ${ERROR_COLOR}`,
										background: 'transparent',
										color: ERROR_COLOR,
										opacity: batching ? 0.5 : 1,
									},
								},
								batching
									? t('batchDeleting')
									: t('batchDelete').replace('{n}', String(checkedVisible.length)),
							),
						),
				notice === null
					? null
					: react.createElement('div', { key: 'notice', style: { fontSize: 12 } }, notice),
				visible.length === 0
					? react.createElement(
							'div',
							{
								// 两种情况必须分开说：一条记录都没有 vs 有记录但被筛掉了。
								// 后者如果也显示「暂无下载任务」，用户会以为记录丢了。
								key: tasks.length === 0 ? 'empty' : 'empty-filtered',
								'data-dsh-smart-dl': tasks.length === 0 ? 'empty' : 'empty-filtered',
								style: {
									flex: '1 1 auto',
									display: 'flex',
									flexDirection: 'column',
									alignItems: 'center',
									justifyContent: 'center',
									gap: 10,
									padding: '48px 16px',
									textAlign: 'center',
								},
							},
							// 下载图标（纯 SVG，不引依赖；与侧边栏入口同一套画法）
							react.createElement(
								'svg',
								{
									width: 40,
									height: 40,
									viewBox: '0 0 24 24',
									fill: 'none',
									stroke: 'var(--dsw-alias-label-tertiary, #9ca3af)',
									strokeWidth: 1.6,
									strokeLinecap: 'round',
									strokeLinejoin: 'round',
									'aria-hidden': 'true',
								},
								react.createElement('path', { d: 'M12 3v11' }),
								react.createElement('path', { d: 'M8 11l4 4 4-4' }),
								react.createElement('path', { d: 'M4 19h16' }),
							),
							react.createElement(
								'div',
								{ style: { fontSize: 13, fontWeight: 600 } },
								tasks.length === 0 ? t('empty') : t('emptyFiltered'),
							),
							react.createElement(
								'div',
								{
									style: {
										fontSize: 12,
										opacity: 0.7,
										maxWidth: 320,
										lineHeight: 1.6,
									},
								},
								tasks.length === 0 ? t('emptyHint') : '',
							),
							tasks.length === 0
								? null
								: react.createElement(
										'button',
										{
											type: 'button',
											'data-dsh-smart-dl': 'clear-filter',
											onClick: () => {
												setFilter('all');
												setQuery('');
											},
											style: {
												cursor: 'pointer',
												fontSize: 12,
												height: 28, lineHeight: '18px', padding: '0 10px',
												borderRadius: RADIUS_SM,
												border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
												background: 'transparent',
												color: 'var(--dsw-alias-label-secondary, #8a8f98)',
											},
										},
										t('clearFilter'),
									),
						)
					: visible.map((task) =>
							react.createElement(SmartDlManagerRow, {
								key: task.id,
								task: task,
								t: t,
								presence: state.presence,
								checked: checked.includes(task.id),
								onToggle: toggleChecked,
								onReveal: revealTask,
								onDelete: (row) => setPending(row.id),
								onPause: pauseTask,
							onCancel: cancelTask,
								onRetry: retryTask,
								busy: acting !== null && acting.id === task.id,
								actionsDisabled: acting !== null,
							}),
						),
				pending === null
					? null
					: react.createElement(SmartDlConfirmDialog, {
							task: tasks.find((row) => row.id === pending) ?? { id: pending },
							t: t,
				defaultAction: lastDelete,
							verdict: panelStore_PresenceOf(state.presence, pending),
							onCancel: () => setPending(null),
							onRecordOnly: () => {
								const row = tasks.find((item) => item.id === pending);
								if (row) void remove(row, false);
							},
							onWithFile: () => {
								const row = tasks.find((item) => item.id === pending);
								if (row) void remove(row, true);
							},
						}),
			);
		}

		/**
		 * Client plugin body: install the dictionaries, then contribute the
		 * overlay pill (progress only), the sidebar entry + main page (the
		 * download manager), sharing one `panelStore` — which is what lets a
		 * click in one slot drive a page registered in another.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ctx.effect(
				() => ctx.locale.register(NS, { zh, en }),
				'dsh-smart-dl: dictionaries',
			);

			/** Cross-slot truth: created once per plugin instance. */
			const soundPlayer = createSoundPlayer(pageWindow());
			const panelStore = createPanelStore({
				play: (kind) => soundPlayer.play(kind),
			});

			// 首次用户交互时唤醒音频上下文（capture + once）。自动播放策略要求
			// 必须发生在手势回调里，所以这两个监听是「建上下文」的唯一入口。
			ctx.effect(() => {
				const win = pageWindow();
				const unlock = () => soundPlayer.unlock();
				const attached = Boolean(win) && typeof win.addEventListener === 'function';
				if (attached && win) {
					win.addEventListener('pointerdown', unlock, { capture: true, once: true });
					win.addEventListener('keydown', unlock, { capture: true, once: true });
				}
				return () => {
					if (attached && win && typeof win.removeEventListener === 'function') {
						win.removeEventListener('pointerdown', unlock, { capture: true });
						win.removeEventListener('keydown', unlock, { capture: true });
					}
					// 插件被停用时，不该再留一声待响的提示音。
					panelStore.dispose();
				};
			}, 'dsh-smart-dl: audio unlock');

			/** Business face of the overlay entry: the Host status caller. */
			const statusInjected = () => ({
				requestStatus: (payload, signal) =>
					ctx.connection.rpc.call(API_PATH, STATUS_ENDPOINT, payload, signal),
				panelStore: panelStore,
			});

			/** Business face of the manager page: status, manage, and reveal. */
			const manageInjected = () => ({
				requestStatus: (payload, signal) =>
					ctx.connection.rpc.call(API_PATH, STATUS_ENDPOINT, payload, signal),
				/**
				 * One `smartdl.manage` call.
				 *
				 * Returns the **Host's whole envelope** (`{ ok, value }`), not just
				 * `value`: the page distinguishes "the Host refused" from "the Host
				 * answered with something unexpected", and only the envelope carries
				 * that. Unwrapping here would collapse both into a falsy `result.ok`
				 * and silently drop every verdict — which is exactly what the first
				 * cut of this function did.
				 */
				manage: async (body) => {
				const session = panelStore.getSession();
				const payload = session ? Object.assign({}, body, { session: session }) : body;
				const result = await ctx.connection.rpc.call(API_PATH, MANAGE_ENDPOINT, payload);
				return result;
				},
				reveal: async (outPath) => {
					// DSH 0.4.0: native reveal lives on the optional `desktopFiles`
					// Remote namespace (`open({ path, action: 'reveal' })`).
					const desktopFiles = optionalRemote(ctx, 'desktopFiles');
					if (desktopFiles && typeof desktopFiles.open === 'function') {
						try {
							const result = await desktopFiles.open({ path: outPath, action: 'reveal' });
							if (result && result.ok !== false) return result;
						} catch {
							// Fall through to the legacy route below.
						}
					}
					// DSH <= 0.3: `remote.session.openWorkspacePath`.
					// 0.4.0 removed this method, so absence is expected there and
					// the caller falls back to the Host-side `op:'reveal'`.
					const session = optionalRemote(ctx, 'session');
					if (!session || typeof session.openWorkspacePath !== 'function') return { ok: false };
					try {
						return await session.openWorkspacePath({ path: outPath, action: 'reveal' });
					} catch {
						return { ok: false };
					}
				},
				panelStore: panelStore,
				onClose: () => {
					if (ctx.layout && typeof ctx.layout.selectPanel === 'function') {
						ctx.layout.selectPanel(null);
					}
				},
			});

			ctx.effect(
				() =>
					ctx.slots.inject('shell.overlay', function* () {
						yield ctx.slots.register(
							{
								name: 'shell.overlay',
								id: ENTRY_ID,
								order: 100,
								locale: NS,
								inject: statusInjected,
							},
							SmartDlProgressPill,
						);
					}),
				'dsh-smart-dl: shell.overlay progress pill',
			);

			// `main` 先注册、`sidebar.panellist` 后注册：选中一个不存在的 key 会抛错
			// 并保留当前面板（dsh-client-ui-layout 的 README），所以页面必须比入口
			// 先就位 —— 同一 apply 内保序即可。
			ctx.effect(
				() =>
					ctx.slots.inject('main', function* () {
						yield ctx.slots.register(
							{
								name: 'main',
								key: PANEL_ID,
								locale: NS,
								inject: manageInjected,
							},
							SmartDlManagerPage,
						);
					}),
				'dsh-smart-dl: main downloads page',
			);

			ctx.effect(
				() =>
					ctx.slots.inject('sidebar.panellist', () =>
						ctx.slots.register(
							{
								name: 'sidebar.panellist',
								id: PANEL_ID,
								order: 30,
								label: () => 'Downloads',
								locale: NS,
								inject: () => ({ panelStore: panelStore }),
							},
							SmartDlSidebarIcon,
						),
					),
				'dsh-smart-dl: sidebar downloads entry',
			);

			// 0.3.0 官方工具卡：按 wire tool name 占据 `tool.call.toolview` 的
			// key，把会话里的工具调用换成本插件自己的折叠行。`inject` 会等到
			// ui-tool 声明这个 slot 之后才注册，所以加载顺序不影响。
			ctx.effect(
				() =>
					ctx.slots.inject('tool.call.toolview', () =>
						ctx.slots.register(
							{
								name: 'tool.call.toolview',
								key: 'smart_download',
								locale: NS,
							},
							SmartDownloadToolRow,
						),
					),
				'dsh-smart-dl: smart_download tool card',
			);
			ctx.effect(
				() =>
					ctx.slots.inject('tool.call.toolview', () =>
						ctx.slots.register(
							{
								name: 'tool.call.toolview',
								key: 'download_status',
								locale: NS,
							},
							SmartDownloadStatusToolRow,
						),
					),
				'dsh-smart-dl: download_status tool card',
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
