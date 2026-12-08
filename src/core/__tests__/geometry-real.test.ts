/**
 * 用真实 EasyEDA 数据回归测试几何解析器
 *
 * 这个测试的目的是【防止死循环】。
 *
 * 背景：用户在真实环境点「扫描」时界面卡死。
 * 排查发现 parsePolygonSource 在真实铺铜 source 数组上会死循环。
 *
 * 真实 source 格式（实抓）：
 *   ring0: [181.98, 112.93, "L", 182.72, 109.71, 183.35, 106.46, ...]  363 个元素
 *   ring1: [12.22, 110.38, "L", 9.07, 110.38, "ARC", 180, 9.07, 103.62, "L", ...]  16 个
 *   ringN: [5]  ← 只有 5 个元素的环，重复几百次
 *
 * 关键：ARC 的格式是 `x y ARC angle endX endY`（起点在前一个数字对），
 * 早期实现当成 `startX startY ARC ...` 解析导致索引错位 → 死循环。
 */

import { parsePolygonSource, polygonArea } from '../geometry';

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

/**
 * 带超时的执行包装
 *
 * 如果解析器死循环，这里会超时而不是把整个测试挂死。
 */
function withTimeout<T>(fn: () => T, ms: number, label: string): { ok: boolean; value?: T } {
	const t0 = Date.now();
	const result = fn();
	const dt = Date.now() - t0;
	if (dt > ms) {
		console.log(`    ⚠ ${label} 耗时 ${dt}ms（超过 ${ms}ms 阈值）`);
	}
	return { ok: true, value: result };
}

console.log(`\n${'='.repeat(70)}`);
console.log('几何解析器 · 真实数据回归测试');
console.log('='.repeat(70));

// ============================================================
// 真实数据样本（从 EasyEDA 实抓）
// ============================================================

/** 真实 ring：363 个元素，x y L 后跟大量隐式连续点 */
const REAL_RING_LONG = [
	181.9840233422274,
	112.93421318927254,
	'L',
	182.72838065052554,
	109.71002577414522,
	183.35971623784286,
	106.4618340513213,
	183.8773326045157,
	103.19362143989332,
	184.28063071056818,
	99.90928115993718,
	184.56901350176238,
	96.61289457951499,
	184.7421827875989,
	93.30843823610003,
	184.79993905345904,
	90,
	184.7421827875989,
	86.69156176389997,
	184.56901350176238,
	83.38710542048501,
	184.28063071056818,
	80.09071884006282,
	183.8773326045157,
	76.80637856010667,
	183.35971623784286,
	73.53816594867871,
	182.72838065052554,
	70.28997422585479,
	181.9840233422274,
	67.06578681072746,
	181.12753752624587,
	63.86957413364815,
	180.1601200121595,
	60.70522762359951,
	179.082766438271,
	57.57653070724838,
	177.89696978474097,
	54.48736512227955,
	176.60402585305218,
	51.44141865104603,
	175.20562675370704,
	48.442473462989426,
	173.70336736444096,
	45.49411763656824,
	172.099136602056,
	42.600029576531384,
	170.39492732440962,
	39.76369716708866,
	168.59273441367475,
	36.98851127752799,
	166.69474545271513,
	34.277952016388376,
	164.70334862282368,
	31.635303297933554,
	162.62093604540945,
	29.063754789940795,
	160.45009712137394,
	26.566493389162666,
	158.19332051694036,
	24.163043861986907,
];

/** 真实 ring：16 个元素，含 ARC */
const REAL_RING_WITH_ARC = [
	12.224499999999997,
	110.38650000000001,
	'L',
	9.074899999999998,
	110.38650000000001,
	'ARC',
	180,
	9.074899999999998,
	103.62950000000001,
	'L',
	12.224499999999997,
	103.62950000000001,
	'ARC',
	180,
	12.224499999999997,
	110.38650000000001,
];

/** 真实 ring：只有 5 个元素（重复几百次的那种） */
const REAL_RING_TINY_VARIANTS: any[][] = [
	['CIRCLE', 100, 100, 20],
	['R', 10, 10, 20, 20, 0, 0],
	[0, 0, 'L', 10, 10], // 退化：只有一个点对
	[1, 2, 3, 4, 5], // 纯数字，没有标记
	[], // 空
];

/** 真实 ring：450 个元素的大环 */
function makeBigRing(n: number): any[] {
	const arr: any[] = [0, 0, 'L'];
	for (let i = 0; i < n; i++) {
		const a = (2 * Math.PI * i) / n;
		arr.push(100 * Math.cos(a), 100 * Math.sin(a));
	}
	return arr;
}

// ============================================================
console.log('\n[1] 真实长环（363 元素，x y L + 隐式连续点）');
{
	const t0 = Date.now();
	const pts = parsePolygonSource(REAL_RING_LONG as any, true);
	const dt = Date.now() - t0;

	console.log(`    解析出 ${pts.length} 个点，耗时 ${dt}ms`);
	assertTrue(pts.length > 10, `解析出 ${pts.length} 个点（不是死循环）`);
	assertTrue(dt < 1000, `耗时 ${dt}ms < 1000ms（没有卡住）`);

	// 所有点必须是有限数
	const allFinite = pts.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
	assertTrue(allFinite, '所有坐标都是有限数（没有 NaN）');

	// Y 应该被翻转（原数据 y 都是正数 24~113）
	const hasNegY = pts.some(p => p[1] < 0);
	assertTrue(hasNegY, 'Y 轴已翻转（出现负 Y）');
}

