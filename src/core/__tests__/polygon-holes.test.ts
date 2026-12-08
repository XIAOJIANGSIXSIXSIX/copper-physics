/**
 * 铺铜孔洞处理测试
 *
 * 验证奇偶嵌套判定能否正确处理：
 *   - 简单铜岛（无孔）
 *   - 铜岛 + 孔洞
 *   - 多个独立铜岛
 *   - 孔洞里的岛（嵌套两层）
 *   - 退化的环（面积 0）
 */

import {
	organizeRings,
	ringsToPolygons,
	netCopperArea,
	ringArea,
} from '../polygon-holes';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string) {
	const rel = b !== 0 ? Math.abs(a - b) / Math.abs(b) : Math.abs(a);
	if (rel <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toFixed(1)} ≈ ${b.toFixed(1)})`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}, 偏差 ${(rel * 100).toFixed(1)}%`);
	}
}

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

/** 造矩形环 */
function rect(x: number, y: number, w: number, h: number): number[][] {
	return [
		[x, y],
		[x + w, y],
		[x + w, y + h],
		[x, y + h],
	];
}

console.log('\n' + '='.repeat(70));
console.log('铺铜孔洞处理测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 环面积计算');
{
	assertClose(ringArea(rect(0, 0, 100, 100)), 10000, 0.001, '100×100 矩形面积 = 10000');
	assertClose(ringArea(rect(10, 20, 50, 40)), 2000, 0.001, '50×40 矩形面积 = 2000');
	assertEqual(ringArea([]), 0, '空环面积 = 0');
	assertEqual(ringArea([[0, 0], [1, 1]]), 0, '2 点环面积 = 0');
}

// ============================================================
console.log('\n[2] 简单铜岛（无孔洞）');
{
	const rings = [rect(0, 0, 200, 200)];
	const islands = organizeRings(rings);

	assertEqual(islands.length, 1, '1 个铜岛');
	assertEqual(islands[0].holes.length, 0, '无孔洞');
	assertClose(islands[0].netArea, 40000, 0.001, '净面积 40000');
}

// ============================================================
console.log('\n[3] 铜岛 + 一个孔洞');
{
	// 外框 200×200，中间挖 100×100
	const rings = [
		rect(0, 0, 200, 200),
		rect(50, 50, 100, 100),
	];
	const islands = organizeRings(rings);

	console.log(`    铜岛 ${islands.length} 个`);
	for (const isl of islands) {
		console.log(`      外轮廓面积 ${ringArea(isl.outer).toFixed(0)}，孔洞 ${isl.holes.length} 个，净面积 ${isl.netArea.toFixed(0)}`);
	}

	assertEqual(islands.length, 1, '1 个铜岛');
	assertEqual(islands[0].holes.length, 1, '★ 识别出 1 个孔洞');
	assertClose(islands[0].netArea, 40000 - 10000, 0.001, '★ 净面积 = 40000 - 10000 = 30000');
}

// ============================================================
console.log('\n[4] 多个独立铜岛');
{
	// 两块分离的铜，各自 100×100
	const rings = [
		rect(0, 0, 100, 100),
		rect(300, 0, 100, 100),
	];
	const islands = organizeRings(rings);

	assertEqual(islands.length, 2, '★ 识别出 2 个独立铜岛');
	assertClose(islands[0].netArea, 10000, 0.001, '第一个岛面积 10000');
	assertClose(islands[1].netArea, 10000, 0.001, '第二个岛面积 10000');
	assertTrue(islands.every((i) => i.holes.length === 0), '都没有孔洞');
}

// ============================================================
console.log('\n[5] 两个岛各带一个孔洞');
{
	const rings = [
		rect(0, 0, 100, 100),
		rect(20, 20, 40, 40), // 岛1 的孔
		rect(300, 0, 100, 100),
		rect(320, 20, 40, 40), // 岛2 的孔
	];
	const islands = organizeRings(rings);

	console.log(`    铜岛 ${islands.length} 个`);
	for (const isl of islands) {
		console.log(`      净面积 ${isl.netArea.toFixed(0)}，孔洞 ${isl.holes.length}`);
	}

	assertEqual(islands.length, 2, '2 个铜岛');
	assertTrue(
		islands.every((i) => i.holes.length === 1),
		'★ 每个岛各识别出 1 个孔洞',
	);

	// 每个岛净面积 = 10000 - 1600 = 8400
	assertClose(islands[0].netArea, 8400, 0.001, '岛1 净面积 8400');
	assertClose(islands[1].netArea, 8400, 0.001, '岛2 净面积 8400');
}

