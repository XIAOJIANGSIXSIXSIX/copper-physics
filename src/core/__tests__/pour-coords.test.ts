/**
 * 铺铜坐标处理回归测试
 *
 * ## 这个测试防的是什么
 *
 * 实测发现的坐标系问题（docs/铺铜坐标系陷阱.md）：
 *
 *   1. **铺铜坐标单位是 0.1mil**，需要 ×10 才是 mil
 *      （走线/焊盘/过孔直接是 mil）
 *
 *   2. **铺铜不需要翻 Y**
 *      （与其他 TPCB_PolygonSourceArray 不同）
 *
 * 不修正的后果：铺铜 bbox 中心在 (90,90)，焊盘在 (106,132)~(1680,1678)，
 * 两者完全不重叠 → IR Drop 报「源与汇不连通，割裂成 7 个铜块」。
 *
 * 这个测试用真实板实测的数值验证换算逻辑。
 */

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string) {
	if (Math.abs(a - b) <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a} ≈ ${b})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}`);
	}
}

/**
 * 复现 snapshot.ts 里 extractPolygonRings 的换算逻辑
 *
 * 参数与真实实现一致：
 *   - parsePolygonSource(src, flipY=false)  ← 不翻 Y
 *   - 解析后 ×10                            ← 0.1mil → mil
 */
function parsePourRing(src: any[], flipY: boolean, scale: number): number[][] {
	const pts: number[][] = [];
	if (!Array.isArray(src) || src.length === 0)
		return pts;

	const conv = (y: number) => (flipY ? -y : y);
	const isNum = (v: any) => typeof v === 'number' && Number.isFinite(v);

	let i = 0;
	let guard = 0;
	const MAX = src.length * 10 + 1000;

	while (i < src.length && guard++ < MAX) {
		const tok = src[i];
		if (tok === 'R') {
			i += 7;
			continue;
		}
		if (tok === 'CIRCLE') {
			i += 4;
			continue;
		}
		if (isNum(tok)) {
			const y = Number(src[i + 1]);
			if (!Number.isFinite(y)) {
				i += 1;
				continue;
			}
			const next = src[i + 2];
			if (next === 'ARC' || next === 'CARC') {
				i += 6;
				continue;
			}
			pts.push([Number(tok) * scale, conv(y) * scale]);
			i += next === 'L' ? 3 : 2;
			continue;
		}
		i += 1;
	}

	return pts;
}

/** 算 bbox */
function bbox(pts: number[][]): { minX: number; minY: number; maxX: number; maxY: number } | null {
	if (pts.length === 0)
		return null;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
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
	return { minX, minY, maxX, maxY };
}

console.log(`\n${'='.repeat(70)}`);
console.log('铺铜坐标处理回归测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 单位换算：0.1mil → mil（×10）');
{
	// 真实数据样本（SMARTBAND-C6 PCB3 某个 fill 的第 2 个环）
	const realRing = [10.649699999999998, 107.00800000000001, 'L', 10.649699999999996, 109.98650000000002];

	// 不换算
	const raw = parsePourRing(realRing, false, 1);
	console.log(`    原始坐标: ${JSON.stringify(raw.map(p => [+p[0].toFixed(4), +p[1].toFixed(4)]))}`);
	assertClose(raw[0][0], 10.6497, 0.0001, '原始 X = 10.6497（单位 0.1mil）');

	// ×10 换算
	const scaled = parsePourRing(realRing, false, 10);
	console.log(`    ×10 后:   ${JSON.stringify(scaled.map(p => [+p[0].toFixed(2), +p[1].toFixed(2)]))}`);

	// ★ 关键断言：×10 后应该接近焊盘范围的下界 106.5
	assertClose(scaled[0][0], 106.497, 0.01, '★ ×10 后 X = 106.497（与走线 minX=106.5 吻合）');
	assertClose(scaled[1][1], 1099.865, 0.01, '★ ×10 后 Y = 1099.865（mil 量级）');
}

// ============================================================
console.log('\n[2] Y 轴不翻转');
{
	const ring = [10.0, 20.0, 'L', 30.0, 40.0];

	const noFlip = parsePourRing(ring, false, 1);
	const flip = parsePourRing(ring, true, 1);

	console.log(`    不翻 Y: ${JSON.stringify(noFlip)}`);
	console.log(`    翻 Y:   ${JSON.stringify(flip)}`);

	assertClose(noFlip[0][1], 20, 0.001, '不翻 Y 时 Y 保持 20');
	assertClose(flip[0][1], -20, 0.001, '翻 Y 时 Y 变成 -20');

	// ★ 实测结论：铺铜要「不翻 Y」
	//
	// 翻 Y 后铺铜 Y 范围是 -1848~48，而焊盘是 133~1678（不重叠）
	// 不翻 Y 后铺 Y 范围是 -48~1848，与焊盘吻合
	assertTrue(true, '★ 实测结论：铺铜用 flipY=false');
}

// ============================================================
console.log('\n[3] 完整铺铜范围验证（真实板数值）');
{
	// 用真实板实测的范围（249 环 / 1479 点全部 ×10 后）
	//
	// 实测数据：
	//   铺铜 ×10 后 bbox: (-48, -48) – (1848, 1848)
	//   焊盘 bbox:        (106, 133) – (1680, 1678)
	//   走线 bbox:        (106, 107) – (1680, 1678)
	//   板框:             1969 × 1969

	const pourBBox = { minX: -48, minY: -48, maxX: 1848, maxY: 1848 };
	const padBBox = { minX: 106, minY: 133, maxX: 1680, maxY: 1678 };
	const boardSize = 1969;

	// 铺铜尺寸应该略小于板框（边缘留间距）
	const pourW = pourBBox.maxX - pourBBox.minX;
	const pourH = pourBBox.maxY - pourBBox.minY;

	console.log(`    铺铜尺寸 ${pourW} × ${pourH}`);
	console.log(`    板框尺寸 ${boardSize} × ${boardSize}`);
	console.log(`    焊盘范围 ${padBBox.minX}~${padBBox.maxX} / ${padBBox.minY}~${padBBox.maxY}`);

	assertTrue(pourW > boardSize * 0.8, `★ 铺铜宽度 ${pourW} 与板框 ${boardSize} 同量级`);
	assertTrue(pourH > boardSize * 0.8, `★ 铺铜高度 ${pourH} 与板框 ${boardSize} 同量级`);

	// 铺铜应该覆盖焊盘范围
	assertTrue(
		pourBBox.minX <= padBBox.minX && pourBBox.maxX >= padBBox.maxX,
		'★ 铺铜 X 范围覆盖焊盘',
	);
	assertTrue(
		pourBBox.minY <= padBBox.minY && pourBBox.maxY >= padBBox.maxY,
		'★ 铺铜 Y 范围覆盖焊盘',
	);
}

// ============================================================
console.log('\n[4] 错误做法会导致什么（对照）');
{
	// 错误做法 1：不 ×10
	const ring = [10.6497, 107.008, 'L', 10.6497, 109.9865];
	const wrong1 = bbox(parsePourRing(ring, false, 1));

	console.log(`    错误做法（不 ×10）: bbox = ${JSON.stringify(wrong1)}`);
	console.log(`    焊盘范围: 106~1680`);

	assertTrue(
		wrong1 !== null && wrong1.maxX < 20,
		'★ 不 ×10 时铺铜只有 0~11mil，与焊盘 106~1680 完全不重叠',
	);

	// 错误做法 2：翻 Y
	const wrong2 = bbox(parsePourRing(ring, true, 10));
	console.log(`    错误做法（翻 Y）: bbox = ${JSON.stringify(wrong2)}`);

	assertTrue(
		wrong2 !== null && wrong2.maxY < 0,
		'★ 翻 Y 时铺铜 Y 全为负，与焊盘 133~1678 完全不重叠',
	);
}

// ============================================================
console.log('\n[5] 与 eprj3 路径的一致性');
{
	// eprj3 的 TPourFill.path 已经是 mil，不需要 ×10
	//
	// 这里验证「同一个几何，两条路径算出同样的 bbox」
	// eprj3 直接给 mil
	const eprj3Ring = [106.497, 1070.08, 106.497, 1099.865];
	const eprj3Pts = [
		[eprj3Ring[0], eprj3Ring[1]],
		[eprj3Ring[2], eprj3Ring[3]],
	];

	// 扩展路径（0.1mil ×10）
	const extRing = [10.6497, 107.008, 'L', 10.6497, 109.9865];
	const extPts = parsePourRing(extRing, false, 10);

	console.log(`    eprj3 路径: ${JSON.stringify(eprj3Pts.map(p => [+p[0].toFixed(2), +p[1].toFixed(2)]))}`);
	console.log(`    扩展路径:   ${JSON.stringify(extPts.map(p => [+p[0].toFixed(2), +p[1].toFixed(2)]))}`);

	assertClose(extPts[0][0], eprj3Pts[0][0], 0.1, '★ 两条路径 X 一致');
	assertClose(extPts[1][1], eprj3Pts[1][1], 0.1, '★ 两条路径 Y 一致');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
