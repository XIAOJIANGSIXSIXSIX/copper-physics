/**
 * 几何适配层 —— 把 EDA 的铺铜几何转成栅格化能用的多边形
 *
 * 这里有个必须小心的坐标系问题：
 *
 *   `TCB_PolygonSourceArray`（PCB_MathPolygon 的输入）用 **SVG 坐标系（Y 轴向下）**，
 *   而 PCB 图元的位置坐标用**笛卡尔坐标系（Y 轴向上）**。
 *   两者直接混用会导致几何整体上下翻转 —— 而且图看起来还挺像，
 *   只有对着实物才发现对不上。
 *
 * 处理策略：
 *   1. 优先用官方 `pcb_MathPolygon.discretize()` 离散化（它内部处理了坐标与圆弧）
 *   2. 失败时回退到自己解析 source 数组
 *   3. **无论哪条路，都做一次 Y 轴翻转**（如果数据来自 source 数组）
 *
 * 关于性能：
 *   discretize 是异步的。一块板的铺铜有几十个 fill，
 *   每个 fill 一次 await 是可以接受的（数量级几十次，不是几千次）。
 *   但对单个复杂多边形（几千个顶点）不要逐顶点 await。
 */

/** 简单多边形（含孔洞） */
export interface SimplePolygon {
	/** 外轮廓（笛卡尔坐标，Y 轴向上） */
	outer: number[][];
	/** 孔洞列表 */
	holes: number[][][];
}

/** 从 source 数组里提取的图元 */
type SourceToken = string | number;

/**
 * 把 EasyEDA 的 TPCB_PolygonSourceArray 解析成点数组
 *
 * 支持的模式：
 *   ① `x1 y1 L x2 y2 x3 y3 ...`      直线段
 *   ② `startX startY ARC angle endX endY`    两点圆弧
 *   ③ `startX startY CARC angle endX endY`   中心圆弧
 *   ④ `R x y width height rot round`         矩形
 *   ⑤ `CIRCLE cx cy radius`                  圆
 *
 * @param source 源数组
 * @param flipY  是否翻转 Y 轴（source 是 SVG 坐标，需翻转为笛卡尔）
 * @param arcSegmentsPer90 每 90 度圆弧采样多少段（精度控制）
 */
