/**
 * 铺铜孔洞处理 —— 判断多边形环的嵌套关系
 *
 * ## 问题
 *
 * 铺铜的 `getSourceStrictComplex()` 返回**多个环**。这些环可能是：
 *   - 外轮廓（面积最大）
 *   - 孔洞（嵌在外轮廓里）
 *   - 多个独立铜岛（彼此不嵌套）
 *   - 铜岛里的孔洞
 *
 * 早期实现只取 `rings[0]`，导致：
 *   - 只算了一个岛，其他岛丢了
 *   - 孔洞被当成实心铜（电阻偏小）
 *
 * 实测：SMARTBAND-C6 的 3V3 铺铜有 48 个环，只取第一个导致
 * 铜面积被严重低估（190×190mil vs 实际更大范围）。
 *
 * ## 解法：奇偶嵌套判定
 *
 * 用射线法判断环 A 是否在环 B 内部。一个环被多少个其他环包含，
 * 决定它的角色：
 *
 *   被 0 个环包含 → 外轮廓（铜岛）
 *   被 1 个环包含 → 孔洞
 *   被 2 个环包含 → 铜岛里的岛（孔洞里的铜）
 *   被 3 个环包含 → 孔洞里的孔洞
 *   ...
 *
 * 偶数深度 = 实心区域，奇数深度 = 孔洞。
 *
 * 这是标准的 even-odd 填充规则，与 SVG / Canvas 的填充语义一致。
 */

/** 一个带孔洞的铜岛 */
export interface CopperIsland {
	/** 外轮廓 */
	outer: number[][];
	/** 该岛内的孔洞 */
	holes: number[][][];
	/** 净面积（外轮廓 - 孔洞） */
	netArea: number;
}

/** 环的嵌套信息 */
interface RingInfo {
	ring: number[][];
	/** 被多少个其他环包含 */
	depth: number;
	/** 面积 */
	area: number;
	/** 原始索引 */
	index: number;
}

/** 计算多边形面积（绝对值） */
export function ringArea(ring: number[][]): number {
	if (ring.length < 3)
		return 0;
	let a = 0;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
	}
	return Math.abs(a / 2);
}

/** 判断点是否在多边形内（射线法） */
function pointInRing(px: number, py: number, ring: number[][]): boolean {
	if (ring.length < 3)
		return false;
	let inside = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const xi = ring[i][0];
		const yi = ring[i][1];
		const xj = ring[j][0];
		const yj = ring[j][1];
		if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
			inside = !inside;
		}
	}
	return inside;
}

/**
 * 判断环 A 是否在环 B 内部
 *
 * 用 A 的**一个顶点**测试是否在 B 内。对于简单多边形（无自交）这是正确的。
 *
 * 为什么不测多个点取多数：如果 A 部分在 B 内，说明两个环相交，
 * 这本身是异常数据。取第一个顶点的结果即可，并在测试里覆盖这种边界情况。
 */
function ringInsideRing(inner: number[][], outer: number[][]): boolean {
	if (inner.length === 0)
		return false;
	// 用质心更稳（避免顶点恰好在边界上）
	let cx = 0;
	let cy = 0;
	for (const [x, y] of inner) {
		cx += x;
		cy += y;
	}
	cx /= inner.length;
	cy /= inner.length;

	return pointInRing(cx, cy, outer);
}

/**
 * 把一组环组织成「铜岛 + 孔洞」结构
 *
 * @param rings 原始环列表
 * @returns 铜岛列表（每个岛含外轮廓和孔洞）
 */
export function organizeRings(rings: number[][][]): CopperIsland[] {
	// 过滤掉无效环
	const valid: RingInfo[] = [];
	for (let i = 0; i < rings.length; i++) {
		const r = rings[i];
		if (!Array.isArray(r) || r.length < 3)
			continue;
		const area = ringArea(r);
		if (area < 1e-9)
			continue; // 退化环（面积 0）
		valid.push({ ring: r, depth: 0, area, index: i });
	}

	if (valid.length === 0)
		return [];

	// 计算每个环被多少个其他环包含
	for (const a of valid) {
		let depth = 0;
		for (const b of valid) {
			if (a === b)
				continue;
			// 只有更大的环才可能包含 a
			if (b.area <= a.area)
				continue;
			if (ringInsideRing(a.ring, b.ring))
				depth++;
		}
		a.depth = depth;
	}

	// 深度为偶数的环是实心区域（铜岛），奇数是孔洞
	const islands: CopperIsland[] = [];
	const solidRings = valid.filter(v => v.depth % 2 === 0);
	const holeRings = valid.filter(v => v.depth % 2 === 1);

	// 每个实心环建一个岛
	for (const s of solidRings) {
		islands.push({
			outer: s.ring,
			holes: [],
			netArea: s.area,
		});
	}

	// 把每个孔洞分配给**包含它的最小实心环**
	for (const h of holeRings) {
		let bestIsland: CopperIsland | null = null;
		let bestArea = Infinity;

		for (const isl of islands) {
			const islArea = ringArea(isl.outer);
			// 孔洞必须在这个岛内部，且岛越小越精确
			if (islArea > h.area && islArea < bestArea && ringInsideRing(h.ring, isl.outer)) {
				bestIsland = isl;
				bestArea = islArea;
			}
		}

		if (bestIsland) {
			bestIsland.holes.push(h.ring);
			bestIsland.netArea -= h.area;
		}
	}

	// 按净面积从大到小排序（最大的先，通常是主铜区）
	islands.sort((a, b) => b.netArea - a.netArea);

	return islands;
}

/**
 * 把环列表转成「外轮廓 + 孔洞」的简单多边形列表
 *
 * 这是 `organizeRings` 的便捷包装，返回格式直接可用于栅格化。
 */
export function ringsToPolygons(rings: number[][][]): Array<{
	outer: number[][];
	holes: number[][][];
}> {
	return organizeRings(rings).map(isl => ({
		outer: isl.outer,
		holes: isl.holes,
	}));
}

/**
 * 计算环列表的净铜面积（外轮廓减孔洞）
 */
export function netCopperArea(rings: number[][][]): number {
	const islands = organizeRings(rings);
	let total = 0;
	for (const isl of islands) {
		total += Math.max(0, isl.netArea);
	}
	return total;
}
