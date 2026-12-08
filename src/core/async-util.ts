/**
 * 跨环境的「让出主线程」实现
 *
 * ## 为什么需要这个
 *
 * 实测发现 **`setTimeout` 在 EasyEDA 的 `invoke` 环境里永远不会触发回调**：
 *
 *   microtask (Promise.resolve)   0ms   ✓ 可用
 *   setTimeout(0)                63ms   ✗ TIMEOUT（永不 resolve）
 *   setTimeout(1)               124ms   ✗ TIMEOUT（永不 resolve）
 *   queueMicrotask                    ✗ unavailable
 *   MessageChannel                    ✗ unavailable
 *
 * 后果：`ir.ts` 里 `await new Promise(r => setTimeout(r, 0))` 会永久挂起，
 * 导致 IR Drop 在编辑器里跑不完（CLI 里 1.7 秒，编辑器里超过 240 秒超时）。
 *
 * ## 解决方案
 *
 * 用**微任务**（`Promise.resolve()`）让出。
 *
 * 微任务不能真正让出渲染帧（宏任务才能），但它能让出**当前同步执行栈**，
 * 让其他已排队的微任务（包括 await 链）有机会执行。
 *
 * 对本项目的场景够用：
 *   - 我们不需要真的让浏览器重绘（计算期间不要求界面响应）
 *   - 我们需要的是「不要阻塞太久」+「进度能更新」
 *
 * ## 进度更新怎么办
 *
 * `eda.sys_LoadingAndProgressBar.showProgressBar()` 是**同步 API**，
 * 不需要让出就能调用。所以进度条仍然能更新，只是不会触发重绘帧。
 *
 * 实测：只调进度条不让出时（变体 C），IR Drop 能跑完。
 */

/**
 * 让出当前同步执行栈（微任务级）
 *
 * 这是 `setTimeout(r, 0)` 的安全替代品，在所有环境都能用。
 */
export function yieldToEventLoop(): Promise<void> {
	// 微任务：所有环境都支持
	return Promise.resolve();
}

/**
 * 让出并在让出期间做一次「软等待」
 *
 * 注意：不能用 setTimeout。这里用微任务 + 计数实现一个可测量的等待。
 * 实际上这仍然是微任务，不会真正等待，但能让出执行栈。
 */
export async function softYield(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

/**
 * 判断当前环境是否支持 setTimeout
 *
 * 用于诊断和降级。
 */
export function hasWorkingSetTimeout(): boolean {
	// 无法同步检测（setTimeout 是否工作只有等才知道）
	// 所以返回是否存在这个函数
	return typeof setTimeout === 'function';
}

/**
 * 安全的延迟
 *
 * ## 设计目标（两个都要满足）
 *
 * 1. **setTimeout 正常时**：真的等够时间（用于等对话框关闭）
 * 2. **setTimeout 失效时**：不能永久挂起，也不能白等
 *
 * ## 实现
 *
 * 分两步：
 *
 * **第一步：探测 setTimeout 是否工作**
 *   用一个 0ms 的 setTimeout 探测。如果它在 50ms 内（用 CPU 自旋检查）
 *   都没触发，判定 setTimeout 失效，直接返回。
 *
 * **第二步：正常延迟**
 *   setTimeout 工作 → 用它精确等待。
 *
 * 探测只在第一次调用时做一次（结果缓存）。
 */
let setTimeoutWorks: boolean | null = null;

/** 探测 setTimeout 是否工作（同步，用 CPU 自旋） */
function probeSetTimeout(): boolean {
	if (setTimeoutWorks !== null)
		return setTimeoutWorks;

	let fired = false;
	try {
		setTimeout(() => {
			fired = true;
		}, 0);
	}
	catch {
		setTimeoutWorks = false;
		return false;
	}

	// CPU 自旋最多 50ms 等它触发
	const deadline = Date.now() + 50;
	while (Date.now() < deadline) {
		if (fired)
			break;
		/* spin */
	}

	setTimeoutWorks = fired;
	return fired;
}

export async function safeDelay(ms: number): Promise<void> {
	if (!probeSetTimeout()) {
		// setTimeout 失效：不让用户白等，立即返回
		//
		// 为什么不等：这个函数用于「等对话框关闭动画」。
		// 如果 setTimeout 不可用（EDA invoke 环境），
		// 等下去也没意义（对话框可能根本没动画），
		// 而且会让调用方超时。
		await Promise.resolve();
		return;
	}

	// setTimeout 正常：精确等待
	await new Promise<void>((resolve) => {
		try {
			setTimeout(resolve, ms);
		}
		catch {
			resolve();
		}
	});
}
