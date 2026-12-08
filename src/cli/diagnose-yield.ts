/**
 * 测量 setTimeout(0) 在 EDA 环境里的真实代价
 *
 * 假设：每次 setTimeout(0) 让出主线程后，EDA 会重绘整个 PCB 画布，
 *       单次可能耗时数秒。ir.ts 每 50 次迭代让出一次，
 *       1339 / 50 = 27 次 × 数秒 = 上百秒 → 超时。
 */

export async function measureYield() {
	const results: any[] = [];

	// ---- 1. 纯 setTimeout(0)，什么都不做 ----
	{
		const times: number[] = [];
		for (let i = 0; i < 10; i++) {
			const t0 = Date.now();
			await new Promise((r) => setTimeout(r, 0));
			times.push(Date.now() - t0);
		}
		results.push({
			test: 'setTimeout(0) ×10',
			times,
			avgMs: Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 100) / 100,
			maxMs: Math.max(...times),
		});
	}

	// ---- 2. setTimeout(0) + eda 进度条 ----
	{
		const times: number[] = [];
		for (let i = 0; i < 10; i++) {
			const t0 = Date.now();
			try {
				eda.sys_LoadingAndProgressBar?.showProgressBar?.(50, '测试');
			} catch {
				/* 忽略 */
			}
			await new Promise((r) => setTimeout(r, 0));
			times.push(Date.now() - t0);
		}
		results.push({
			test: 'setTimeout(0) + 进度条 ×10',
			times,
			avgMs: Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 100) / 100,
			maxMs: Math.max(...times),
		});
	}

	// ---- 3. Promise.resolve() 微任务让出（不让出宏任务）----
	{
		const times: number[] = [];
		for (let i = 0; i < 10; i++) {
			const t0 = Date.now();
			await Promise.resolve();
			times.push(Date.now() - t0);
		}
		results.push({
			test: 'Promise.resolve() ×10（微任务）',
			times,
			avgMs: Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 100) / 100,
			maxMs: Math.max(...times),
		});
	}

	// ---- 4. 纯 CPU 循环 100ms，测基准 ----
	{
		const t0 = Date.now();
		let s = 0;
		for (let i = 0; i < 5_000_000; i++) s += i;
		results.push({
			test: 'CPU 循环 500 万次',
			ms: Date.now() - t0,
			sum: s % 1000,
		});
	}

	return { results };
}
