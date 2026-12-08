/**
 * 单变体测试：每次只跑一种 onProgress 实现
 *
 * 用法：调用 runVariant('A'|'B'|'C'|'D')
 */

import { captureBoard } from '../core/snapshot';
import { solveIRDrop } from '../core/ir';
import type { BoardSnapshot } from '../core/types';

async function getBoard(): Promise<BoardSnapshot> {
	const g = globalThis as any;
	if (g.__cpVerifyBoard) return g.__cpVerifyBoard;
	const b = await captureBoard();
	g.__cpVerifyBoard = b;
	return b;
}

/** A. 无 onProgress */
export async function variantA() {
	const board = await getBoard();
	const t0 = Date.now();
	const r = await solveIRDrop(board, { net: '3V3', currentA: 0.354, gridMil: 7.87 });
	return { variant: 'A 无回调', ms: Date.now() - t0, iterations: r.solverInfo.iterations, ok: r.ok };
}

/** B. 只计数 */
export async function variantB() {
	const board = await getBoard();
	let count = 0;
	const t0 = Date.now();
	const r = await solveIRDrop(board, {
		net: '3V3',
		currentA: 0.354,
		gridMil: 7.87,
		onProgress: () => {
			count++;
		},
	});
	return {
		variant: 'B 只计数',
		ms: Date.now() - t0,
		iterations: r.solverInfo.iterations,
		callbackCount: count,
		ok: r.ok,
	};
}

/** C. 调 eda 进度条，不 yield */
export async function variantC() {
	const board = await getBoard();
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
	return {
		variant: 'C eda进度条(不yield)',
		ms: Date.now() - t0,
		iterations: r.solverInfo.iterations,
		callbackCount: count,
		ok: r.ok,
	};
}

/** D. 调 eda 进度条 + setTimeout，但只允许 15 秒 */
export async function variantD() {
	const board = await getBoard();
	let count = 0;
	let yieldMs = 0;
	const t0 = Date.now();
	let aborted = false;

	try {
		const r = await solveIRDrop(board, {
			net: '3V3',
			currentA: 0.354,
			gridMil: 7.87,
			onProgress: async (stage, pct) => {
				count++;
				const ty = Date.now();
				try {
					eda.sys_LoadingAndProgressBar?.showProgressBar?.(pct, stage);
				} catch {
					/* 忽略 */
				}
				await new Promise((res) => setTimeout(res, 0));
				yieldMs += Date.now() - ty;

				if (Date.now() - t0 > 15000) {
					aborted = true;
					throw new Error('ABORT_15S');
				}
			},
		});
		return {
			variant: 'D eda进度条+yield',
			ms: Date.now() - t0,
			iterations: r.solverInfo.iterations,
			callbackCount: count,
			totalYieldMs: yieldMs,
			avgYieldMs: count > 0 ? Math.round((yieldMs / count) * 100) / 100 : 0,
			ok: r.ok,
		};
	} catch (e) {
		return {
			variant: 'D eda进度条+yield',
			ms: Date.now() - t0,
			callbackCount: count,
			totalYieldMs: yieldMs,
			avgYieldMs: count > 0 ? Math.round((yieldMs / count) * 100) / 100 : 0,
			aborted,
			error: String((e as any)?.message ?? e).slice(0, 100),
		};
	}
}
