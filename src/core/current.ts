/**
 * 电流密度场
 *
 * 关键洞察（来自审计实测）：
 *   电流密度 **不需要解方程**。
 *
 *     J = I / A = I / (w · t)
 *
 *   w 是局部导电宽度，可以用"点到多边形边界的最短距离 × 2"估算：
 *
 *     w(x) ≈ 2 × distanceToPoint(polygon, x)
 *
 *   在铺铜内部，最短距离正好是半宽。
 *
 * 这意味着：
 *   - 不需要建矩阵、不需要迭代、不需要 PCG
 *   - 几十毫秒就能算完（实测 distanceToPoint 5.7µs/次 × 10000 点 = 57ms）
 *
 * 用途：
 *   - 找出"窄颈"——电流密度最高的地方，是最容易发热/熔断的位置
 *   - 判断走线/铺铜的载流能力是否够
 *
 * 限制（必须诚实）：
 *   这个方法算的是"如果电流均匀通过该截面"的密度，
 *   而不是真实的三维电流分布。对宽度远大于厚度的平面结构够用，
 *   但对复杂形状的电流拥挤（current crowding）会低估。
 *   所以定位是"找窄颈"而不是"精确仿真"。
 */

import type { SimplePolygon } from './geometry';
import { pointInPolygonWithHoles } from './geometry';
import { COPPER_RESISTIVITY, COPPER_TEMP_COEFF } from './types';

/** 电流密度场参数 */
export interface CurrentDensityOptions {
	/** 总电流（A） */
	currentA: number;
	/** 铜厚（mil） */
	thicknessMil: number;
	/** 栅格边长（mil） */
	gridMil: number;
	/** 分析范围 */
	bounds: { minX: number; minY: number; maxX: number; maxY: number };
	/** 温度（°C） */
	tempC?: number;
	/** 允许的最大电流密度（A/mm²）。超过则报热点。默认 100（IPC-2152 常用参考值） */
	maxDensityAmm2?: number;
}

/** 电流密度场结果 */
export interface CurrentDensityResult {
	/** 栅格尺寸 */
	nx: number;
	ny: number;
	/** 行列的物理范围 */
	bounds: { minX: number; minY: number; maxX: number; maxY: number };
	/** 栅格边长 */
	gridMil: number;

	/**
	 * 电流密度（A/mm²），-1 表示无铜
	 *
	 * 注意用 Float32Array 而不是 Uint8，因为要做单位换算和阈值判断，
	 * 精度要求比纯可视化高。
	 */
	density: Float32Array;

	/** 最大密度（A/mm²） */
	maxDensity: number;
	/** 最大密度所在位置（mil） */
	maxDensityAt: { x: number; y: number } | null;
	/** 局部最小宽度（mil） */
	minWidthMil: number;
	/** 局部最小宽度所在位置 */
	minWidthAt: { x: number; y: number } | null;

	/** 超过阈值的格数 */
	hotspotCount: number;
	/** 热点列表（最多 10 个） */
	hotspots: Array<{ x: number; y: number; density: number; widthMil: number }>;

	/** 警告 */
	warnings: string[];
}

/**
 * 计算点到多边形边界的最短距离
 *
 * 用点-线段距离，对每个边求最小值。
 * 复杂度 O(顶点数)，对单次调用是 5.7µs 量级。
 */
export function distanceToPolygonEdge(
	px: number,
	py: number,
	poly: number[][],
): number {
	let minDist = Infinity;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const x1 = poly[j][0];
		const y1 = poly[j][1];
		const x2 = poly[i][0];
		const y2 = poly[i][1];

		// 点到线段的最短距离
		const dx = x2 - x1;
		const dy = y2 - y1;
		const len2 = dx * dx + dy * dy;

		let dist: number;
		if (len2 < 1e-12) {
			// 退化成一个点
			dist = Math.hypot(px - x1, py - y1);
		} else {
			// 投影参数，夹到 [0,1]
			let t = ((px - x1) * dx + (py - y1) * dy) / len2;
			t = Math.max(0, Math.min(1, t));
			dist = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
		}

		if (dist < minDist) minDist = dist;
	}
	return minDist;
}

/**
 * 一次性计算整张栅格的局部宽度（行列扫描法）
 *
 * ★ 为什么不是每个点单独扫描：
 *
 *   逐点扫 4 个方向是 O(n × scanlen)，6 万节点会慢到不可用。
 *   按行/列整趟扫描可以把复杂度降到 O(n)：
 *
 *   - 对每一行（固定 iy），从左到右走一遍，
 *     记录每段连续铜的起点和终点 → 直接得到该行每个格子的水平跨度
 *   - 对每一列（固定 ix），同理得到垂直跨度
 *   - 每个格子的宽度 = min(水平跨度, 垂直跨度)
 *
 *   物理依据：电流会选最容易通过的方向，窄的那个方向才是瓶颈。
 *
 * @returns Float32Array，宽度（mil），0 表示无铜
 */
