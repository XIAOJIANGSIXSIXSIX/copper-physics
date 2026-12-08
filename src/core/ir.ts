/**
 * IR Drop 求解流水线
 *
 * 完整链路：
 *   板级快照 → 提取某层铜几何 → 栅格化 → 组装电阻网 → 加边界条件 → 求解 → 场分布
 *
 * 关键设计决策：
 *
 * 1. **不需要电流密度求解器**
 *    审计实测发现：J = I/(w·t)，而 w ≈ 2×distanceToPoint(polygon, x)。
 *    这是几十毫秒的事，不需要解方程。
 *
 * 2. **精度选 0.2mm（约 7.87mil）**
 *    实测数据：0.2mm → 62,500 节点 → 1.77 秒 → 误差 0.95%
 *             0.1mm → 250,000 节点 → 14.44 秒 → 误差 0.27%
 *    商用工具标称精度 1~3%，0.2mm 完全够用。
 *
 * 3. **主线程分片**
 *    PCG 每 50 次迭代让出，配合进度条。
 *    没有 Web Worker 保证（见 docs/平台能力与性能实测.md）。
 */

import type { BoardSnapshot, PourInfo, TraceSegment, ViaInfo } from './types';
import { traceResistance, viaResistance, mil2m } from './types';
import { rasterize, assembleEdges, pointToNode, type Grid, type GridOptions } from './fvm';
import { parsePolygonSource, type SimplePolygon } from './geometry';
import { LaplacianBuilder, solvePCG, applyDirichlet } from './solver';

/** 求解选项 */
export interface IRSolveOptions {
	/** 要分析的网络名（如 '3V3'） */
	net: string;
	/** 栅格边长（mil）。默认 7.87mil ≈ 0.2mm */
	gridMil?: number;
	/** 总电流（A）。默认 0.1A */
	currentA?: number;
	/** 电流注入点（焊盘位号 + 焊盘号），如 ['U2.5']。不指定则自动选 */
	sourcePads?: string[];
	/** 电流汇出点（负载），如 ['U1.3']。不指定则自动选 */
	sinkPads?: string[];
	/** 温度（°C），默认 20 */
	tempC?: number;
	/** 进度回调 */
	onProgress?: (stage: string, pct: number) => Promise<void> | void;
}

/** 求解结果 */
export interface IRSolveResult {
	/** 是否成功 */
	ok: boolean;
	/** 失败原因 */
	error?: string;

	/** 网络名 */
	net: string;
	/** 总电流（A） */
	currentA: number;
	/** 等效电阻（Ω） */
	resistanceOhm: number;
	/** 最大压降（V） */
	maxDropV: number;
	/** 压降百分比 */
	dropPercent: number;

	/** 实际使用的源/汇焊盘 */
	sources: string[];
	sinks: string[];

	/** 栅格信息 */
	gridInfo: {
		nx: number;
		ny: number;
		gridMil: number;
		copperNodes: number;
		totalNodes: number;
	};

	/** 求解信息 */
	solverInfo: {
		iterations: number;
		residual: number;
		converged: boolean;
		solveMs: number;
	};

	/** 电压场（与栅格的 copper 掩码对应，单位 V） */
	voltageField?: Float64Array;
	/** 用于渲染的场数据（归一化 0~1，仅铜区域有效） */
	normalizedField?: Float64Array;
	/** 栅格对象（供热力图渲染用） */
	grid?: Grid;

	/** 警告 */
	warnings: string[];
}

/**
 * 从板级快照提取某层某网络的铜几何
 *
 * 铜来源有三类：
 *   1. 铺铜的填充多边形（fills）
 *   2. 该网络在该层的走线（用矩形近似）
 *   3. 通孔焊盘/过孔（用小圆近似）
 *
 * 当前版本（v0.3）：主要用铺铜 + 走线。
 * 过孔作为层间连接在多层求解时再处理。
 */
