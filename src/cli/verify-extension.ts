/**
 * 扩展端到端验证入口
 *
 * 这个文件会被 esbuild 打包成单个 JS，然后通过
 * `lceda-pro invoke --code-file` 在编辑器命令空间里运行。
 *
 * 目的：验证【扩展自己的代码路径】（snapshot.ts 的 captureBoard），
 * 而不是我用独立脚本复现的逻辑。
 *
 * 关键验证点：
 *   1. 铺铜坐标 ×10 换算是否生效
 *   2. 铺铜不翻 Y 是否生效
 *   3. 焊盘尺寸从 getState_Pad() 读取是否正确
 *   4. 孔洞处理是否把 249 个环归约成正确的铜岛
 *   5. 诊断 / IR Drop 的最终结果是否与 CLI 一致
 */

import { captureBoard } from '../core/snapshot';
import { runDiagnostics } from '../core/diagnostics';
import { computeCurrentBudget } from '../core/current-budget';
import { solveIRDrop } from '../core/ir';

/** 计算点集包围盒 */
function bbox(points: number[][]): { minX: number; minY: number; maxX: number; maxY: number } | null {
	if (points.length === 0) return null;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const [x, y] of points) {
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
	}
	return {
		minX: Math.round(minX),
		minY: Math.round(minY),
		maxX: Math.round(maxX),
		maxY: Math.round(maxY),
	};
}

export async function run() {
	const t0 = Date.now();
	const stages: any[] = [];

	// ===== 1. 扩展的 captureBoard =====
	const tBoard = Date.now();
	const board = await captureBoard((stage, pct) => {
		stages.push({ stage, pct });
	});
	const boardMs = Date.now() - tBoard;

	// ===== 2. 检查各类图元的坐标范围 =====
	const tracePts: number[][] = [];
	for (const t of board.traces) {
		tracePts.push([t.x1, t.y1], [t.x2, t.y2]);
	}

	const padPts: number[][] = board.pads.map((p) => [p.x, p.y]);

	const pourPts: number[][] = [];
	let pourRingTotal = 0;
	let pourIslandTotal = 0;
	for (const p of board.pours) {
		pourIslandTotal += p.fillPolygons.length;
		for (const ring of p.fillPolygons) {
			pourRingTotal++;
			pourPts.push(...ring);
		}
	}

	const traceBBox = bbox(tracePts);
	const padBBox = bbox(padPts);
	const pourBBox = bbox(pourPts);

	// ===== 3. 焊盘尺寸分布 =====
	const sizeDist: Record<string, number> = {};
	for (const p of board.pads) {
		const key = `${p.widthMil.toFixed(1)}x${p.heightMil.toFixed(1)}`;
		sizeDist[key] = (sizeDist[key] ?? 0) + 1;
	}
	const sizeEntries = Object.entries(sizeDist)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 5);

	// 有多少焊盘尺寸是默认值 20x20（说明读取失败）
	const defaultSizeCount = board.pads.filter(
		(p) => p.widthMil === 20 && p.heightMil === 20,
	).length;

	// ===== 4. 铺铜详情 =====
	const pourDetail = board.pours.map((p) => ({
		layer: p.layerId,
		net: p.net,
		islands: p.fillPolygons.length,
		hasFill: p.hasFill,
		bbox: bbox(p.fillPolygons.flat()),
	}));

	// ===== 5. 诊断 =====
	const tDiag = Date.now();
	const report = runDiagnostics(board);
	const diagMs = Date.now() - tDiag;

	const byRule: Record<string, number> = {};
	for (const f of report.findings) {
		byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
	}

	// ===== 6. 电流预算 =====
	const tBudget = Date.now();
	const budget = computeCurrentBudget(board);
	const budgetMs = Date.now() - tBudget;

	const budgetByNet: Record<string, number> = {};
	for (const [net, ma] of budget.byNet) {
		budgetByNet[net] = Math.round(ma * 10) / 10;
	}

	// ===== 7. IR Drop（用最大负载网络）=====
	const netEntries = [...budget.byNet.entries()].sort((a, b) => b[1] - a[1]);
	const mainNet = netEntries.length > 0 ? netEntries[0][0] : '3V3';
	const mainCurrent = netEntries.length > 0 ? netEntries[0][1] / 1000 : 0.1;

	const tIR = Date.now();
	const ir = await solveIRDrop(board, {
		net: mainNet,
		currentA: mainCurrent,
		gridMil: 7.87,
	});
	const irMs = Date.now() - tIR;

	// ===== 返回 =====
	return {
		totalMs: Date.now() - t0,
		boardMs,
		board: {
			project: board.projectName,
			document: board.documentName,
			copperLayers: board.copperLayers.length,
			components: board.components.length,
			pads: board.pads.length,
			traces: board.traces.length,
			vias: board.vias.length,
			pours: board.pours.length,
			warnings: board.warnings.slice(0, 5),
		},
		coords: {
			trace: traceBBox,
			pad: padBBox,
			pour: pourBBox,
			// ★ 关键判据：铺铜 bbox 应该与焊盘 bbox 在同一量级
			pourMatchesPad:
				pourBBox !== null &&
				padBBox !== null &&
				Math.abs(pourBBox.maxX - padBBox.maxX) < 500 &&
				Math.abs(pourBBox.maxY - padBBox.maxY) < 500,
		},
		padSizes: {
			distinctSizes: Object.keys(sizeDist).length,
			top5: sizeEntries,
			defaultSizeCount,
			ok: defaultSizeCount < board.pads.length * 0.5,
		},
		pours: {
			ringTotal: pourRingTotal,
			islandTotal: pourIslandTotal,
			detail: pourDetail,
		},
		diagnostics: {
			ms: diagMs,
			total: report.findings.length,
			counts: report.counts,
			byRule,
		},
		budget: {
			ms: budgetMs,
			byNet: budgetByNet,
			sourceCount: budget.sources.length,
			topSources: budget.sources.slice(0, 5).map((s) => ({
				des: s.designator,
				net: s.net,
				ma: Math.round(s.currentMA * 10) / 10,
				key: s.propertyKey,
			})),
		},
		irDrop: {
			ms: irMs,
			ok: ir.ok,
			error: ir.error?.split('\n')[0],
			net: ir.net,
			currentA: ir.currentA,
			maxDropMV: ir.ok ? Math.round(ir.maxDropV * 1000 * 1000) / 1000 : null,
			resistanceMOhm: ir.ok ? Math.round(ir.resistanceOhm * 1000 * 1000) / 1000 : null,
			copperNodes: ir.gridInfo.copperNodes,
			iterations: ir.solverInfo.iterations,
			converged: ir.solverInfo.converged,
			trueResidual: ir.solverInfo.residual,
			sources: ir.sources,
			sinks: ir.sinks,
		},
		progressStages: stages.length,
	};
}