// ============================================================
console.log('\n[6] 嵌套两层（孔洞里的铜岛）');
{
	// 外 300×300，挖 200×200，中间又有 100×100 的铜
	//
	// 深度：
	//   外轮廓（300×300）  depth 0 → 实心
	//   中间孔洞（200×200）depth 1 → 孔洞
	//   内部铜岛（100×100）depth 2 → 实心（孔洞里的岛）
	const rings = [
		rect(0, 0, 300, 300),
		rect(50, 50, 200, 200),
		rect(100, 100, 100, 100),
	];
	const islands = organizeRings(rings);

	console.log(`    铜岛 ${islands.length} 个`);
	for (const isl of islands) {
		console.log(
			`      外轮廓 ${ringArea(isl.outer).toFixed(0)}，孔洞 ${isl.holes.length}，净面积 ${isl.netArea.toFixed(0)}`,
		);
	}

	assertEqual(islands.length, 2, '★ 识别出 2 个实心区域（外层 + 内层岛）');

	// 按净面积排序：外层（90000-40000=50000）> 内层（10000）
	assertClose(islands[0].netArea, 90000 - 40000, 0.001, '外层净面积 50000');
	assertClose(islands[1].netArea, 10000, 0.001, '内层岛面积 10000');
}

// ============================================================
console.log('\n[7] 退化环被过滤');
{
	const rings = [
		rect(0, 0, 100, 100),
		[[0, 0], [10, 0]], // 2 点，面积 0
		[[5, 5], [5, 5], [5, 5]], // 全同点
		[], // 空
	];
	const islands = organizeRings(rings);

	assertEqual(islands.length, 1, '只有 1 个有效铜岛');
	assertClose(islands[0].netArea, 10000, 0.001, '面积正确（退化环被过滤）');
}

// ============================================================
console.log('\n[8] ringsToPolygons 便捷包装');
{
	const rings = [
		rect(0, 0, 200, 200),
		rect(50, 50, 100, 100),
	];
	const polys = ringsToPolygons(rings);

	assertEqual(polys.length, 1, '1 个多边形');
	assertEqual(polys[0].outer.length, 4, '外轮廓 4 点');
	assertEqual(polys[0].holes.length, 1, '1 个孔洞');
	assertEqual(polys[0].holes[0].length, 4, '孔洞 4 点');
}

// ============================================================
console.log('\n[9] netCopperArea 总面积');
{
	const rings = [
		rect(0, 0, 100, 100), // 岛1
		rect(20, 20, 40, 40), // 岛1 的孔
		rect(300, 0, 100, 100), // 岛2
	];
	const area = netCopperArea(rings);

	// (10000 - 1600) + 10000 = 18400
	assertClose(area, 18400, 0.001, '总净面积 = 18400');
}

// ============================================================
console.log('\n[10] 真实场景：SMARTBAND-C6 的 3V3 铺铜（48 个环）');
{
	// 模拟真实数据：一个大外轮廓 + 多个孔洞 + 多个小岛
	//
	// 真实数据（实测）：3V3 层16 的铺铜有 48 个环，
	// 最大环 bbox 190×190，其余是各种大小的孔洞和小岛
	const rings: number[][][] = [];

	// 主外轮廓
	rings.push(rect(0, 0, 400, 400));

	// 20 个孔洞（模拟过孔/焊盘的避让）
	for (let i = 0; i < 20; i++) {
		const x = 20 + (i % 5) * 70;
		const y = 20 + Math.floor(i / 5) * 70;
		rings.push(rect(x, y, 20, 20));
	}

	// 5 个独立小岛（在孔洞之间）
	for (let i = 0; i < 5; i++) {
		rings.push(rect(500 + i * 60, 100, 40, 40));
	}

	const islands = organizeRings(rings);

	console.log(`    ${rings.length} 个环 → ${islands.length} 个铜岛`);

	// 主岛应该有 20 个孔洞
	const mainIsland = islands.find((i) => ringArea(i.outer) > 100000);
	assertTrue(!!mainIsland, '找到主铜岛');
	if (mainIsland) {
		console.log(`      主岛：外轮廓 ${ringArea(mainIsland.outer).toFixed(0)}，孔洞 ${mainIsland.holes.length} 个，净面积 ${mainIsland.netArea.toFixed(0)}`);
		assertEqual(mainIsland.holes.length, 20, '★ 主岛识别出 20 个孔洞');
		// 净面积 = 160000 - 20×400 = 152000
		assertClose(mainIsland.netArea, 160000 - 8000, 0.001, '主岛净面积 152000');
	}

	// 应该有 5 个小岛
	const smallIslands = islands.filter((i) => ringArea(i.outer) < 10000);
	console.log(`      小岛 ${smallIslands.length} 个`);
	assertEqual(smallIslands.length, 5, '★ 识别出 5 个独立小岛');
}

console.log('\n' + '='.repeat(70));
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0) process.exit(1);
