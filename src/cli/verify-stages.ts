/**
 * 扩展端到端验证（分阶段版）
 *
 * 上一次一次性跑完所有步骤超时了（180秒）。
 * 这次拆成多个阶段，每阶段单独 invoke，避免超时。
 */

import type { BoardSnapshot } from '../core/types';
import { computeCurrentBudget } from '../core/current-budget';
import { runDiagnostics } from '../core/diagnostics';
import { solveIRDrop } from '../core/ir';
import { captureBoard } from '../core/snapshot';

/**
 * 阶段 1：只跑 captureBoard
 */
export async function stage1Capture() {
	const t0 = Date.now();
	const stages: any[] = [];
	const board = await captureBoard((stage, pct) => {
		stages.push({ stage, pct });
	});
	const ms = Date.now() - t0;

	// 把 board 挂到 globalThis，供后续阶段用
	const g = globalThis as any;
	g.__cpVerifyBoard = board;

	// 算各类图元的 bbox
	const bbox = (pts: number[][]) => {
		if (pts.length === 0)
			return null;
		let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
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
		return { minX: Math.round(minX), minY: Math.round(minY), maxX: Math.round(maxX), maxY: Math.round(maxY) };
	};

	const tracePts: number[][] = [];
	for (const t of board.traces) tracePts.push([t.x1, t.y1], [t.x2, t.y2]);

	const padPts: number[][] = board.pads.map(p => [p.x, p.y]);

	const pourPts: number[][] = [];
	let ringTotal = 0;
	let islandTotal = 0;
	for (const p of board.pours) {
		islandTotal += p.fillPolygons.length;
		for (const ring of p.fillPolygons) {
			ringTotal++;
			pourPts.push(...ring);
		}
	}

	const traceBBox = bbox(tracePts);
	const padBBox = bbox(padPts);
	const pourBBox = bbox(pourPts);

	// 焊盘尺寸分布
	const sizeDist: Record<string, number> = {};
	for (const p of board.pads) {
		const key = `${p.widthMil.toFixed(1)}x${p.heightMil.toFixed(1)}`;
		sizeDist[key] = (sizeDist[key] ?? 0) + 1;
	}
	const defaultSizeCount = board.pads.filter(p => p.widthMil === 20 && p.heightMil === 20).length;

	return {
		ms,
		progressStages: stages.length,
		board: {
			project: board.projectName,
			document: board.documentName,
			copperLayers: board.copperLayers.length,
			components: board.components.length,
			pads: board.pads.length,
			traces: board.traces.length,
			vias: board.vias.length,
			pours: board.pours.length,
			warnings: board.warnings.slice(0, 8),
		},
		coords: {
			trace: traceBBox,
			pad: padBBox,
			pour: pourBBox,
			pourMatchesPad:
				pourBBox !== null && padBBox !== null
				&& Math.abs(pourBBox.maxX - padBBox.maxX) < 500
				&& Math.abs(pourBBox.maxY - padBBox.maxY) < 500,
		},
		padSizes: {
			distinct: Object.keys(sizeDist).length,
			defaultSizeCount,
			top5: Object.entries(sizeDist).sort((a, b) => b[1] - a[1]).slice(0, 5),
		},
		pours: {
			ringTotal,
			islandTotal,
			detail: board.pours.map(p => ({
				layer: p.layerId,
				net: p.net,
				islands: p.fillPolygons.length,
				hasFill: p.hasFill,
			})),
		},
	};
}

/**
 * 阶段 2：诊断 + 电流预算（不用 globalThis，重新 capture）
 */
export async function stage2Diag() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpVerifyBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpVerifyBoard = board;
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
			topFindings: report.findings.slice(0, 6).map(f => ({
				rule: f.ruleId,
				severity: f.severity,
				title: f.title,
				measured: f.measured,
			})),
		},
		budget: {
			ms: budgetMs,
			byNet: budgetByNet,
			sourceCount: budget.sources.length,
			topSources: budget.sources.slice(0, 6).map(s => ({
				des: s.designator,
				net: s.net,
				ma: Math.round(s.currentMA * 10) / 10,
				key: s.propertyKey,
				kind: s.kind,
			})),
		},
	};
}

/**
 * 阶段 3：IR Drop（最慢的一步）
 */
export async function stage3IRDrop() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpVerifyBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpVerifyBoard = board;
	}

	// 用 3V3 网络，354mA（实测值）
	const t0 = Date.now();
	const ir = await solveIRDrop(board, {
		net: '3V3',
		currentA: 0.354,
		gridMil: 7.87,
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