function extractCopperRegions(
	snapshot: BoardSnapshot,
	net: string,
	layerId: number,
	warnings: string[],
): SimplePolygon[] {
	const polys: SimplePolygon[] = [];

	// 1. 铺铜填充
	for (const pour of snapshot.pours) {
		if (pour.net !== net || pour.layerId !== layerId) continue;

		for (const src of pour.fillPolygons) {
			if (src.length < 3) continue;
			polys.push({ outer: src, holes: [] });
		}
	}

	// 2. 该层的走线（近似成矩形或圆头多边形）
	for (const t of snapshot.traces) {
		if (t.net !== net || t.layerId !== layerId) continue;

		// 走线是个"圆头矩形"（stadium），近似成矩形 + 两端半圆
		const halfW = t.widthMil / 2;
		const dx = t.x2 - t.x1;
		const dy = t.y2 - t.y1;
		const len = Math.hypot(dx, dy);

		if (len < 1e-6) continue;

		// 单位方向与法向
		const ux = dx / len;
		const uy = dy / len;
		const nx = -uy;
		const ny = ux;

		// 简化：用矩形（忽略两端半圆，误差是线宽的 1/2，
		// 对长度远大于宽度的走线可以接受）
		const pts: number[][] = [
			[t.x1 + nx * halfW, t.y1 + ny * halfW],
			[t.x2 + nx * halfW, t.y2 + ny * halfW],
			[t.x2 - nx * halfW, t.y2 - ny * halfW],
			[t.x1 - nx * halfW, t.y1 - ny * halfW],
		];
		polys.push({ outer: pts, holes: [] });
	}

	return polys;
}

/**
 * 从焊盘列表里自动选源/汇
 *
 * 策略：
 *   - 源：选距离板中心最远的那个（通常是电源入口/LDO 输出）
 *   - 汇：选距离源最远的那个（通常是最远端负载）
 *
 * 这个策略是启发式的，用户可以通过 sourcePads/sinkPads 显式指定。
 */
function autoPickEndpoints(
	snapshot: BoardSnapshot,
	net: string,
	sourcePads?: string[],
	sinkPads?: string[],
): { sources: string[]; sinks: string[]; warnings: string[] } {
	const warnings: string[] = [];

	// 收集该网络的所有焊盘
	const pads = snapshot.pads.filter((p) => p.net === net);
	if (pads.length < 2) {
		return { sources: [], sinks: [], warnings: [`网络 ${net} 的焊盘少于 2 个`] };
	}

	// 用户指定
	if (sourcePads && sourcePads.length > 0 && sinkPads && sinkPads.length > 0) {
		return { sources: sourcePads, sinks: sinkPads, warnings };
	}

	// 自动选
	const cx = (snapshot.outline.bbox.minX + snapshot.outline.bbox.maxX) / 2;
	const cy = (snapshot.outline.bbox.minY + snapshot.outline.bbox.maxY) / 2;

	const padKey = (p: any) =>
		p.componentDesignator ? `${p.componentDesignator}.${p.padNumber}` : p.id;

	// 源：离中心最远的焊盘（假设电源在边缘）
	let srcPad = pads[0];
	let maxDist = 0;
	for (const p of pads) {
		const d = Math.hypot(p.x - cx, p.y - cy);
		if (d > maxDist) {
			maxDist = d;
			srcPad = p;
		}
	}

	// 汇：离源最远的焊盘
	let sinkPad = pads[0];
	let maxDist2 = 0;
	for (const p of pads) {
		const d = Math.hypot(p.x - srcPad.x, p.y - srcPad.y);
		if (d > maxDist2) {
			maxDist2 = d;
			sinkPad = p;
		}
	}

	warnings.push(
		`自动选源/汇：源=${padKey(srcPad)} 汇=${padKey(sinkPad)}（可用参数显式指定）`,
	);

	return {
		sources: [padKey(srcPad)],
		sinks: [padKey(sinkPad)],
		warnings,
	};
}

/** 把 "U2.5" 形式的键解析成焊盘 */
function findPadByKey(
	snapshot: BoardSnapshot,
	key: string,
	net: string,
): { x: number; y: number } | null {
	// 形式1: "U2.5" —— 位号.焊盘号
	const m = key.match(/^(.+)\.([^.]+)$/);
	if (m) {
		const [, des, num] = m;
		for (const p of snapshot.pads) {
			if (p.componentDesignator === des && p.padNumber === num && p.net === net) {
				return { x: p.x, y: p.y };
			}
		}
	}
	// 形式2: 直接是 primitiveId
	for (const p of snapshot.pads) {
		if (p.id === key && p.net === net) {
			return { x: p.x, y: p.y };
		}
	}
	return null;
}

/**
 * 求解单层网络的 IR Drop
 */
