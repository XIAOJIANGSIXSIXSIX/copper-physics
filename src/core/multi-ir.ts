/**
 * 多层 IR Drop 求解 —— 把过孔作为层间耦合
 *
 * ## 问题的物理本质
 *
 * 六层板的电源不是只走一层。典型路径：
 *
 *   LDO 输出（L1 表层焊盘）
 *     → 过孔穿到 L2（VBAT 平面）
 *     → 沿平面走一段
 *     → 再过孔穿到 L1，到负载焊盘
 *
 * 所以真实的电阻网络是「多层 2D 平面 + 垂直过孔」的三维问题。
 *
 * ## 数学形式
 *
 * 把 N 层各自的 2D Laplacian 组装成块三对角矩阵：
 *
 *   ┌─────────┬─────────┬         ┐
 *   │ L1 + D1 │   -C12  │         │
 *   ├─────────┼─────────┼─────────┤
 *   │  -C12   │ L2 + D2 │  -C23  │
 *   ├─────────┼─────────┼─────────┼
 *   │         │  -C23   │ L3 + D3 │
 *   └─────────┴─────────┴─────────┘
 *
 * 其中：
 *   Lk  = 第 k 层的层内 Laplacian（栅格邻接电导）
 *   Cjk = 第 j 层与第 k 层之间的过孔耦合（对角矩阵，每个过孔位置一个电导）
 *   Dk  = 第 k 层过孔导纳之和（对角元修正）
 *
 * 过孔连接第 j 层和第 k 层时：
 *   对角元：Dk[i] += G_via,  Dj[i] += G_via
 *   非对角元：C[j][k][i] -= G_via
 *
 * ## 为什么不做完整 3D 有限元
 *
 * 铜箔的厚度远小于平面尺寸（1.37mil vs 1968mil，比例 1:1400），
 * 三维网格会让未知数爆炸。而"每层 2D + 过孔耦合"已经是工程标准做法
 * （商用 PI 工具也是这么做的），精度足够找最差压降点。
 *
 * ## 已知限制
 *
 * - 盲埋孔的层范围平台拿不到，只能跳过（会偏保守）
 * - 过孔只连一层与另一层；跨多层的通孔按"相邻层逐对连接"处理
 */

import type { Grid } from './fvm';
import type { BoardSnapshot, ViaInfo } from './types';
import { yieldToEventLoop } from './async-util';
import { extractCopperPolygons } from './copper-extract';
import { assembleEdges, nearestCopperNodes, nodesInRect, rasterize } from './fvm';
import { applyDirichlet, LaplacianBuilder, solvePCG } from './solver';
import { viaResistance } from './types';

/** 多层求解选项 */
export interface MultiLayerOptions {
	/** 网络名 */
	net: string;
	/** 参与求解的层（层 ID 列表）。为空则自动选有铜的层 */
	layers?: number[];
	/** 栅格边长（mil） */
	gridMil?: number;
	/** 总电流（A） */
	currentA?: number;
	/** 源焊盘（'U2.5' 形式） */
	sourcePads?: string[];
	/** 汇焊盘 */
	sinkPads?: string[];
	/** 温度 */
	tempC?: number;
	/** 进度回调 */
	onProgress?: (stage: string, pct: number) => Promise<void> | void;
}

/** 单层信息 */
export interface LayerSolution {
	layerId: number;
	layerName: string;
	grid: Grid;
	/** 该层的铜节点数 */
	copperNodes: number;
	/** 该层最大电压（V） */
	maxV: number;
	/** 该层最小电压（V） */
	minV: number;
}

/** 多层求解结果 */
export interface MultiLayerResult {
	ok: boolean;
	error?: string;

	net: string;
	currentA: number;
	/** 全局等效电阻 */
	resistanceOhm: number;
	/** 全局最大压降 */
	maxDropV: number;
	dropPercent: number;

	sources: string[];
	sinks: string[];

	/** 各层的解 */
	layers: LayerSolution[];

	/** 参与求解的过孔数 */
	viaCount: number;
	/** 因层范围未知被跳过的过孔数 */
	skippedVias: number;

	solverInfo: {
		/** 总未知数 */
		totalNodes: number;
		/** 层数 */
		layerCount: number;
		iterations: number;
		residual: number;
		converged: boolean;
		solveMs: number;
	};

	warnings: string[];
}

/**
 * 计算过孔电阻（跨越层间）
 *
 * ⚠️ 这里之前有一份独立实现，用「焊盘外径/2」当孔壁外径 —— 那是错的
 *    （低估 51~72%）。现在统一委托给 types.ts 的 viaResistance，
 *    保证单层和多层用同一套公式，不会再出现两处不一致。
 */
