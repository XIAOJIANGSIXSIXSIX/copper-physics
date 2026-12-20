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
 * ## 真实数据格式（从 EasyEDA 实抓，务必按这个来）
 *
 * 铺铜填充的真实 source 长这样：
 *
 *   [181.98, 112.93, "L", 182.72, 109.71, 183.35, 106.46, 183.87, 103.19, ...]
 *    ↑起点x    ↑起点y   ↑标记  ↑后续全是隐式连续点
 *
 *   [12.22, 110.38, "L", 9.07, 110.38, "ARC", 180, 9.07, 103.62, "L", ...]
 *                      ↑x     ↑y      ↑tag  ↑角度 ↑终点x   ↑终点y
 *
 * **关键规则**（这里踩过死循环的坑）：
 *   1. 数组以 `x y` 开头（起点），之后跟一个标记（L/ARC/CARC）
 *   2. `L` 之后的所有数字对都是隐式连续点，直到遇到下一个非数字标记
 *   3. `ARC` / `CARC` 紧跟 `angle endX endY` 三个数，**不是** `startX startY angle...`
 *      —— 起点是【前一个点】，已在前面的数字对里给过了
 *
 * 早期实现把 ARC 当成 `startX startY ARC angle endX endY` 解析，
 * 索引整体错位 → 读到 undefined → NaN → 循环变量不前进 → **死循环卡死界面**。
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
	if (!Array.isArray(source) || source.length === 0)
		return pts;

	const conv = (y: number) => (flipY ? -y : y);

	/** 圆弧展开：从当前点走到终点，扫过 angleDeg */
	const emitArc = (
		sx: number,
		sy: number,
		ex: number,
		ey: number,
		angleDeg: number,
	) => {
		const chord = Math.hypot(ex - sx, ey - sy);
		// 弦长为 0 或角度为 0：退化成直线，直接落终点
		if (chord < 1e-9 || !Number.isFinite(angleDeg) || Math.abs(angleDeg) < 1e-9) {
			pts.push([ex, conv(ey)]);
			return;
		}

		const halfRad = (Math.abs(angleDeg) * Math.PI) / 180 / 2;
		const sinHalf = Math.sin(halfRad);
		if (Math.abs(sinHalf) < 1e-12) {
			pts.push([ex, conv(ey)]);
			return;
		}
		const R = chord / (2 * sinHalf);

		const mx = (sx + ex) / 2;
		const my = (sy + ey) / 2;

		const dx = (ex - sx) / chord;
		const dy = (ey - sy) / chord;
		const nx = -dy;
		const ny = dx;

		const h = Math.sqrt(Math.max(0, R * R - (chord / 2) * (chord / 2)));

		// 圆心在弦的哪一侧：正角度 → +1（左侧），负角度 → -1
		//
		// ⚠️ 这个符号曾经是反的（angle>=0 ? -1 : 1），导致圆弧朝内凹：
		//    实测扫码枪板 POUR1 的 ring0 面积 11983.86（错） vs EDA 基准 13235.19；
		//    翻转后面积对上。180° 的弧看不出差别（对称），所以旧测试没抓到。
		const side = angleDeg >= 0 ? 1 : -1;
		const cx = mx + nx * h * side;
		const cy = my + ny * h * side;

		const startAng = Math.atan2(sy - cy, sx - cx);
		const sweep = (angleDeg * Math.PI) / 180;

		const segs = Math.max(2, Math.ceil((Math.abs(angleDeg) / 90) * arcSegmentsPer90));

		for (let s = 1; s <= segs; s++) {
			const t = s / segs;
			const a = startAng + sweep * t;
			pts.push([cx + R * Math.cos(a), conv(cy + R * Math.sin(a))]);
		}
	};

	let i = 0;
	const isNum = (v: SourceToken): boolean => typeof v === 'number' && Number.isFinite(v);

	// 当前点的「原始坐标」（未翻 Y）。
	// 用来支持【链式圆弧】：`ARC angle endX endY` 直接接在上一个点后面，
	// 起点 = 上一个点（不需要再写一遍 x y）。
	let lastRaw: [number, number] | null = null;

	while (i < source.length) {
		const tok = source[i];

		// ---- 模式 ⑥：链式圆弧 ARC angle endX endY（起点 = 上一个点）----
		//
		// EasyEDA 的铺铜 source 里，连续圆弧会写成：
		//   ... 607.28 1692.41 ARC 71.07 593.95 1682.88 ARC 81.86 559.76 1681.66 L 530.12 ...
		// 即第一个 ARC 前有 x y 起点，第二个 ARC 直接接在后面（起点是前一段的终点）。
		//
		// 之前没有这个分支：遇到单独的 'ARC' 会当未知 token 跳过，后面的数字错位，
		// 多边形严重失真（实测扫码枪板铺铜 bbox 的 Y 从 1772 涨到 2343）。
		if (tok === 'ARC' || tok === 'CARC') {
			const angle = Number(source[i + 1]);
			const ex = Number(source[i + 2]);
			const ey = Number(source[i + 3]);

			if (Number.isFinite(angle) && Number.isFinite(ex) && Number.isFinite(ey) && lastRaw) {
				emitArc(lastRaw[0], lastRaw[1], ex, ey, angle);
				lastRaw = [ex, ey];
				i += 4;
				continue;
			}

			// 没有上一个点（数据残缺）：整条 ARC 记录跳过（4 个 token），保持对齐
			i += 4;
			continue;
		}

		// ---- 模式 ④：矩形 R x y width height rot round ----
		if (tok === 'R') {
			const x = Number(source[i + 1]);
			const y = Number(source[i + 2]);
			const w = Number(source[i + 3]);
			const hgt = Number(source[i + 4]);
			const rot = Number(source[i + 5] ?? 0);
			if (
				Number.isFinite(x)
				&& Number.isFinite(y)
				&& Number.isFinite(w)
				&& Number.isFinite(hgt)
			) {
				const rad = ((rot || 0) * Math.PI) / 180;
				const cos = Math.cos(rad);
				const sin = Math.sin(rad);
				for (const [lx, ly] of [
					[0, 0],
					[w, 0],
					[w, hgt],
					[0, hgt],
				] as Array<[number, number]>) {
					pts.push([x + lx * cos - ly * sin, conv(y + lx * sin + ly * cos)]);
				}
				// 最后一点（[0, hgt]）作为当前点
				lastRaw = [x + (0 * cos - hgt * sin), y + (0 * sin + hgt * cos)];
			}
			i += 7;
			continue;
		}

		// ---- 模式 ⑤：圆 CIRCLE cx cy radius ----
		if (tok === 'CIRCLE') {
			const cx = Number(source[i + 1]);
			const cy = Number(source[i + 2]);
			const r = Number(source[i + 3]);
			if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0) {
				const segs = Math.max(16, arcSegmentsPer90 * 4);
				let lastX = cx;
				let lastY = cy;
				for (let s = 0; s < segs; s++) {
					const a = (2 * Math.PI * s) / segs;
					lastX = cx + r * Math.cos(a);
					lastY = cy + r * Math.sin(a);
					pts.push([lastX, conv(lastY)]);
				}
				lastRaw = [lastX, lastY];
			}
			i += 4;
			continue;
		}

		// ---- 数字对：坐标点 ----
		if (isNum(tok)) {
			const x = Number(tok);
			const y = Number(source[i + 1]);

			if (!Number.isFinite(y)) {
				// 孤立的数字，跳过
				i += 1;
				continue;
			}

			// 前一个点（圆弧的起点）
			const prev = pts.length > 0 ? pts[pts.length - 1] : null;

			const next = source[i + 2];

			if (next === 'ARC' || next === 'CARC') {
				// 格式：x y ARC angle endX endY
				// 起点是 (x, y) 本身（y 要翻回去）
				const angle = Number(source[i + 3]);
				const ex = Number(source[i + 4]);
				const ey = Number(source[i + 5]);

				if (Number.isFinite(angle) && Number.isFinite(ex) && Number.isFinite(ey)) {
					// 起点 (x, y) 加入（若尚未加）
					const startY = flipY ? -y : y;
					if (!prev || Math.abs(prev[0] - x) > 1e-9 || Math.abs(prev[1] - startY) > 1e-9) {
						pts.push([x, startY]);
					}
					emitArc(x, y, ex, ey, angle);
					lastRaw = [ex, ey];
					i += 6;
				}
				else {
					// 数据不完整，只记起点
					pts.push([x, conv(y)]);
					lastRaw = [x, y];
					i += 3;
				}
				continue;
			}

			if (next === 'L') {
				// 起点，后面跟隐式连续点
				pts.push([x, conv(y)]);
				lastRaw = [x, y];
				i += 3;
				continue;
			}

			// 隐式连续点（L 模式下的一串 x y）
			pts.push([x, conv(y)]);
			lastRaw = [x, y];
			i += 2;
			continue;
		}

		// 未知标记：跳过，但**必须前进**，否则死循环
		i += 1;
	}

	return pts;
}

/**
 * 判断点是否在多边形内（射线法）
 */
export function pointInPolygon(px: number, py: number, poly: number[][]): boolean {
	if (poly.length < 3)
		return false;
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const xi = poly[i][0];
		const yi = poly[i][1];
		const xj = poly[j][0];
		const yj = poly[j][1];
		const intersect
			= yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
		if (intersect)
			inside = !inside;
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
	if (!pointInPolygon(px, py, poly.outer))
		return false;
	for (const h of poly.holes) {
		if (pointInPolygon(px, py, h))
			return false;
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