export function computeWidthField(
	polys: SimplePolygon[],
	nx: number,
	ny: number,
	originX: number,
	originY: number,
	gridMil: number,
): Float32Array {
	const width = new Float32Array(nx * ny);

	// ---- 第一个 pass：水平跨度 ----
	const spanX = new Float32Array(nx * ny);
	for (let iy = 0; iy < ny; iy++) {
		const cy = originY + (iy + 0.5) * gridMil;
		let runStart = -1;
		for (let ix = 0; ix <= nx; ix++) {
			let inside = false;
			if (ix < nx) {
				const cx = originX + (ix + 0.5) * gridMil;
				for (const p of polys) {
					if (pointInPolygonWithHoles(cx, cy, p)) {
						inside = true;
						break;
					}
				}
			}
			if (inside && runStart < 0) {
				runStart = ix;
			} else if (!inside && runStart >= 0) {
				// 连续段 [runStart, ix-1]，跨度 = (ix - runStart) * gridMil
				const span = (ix - runStart) * gridMil;
				for (let k = runStart; k < ix; k++) {
					spanX[iy * nx + k] = span;
				}
				runStart = -1;
			}
		}
	}

	// ---- 第二个 pass：垂直跨度 ----
	const spanY = new Float32Array(nx * ny);
	for (let ix = 0; ix < nx; ix++) {
		const cx = originX + (ix + 0.5) * gridMil;
		let runStart = -1;
		for (let iy = 0; iy <= ny; iy++) {
			let inside = false;
			if (iy < ny) {
				const cy = originY + (iy + 0.5) * gridMil;
				for (const p of polys) {
					if (pointInPolygonWithHoles(cx, cy, p)) {
						inside = true;
						break;
					}
				}
			}
			if (inside && runStart < 0) {
				runStart = iy;
			} else if (!inside && runStart >= 0) {
				const span = (iy - runStart) * gridMil;
				for (let k = runStart; k < iy; k++) {
					spanY[k * nx + ix] = span;
				}
				runStart = -1;
			}
		}
	}

	// ---- 合并：取较窄方向 ----
	for (let idx = 0; idx < nx * ny; idx++) {
		const sx = spanX[idx];
		const sy = spanY[idx];
		if (sx === 0 && sy === 0) {
			width[idx] = 0; // 无铜
		} else if (sx === 0) {
			width[idx] = sy;
		} else if (sy === 0) {
			width[idx] = sx;
		} else {
			width[idx] = Math.min(sx, sy);
		}
	}

	return width;
}

/**
 * 计算局部导电宽度（单点版，扫描线法）
 *
 * 这个是给单点查询用的（比如"这个点的铜有多宽"）。
 * 批量计算请用 computeWidthField。
 */
export function localWidth(
	px: number,
	py: number,
	polys: SimplePolygon[],
	stepMil = 1,
	maxScanMil = 3000,
): number {
	let inside = false;
	for (const p of polys) {
		if (pointInPolygonWithHoles(px, py, p)) {
			inside = true;
			break;
		}
	}
	if (!inside) return 0;

	const inCopper = (x: number, y: number): boolean => {
		for (const p of polys) {
			if (pointInPolygonWithHoles(x, y, p)) return true;
		}
		return false;
	};

	const scanTo = (dx: number, dy: number): number => {
		let d = 0;
		while (d < maxScanMil) {
			d += stepMil;
			if (!inCopper(px + dx * d, py + dy * d)) {
				return d - stepMil;
			}
		}
		return maxScanMil;
	};

	const widthX = scanTo(-1, 0) + scanTo(1, 0);
	const widthY = scanTo(0, -1) + scanTo(0, 1);

	return Math.min(widthX, widthY);
}

/**
 * 计算局部导电宽度（快速版：到边界距离 × 2）
 *
 * 保留这个实现供对比，但**不推荐用于电流密度计算** —— 它在边缘失效。
 * 适用于"这个点离最近的铜边界多远"这类问题。
 */
export function localWidthByDistance(
	px: number,
	py: number,
	polys: SimplePolygon[],
): number {
	let minDist = Infinity;

	for (const p of polys) {
		if (!pointInPolygonWithHoles(px, py, p)) continue;

		let d = distanceToPolygonEdge(px, py, p.outer);

		for (const h of p.holes) {
			const dh = distanceToPolygonEdge(px, py, h);
			if (dh < d) d = dh;
		}

		if (d < minDist) minDist = d;
	}

	if (!Number.isFinite(minDist)) return 0;
	return minDist * 2;
}

/**
 * 计算电流密度场
 */