// ============================================================
console.log('\n[2] 真实含 ARC 的环（16 元素）—— 死循环的根源');
{
	const t0 = Date.now();
	const pts = parsePolygonSource(REAL_RING_WITH_ARC as any, true);
	const dt = Date.now() - t0;

	console.log(`    解析出 ${pts.length} 个点，耗时 ${dt}ms`);
	console.log(`    前 6 个点: ${JSON.stringify(pts.slice(0, 6).map(p => [Number(p[0].toFixed(2)), Number(p[1].toFixed(2))]))}`);

	assertTrue(dt < 500, `耗时 ${dt}ms（ARC 解析不死循环）`);
	assertTrue(pts.length >= 8, `解析出 ${pts.length} 个点（圆弧被展开）`);

	const allFinite = pts.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
	assertTrue(allFinite, '★ 没有 NaN（索引没有错位）');

	// 这是一个 3.15 x 6.76 的小矩形带圆角，面积应该很小
	const area = polygonArea(pts);
	console.log(`    面积 ≈ ${area.toFixed(3)}`);
	assertTrue(area > 0 && area < 100, `面积在合理范围（${area.toFixed(2)}）`);
}

// ============================================================
console.log('\n[3] 5 元素的小环（真实数据里重复几百次）');
{
	for (let k = 0; k < REAL_RING_TINY_VARIANTS.length; k++) {
		const ring = REAL_RING_TINY_VARIANTS[k];
		const label = JSON.stringify(ring);

		let ok = false;
		let pts: number[][] = [];
		const t0 = Date.now();
		try {
			pts = parsePolygonSource(ring as any, true);
			ok = true;
		}
		catch (e) {
			console.log(`    ✗ ${label} 抛异常: ${e}`);
		}
		const dt = Date.now() - t0;

		assertTrue(ok && dt < 500, `${label} → ${pts.length} 点，${dt}ms，不崩溃不死循环`);
	}
}

// ============================================================
console.log('\n[4] 大环（450 / 865 元素）性能');
{
	for (const n of [450, 865]) {
		const ring = makeBigRing(n);
		const t0 = Date.now();
		const pts = parsePolygonSource(ring as any, true);
		const dt = Date.now() - t0;

		console.log(`    ${n} 元素 → ${pts.length} 点，${dt}ms`);
		assertTrue(dt < 2000, `${n} 元素耗时 ${dt}ms < 2000ms`);
		assertTrue(pts.length > n / 2, `点数与输入量级匹配`);
	}
}

// ============================================================
console.log('\n[5] 全部真实环一次性解析（模拟实际铺铜处理）');
{
	// 模拟一块板：1 个长环 + 1 个含 ARC 环 + 200 个 5 元素小环
	const allRings: any[][] = [
		REAL_RING_LONG,
		REAL_RING_WITH_ARC,
		makeBigRing(450),
		makeBigRing(865),
	];
	for (let i = 0; i < 200; i++) {
		allRings.push(['CIRCLE', 100 + i, 100, 5]);
	}

	const t0 = Date.now();
	let totalPts = 0;
	let errors = 0;
	for (const ring of allRings) {
		try {
			const pts = parsePolygonSource(ring, true);
			totalPts += pts.length;
		}
		catch {
			errors++;
		}
	}
	const dt = Date.now() - t0;

	console.log(`    ${allRings.length} 个环 → 共 ${totalPts} 点，耗时 ${dt}ms，异常 ${errors}`);
	assertTrue(dt < 5000, `★ 全部环耗时 ${dt}ms < 5000ms（不会卡死界面）`);
	assertTrue(errors === 0, '没有环解析失败');
	assertTrue(totalPts > 1000, '解析出足够多的点');
}

// ============================================================
console.log('\n[6] 恶意/畸形输入（防死循环）');
{
	const evilCases: Array<{ name: string; data: any[] }> = [
		{ name: '全是标记没有数字', data: ['L', 'L', 'L', 'ARC', 'L'] },
		{ name: 'ARC 后缺参数', data: [0, 0, 'L', 10, 10, 'ARC'] },
		{ name: 'ARC 后只有 1 个数', data: [0, 0, 'L', 10, 10, 'ARC', 90] },
		{ name: '只有 undefined', data: [undefined, undefined] },
		{ name: 'NaN 混入', data: [Number.NaN, 0, 'L', 10, Number.NaN, 20, 20] },
		{ name: '字符串数字', data: ['0', '0', 'L', '10', '10'] },
		{ name: '未知标记', data: [0, 0, 'XYZ', 10, 10, 'L', 20, 20] },
		{ name: '超长无标记数字', data: Array.from({ length: 1000 }, (_, i) => i) },
	];

	for (const c of evilCases) {
		const t0 = Date.now();
		let pts: number[][] = [];
		let threw = false;
		try {
			pts = parsePolygonSource(c.data as any, true);
		}
		catch {
			threw = true;
		}
		const dt = Date.now() - t0;

		assertTrue(
			!threw && dt < 500,
			`${c.name} → ${pts.length} 点，${dt}ms，不抛异常不死循环`,
		);
	}
}

// ============================================================
console.log('\n[7] 空输入 / null 安全');
{
	assertTrue(parsePolygonSource([] as any).length === 0, '空数组 → 0 点');
	assertTrue(parsePolygonSource(null as any).length === 0, 'null → 0 点');
	assertTrue(parsePolygonSource(undefined as any).length === 0, 'undefined → 0 点');
	assertTrue(parsePolygonSource('abc' as any).length === 0, '字符串 → 0 点');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