export function viaResistanceForSpan(
	via: ViaInfo,
	spanThicknessMil: number,
	tempC = 20,
	platingThicknessMil = 1.0,
): number {
	return viaResistance(via, spanThicknessMil, platingThicknessMil, tempC);
}

/** 层间厚度（从叠层数据算） */
function layerSpanThickness(
	snapshot: BoardSnapshot,
	fromLayerId: number,
	toLayerId: number,
): number {
	// 简化：按两层之间所有铜层+介质的厚度累加
	const sorted = [...snapshot.copperLayers].sort((a, b) => a.zIndex - b.zIndex);
	const iFrom = sorted.findIndex(l => l.id === fromLayerId);
	const iTo = sorted.findIndex(l => l.id === toLayerId);
	if (iFrom < 0 || iTo < 0)
		return 63; // 兜底 1.6mm

	const lo = Math.min(iFrom, iTo);
	const hi = Math.max(iFrom, iTo);

	let total = 0;
	for (let i = lo; i <= hi; i++) {
		total += sorted[i].thicknessMil;
		if (i < hi)
			total += sorted[i].dielectricBelowMil;
	}
	return total > 0 ? total : 63;
}

/**
 * 多层 IR Drop 求解
 */
export async function solveMultiLayerIRDrop(
	snapshot: BoardSnapshot,
	options: MultiLayerOptions,
): Promise<MultiLayerResult> {
	const warnings: string[] = [];
	const gridMil = options.gridMil ?? 7.87;
	const currentA = options.currentA ?? 0.1;
	const tempC = options.tempC ?? 20;

	const progress = async (stage: string, pct: number) => {
		if (options.onProgress)
			await options.onProgress(stage, pct);
	};

	const fail = (msg: string): MultiLayerResult => ({
		ok: false,
		error: msg,
		net: options.net,
		currentA,
		resistanceOhm: Number.NaN,
		maxDropV: Number.NaN,
		dropPercent: Number.NaN,
		sources: [],
		sinks: [],
		layers: [],
		viaCount: 0,
		skippedVias: 0,
		solverInfo: {
			totalNodes: 0,
			layerCount: 0,
			iterations: 0,
			residual: 0,
			converged: false,
			solveMs: 0,
		},
		warnings,
	});

	// ---- 1. 确定参与的层 ----
	await progress('确定参与层', 5);

	let layers = options.layers ?? [];
	if (layers.length === 0) {
		// 自动选：该网络有铜的所有层
		const layerSet = new Set<number>();
		for (const p of snapshot.pours) {
			if (p.net === options.net && p.hasFill)
				layerSet.add(p.layerId);
		}
		for (const t of snapshot.traces) {
			if (t.net === options.net)
				layerSet.add(t.layerId);
		}
		layers = [...layerSet].sort((a, b) => a - b);
	}

	if (layers.length === 0) {
		return fail(`网络 ${options.net} 在任何层上都没有铜`);
	}

	// ---- 2. 逐层提取铜几何并栅格化 ----
	await progress('提取各层铜几何', 15);

	const grids = new Map<number, Grid>();
	const layerNames = new Map<number, string>();
	const boundsMap = new Map<
		number,
		{ minX: number; minY: number; maxX: number; maxY: number }
	>();

	for (const layerId of layers) {
		const polys = extractCopperPolygons(snapshot, options.net, layerId, warnings);
		if (polys.length === 0)
			continue;

		// 计算该层包围盒
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const p of polys) {
			for (const [x, y] of p.outer) {
				if (x < minX)
					minX = x;
				if (y < minY)
					minY = y;
				if (x > maxX)
					maxX = x;
				if (y > maxY)
					maxY = y;
			}
		}
		if (!Number.isFinite(minX))
			continue;

		const margin = gridMil * 2;
		const bounds = {
			minX: minX - margin,
			minY: minY - margin,
			maxX: maxX + margin,
			maxY: maxY + margin,
		};

		const layerInfo = snapshot.copperLayers.find(l => l.id === layerId);
		const thicknessMil = layerInfo?.thicknessMil ?? 1.37;
		layerNames.set(layerId, layerInfo?.name ?? `L${layerId}`);

		const grid = rasterize({ gridMil, thicknessMil, tempC, bounds }, polys);
		grids.set(layerId, grid);
		boundsMap.set(layerId, bounds);
	}

	if (grids.size === 0) {
		return fail(`网络 ${options.net} 的铜几何提取失败`);
	}

	const activeLayers = [...grids.keys()];
	warnings.push(
		`参与求解的层：${activeLayers.map(l => `${l}(${layerNames.get(l)})`).join(', ')}`,
	);

	// ---- 3. 建立全局节点索引 ----
	//
	// 每层的节点在全局数组里有自己的偏移量：
	//   层 0: [0, n0)
	//   层 1: [n0, n0+n1)
	//   ...
	await progress('建立全局索引', 30);

	const layerOffset = new Map<number, number>();
	let totalNodes = 0;
	for (const layerId of activeLayers) {
		layerOffset.set(layerId, totalNodes);
		totalNodes += grids.get(layerId)!.nx * grids.get(layerId)!.ny;
	}

	// 全局索引映射
	const globalIdx = (layerId: number, localIdx: number): number =>
		layerOffset.get(layerId)! + localIdx;

	// ---- 4. 组装层内边 ----
	await progress('组装层内电导', 45);

	const builder = new LaplacianBuilder(totalNodes);

	// 连通性并查集（同 ir.ts 的 checkConnectivity 思路）
	//
	// ⚠️ 为什么必须做：源汇不连通时矩阵奇异，PCG 跑满 30000 次迭代后会返回
	//    天文数字（扫码枪 V1.4 的 +3V3：残差 3.03e18，压降 1.1e31 mV）。
	//    这不是"压降大"，是几何断路 —— 必须明确报错，不能把建模失败伪装成物理结论。
	const connParent = new Int32Array(totalNodes);
	for (let i = 0; i < totalNodes; i++) connParent[i] = i;
	const connFind = (x: number): number => {
		let r = x;
		while (connParent[r] !== r) {
			connParent[r] = connParent[connParent[r]];
			r = connParent[r];
		}
		return r;
	};
	const connUnion = (a: number, b: number): void => {
		const ra = connFind(a);
		const rb = connFind(b);
		if (ra !== rb)
			connParent[ra] = rb;
	};
	const connHasEdge = new Uint8Array(totalNodes);

	for (const layerId of activeLayers) {
		const grid = grids.get(layerId)!;
		const off = layerOffset.get(layerId)!;
		const edges = assembleEdges(grid);

		for (const [i, j, g] of edges) {
			builder.addResistor(off + i, off + j, 1 / g);
			connUnion(off + i, off + j);
			connHasEdge[off + i] = 1;
			connHasEdge[off + j] = 1;
		}
	}

	// ---- 5. 组装层间过孔耦合 ----
	await progress('组装过孔耦合', 55);

	let viaCount = 0;
	let skippedVias = 0;

	// 收集该网络的过孔
	const netVias = snapshot.vias.filter(v => v.net === options.net);

	for (const via of netVias) {
		// 盲埋孔层范围未知，跳过
		if (via.layerRangeUnknown) {
			skippedVias++;
			continue;
		}

		// 找出该过孔位置落在哪些层的铜内
		const hitLayers: number[] = [];
		for (const layerId of activeLayers) {
			const grid = grids.get(layerId)!;
			const ix = Math.floor((via.x - grid.originX) / grid.gridMil);
			const iy = Math.floor((via.y - grid.originY) / grid.gridMil);
			if (ix < 0 || ix >= grid.nx || iy < 0 || iy >= grid.ny)
				continue;
			const local = iy * grid.nx + ix;
			if (grid.copper[local])
				hitLayers.push(layerId);
		}

		if (hitLayers.length < 2)
			continue; // 只连到一层，不算层间连接

		// 相邻层之间连一条过孔电阻
		// （跨多层的通孔按逐对连接处理，物理上等价于多个并联的短过孔）
		for (let k = 0; k < hitLayers.length - 1; k++) {
			const la = hitLayers[k];
			const lb = hitLayers[k + 1];

			const ga = grids.get(la)!;
			const gb = grids.get(lb)!;

			const ixa = Math.floor((via.x - ga.originX) / ga.gridMil);
			const iya = Math.floor((via.y - ga.originY) / ga.gridMil);
			const localA = iya * ga.nx + ixa;

			const ixb = Math.floor((via.x - gb.originX) / gb.gridMil);
			const iyb = Math.floor((via.y - gb.originY) / gb.gridMil);
			const localB = iyb * gb.nx + ixb;

			const span = layerSpanThickness(snapshot, la, lb);
			const rVia = viaResistanceForSpan(via, span, tempC);

			if (Number.isFinite(rVia) && rVia > 0) {
				builder.addResistor(globalIdx(la, localA), globalIdx(lb, localB), rVia);
				connUnion(globalIdx(la, localA), globalIdx(lb, localB));
				connHasEdge[globalIdx(la, localA)] = 1;
				connHasEdge[globalIdx(lb, localB)] = 1;
				viaCount++;
			}
		}
	}

	if (netVias.length === 0) {
		warnings.push(`网络 ${options.net} 上没有过孔 —— 各层之间不连通，压降会很大`);
	}
	if (skippedVias > 0) {
		warnings.push(`${skippedVias} 个盲埋孔因层范围未知被跳过（结果偏保守）`);
	}

	// ---- 6. 源/汇 ----
	await progress('设置边界条件', 65);

	// 自动选源/汇（沿用旧逻辑：源=离板中心最远，汇=离源最远）
	//
	// ⚠️ 试过改用 ir.ts 的 autoPickEndpoints（连接器→电源IC→最大焊盘）：
	//    在 SMARTBAND 上选出 J3.1→U6.9，多层网格里源节点落在不同连通块 → 反而失败。
	//    多层网格的连通性受栅格采样影响（13 个铜块），选点逻辑不是根因。
	//    这里先保留旧逻辑；源汇不连通时下面的前置检查会明确报错。
	const pads = snapshot.pads.filter(p => p.net === options.net);
	if (pads.length < 2)
		return fail(`网络 ${options.net} 焊盘少于 2 个`);

	const cxc = (snapshot.outline.bbox.minX + snapshot.outline.bbox.maxX) / 2;
	const cyc = (snapshot.outline.bbox.minY + snapshot.outline.bbox.maxY) / 2;

	const padKey = (p: any) =>
		p.componentDesignator ? `${p.componentDesignator}.${p.padNumber}` : p.id;

	let srcPad = pads[0];
	let bestD = 0;
	for (const p of pads) {
		const d = Math.hypot(p.x - cxc, p.y - cyc);
		if (d > bestD) {
			bestD = d;
			srcPad = p;
		}
	}
	let sinkPad = pads[0];
	let bestD2 = 0;
	for (const p of pads) {
		const d = Math.hypot(p.x - srcPad.x, p.y - srcPad.y);
		if (d > bestD2) {
			bestD2 = d;
			sinkPad = p;
		}
	}

	const sources = options.sourcePads ?? [padKey(srcPad)];
	const sinks = options.sinkPads ?? [padKey(sinkPad)];

	// 把焊盘坐标映射到全局节点组
	//
	// ★ 必须按焊盘【面积】分配，不能用单节点。
	//   单节点注入会引入物理奇点（点接触扩展电阻 ∝ ln(1/r)），
	//   误差随栅格加密而发散 —— 这个 bug 在单层版 ir.ts 里已经踩过并修复。
	const findGlobalNodes = (
		x: number,
		y: number,
		w: number,
		h: number,
	): number[] => {
		const result: number[] = [];

		for (const layerId of activeLayers) {
			const grid = grids.get(layerId)!;
			const inside = nodesInRect(grid, x, y, w, h);
			for (const local of inside) {
				result.push(globalIdx(layerId, local));
			}
		}

		if (result.length > 0)
			return result;

		// 兜底：焊盘落在铜外，找最近的有铜节点
		for (const layerId of activeLayers) {
			const grid = grids.get(layerId)!;
			const near = nearestCopperNodes(grid, x, y, Math.max(gridMil * 2, 20));
			for (const local of near) {
				result.push(globalIdx(layerId, local));
			}
		}
		return result;
	};

	const srcNodes = findGlobalNodes(srcPad.x, srcPad.y, srcPad.widthMil, srcPad.heightMil);
	const sinkNodes = findGlobalNodes(sinkPad.x, sinkPad.y, sinkPad.widthMil, sinkPad.heightMil);

	if (srcNodes.length === 0 || sinkNodes.length === 0) {
		return fail('源或汇焊盘无法映射到铜节点');
	}
	if (
		srcNodes.length === 1
		&& sinkNodes.length === 1
		&& srcNodes[0] === sinkNodes[0]
	) {
		return fail('源和汇映射到了同一个节点（焊盘太近？）');
	}

	// ---- 6.5 连通性前置检查（关键）----
	//
	// 判定：每个源节点所在的连通块里，至少要有一个汇节点（接地）。
	// 否则那块没有接地 → 矩阵奇异 → PCG 跑满 30000 次后返回天文数字
	// （扫码枪 V1.4 的 +3V3：残差 3.03e18，压降 1.1e31 mV）。
	//
	// ⚠️ 不能简单比 srcNodes[0] 和 sinkNodes[0]：多层下同一个焊盘会映射到
	//    多个层的节点，可能落在不同连通块里。
	const sinkRoots = new Set(sinkNodes.map(n => connFind(n)));
	const ungrounded = srcNodes.filter(n => !sinkRoots.has(connFind(n)));
	if (ungrounded.length > 0) {
		const roots = new Set<number>();
		for (let i = 0; i < totalNodes; i++) {
			if (connHasEdge[i])
				roots.add(connFind(i));
		}
		return fail(
			`源与汇不连通 —— 网络 ${options.net} 在多层上被割裂成 ${Math.max(1, roots.size)} 个铜块`
			+ `（${ungrounded.length}/${srcNodes.length} 个源节点找不到接地的汇节点）。\n\n`
			+ `这不是"压降大"，是几何上断路。常见原因：\n`
			+ `  · 某层的走线/铺铜被切断，且没有过孔把它连到其它层\n`
			+ `  · 源或汇焊盘落在孤立的小铜岛上\n`
			+ `  · 过孔/通孔焊盘处没有铜相连（铜提取漏了某类图元）\n\n`
			+ `建议：先用 --layers 只算源汇所在的那一层（单层 ir 有更细的选点逻辑）；`
			+ `或看「① 扫描当前板」的 net-fragmented（注意有铺铜的网络目前会跳过）。`,
		);
	}

	// ---- 7. 求解 ----
	await progress('求解多层电势', 75);
	const t0 = Date.now();

	const A = builder.build();
	const b = new Float64Array(totalNodes);

	// 电流按节点数均分（栅格等面积 → 等权即等面积权重）
	const perSource = currentA / srcNodes.length;
	for (const n of srcNodes) b[n] += perSource;

	// 汇点整组接地
	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);

	const result = await solvePCG(Af, bf, 30000, 1e-10, async (iter, _residual) => {
		await progress(
			`求解中（${iter} 次迭代，${grids.size} 层 ${totalNodes} 节点）`,
			75 + Math.min(20, iter / 200),
		);
		// ⚠️ 不用 setTimeout —— 它在 EDA invoke 环境里永不触发（实测）
		await yieldToEventLoop();
	});

	const solveMs = Date.now() - t0;
	await progress('整理结果', 96);

	if (!result.converged) {
		warnings.push(`求解未收敛（残差 ${result.residual.toExponential(2)}）`);
	}

	// ---- 8. 提取各层结果 ----
	const layerSolutions: LayerSolution[] = [];
	let globalMaxV = 0;
	let globalMinV = Infinity;

	for (const layerId of activeLayers) {
		const grid = grids.get(layerId)!;
		const off = layerOffset.get(layerId)!;
		const nodeCount = grid.nx * grid.ny;

		let maxV = 0;
		let minV = Infinity;
		let copperNodes = 0;

		for (let i = 0; i < nodeCount; i++) {
			if (!grid.copper[i])
				continue;
			copperNodes++;
			const v = result.x[off + i];
			if (!Number.isFinite(v))
				continue;
			if (v > maxV)
				maxV = v;
			if (v < minV)
				minV = v;
		}

		if (copperNodes === 0)
			continue;
		if (!Number.isFinite(minV))
			minV = 0;

		if (maxV > globalMaxV)
			globalMaxV = maxV;
		if (minV < globalMinV)
			globalMinV = minV;

		layerSolutions.push({
			layerId,
			layerName: layerNames.get(layerId) ?? `L${layerId}`,
			grid,
			copperNodes,
			maxV,
			minV,
		});
	}

	const maxDropV = globalMaxV;
	const nominalV = estimateNominal(options.net);
	const dropPercent = nominalV > 0 ? (maxDropV / nominalV) * 100 : Number.NaN;
	const resistanceOhm = currentA > 0 ? maxDropV / currentA : Number.NaN;

	return {
		ok: true,
		net: options.net,
		currentA,
		resistanceOhm,
		maxDropV,
		dropPercent,
		sources,
		sinks,
		layers: layerSolutions,
		viaCount,
		skippedVias,
		solverInfo: {
			totalNodes,
			layerCount: grids.size,
			iterations: result.iterations,
			residual: result.residual,
			converged: result.converged,
			solveMs,
		},
		warnings,
	};
}

/** 从网络名推断标称电压 */
function estimateNominal(net: string): number {
	const n = net.toUpperCase();
	if (/3V3|3\.3V/.test(n))
		return 3.3;
	if (/5V|VBUS|VIN/.test(n))
		return 5.0;
	if (/1V8|1\.8V/.test(n))
		return 1.8;
	if (/2V8|2\.8V|LCD_VCC/.test(n))
		return 2.8;
	if (/VBAT/.test(n))
		return 3.7;
	if (/VLED/.test(n))
		return 9.0;
	return 0;
}