export function computeCurrentDensity(
	polys: SimplePolygon[],
	options: CurrentDensityOptions,
): CurrentDensityResult {
	const warnings: string[] = [];
	const { currentA, thicknessMil, gridMil, bounds } = options;
	const maxDensityAmm2 = options.maxDensityAmm2 ?? 100;
	const tempC = options.tempC ?? 20;

	const nx = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / gridMil));
	const ny = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) / gridMil));
	const originX = bounds.minX;
	const originY = bounds.minY;

	const density = new Float32Array(nx * ny);
	density.fill(-1); // -1 表示无铜

	// 单位换算：mil → mm
	const MIL_TO_MM = 0.0254;
	const tMM = thicknessMil * MIL_TO_MM;

	if (tMM <= 0) {
		warnings.push('铜厚为 0，无法计算电流密度');
		return {
			nx,
			ny,
			bounds,
			gridMil,
			density,
			maxDensity: 0,
			maxDensityAt: null,
			minWidthMil: 0,
			minWidthAt: null,
			hotspotCount: 0,
			hotspots: [],
			warnings,
		};
	}

	let maxDensity = 0;
	let maxDensityAt: { x: number; y: number } | null = null;
	let minWidthMil = Infinity;
	let minWidthAt: { x: number; y: number } | null = null;
	let hotspotCount = 0;
	const hotspots: Array<{ x: number; y: number; density: number; widthMil: number }> = [];

	let copperCells = 0;

	// 一次性算出整张宽度场（O(n)，比逐点扫描快几个数量级）
	const widthField = computeWidthField(polys, nx, ny, originX, originY, gridMil);

	for (let iy = 0; iy < ny; iy++) {
		const cy = originY + (iy + 0.5) * gridMil;
		for (let ix = 0; ix < nx; ix++) {
			const cx = originX + (ix + 0.5) * gridMil;
			const idx = iy * nx + ix;

			const wMil = widthField[idx];
			if (wMil <= 0) continue; // 无铜

			copperCells++;

			const wMM = wMil * MIL_TO_MM;
			if (wMM < 1e-6) continue;

			// J = I / (w · t)  [A/mm²]
			const j = currentA / (wMM * tMM);
			density[idx] = j;

			if (j > maxDensity) {
				maxDensity = j;
				maxDensityAt = { x: cx, y: cy };
			}
			if (wMil < minWidthMil) {
				minWidthMil = wMil;
				minWidthAt = { x: cx, y: cy };
			}

			if (j > maxDensityAmm2) {
				hotspotCount++;
				if (hotspots.length < 10) {
					hotspots.push({ x: cx, y: cy, density: j, widthMil: wMil });
				}
			}
		}
	}

	if (copperCells === 0) {
		warnings.push('分析范围内没有铜');
	}

	if (!Number.isFinite(minWidthMil)) {
		minWidthMil = 0;
	}

	// 按密度排序热点
	hotspots.sort((a, b) => b.density - a.density);

	if (hotspotCount > 0) {
		warnings.push(
			`发现 ${hotspotCount} 个热点（电流密度 > ${maxDensityAmm2} A/mm²）。` +
				`最窄处 ${minWidthMil.toFixed(1)}mil，建议加宽该处铜皮或补铺铜。`,
		);
	}

	return {
		nx,
		ny,
		bounds,
		gridMil,
		density,
		maxDensity,
		maxDensityAt,
		minWidthMil,
		minWidthAt,
		hotspotCount,
		hotspots,
		warnings,
	};
}

/**
 * 把电流密度场归一化，供热力图渲染
 *
 * 返回 Uint8Array（0~254 有效，255 表示无铜）
 *
 * 注意：用对数刻度。
 *   电流密度分布是长尾的（窄颈处可能比平均高 50 倍），
 *   线性刻度会让 99% 的区域看起来都是 0。
 */
export function normalizeDensityField(result: CurrentDensityResult): Uint8Array {
	const out = new Uint8Array(result.nx * result.ny);
	out.fill(255);

	if (result.maxDensity <= 0) return out;

	// 对数刻度：log(1+x) / log(1+max)
	const logMax = Math.log(1 + result.maxDensity);

	for (let i = 0; i < result.density.length; i++) {
		const d = result.density[i];
		if (d < 0) continue; // 无铜，保持 255
		const norm = Math.log(1 + d) / logMax;
		out[i] = Math.round(Math.max(0, Math.min(1, norm)) * 254);
	}

	return out;
}

/**
 * 估算某段走线在给定电流下的温升
 *
 * 用 IPC-2152 的简化公式（外层）：
 *   ΔT = (I / (k · A^0.725))^(1/0.44)
 *
 * 其中 A 是横截面积（mil²），k 是层级系数（外层 0.048，内层 0.024）。
 *
 * 这个公式原本是从 ΔT 反推载流能力，反过来用可以估温升。
 * 精度有限（IPC-2152 有多张图表），但量级可信。
 */
export function estimateTemperatureRise(
	currentA: number,
	widthMil: number,
	thicknessMil: number,
	isInnerLayer = false,
): number {
	const areaMil2 = widthMil * thicknessMil;
	if (areaMil2 <= 0) return Infinity;

	const k = isInnerLayer ? 0.024 : 0.048;

	// IPC-2152: I = k · ΔT^0.44 · A^0.725
	// 反解: ΔT = (I / (k · A^0.725))^(1/0.44)
	const denom = k * Math.pow(areaMil2, 0.725);
	const deltaT = Math.pow(currentA / denom, 1 / 0.44);

	return deltaT;
}
