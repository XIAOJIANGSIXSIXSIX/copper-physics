/**
 * 环境诊断工具
 *
 * 合并了 5 个临时诊断脚本，保留最有价值的检测项。
 *
 * ## 为什么需要这个
 *
 * 开发中遇到一个致命问题：**`setTimeout` 在 EasyEDA 的 invoke 环境里永不触发**。
 * 这导致 IR Drop 在编辑器里跑不完（CLI 1.7 秒 → 编辑器超过 240 秒超时）。
 *
 * 这个工具能快速检测当前环境的异步原语可用性，
 * 以及各阶段性能，方便排查类似问题。
 *
 * ## 用法
 *
 * 打包成 IIFE，在 EDA 里 invoke：
 *
 *   esbuild src/cli/diagnose.ts --bundle --platform=browser --format=iife \
 *     --global-name=CPDiag --outfile=build/diag.js
 *
 *   lceda-pro invoke --session <id> --code-file "build/diag-run.js"
 *
 * 其中 diag-run.js 是 `diag.js` + `return await CPDiag.runAll();`
 */

import type { BoardSnapshot } from '../core/types';
import { yieldToEventLoop } from '../core/async-util';
import { extractCopperPolygons, polygonsBounds } from '../core/copper-extract';
import { computeCurrentBudget } from '../core/current-budget';
import { runDiagnostics } from '../core/diagnostics';
import { assembleEdges, nodesInRect, rasterize } from '../core/fvm';
import { solveIRDrop } from '../core/ir';
import { captureBoard } from '../core/snapshot';
import { applyDirichlet, LaplacianBuilder, solvePCG } from '../core/solver';

// ============================================================
// 1. 异步原语检测
// ============================================================

/**
 * 检测各种异步原语是否可用
 *
 * ★ 关键：`setTimeout` 在 EDA invoke 环境里永不触发。
 *   这会影响所有用 setTimeout 做「让出主线程」或「超时」的代码。
 */
export async function checkAsyncPrimitives() {
	const results: Array<{ name: string; available: boolean; ms: number; note?: string }> = [];

	// 用 Promise.race 做超时探测（不用 setTimeout 做超时）
	const withSpinTimeout = <T>(p: Promise<T>, label: string): Promise<T | 'TIMEOUT'> => {
		return Promise.race([
			p,
			new Promise<'TIMEOUT'>((resolve) => {
				// CPU 自旋兜底（不用 setTimeout）
				let spins = 0;
				const check = () => {
					spins++;
					if (spins > 500000) {
						resolve('TIMEOUT');
					}
					else {
						Promise.resolve().then(check);
					}
				};
				Promise.resolve().then(check);
			}),
		]);
	};

	// 1. 微任务
	{
		const t0 = Date.now();
		await Promise.resolve();
		results.push({ name: 'Promise.resolve (微任务)', available: true, ms: Date.now() - t0 });
	}

	// 2. setTimeout(0)
	{
		const t0 = Date.now();
		const r = await withSpinTimeout(
			new Promise<string>((resolve) => {
				try {
					setTimeout(() => resolve('OK'), 0);
				}
				catch {
					resolve('THROW');
				}
			}),
			'setTimeout(0)',
		);
		results.push({
			name: 'setTimeout(0)',
			available: r === 'OK',
			ms: Date.now() - t0,
			note: r === 'TIMEOUT' ? '永不触发（EDA invoke 环境典型表现）' : undefined,
		});
	}

	// 3. setTimeout(1)
	{
		const t0 = Date.now();
		const r = await withSpinTimeout(
			new Promise<string>((resolve) => {
				try {
					setTimeout(() => resolve('OK'), 1);
				}
				catch {
					resolve('THROW');
				}
			}),
			'setTimeout(1)',
		);
		results.push({
			name: 'setTimeout(1)',
			available: r === 'OK',
			ms: Date.now() - t0,
		});
	}

	// 4. queueMicrotask
	{
		const t0 = Date.now();
		const available = typeof queueMicrotask === 'function';
		let ok = false;
		if (available) {
			const r = await withSpinTimeout(
				new Promise<boolean>((resolve) => {
					queueMicrotask(() => resolve(true));
				}),
				'queueMicrotask',
			);
			ok = r === true;
		}
		results.push({
			name: 'queueMicrotask',
			available: available && ok,
			ms: Date.now() - t0,
			note: !available ? 'unavailable' : undefined,
		});
	}

	// 5. MessageChannel
	{
		const t0 = Date.now();
		const available = typeof MessageChannel === 'function';
		let ok = false;
		if (available) {
			const r = await withSpinTimeout(
				new Promise<boolean>((resolve) => {
					try {
						const ch = new MessageChannel();
						ch.port1.onmessage = () => resolve(true);
						ch.port2.postMessage(null);
					}
					catch {
						resolve(false);
					}
				}),
				'MessageChannel',
			);
			ok = r === true;
		}
		results.push({
			name: 'MessageChannel',
			available: available && ok,
			ms: Date.now() - t0,
			note: !available ? 'unavailable' : undefined,
		});
	}

	return results;
}

// ============================================================
// 2. 板级数据读取性能
// ============================================================

