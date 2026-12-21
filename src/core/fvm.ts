/**
 * 二维有限体积离散 —— 铜箔直流电场的核心
 *
 * 为什么用有限体积（FVM）而不是有限元（FEM）：
 *
 *   实测数据（见 docs/平台能力与性能实测.md）：
 *   FEM 装配求解比栅格法快 10~100 倍（1万未知数只要 165ms），
 *   但它算出了错误答案 —— 同一几何 FEM 收敛到 R=1.008，
 *   而正确值（栅格法已按解析解验证）是 2.16，相差 53%。
 *
 *   原因：无约束 Delaunay 三角化只保证覆盖凸包，
 *   会把铺铜的空洞"架桥"连通，窄颈被短接，电阻偏小。
 *   修补需要约束 Delaunay（CDT），而 CDT 是远比 Delaunay 更难的东西。
 *
 *   栅格法对任意带孔洞的多边形天然正确 —— 格子在多边形内就是铜，
 *   不在就是空，无需任何额外处理。
 *
 * 离散方式：
 *   把铜区域切成正方形网格，每个格子是一个节点（控制体）。
 *   相邻格之间如果都在铜内，就有一条电导：
 *
 *      G = σ · t · (w / L)
 *
 *   正方形格子 w = L = GRID，所以：
 *
 *      G = σ · t = t / ρ
 *
 *   即电导只取决于铜厚和材料，与格子大小无关（这是正方形网格的好处）。
 *
 *   物理直觉：两个相邻的方块并联导通，横截面积 = t × GRID，
 *   长度 = GRID，所以 R = ρ·GRID/(t·GRID) = ρ/t，G = t/ρ。✓
 */

/**
 * 判断点是否在多边形内（射线法）
 *
 * ⚠️ 这里刻意从 geometry.ts 重导出，而不是各写一份。
 *    之前两处各写一份导致调试「孔洞判定」时查了半天才发现在用哪个实现。
 *    单一实现来源，避免这种混乱。
 */
import { pointInPolygonWithHoles } from './geometry';

import { COPPER_RESISTIVITY, COPPER_TEMP_COEFF } from './types';

/** 栅格化参数 */
export interface GridOptions {
	/** 格子边长（mil） */
	gridMil: number;
	/** 铜厚（mil） */
	thicknessMil: number;
	/** 温度（°C），影响电阻率 */
	tempC?: number;
	/** 板框内的计算区域（mil） */
	bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/** 栅格化结果 */
export interface Grid {
	/** 每边格子数 */
	nx: number;
	ny: number;
	/** 原点 */
	originX: number;
	originY: number;
	/** 格子边长 */
	gridMil: number;
	/** 铜掩码：1 = 有铜，0 = 无铜。索引 = iy * nx + ix */
	copper: Uint8Array;
	/** 该层铜厚（mil） */
	thicknessMil: number;
	/** 铜电导率（S/m） */
	sigma: number;
}
export { pointInPolygon, pointInPolygonWithHoles } from './geometry';

/**
 * 把铺铜/走线几何栅格化成铜掩码
 *
 * @param options 栅格参数
 * @param areas   铜区域列表，每个区域是 { outer, holes } 形式
 */
export function rasterize(
	options: GridOptions,
	areas: Array<{ outer: number[][]; holes?: number[][][] }>,
): Grid {
	const { gridMil, thicknessMil, bounds } = options;
	const tempC = options.tempC ?? 20;

	const nx = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / gridMil));
	const ny = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) / gridMil));
	const originX = bounds.minX;
	const originY = bounds.minY;

	const copper = new Uint8Array(nx * ny);

	// 逐格判断中心是否在铜内
	for (let iy = 0; iy < ny; iy++) {
		const cy = originY + (iy + 0.5) * gridMil;
		for (let ix = 0; ix < nx; ix++) {
			const cx = originX + (ix + 0.5) * gridMil;

			let inside = false;
			for (const area of areas) {
				if (pointInPolygonWithHoles(cx, cy, { outer: area.outer, holes: area.holes ?? [] })) {
					inside = true;
					break;
				}
			}
			if (inside)
				copper[iy * nx + ix] = 1;
		}
	}

	// 铜电导率：σ = 1/ρ，带温度修正
	const rho = COPPER_RESISTIVITY * (1 + COPPER_TEMP_COEFF * (tempC - 20));

	return {
		nx,
		ny,
		originX,
		originY,
		gridMil,
		copper,
		thicknessMil,
		sigma: 1 / rho,
	};
}

/**
 * 把栅格 + 电流注入/汇出，组装成电阻网络的边列表
 *
 * 返回边的三元组 [节点A, 节点B, 电导]，供 LaplacianBuilder 使用。
 *
 * 电导计算（正方形格）：
 *   G = σ · t · GRID / GRID = σ · t
 * 其中 σ 是 S/m，t 是米，所以 G 单位是 S（西门子）。
 */
