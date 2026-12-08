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

/** 判断点是否在多边形内（射线法） */
export function pointInPolygon(px: number, py: number, poly: number[][]): boolean {
	if (poly.length < 3) return false;
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const xi = poly[i][0];
		const yi = poly[i][1];
		const xj = poly[j][0];
		const yj = poly[j][1];
		// 水平射线与边相交？
		const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
		if (intersect) inside = !inside;
	}
	return inside;
}

/** 判断点是否在带孔多边形内 */
export function pointInPolygonWithHoles(
	px: number,
	py: number,
	outer: number[][],
	holes: number[][][],
): boolean {
	if (!pointInPolygon(px, py, outer)) return false;
	for (const h of holes) {
		if (pointInPolygon(px, py, h)) return false;
	}
	return true;
}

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
				if (pointInPolygonWithHoles(cx, cy, area.outer, area.holes ?? [])) {
					inside = true;
					break;
				}
			}
			if (inside) copper[iy * nx + ix] = 1;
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
			if (!copper[idx]) continue;

			// 右邻
			if (ix + 1 < nx) {
				const right = iy * nx + (ix + 1);
				if (copper[right]) edges.push([idx, right, g]);
			}
			// 上邻
			if (iy + 1 < ny) {
				const up = (iy + 1) * nx + ix;
				if (copper[up]) edges.push([idx, up, g]);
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
	if (ix < 0 || ix >= grid.nx || iy < 0 || iy >= grid.ny) return -1;
	const idx = iy * grid.nx + ix;
	return grid.copper[idx] ? idx : -1;
}

/**
 * 找到某个半径内所有有铜的节点（用于把"区域"映射成多个注入点）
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
		if (dy * dy > r2) continue;
		for (let ix = 0; ix < grid.nx; ix++) {
			const idx = iy * grid.nx + ix;
			if (!grid.copper[idx]) continue;
			const x = grid.originX + (ix + 0.5) * grid.gridMil;
			const dx = x - cx;
			if (dx * dx + dy * dy <= r2) out.push(idx);
		}
	}
	return out;
}

/**
 * 计算两个节点之间的等效电阻（从一个矩形区域注入 1A，另一个区域接地）
 *
 * 这是验证离散正确性的核心函数：
 *   对均匀矩形条带，理论电阻 R = L/(σ·t·W)，
 *   而我们的数值解应该收敛到它。
 */
export function buildDirichletProblem(
	grid: Grid,
	edges: Array<[number, number, number]>,
	sourceNodes: number[],
	sinkNodes: number[],
	totalCurrentA: number,
): {
	nodeCount: number;
	edges: Array<[number, number, number]>;
	injection: Map<number, number>;
	fixed: Map<number, number>;
} {
	const nodeCount = grid.nx * grid.ny;

	// 注入电流平均分配到 source 节点
	const injection = new Map<number, number>();
	const perSource = totalCurrentA / sourceNodes.length;
	for (const n of sourceNodes) injection.set(n, perSource);

	// sink 节点接地（Dirichlet 0V）
	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	return { nodeCount, edges, injection, fixed };
}
