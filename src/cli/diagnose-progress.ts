/**
 * 诊断：onProgress 回调是不是性能杀手
 *
 * 假设：solveIRDrop 的 onProgress 里有 `setTimeout(r, 0)` 让出主线程，
 *       每次让出后 EDA 渲染器会重绘整个 PCB 画布（546 走线 + 6 铺铜），
 *       单次重绘可能耗时数秒。
 *       1339 迭代 / 50 = 27 次让出 × 数秒 = 上百秒 → 超时。
 *
 * 测试三组：
 *   A. 无 onProgress（纯计算）
 *   B. onProgress 只计数（不调用 eda、不 setTimeout）
 *   C. onProgress 调用 eda 进度条但不 setTimeout
 *   D. onProgress 调用 eda 进度条 + setTimeout（= 当前实现）
 */

import { captureBoard } from '../core/snapshot';
import { solveIRDrop } from '../core/ir';
import type { BoardSnapshot } from '../core/types';

export async function diagnose() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpVerifyBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpVerifyBoard = board;
	}

	const results: any[] = [];

	// ---- A. 无 onProgress ----
	{
		const t0 = Date.now();
		const r = await solveIRDrop(board, { net: '3V3', currentA: 0.354, gridMil: 7.87 });
		results.push({
			variant: 'A. 无 onProgress',
			ms: Date.now() - t0,
			iterations: r.solverInfo.iterations,
			ok: r.ok,
		});
	}

	// ---- B. onProgress 只计数（不碰 eda，不 setTimeout）----
	{
		let count = 0;
		const t0 = Date.now();
		const r = await solveIRDrop(board, {
			net: '3V3',
			currentA: 0.354,
			gridMil: 7.87,
			onProgress: (stage, pct) => {
				count++;
			},
		});
		results.push({
			variant: 'B. 只计数（同步回调）',
			ms: Date.now() - t0,
			iterations: r.solverInfo.iterations,
			callbackCount: count,
			ok: r.ok,
		});
	}

	// ---- C. onProgress 调 eda 进度条，但不 setTimeout ----
	{
		let count = 0;
		const t0 = Date.now();
		const r = await solveIRDrop(board, {
			net: '3V3',
			currentA: 0.354,
			gridMil: 7.87,
			onProgress: (stage, pct) => {
				count++;
				try {
					eda.sys_LoadingAndProgressBar?.showProgressBar?.(pct, stage);
				} catch {
					/* 忽略 */
				}
			},
		});
		results.push({
			variant: 'C. eda 进度条（不 yield）',
			ms: Date.now() - t0,
			iterations: r.solverInfo.iterations,
			callbackCount: count,
			ok: r.ok,
		});
	}

	// ---- D. 完整实现（eda 进度条 + setTimeout）----
	// 只跑到 300 次迭代就停，避免真的超时
	{
		let count = 0;
		const t0 = Date.now();
		const r = await solveIRDrop(board, {
			net: '3V3',
			currentA: 0.354,
			gridMil: 7.87,
			onProgress: async (stage, pct) => {
				count++;
				try {
					eda.sys_LoadingAndProgressBar?.showProgressBar?.(pct, stage);
				} catch {
					/* 忽略 */
				}
				await new Promise((res) => setTimeout(res, 0));
				// 如果单次让出超过 2 秒，说明重绘很慢，提前中止
				if (Date.now() - t0 > 20000) {
					throw new Error('20 秒内未完成，提前中止（证明 yield 很慢）');
				}
			},
		});
		results.push({
			variant: 'D. eda 进度条 + setTimeout（当前实现）',
			ms: Date.now() - t0,
			iterations: r.solverInfo.iterations,
			callbackCount: count,
			ok: r.ok,
		});
	}

	return { results };
}