export async function solveIRDrop(
	snapshot: BoardSnapshot,
	options: IRSolveOptions,
): Promise<IRSolveResult> {
	const warnings: string[] = [];
	const gridMil = options.gridMil ?? 7.87; // 0.2mm
	const currentA = options.currentA ?? 0.1;
	const tempC = options.tempC ?? 20;

	const progress = async (stage: string, pct: number) => {
		if (options.onProgress) await options.onProgress(stage, pct);
	};

	const fail = (msg: string): IRSolveResult => ({
		ok: false,
		error: msg,
		net: options.net,
		currentA,
		resistanceOhm: NaN,
		maxDropV: NaN,
		dropPercent: NaN,
		sources: [],
		sinks: [],
		gridInfo: { nx: 0, ny: 0, gridMil, copperNodes: 0, totalNodes: 0 },
		solverInfo: { iterations: 0, residual: 0, converged: false, solveMs: 0 },
		warnings,
	});

	// ---- 1. 选源/汇 ----
	await progress('选择端点', 5);
	const ep = autoPickEndpoints(snapshot, options.net, options.sourcePads, options.sinkPads);
	warnings.push(...ep.warnings);

	if (ep.sources.length === 0 || ep.sinks.length === 0) {
		return fail(`网络 ${options.net} 找不到可用的源/汇焊盘`);
	}

	const srcPt = findPadByKey(snapshot, ep.sources[0], options.net);
	const sinkPt = findPadByKey(snapshot, ep.sinks[0], options.net);
	if (!srcPt) return fail(`找不到源焊盘 ${ep.sources[0]}`);
	if (!sinkPt) return fail(`找不到汇焊盘 ${ep.sinks[0]}`);

	// ---- 2. 确定要分析的层 ----
	// 优先选该网络铺铜厚度最大的层（通常是内层平面）
	const netPours = snapshot.pours.filter((p) => p.net === options.net);
	let targetLayer = 1;

	if (netPours.length > 0) {
		// 有铺铜，用有实铜的那层
		const withFill = netPours.filter((p) => p.hasFill);
		targetLayer = (withFill.length > 0 ? withFill[0] : netPours[0]).layerId;
	} else {
		// 没铺铜，用走线最多的那层
		const layerCount = new Map<number, number>();
		for (const t of snapshot.traces) {
			if (t.net !== options.net) continue;
			layerCount.set(t.layerId, (layerCount.get(t.layerId) ?? 0) + t.widthMil);
		}
		let best = 0;
		for (const [l, c] of layerCount) {
			if (c > best) {
				best = c;
				targetLayer = l;
			}
		}
	}

	// ---- 3. 提取铜几何 ----
	await progress('提取铜几何', 15);
	const polys = extractCopperRegions(snapshot, options.net, targetLayer, warnings);

	if (polys.length === 0) {
		return fail(
			`网络 ${options.net} 在层 ${targetLayer} 上没有铜（无铺铜也无走线）`,
		);
	}

	// ---- 4. 栅格化 ----
	await progress('栅格化', 30);

	// 用该层铜厚
	const layerInfo = snapshot.copperLayers.find((l) => l.id === targetLayer);
	const thicknessMil = layerInfo?.thicknessMil ?? 1.37; // 兜底 1oz

	if (!layerInfo) {
		warnings.push(`层 ${targetLayer} 的叠层信息缺失，铜厚按默认 1oz 处理`);
	}

	// 计算分析范围：铜几何的包围盒 + 一点余量
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const p of polys) {
		for (const [x, y] of p.outer) {
			if (x < minX) minX = x;
			if (y < minY) minY = y;
			if (x > maxX) maxX = x;
			if (y > maxY) maxY = y;
		}
	}

	if (!Number.isFinite(minX)) {
		return fail('铜几何包围盒计算失败');
	}

	const margin = gridMil * 2;
	const bounds = {
		minX: minX - margin,
		minY: minY - margin,
		maxX: maxX + margin,
		maxY: maxY + margin,
	};

	const gridOpts: GridOptions = { gridMil, thicknessMil, tempC, bounds };
	const grid = rasterize(gridOpts, polys);

	let copperNodes = 0;
	for (let i = 0; i < grid.copper.length; i++) copperNodes += grid.copper[i];

	if (copperNodes < 10) {
		return fail(
			`栅格化后铜节点只有 ${copperNodes} 个，太少（栅格 ${gridMil}mil 可能太粗）`,
		);
	}

	// ---- 5. 组装电阻网 ----
	await progress('组装电阻网络', 45);
	const edges = assembleEdges(grid);

	// ---- 6. 加边界条件 ----
	const srcNode = pointToNode(grid, srcPt.x, srcPt.y);
	const sinkNode = pointToNode(grid, sinkPt.x, sinkPt.y);

	if (srcNode < 0) {
		warnings.push(
			`源焊盘 ${ep.sources[0]} 落在栅格的铜外（可能在边缘），改用附近节点`,
		);
	}
	if (sinkNode < 0) {
		warnings.push(`汇焊盘 ${ep.sinks[0]} 落在栅格的铜外，改用附近节点`);
	}

	// 如果焊盘不在铜内，找最近的铜节点
	const nearestCopperNode = (x: number, y: number): number => {
		const direct = pointToNode(grid, x, y);
		if (direct >= 0) return direct;
		// 螺旋搜索
		for (let r = 1; r <= 20; r++) {
			for (let dy = -r; dy <= r; dy++) {
				for (let dx = -r; dx <= r; dx++) {
					if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
					const n = pointToNode(grid, x + dx * gridMil, y + dy * gridMil);
					if (n >= 0) return n;
				}
			}
		}
		return -1;
	};

	const srcN = nearestCopperNode(srcPt.x, srcPt.y);
	const sinkN = nearestCopperNode(sinkPt.x, sinkPt.y);

	if (srcN < 0 || sinkN < 0) {
		return fail('源或汇焊盘无法映射到铜节点（铜区域不连通？）');
	}

	const nodeCount = grid.nx * grid.ny;
	const builder = new LaplacianBuilder(nodeCount);
	for (const [i, j, g] of edges) {
		builder.addResistor(i, j, 1 / g);
	}
	const A = builder.build();

	// 右端项：源注入电流
	const b = new Float64Array(nodeCount);
	b[srcN] += currentA;

	// 边界条件：汇点接地 0V
	const fixed = new Map<number, number>();
	fixed.set(sinkN, 0);

	// ---- 7. 求解 ----
	await progress('求解电压场', 60);
	const tSolve0 = Date.now();

	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 20000, 1e-10, async (iter, residual) => {
		// 分片让出，避免界面卡死
		await progress(`求解中 (${iter} 次迭代, 残差 ${residual.toExponential(1)})`, 60 + Math.min(30, iter / 100));
		await new Promise((r) => setTimeout(r, 0));
	});

	const solveMs = Date.now() - tSolve0;
	await progress('整理结果', 95);

	if (!result.converged) {
		warnings.push(
			`求解未收敛（残差 ${result.residual.toExponential(2)}），结果可能不准`,
		);
	}

	// ---- 8. 统计 ----
	let maxV = 0;
	let sumV = 0;
	let countV = 0;
	for (let i = 0; i < nodeCount; i++) {
		if (!grid.copper[i]) continue;
		const v = result.x[i];
		if (!Number.isFinite(v)) continue;
		if (v > maxV) maxV = v;
		sumV += v;
		countV++;
	}

	const maxDropV = maxV; // 汇点接地 0V，所以最大电压就是最大压降
	const nominalV = estimateNominalVoltage(options.net);
	const dropPercent = nominalV > 0 ? (maxDropV / nominalV) * 100 : NaN;

	if (dropPercent > 5) {
		warnings.push(
			`压降 ${dropPercent.toFixed(1)}% 超过 5%，在该电流下不可接受`,
		);
	}

	// 归一化场（用于渲染）
	const normalizedField = new Float64Array(nodeCount);
	for (let i = 0; i < nodeCount; i++) {
		if (!grid.copper[i]) continue;
		normalizedField[i] = maxV > 0 ? result.x[i] / maxV : 0;
	}

	// 等效电阻
	const resistanceOhm = currentA > 0 ? maxDropV / currentA : NaN;

	return {
		ok: true,
		net: options.net,
		currentA,
		resistanceOhm,
		maxDropV,
		dropPercent,
		sources: ep.sources,
		sinks: ep.sinks,
		gridInfo: {
			nx: grid.nx,
			ny: grid.ny,
			gridMil,
			copperNodes,
			totalNodes: nodeCount,
		},
		solverInfo: {
			iterations: result.iterations,
			residual: result.residual,
			converged: result.converged,
			solveMs,
		},
		voltageField: result.x,
		normalizedField,
		grid,
		warnings,
	};
}

/** 从网络名推断标称电压 */
function estimateNominalVoltage(net: string): number {
	const n = net.toUpperCase();
	if (/3V3|3\.3V/.test(n)) return 3.3;
	if (/5V|VBUS|VIN/.test(n)) return 5.0;
	if (/1V8|1\.8V/.test(n)) return 1.8;
	if (/2V8|2\.8V|LCD_VCC/.test(n)) return 2.8;
	if (/VBAT/.test(n)) return 3.7;
	if (/VLED/.test(n)) return 9.0;
	return 0;
}