export async function checkCapture() {
	const marks: Array<{ step: string; ms: number; info?: string }> = [];
	const progress: Array<{ stage: string; pct: number }> = [];

	const t0 = Date.now();
	const board = await captureBoard((stage, pct) => {
		progress.push({ stage, pct });
	});
	const totalMs = Date.now() - t0;

	// 把 board 缓存到 globalThis 供后续步骤用
	const g = globalThis as any;
	g.__cpDiagBoard = board;

	// 坐标范围检查
	const bbox = (pts: number[][]) => {
		if (pts.length === 0)
			return null;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const [x, y] of pts) {
			if (x < minX)
				minX = x;
			if (y < minY)
				minY = y;
			if (x > maxX)
				maxX = x;
			if (y > maxY)
				maxY = y;
		}
		return {
			minX: Math.round(minX),
			minY: Math.round(minY),
			maxX: Math.round(maxX),
			maxY: Math.round(maxY),
		};
	};

	const tracePts: number[][] = [];
	for (const t of board.traces) tracePts.push([t.x1, t.y1], [t.x2, t.y2]);
	const padPts: number[][] = board.pads.map(p => [p.x, p.y]);
	const pourPts: number[][] = [];
	for (const p of board.pours) {
		for (const ring of p.fillPolygons) pourPts.push(...ring);
	}

	const traceBBox = bbox(tracePts);
	const padBBox = bbox(padPts);
	const pourBBox = bbox(pourPts);

	// 焊盘尺寸分布（验证 getState_Pad 读取正确）
	const sizeDist: Record<string, number> = {};
	for (const p of board.pads) {
		const k = `${p.widthMil.toFixed(1)}x${p.heightMil.toFixed(1)}`;
		sizeDist[k] = (sizeDist[k] ?? 0) + 1;
	}
	const defaultSizeCount = board.pads.filter(p => p.widthMil === 20 && p.heightMil === 20).length;

	return {
		totalMs,
		progressCount: progress.length,
		board: {
			project: board.projectName,
			document: board.documentName,
			copperLayers: board.copperLayers.length,
			components: board.components.length,
			pads: board.pads.length,
			traces: board.traces.length,
			vias: board.vias.length,
			pours: board.pours.length,
			warnings: board.warnings,
		},
		coords: {
			trace: traceBBox,
			pad: padBBox,
			pour: pourBBox,
			// ★ 铺铜应该与焊盘在同一量级（×10 换算生效的判据）
			pourMatchesPad:
				pourBBox !== null
				&& padBBox !== null
				&& Math.abs(pourBBox.maxX - padBBox.maxX) < 500
				&& Math.abs(pourBBox.maxY - padBBox.maxY) < 500,
		},
		padSizes: {
			distinct: Object.keys(sizeDist).length,
			defaultSizeCount,
			ok: defaultSizeCount < board.pads.length * 0.5,
			top5: Object.entries(sizeDist)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 5),
		},
		pours: {
			ringTotal: board.pours.reduce((s, p) => s + p.fillPolygons.length, 0),
			islandTotal: board.pours.reduce((s, p) => s + p.fillPolygons.length, 0),
			detail: board.pours.map(p => ({
				layer: p.layerId,
				net: p.net,
				islands: p.fillPolygons.length,
				hasFill: p.hasFill,
			})),
		},
	};
}

// ============================================================
// 3. 诊断 + 电流预算
// ============================================================

export async function checkDiagnostics() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpDiagBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpDiagBoard = board;
	}

	const t1 = Date.now();
	const report = runDiagnostics(board);
	const diagMs = Date.now() - t1;

	const byRule: Record<string, number> = {};
	for (const f of report.findings) {
		byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
	}

	const t2 = Date.now();
	const budget = computeCurrentBudget(board);
	const budgetMs = Date.now() - t2;

	const budgetByNet: Record<string, number> = {};
	for (const [net, ma] of budget.byNet) {
		budgetByNet[net] = Math.round(ma * 10) / 10;
	}

	return {
		diagnostics: {
			ms: diagMs,
			total: report.findings.length,
			counts: report.counts,
			byRule,
			topFindings: report.findings.slice(0, 8).map(f => ({
				rule: f.ruleId,
				severity: f.severity,
				title: f.title,
				measured: f.measured,
				expected: f.expected,
			})),
		},
		budget: {
			ms: budgetMs,
			byNet: budgetByNet,
			sourceCount: budget.sources.length,
			sources: budget.sources.slice(0, 10).map(s => ({
				des: s.designator,
				net: s.net,
				ma: Math.round(s.currentMA * 10) / 10,
				key: s.propertyKey,
				raw: s.rawValue,
				kind: s.kind,
			})),
		},
	};
}

// ============================================================
// 4. IR Drop 分阶段性能
// ============================================================

