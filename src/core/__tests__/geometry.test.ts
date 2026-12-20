/**
 * 几何解析层测试
 *
 * 重点验证：
 *  1. 各种 source 模式（L / ARC / R / CIRCLE）解析正确
 *  2. **坐标系翻转**（source 是 SVG Y-down，PCB 是笛卡尔 Y-up）
 *  3. 圆弧展开的精度
 *  4. 点在多边形内判定（含孔洞）
 */

import type { SimplePolygon } from '../geometry';
import {
	parsePolygonSource,
	pointInPolygon,
	pointInPolygonWithHoles,
	polygonArea,
	polygonBBox,

} from '../geometry';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string): void {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string): void {
	const d = Math.abs(a - b);
	if (d <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toFixed(4)} ≈ ${b.toFixed(4)})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}, 差 ${d}`);
	}
}

console.log(`\n${'='.repeat(66)}`);
console.log('几何解析层验证');
console.log('='.repeat(66));

// ------------------------------------------------------------
console.log('\n[1] 直线模式 L');
{
	// 一个 100×50 的矩形，用 L 模式描述（SVG 坐标）
	// [x1,y1, 'L', x2,y2, 'L', x3,y3, 'L', x4,y4, 'L', x1,y1]
	const src: any[] = [
		0,
		0,
		'L',
		100,
		0,
		'L',
		100,
		50,
		'L',
		0,
		50,
		'L',
		0,
		0,
	];
	const pts = parsePolygonSource(src, true);

	console.log(`    解析出 ${pts.length} 个点`);
	console.log(`    前 4 个: ${JSON.stringify(pts.slice(0, 4))}`);

	assertTrue(pts.length >= 4, '至少解析出 4 个点');

	// Y 轴翻转验证：SVG 的 y=50 应该变成笛卡尔的 y=-50
	const hasNegY = pts.some(p => p[1] < 0);
	assertTrue(hasNegY, 'Y 轴已翻转（出现负 Y 坐标）');

	// 面积：100 × 50 = 5000
	const area = polygonArea(pts);
	assertClose(area, 5000, 1, '矩形面积 = 5000');
}

// ------------------------------------------------------------
console.log('\n[2] 矩形模式 R');
{
	// R x y width height rot round
	const src: any[] = ['R', 10, 20, 200, 100, 0, 0];
	const pts = parsePolygonSource(src, true);

	assertTrue(pts.length === 4, '矩形产生 4 个角点');
	const area = polygonArea(pts);
	assertClose(area, 20000, 1, '面积 = 200×100 = 20000');

	// Y 翻转：y=20 和 y=120（20+100）应变成 -20 和 -120
	const ys = pts.map(p => p[1]).sort((a, b) => a - b);
	assertClose(ys[0], -120, 0.01, '最小 Y = -(20+100) = -120');
	assertClose(ys[3], -20, 0.01, '最大 Y = -20');
}

// ------------------------------------------------------------
console.log('\n[3] 圆形模式 CIRCLE');
{
	// CIRCLE cx cy radius
	const src: any[] = ['CIRCLE', 50, 50, 30];
	const pts = parsePolygonSource(src, true, 8);

	console.log(`    解析出 ${pts.length} 个点`);
	assertTrue(pts.length >= 16, '圆至少 16 个采样点');

	// 面积 ≈ πr² = π×900 ≈ 2827
	const area = polygonArea(pts);
	const err = Math.abs(area - Math.PI * 900) / (Math.PI * 900);
	console.log(`    面积 ${area.toFixed(1)}，理论 ${(Math.PI * 900).toFixed(1)}，误差 ${(err * 100).toFixed(2)}%`);
	assertTrue(err < 0.02, '圆面积误差 < 2%（多边形逼近）');

	// 所有点到圆心距离应等于半径
	const cx = 50;
	const cy = -50; // Y 翻转后
	let maxRerr = 0;
	for (const [x, y] of pts) {
		const r = Math.hypot(x - cx, y - cy);
		maxRerr = Math.max(maxRerr, Math.abs(r - 30));
	}
	assertTrue(maxRerr < 0.5, `所有点在半径上（最大偏差 ${maxRerr.toFixed(3)}）`);
}

// ------------------------------------------------------------
console.log('\n[4] 圆弧模式 ARC');
{
	// 半圆弧：从 (0,0) 到 (100,0)，扫 +180 度
	// 格式：startX startY ARC angle endX endY
	//
	// 在 SVG（Y 向下）坐标系里，正角度是顺时针扫。
	// 从 (0,0) 顺时针扫 180 度到 (100,0)，圆心在 (50,0)，
	// 中间点会经过 (50, -50) —— 注意是负 Y（SVG 里朝上）。
	// 经过 Y 翻转后变成 (50, +50)（笛卡尔里朝上）。
	const src: any[] = [0, 0, 'ARC', 180, 100, 0];
	const pts = parsePolygonSource(src, true, 8);

	console.log(`    解析出 ${pts.length} 个点`);

	assertTrue(pts.length >= 8, '半圆至少 8 个采样点');

	const ys = pts.map(p => p[1]);
	const maxY = Math.max(...ys);
	const minY = Math.min(...ys);
	console.log(`    Y 范围 [${minY.toFixed(2)}, ${maxY.toFixed(2)}]`);

	// 拱高：中间点离弦（y=0）的距离应是半径 R=50
	const archHeight = Math.max(Math.abs(maxY), Math.abs(minY));
	assertClose(archHeight, 50, 2, '拱高 ≈ 半径 50');

	assertClose(pts[0][0], 0, 2, '接近起点 X=0');
	assertClose(pts[pts.length - 1][0], 100, 2, '接近终点 X=100');
}

// ------------------------------------------------------------
console.log('\n[5] 点在多边形内');
{
	const square = [
		[0, 0],
		[100, 0],
		[100, 100],
		[0, 100],
	];

	assertTrue(pointInPolygon(50, 50, square), '中心点在内部');
	assertTrue(!pointInPolygon(150, 50, square), '外部点不在内部');
	assertTrue(!pointInPolygon(-10, 50, square), '左侧外不在内部');
	assertTrue(pointInPolygon(1, 1, square), '接近角落的在内');
	assertTrue(!pointInPolygon(99, 101, square), '上边界外的不在内');
}

// ------------------------------------------------------------
console.log('\n[6] 带孔洞的多边形');
{
	// 外框 200×200，中间挖 100×100 的孔
	const poly: SimplePolygon = {
		outer: [
			[0, 0],
			[200, 0],
			[200, 200],
			[0, 200],
		],
		holes: [
			[
				[50, 50],
				[150, 50],
				[150, 150],
				[50, 150],
			],
		],
	};

	assertTrue(pointInPolygonWithHoles(25, 25, poly), '外框内、孔外的点在内');
	assertTrue(!pointInPolygonWithHoles(100, 100, poly), '孔中心的点不在内');
	assertTrue(!pointInPolygonWithHoles(250, 100, poly), '外框外的点不在内');
	assertTrue(pointInPolygonWithHoles(80, 25, poly), '孔下方区域在内');
}

// ------------------------------------------------------------
console.log('\n[7] 包围盒');
{
	const polys: SimplePolygon[] = [
		{
			outer: [
				[10, 20],
				[110, 20],
				[110, 120],
				[10, 120],
			],
			holes: [],
		},
		{
			outer: [
				[200, 300],
				[300, 300],
				[300, 400],
				[200, 400],
			],
			holes: [],
		},
	];

	const bb = polygonBBox(polys);
	assertClose(bb.minX, 10, 0.01, '包围盒 minX = 10');
	assertClose(bb.minY, 20, 0.01, '包围盒 minY = 20');
	assertClose(bb.maxX, 300, 0.01, '包围盒 maxX = 300');
	assertClose(bb.maxY, 400, 0.01, '包围盒 maxY = 400');
}

// ------------------------------------------------------------
console.log('\n[8] 复杂混合路径（模拟真实铺铜填充）');
{
	// 类似真实数据的混合：直线 + 圆弧 + 直线
	const src: any[] = [
		0,
		0,
		'L',
		100,
		0,
		'L',
		100,
		20,
		'ARC',
		90,
		120,
		20,
		120,
		40,
		'L',
		0,
		40,
		'L',
		0,
		0,
	];
	const pts = parsePolygonSource(src, true);

	console.log(`    解析出 ${pts.length} 个点`);
	assertTrue(pts.length > 8, '混合路径产生多于 8 个点（圆弧被展开）');

	const area = polygonArea(pts);
	console.log(`    面积 ≈ ${area.toFixed(1)}`);
	assertTrue(area > 4000 && area < 6000, '面积在合理范围（4000~6000）');
}

// ------------------------------------------------------------
console.log('\n[链式 ARC] 连续圆弧（起点 = 上一个点）');
{
	// 扫码枪 V1.4 铺铜里的真实片段（mil）。
	// 关键：第一个 ARC 前有 x y 起点，第二个 ARC 直接接在后面
	// （EasyEDA 的写法，起点是前一段的终点）。
	//
	// 旧解析器遇到第二个 ARC 会当未知 token 跳过 → 后面的数字全部错位，
	// 铺铜 bbox 从 1772 涨到 2343（实测）。
	const src: any[] = [
		643.0284,
		1699.6857,
		'ARC',
		44.99984110943279,
		629.5226979330134,
		1694.0914769742358,
		'L',
		627.8392116216379,
		1692.4080000000001,
		607.2835,
		1692.4080000000001,
		'ARC',
		71.06891911281298,
		593.9461759631918,
		1682.8824712849873,
		'ARC',
		81.86216406206177,
		559.7562673028774,
		1681.6558,
		'L',
		530.1187,
		1681.6558,
		'ARC',
		45.00000000000037,
		516.6129604793368,
		1676.061539520663,
		'L',
		487.8394209586741,
		1647.288,
	];

	const pts = parsePolygonSource(src, false);
	console.log(`    解析出 ${pts.length} 个点`);

	// 链式弧的终点必须被采样到
	assertTrue(
		pts.some(([x, y]) => Math.abs(x - 559.756) < 0.01 && Math.abs(y - 1681.656) < 0.01),
		'链式 ARC 终点 (559.756, 1681.656) 被采样',
	);
	assertTrue(
		pts.some(([x, y]) => Math.abs(x - 516.613) < 0.01 && Math.abs(y - 1676.062) < 0.01),
		'第二个链式 ARC 终点 (516.613, 1676.062) 被采样',
	);

	const xs = pts.map(p => p[0]);
	const ys = pts.map(p => p[1]);
	console.log(`    bbox x ${Math.min(...xs).toFixed(1)}..${Math.max(...xs).toFixed(1)}, y ${Math.min(...ys).toFixed(1)}..${Math.max(...ys).toFixed(1)}`);
	assertTrue(Math.max(...ys) < 1800, `★ bbox 不越界（maxY=${Math.max(...ys).toFixed(1)} < 1800）`);
	assertTrue(Math.min(...xs) > 480 && Math.max(...xs) < 660, 'x 范围合理（480~660）');
}

// ------------------------------------------------------------
console.log('\n[链式 ARC] 合成用例：两段 90° 弧');
{
	// (0,0) → ARC 90° → (100,0) → ARC 90° → (100,100)
	const src: any[] = [0, 0, 'ARC', 90, 100, 0, 'ARC', 90, 100, 100];
	const pts = parsePolygonSource(src, false);

	const last = pts[pts.length - 1];
	assertClose(last[0], 100, 0.01, '最后一个点是第二段弧的终点 x=100');
	assertClose(last[1], 100, 0.01, '最后一个点是第二段弧的终点 y=100');
	assertTrue(pts.length > 4, `两段弧展开出 ${pts.length} 个点（>4）`);

	// 第一个弧的终点 (100, 0) 也应在路径中
	assertTrue(
		pts.some(([x, y]) => Math.abs(x - 100) < 0.01 && Math.abs(y) < 0.01),
		'第一段弧的终点 (100, 0) 在路径中',
	);
}

// ------------------------------------------------------------
console.log('\n[链式 ARC] 孤立的 ARC（前面没有点）不应崩溃');
{
	const src: any[] = ['ARC', 90, 100, 0];
	const pts = parsePolygonSource(src, false);
	assertTrue(Array.isArray(pts), '不抛异常，返回数组');
	assertTrue(pts.length === 0, '孤立 ARC 不产生点（跳过）');
}

// ------------------------------------------------------------
console.log('\n[链式 ARC] 修复后仍能处理普通 x y ARC 形式');
{
	const src: any[] = [0, 0, 'ARC', 90, 100, 0, 'L', 100, 100];
	const pts = parsePolygonSource(src, false);
	const last = pts[pts.length - 1];
	assertClose(last[0], 100, 0.01, '普通 x y ARC 形式仍正常（终点 x=100）');
	assertClose(last[1], 100, 0.01, '普通 x y ARC 形式仍正常（终点 y=100）');
}

// ------------------------------------------------------------
console.log('\n[圆弧方向] 正角度 → 弧鼓向正确一侧（曾反了）');
{
	// 起点 (0,0) → 90° → 终点 (100,0)。
	// 半径 R = 100 / (2·sin45°) = 70.71；拱高 = R − 50 = 20.71。
	//
	// 旧代码 `side = angle>=0 ? -1 : 1` 把圆心放到了另一侧：
	//   终点会算成 (0,-100)（不到终点），弧也朝反方向鼓。
	// 实测扫码枪板 POUR1 ring0 面积：旧 11983.86 vs EDA 基准 13235.19；
	// 修后 13173.42（差 0.48%，圆弧采样误差）。
	const src: any[] = [0, 0, 'ARC', 90, 100, 0];
	const pts = parsePolygonSource(src, false, 16);

	const last = pts[pts.length - 1];
	assertClose(last[0], 100, 0.5, '★ 终点 X=100（旧代码会到 0）');
	assertClose(last[1], 0, 0.5, '★ 终点 Y=0（旧代码会到 -100）');

	const minY = Math.min(...pts.map(p => p[1]));
	assertClose(minY, -20.71, 1, '★ 拱高 20.71（弧朝 -Y 侧鼓出）');

	// 闭合形状（弧 + 弦）面积应≈ 扇形 − 三角形 = R²(θ−sinθ)/2 ≈ 1427
	const poly = [...pts, [0, 0]];
	const a = polygonArea(poly);
	console.log(`    弧+弦 面积 ≈ ${a.toFixed(1)}（理论 1427.0）`);
	assertTrue(a > 1350 && a < 1500, `★ 弓形面积在 1350~1500（${a.toFixed(0)}）`);

	// 负角度：对称，弧应朝 +Y 侧鼓
	const pts2 = parsePolygonSource([0, 0, 'ARC', -90, 100, 0], false, 16);
	const maxY = Math.max(...pts2.map(p => p[1]));
	assertClose(maxY, 20.71, 1, '负角度弧朝 +Y 侧鼓（拱高 20.71）');
	assertClose(pts2[pts2.length - 1][0], 100, 0.5, '负角度终点 X=100');
}

// ------------------------------------------------------------
console.log(`\n${'='.repeat(66)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(66));

if (failed > 0) {
	process.exit(1);
}