export function assembleEdges(grid: Grid): Array<[number, number, number]> {
	const { nx, ny, copper, thicknessMil } = grid;

	// 单位换算：mil -> m
	const MIL_TO_M = 2.54e-5;
	const tMeter = thicknessMil * MIL_TO_M;

	// G = σ · t（正方形格子的特例）
	const g = grid.sigma * tMeter;

	const edges: Array<[number, number, number]> = [];

	for (let iy = 0; iy < ny; iy++) {
		for (let ix = 0; ix < nx; ix++) {
			const idx = iy * nx + ix;
			if (!copper[idx])
				continue;

			// 右邻
			if (ix + 1 < nx) {
				const right = iy * nx + (ix + 1);
				if (copper[right])
					edges.push([idx, right, g]);
			}
			// 上邻
			if (iy + 1 < ny) {
				const up = (iy + 1) * nx + ix;
				if (copper[up])
					edges.push([idx, up, g]);
			}
		}
	}

	// ---- 8 邻接补充：只补「仅靠一个角接触」的对角相邻格 ----
	//
	// ★ 为什么需要（2026-12-21 扫码枪 V1.4 实测）：
	//   10mil 宽、45° 的细走线在 7.87mil 栅格下会被采样成一串【只在对角相接的单格】。
	//   只认 4 邻接时这串格子彼此不连通 → 整张网被误判「割裂成 N 个铜块」：
	//     层15：35 块（其中 33 个是 1 格大的斜链）；层16：18 块；层1：9 块
	//     源节点 3/52 找不到接地的汇 → 多层 IR 直接报错。
	//   铜实际是连续的斜带，只是格心采样把它采成了阶梯。
	//
	// 只补「两个正交中间格都无铜」的对角对：
	//   · 实心铜区（正交中间格有铜）不受影响 → 原有数值不变
	//   · 对角对的电导取 g/√2：路径长 √2 倍，截面相同 → G = σ·t/√2
	const gDiag = g / Math.SQRT2;
	for (let iy = 0; iy < ny - 1; iy++) {
		for (let ix = 0; ix < nx; ix++) {
			const idx = iy * nx + ix;
			if (!copper[idx])
				continue;

			// 右下 (iy+1, ix+1)
			if (ix + 1 < nx) {
				const diag = (iy + 1) * nx + (ix + 1);
				const orthRight = iy * nx + (ix + 1);
				const orthDown = (iy + 1) * nx + ix;
				if (copper[diag] && !copper[orthRight] && !copper[orthDown])
					edges.push([idx, diag, gDiag]);
			}
			// 左下 (iy+1, ix-1)
			if (ix > 0) {
				const diag = (iy + 1) * nx + (ix - 1);
				const orthLeft = iy * nx + (ix - 1);
				const orthDown = (iy + 1) * nx + ix;
				if (copper[diag] && !copper[orthLeft] && !copper[orthDown])
					edges.push([idx, diag, gDiag]);
			}
		}
	}

	return edges;
}

/**
 * 把 (x, y) 坐标映射到最近的格子索引
 * 返回 -1 表示落在铜外
 */
export function pointToNode(grid: Grid, x: number, y: number): number {
	const ix = Math.floor((x - grid.originX) / grid.gridMil);
	const iy = Math.floor((y - grid.originY) / grid.gridMil);
	if (ix < 0 || ix >= grid.nx || iy < 0 || iy >= grid.ny)
		return -1;
	const idx = iy * grid.nx + ix;
	return grid.copper[idx] ? idx : -1;
}

/**
 * 找到离 (x, y) 最近的铜格（优先精确格）
 *
 * ★ 为什么需要（2026-12-21 扫码枪 V1.4 实测）：
 *   7.87mil 的格心采样会漏掉 10mil 宽的 45° 斜走线。
 *   4 个 +3V3 过孔里有 3 个「几何上在铜内、格心却不在铜」→ 层间连接漏掉 → 源节点不接地。
 *   精确格不是铜时，在 radiusMil 内找最近的同网铜格（按格心到该点的距离）。
 * 返回 local index；找不到返回 -1。
 */
export function findCopperCellNear(grid: Grid, x: number, y: number, radiusMil: number): number {
	const ix0 = Math.floor((x - grid.originX) / grid.gridMil);
	const iy0 = Math.floor((y - grid.originY) / grid.gridMil);
	if (ix0 >= 0 && ix0 < grid.nx && iy0 >= 0 && iy0 < grid.ny && grid.copper[iy0 * grid.nx + ix0])
		return iy0 * grid.nx + ix0;

	const r = Math.max(1, Math.ceil(radiusMil / grid.gridMil));
	let best = -1;
	let bestD = Infinity;
	for (let dy = -r; dy <= r; dy++) {
		const iy = iy0 + dy;
		if (iy < 0 || iy >= grid.ny)
			continue;
		for (let dx = -r; dx <= r; dx++) {
			const ix = ix0 + dx;
			if (ix < 0 || ix >= grid.nx)
				continue;
			const local = iy * grid.nx + ix;
			if (!grid.copper[local])
				continue;
			const cx = grid.originX + (ix + 0.5) * grid.gridMil;
			const cy = grid.originY + (iy + 0.5) * grid.gridMil;
			const d = Math.hypot(cx - x, cy - y);
			if (d < bestD) {
				bestD = d;
				best = local;
			}
		}
	}
	return bestD <= radiusMil ? best : -1;
}