export async function checkIRDropPerformance() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpDiagBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpDiagBoard = board;
	}

	const marks: Array<{ step: string; ms: number; info?: string }> = [];
	const mark = (step: string, t0: number, info?: string) => {
		marks.push({ step, ms: Date.now() - t0, info });
	};

	// 提取铜几何
	let t = Date.now();
	const warnings: string[] = [];
	const polys = extractCopperPolygons(board, '3V3', 16, warnings);
	mark('extractCopperPolygons', t, `${polys.length} 个多边形`);

	if (polys.length === 0) {
		return { error: '没有铜几何', marks };
	}

	// 包围盒
	t = Date.now();
	const bounds = polygonsBounds(polys);
	mark('polygonsBounds', t, JSON.stringify(bounds));

	if (!bounds)
		return { error: '包围盒失败', marks };

	// 栅格化
	const gridMil = 7.87;
	const margin = gridMil * 2;
	t = Date.now();
	const grid = rasterize(
		{
			gridMil,
			thicknessMil: 1.37,
			bounds: {
				minX: bounds.minX - margin,
				minY: bounds.minY - margin,
				maxX: bounds.maxX + margin,
				maxY: bounds.maxY + margin,
			},
		},
		polys,
	);
	let copperCount = 0;
	for (let i = 0; i < grid.copper.length; i++) copperCount += grid.copper[i];
	mark('rasterize', t, `${grid.nx}x${grid.ny}=${grid.nx * grid.ny} 节点，铜 ${copperCount}`);

	// 组装边
	t = Date.now();
	const edges = assembleEdges(grid);
	mark('assembleEdges', t, `${edges.length} 条边`);

	// 组装 Laplacian
	t = Date.now();
	const nodeCount = grid.nx * grid.ny;
	const builder = new LaplacianBuilder(nodeCount);
	for (const [i, j, gv] of edges) {
		builder.addResistor(i, j, 1 / gv);
	}
	const A = builder.build();
	mark('buildLaplacian', t, `nnz=${A.values.length}`);

	// 边界条件
	t = Date.now();
	const srcNodes = nodesInRect(grid, 1370, 202, 39, 35);
	const sinkNodes = nodesInRect(grid, 478, 1341, 43.3, 23.6);
	mark('findEndpoints', t, `源 ${srcNodes.length} / 汇 ${sinkNodes.length}`);

	if (srcNodes.length === 0 || sinkNodes.length === 0) {
		return { error: '端点映射失败', marks };
	}

	const b = new Float64Array(nodeCount);
	const perSource = 0.354 / srcNodes.length;
	for (const n of srcNodes) b[n] += perSource;

	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	t = Date.now();
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	mark('applyDirichlet', t);

	// PCG
	t = Date.now();
	const result = await solvePCG(Af, bf, 5000, 1e-10, async () => {
		await yieldToEventLoop();
	});
	const pcgMs = Date.now() - t;
	mark('solvePCG', t, `迭代 ${result.iterations}，收敛 ${result.converged}`);

	return {
		ok: true,
		marks,
		gridInfo: { nx: grid.nx, ny: grid.ny, nodeCount, copperCount },
		edges: edges.length,
		nnz: A.values.length,
		solver: {
			iterations: result.iterations,
			converged: result.converged,
			residual: result.residual,
			trueResidual: result.trueResidual,
		},
		msPerIteration:
			result.iterations > 0
				? Math.round((pcgMs / result.iterations) * 1000) / 1000
				: null,
	};
}

// ============================================================
// 5. 完整 IR Drop
// ============================================================

export async function checkFullIRDrop() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpDiagBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpDiagBoard = board;
	}

	const t0 = Date.now();
	const ir = await solveIRDrop(board, {
		net: '3V3',
		currentA: 0.354,
		gridMil: 7.87,
		onProgress: async () => {
			await yieldToEventLoop();
		},
	});
	const ms = Date.now() - t0;

	return {
		ms,
		ok: ir.ok,
		error: ir.error?.split('\n')[0],
		net: ir.net,
		currentA: ir.currentA,
		maxDropMV: ir.ok ? Math.round(ir.maxDropV * 1e6) / 1000 : null,
		resistanceMOhm: ir.ok ? Math.round(ir.resistanceOhm * 1e6) / 1000 : null,
		copperNodes: ir.gridInfo.copperNodes,
		totalNodes: ir.gridInfo.totalNodes,
		iterations: ir.solverInfo.iterations,
		converged: ir.solverInfo.converged,
		trueResidual: ir.solverInfo.residual,
		solveMs: ir.solverInfo.solveMs,
		sources: ir.sources,
		sinks: ir.sinks,
		warnings: ir.warnings.slice(0, 5),
	};
}

// ============================================================
// 一键全跑（分阶段，避免单次超时）
// ============================================================

/**
 * 跑全部检查
 *
 * ⚠️ 注意：这个函数会跑很久（IR Drop 8 秒 + 其他）。
 *    如果 invoke 超时，请用单独的函数分段跑。
 */
export async function runAll() {
	const t0 = Date.now();

	const asyncPrimitives = await checkAsyncPrimitives();
	const capture = await checkCapture();
	const diagnostics = await checkDiagnostics();
	const irPerf = await checkIRDropPerformance();
	const fullIR = await checkFullIRDrop();

	return {
		totalMs: Date.now() - t0,
		asyncPrimitives,
		capture,
		diagnostics,
		irPerf,
		fullIR,
	};
}