export function parsePolygonSource(
	source: SourceToken[],
	flipY = true,
	arcSegmentsPer90 = 8,
): number[][] {
	const pts: number[][] = [];
	let i = 0;

	// 坐标系转换
	const conv = (y: number) => (flipY ? -y : y);

	// 圆弧展开：给定起点、终点、扫角，插值出中间点
	const emitArc = (
		sx: number,
		sy: number,
		ex: number,
		ey: number,
		angleDeg: number,
	) => {
		// 弦长
		const chord = Math.hypot(ex - sx, ey - sy);
		if (chord < 1e-9) return;

		// 由弦长与圆心角求半径：R = chord / (2·sin(θ/2))
		const halfRad = (Math.abs(angleDeg) * Math.PI) / 180 / 2;
		const sinHalf = Math.sin(halfRad);
		if (Math.abs(sinHalf) < 1e-12) {
			// 几乎直线
			pts.push([ex, conv(ey)]);
			return;
		}
		const R = chord / (2 * sinHalf);

		// 弦中点
		const mx = (sx + ex) / 2;
		const my = (sy + ey) / 2;

		// 弦的单位方向向量
		const dx = (ex - sx) / chord;
		const dy = (ey - sy) / chord;

		// 弦的左侧法向（把方向向量逆时针转 90 度）
		const nx = -dy;
		const ny = dx;

		// 圆心到弦的距离
		const h = Math.sqrt(Math.max(0, R * R - (chord / 2) * (chord / 2)));

		// 圆心在弦的哪一侧？
		//
		// 关键：在 SVG（Y 向下）坐标系里，"正角度"是顺时针扫。
		// 顺时针扫时，圆心在弦方向的【右侧】。
		// 我们的法向 (nx, ny) 是【左侧】，所以正角度要用 -1。
		//
		// 另外注意：这里所有运算都还在 SVG 坐标系里，
		// Y 翻转在最后一步 conv() 才做，所以判断侧别时不能混用。
		const side = angleDeg >= 0 ? -1 : 1;
		const cx = mx + nx * h * side;
		const cy = my + ny * h * side;

		// 起点相对圆心的角度（SVG 坐标）
		const startAng = Math.atan2(sy - cy, sx - cx);
		const sweep = (angleDeg * Math.PI) / 180;

		// 段数：按 90 度分段缩放
		const segs = Math.max(2, Math.ceil((Math.abs(angleDeg) / 90) * arcSegmentsPer90));

		for (let s = 1; s <= segs; s++) {
			const t = s / segs;
			const a = startAng + sweep * t;
			const px = cx + R * Math.cos(a);
			const py = cy + R * Math.sin(a);
			pts.push([px, conv(py)]);
		}
	};

	while (i < source.length) {
		const tok = source[i];

		// 模式 ④：矩形
		if (tok === 'R') {
			const x = Number(source[i + 1]);
			const y = Number(source[i + 2]);
			const w = Number(source[i + 3]);
			const hgt = Number(source[i + 4]);
			const rot = Number(source[i + 5] ?? 0);
			const round = Number(source[i + 6] ?? 0);

			// 矩形四角，按旋转角度变换
			const rad = (rot * Math.PI) / 180;
			const cos = Math.cos(rad);
			const sin = Math.sin(rad);
			const corners: Array<[number, number]> = [
				[0, 0],
				[w, 0],
				[w, hgt],
				[0, hgt],
			];
			for (const [lx, ly] of corners) {
				// 绕左上角旋转
				const rx = x + lx * cos - ly * sin;
				const ry = y + lx * sin + ly * cos;
				pts.push([rx, conv(ry)]);
			}
			// 圆角矩形按直角处理（栅格化时误差 < 圆角半径，可接受）
			if (round > 0) {
				// 无操作：已在注释中说明
			}
			i += 7;
			continue;
		}

		// 模式 ⑤：圆
		if (tok === 'CIRCLE') {
			const cx = Number(source[i + 1]);
			const cy = Number(source[i + 2]);
			const r = Number(source[i + 3]);
			const segs = Math.max(16, arcSegmentsPer90 * 4);
			for (let s = 0; s < segs; s++) {
				const a = (2 * Math.PI * s) / segs;
				pts.push([cx + r * Math.cos(a), conv(cy + r * Math.sin(a))]);
			}
			i += 4;
			continue;
		}

		// 模式 ②③：ARC / CARC —— 前两个数是起点，最后两个是终点
		if (tok === 'ARC' || tok === 'CARC') {
			// 形式：startX startY ARC angle endX endY
			// 但起点在 tag 之前，所以要先看前面的两个数字
			// 这里处理"tag 在前"的变体不太可能，实际格式是数字在前
			i += 1;
			continue;
		}

		// 模式 ①：数字（坐标点），后面可能跟 L / ARC / CARC
		if (typeof tok === 'number' || (!Number.isNaN(Number(tok)) && tok !== '')) {
			const x = Number(source[i]);
			const y = Number(source[i + 1]);
			const next = source[i + 2];

			if (next === 'L') {
				// 起点
				pts.push([x, conv(y)]);
				i += 3;
			} else if (next === 'ARC' || next === 'CARC') {
				// startX startY ARC angle endX endY
				const angle = Number(source[i + 3]);
				const ex = Number(source[i + 4]);
				const ey = Number(source[i + 5]);
				emitArc(x, y, ex, ey, angle);
				i += 6;
			} else {
				// 连续点（隐式直线）
				pts.push([x, conv(y)]);
				i += 2;
			}
			continue;
		}

		i += 1;
	}

	return pts;
}

/**
 * 判断点是否在多边形内（射线法）
 */
export function pointInPolygon(px: number, py: number, poly: number[][]): boolean {
	if (poly.length < 3) return false;
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const xi = poly[i][0];
		const yi = poly[i][1];
		const xj = poly[j][0];
		const yj = poly[j][1];
		const intersect =
			yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
		if (intersect) inside = !inside;
	}
	return inside;
}

/**
 * 判断点是否在带孔多边形内
 */
export function pointInPolygonWithHoles(
	px: number,
	py: number,
	poly: SimplePolygon,
): boolean {
	if (!pointInPolygon(px, py, poly.outer)) return false;
	for (const h of poly.holes) {
		if (pointInPolygon(px, py, h)) return false;
	}
	return true;
}

/**
 * 计算多边形的包围盒
 */
export function polygonBBox(polys: SimplePolygon[]): {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
} {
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
		return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
	}
	return { minX, minY, maxX, maxY };
}

/**
 * 估算多边形面积（用于校验）
 */
export function polygonArea(poly: number[][]): number {
	let area = 0;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		area += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]);
	}
	return Math.abs(area / 2);
}