/**
 * 找到某个矩形区域内所有有铜的节点（按焊盘面积分配电流用）
 *
 * ★ 为什么需要这个：
 *
 *   把整个焊盘坍缩成【单个节点】注入电流是错的。
 *   二维薄片上"点接触"的扩展电阻 R ∝ ln(1/r_contact)，
 *   接触半径 r 随栅格细化而变小 → 电阻无限增大 → 误差发散。
 *
 *   实测（2000×100mil 铜带，解析解 9.908615e-3 Ω）：
 *     单节点注入：0.57% → 1.53% → 2.57% → 3.66% → 4.76%（单调变差）
 *
 *   按焊盘实际面积把电流分配到多个节点后，"接触尺寸"由焊盘
 *   物理尺寸决定，与栅格无关，误差才会随网格加密单调下降。
 *
 * @returns 落在矩形内的铜节点索引数组
 */
export function nodesInRect(
	grid: Grid,
	cx: number,
	cy: number,
	widthMil: number,
	heightMil: number,
): number[] {
	const out: number[] = [];
	const halfW = Math.max(widthMil, grid.gridMil) / 2;
	const halfH = Math.max(heightMil, grid.gridMil) / 2;

	const x0 = cx - halfW;
	const x1 = cx + halfW;
	const y0 = cy - halfH;
	const y1 = cy + halfH;

	const ix0 = Math.max(0, Math.floor((x0 - grid.originX) / grid.gridMil));
	const ix1 = Math.min(grid.nx - 1, Math.ceil((x1 - grid.originX) / grid.gridMil));
	const iy0 = Math.max(0, Math.floor((y0 - grid.originY) / grid.gridMil));
	const iy1 = Math.min(grid.ny - 1, Math.ceil((y1 - grid.originY) / grid.gridMil));

	for (let iy = iy0; iy <= iy1; iy++) {
		const py = grid.originY + (iy + 0.5) * grid.gridMil;
		if (py < y0 || py > y1)
			continue;
		for (let ix = ix0; ix <= ix1; ix++) {
			const px = grid.originX + (ix + 0.5) * grid.gridMil;
			if (px < x0 || px > x1)
				continue;
			const idx = iy * grid.nx + ix;
			if (grid.copper[idx])
				out.push(idx);
		}
	}

	return out;
}

/**
 * 找到某个半径内所有有铜的节点
 */
export function nodesInRadius(
	grid: Grid,
	cx: number,
	cy: number,
	radiusMil: number,
): number[] {
	const out: number[] = [];
	const r2 = radiusMil * radiusMil;
	for (let iy = 0; iy < grid.ny; iy++) {
		const y = grid.originY + (iy + 0.5) * grid.gridMil;
		const dy = y - cy;
		if (dy * dy > r2)
			continue;
		for (let ix = 0; ix < grid.nx; ix++) {
			const idx = iy * grid.nx + ix;
			if (!grid.copper[idx])
				continue;
			const x = grid.originX + (ix + 0.5) * grid.gridMil;
			const dx = x - cx;
			if (dx * dx + dy * dy <= r2)
				out.push(idx);
		}
	}
	return out;
}

/**
 * 找到离给定坐标最近的一组铜节点（焊盘落在铜外时的兜底）
 *
 * 返回 [0, radiusMil] 范围内所有的铜节点；
 * 如果范围内没铜，逐步扩大半径。
 */
export function nearestCopperNodes(
	grid: Grid,
	cx: number,
	cy: number,
	initialRadiusMil = 20,
	maxRadiusMil = 200,
): number[] {
	let r = initialRadiusMil;
	while (r <= maxRadiusMil) {
		const found = nodesInRadius(grid, cx, cy, r);
		if (found.length > 0)
			return found;
		r *= 1.5;
	}
	return [];
}

/** 把电流按节点数均分（面积权重近似：每个节点等面积，所以等权） */
export function distributeCurrent(
	nodes: number[],
	totalCurrentA: number,
): Map<number, number> {
	const out = new Map<number, number>();
	if (nodes.length === 0)
		return out;
	const per = totalCurrentA / nodes.length;
	for (const n of nodes) out.set(n, per);
	return out;
}

/**
 * 计算两个节点之间的等效电阻（从一个矩形区域注入 1A，另一个区域接地）
 *
 * 这是验证离散正确性的核心函数：
 *   对均匀矩形条带，理论电阻 R = L/(σ·t·W)，
 *   而我们的数值解应该收敛到它。
 */
