/**
 * 快照 JSON 序列化测试
 *
 * 这个功能让真实板数据能脱离编辑器分析：
 *   扩展导出快照 → CLI 分析快照
 *
 * 解决了「云端工程不方便导出 eprj3」的问题。
 */

import type { BoardSnapshot } from '../types';
import {
	deserializeSnapshot,
	looksLikeSnapshot,
	serializeSnapshot,
} from '../snapshot-io';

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

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

/** 造一块完整的板 */
function makeBoard(): BoardSnapshot {
	return {
		timestamp: 1733740000000,
		projectName: 'SMARTBAND-C6',
		documentName: 'PCB3',
		outline: {
			points: [
				[0, 0],
				[1969, 0],
				[1969, 1969],
				[0, 1969],
			],
			bbox: { minX: 0, minY: 0, maxX: 1969, maxY: 1969 },
		},
		copperLayers: [
			{
				id: 1,
				name: 'Top',
				zIndex: 0,
				thicknessMil: 1.37,
				dielectricBelowMil: 0,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
			{
				id: 16,
				name: 'Inner2',
				zIndex: 2,
				thicknessMil: 1.37,
				dielectricBelowMil: 7.5,
				permittivity: 4.6,
				lossTangent: 0.015,
				material: 'FR4',
			},
		],
		traces: [
			{
				id: 't1',
				net: '3V3',
				layerId: 1,
				x1: 100,
				y1: 200,
				x2: 1800,
				y2: 200,
				widthMil: 10,
				isArc: false,
				trueLengthMil: 1700,
			},
		],
		vias: [
			{
				id: 'v1',
				net: '3V3',
				x: 1000,
				y: 1000,
				holeDiameterMil: 12,
				diameterMil: 24,
				kind: 'through',
				fromLayerId: 1,
				toLayerId: 16,
			},
		],
		pads: [
			{
				id: 'p1',
				net: '3V3',
				layerId: 1,
				x: 465,
				y: 754.9,
				widthMil: 20,
				heightMil: 20,
				rotation: 0,
				componentDesignator: 'C1',
				padNumber: '1',
				isThroughHole: false,
			},
			{
				id: 'p2',
				net: 'GND',
				layerId: 1,
				x: 465,
				y: 700,
				widthMil: 20,
				heightMil: 20,
				rotation: 0,
				componentDesignator: 'C1',
				padNumber: '2',
				isThroughHole: false,
			},
		],
		pours: [
			{
				id: 'pour1',
				net: '3V3',
				layerId: 16,
				pourName: 'P_3V3',
				fillPolygons: [
					[
						[0, 0],
						[400, 0],
						[400, 400],
						[0, 400],
					],
				],
				hasFill: true,
			},
		],
		components: [
			{
				id: 'c1',
				designator: 'C1',
				name: '10uF',
				otherProperty: {
					'Value': '10uF',
					'LCSC Part Name': '10uF ±10% 10V',
					'Voltage Rating': '10V',
				},
				layerId: 1,
				x: 465,
				y: 727,
				rotation: 0,
				pads: [],
				padIds: ['p1', 'p2'],
			} as any,
		],
		warnings: ['叠层用已知六层配置（dump 不含叠层数据）'],
	};
}

console.log(`\n${'='.repeat(70)}`);
console.log('快照 JSON 序列化测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 序列化 / 反序列化往返');
{
	const board = makeBoard();
	const json = serializeSnapshot(board);

	console.log(`    JSON 大小 ${Math.round(json.length / 1024)}KB`);

	const back = deserializeSnapshot(json);

	assertEqual(back.projectName, 'SMARTBAND-C6', '工程名一致');
	assertEqual(back.documentName, 'PCB3', '文档名一致');
	assertEqual(back.copperLayers.length, 2, '铜层数一致');
	assertEqual(back.traces.length, 1, '走线数一致');
	assertEqual(back.vias.length, 1, '过孔数一致');
	assertEqual(back.pads.length, 2, '焊盘数一致');
	assertEqual(back.pours.length, 1, '铺铜数一致');
	assertEqual(back.components.length, 1, '器件数一致');

	// 关键字段细节
	assertEqual(back.outline.bbox.maxX, 1969, '板框宽度一致');
	assertEqual(back.traces[0].net, '3V3', '走线网络一致');
	assertEqual(back.vias[0].holeDiameterMil, 12, '过孔钻孔一致');
	assertEqual(back.pads[0].componentDesignator, 'C1', '焊盘位号一致');
	assertEqual(back.pours[0].hasFill, true, '铺铜 hasFill 一致');
	assertEqual(back.components[0].otherProperty.Value, '10uF', '器件 Value 属性一致');

	// 铺铜几何（数组的数组的数组）
	assertEqual(back.pours[0].fillPolygons.length, 1, '铺铜 1 个多边形');
	assertEqual(back.pours[0].fillPolygons[0].length, 4, '多边形 4 个点');
}

// ============================================================
console.log('\n[2] 精简模式（去掉铺铜几何）');
{
	const board = makeBoard();
	const full = serializeSnapshot(board);
	const compact = serializeSnapshot(board, { compact: true });

	console.log(`    完整 ${Math.round(full.length / 1024)}KB → 精简 ${Math.round(compact.length / 1024)}KB`);

	assertTrue(compact.length <= full.length, '精简模式体积不增加');

	const back = deserializeSnapshot(compact);
	assertEqual(back.pours[0].fillPolygons.length, 0, '★ 精简模式铺铜几何被清空');
	assertEqual(back.pours[0].hasFill, true, '★ 但 hasFill 标记保留（诊断仍可用）');
}

// ============================================================
console.log('\n[3] 格式校验');
{
	const board = makeBoard();
	const json = serializeSnapshot(board);

	// 检查格式标记
	const parsed = JSON.parse(json);
	assertEqual(parsed._format, 'copper-physics-snapshot', '有 _format 标记');
	assertEqual(parsed._version, 2, '有 _version（v2：带铺铜孔洞）');
	assertTrue(!!parsed._exportedAt, '有导出时间');
	assertTrue(!!parsed.board, '有 board 字段');
}

// ============================================================
console.log('\n[4] looksLikeSnapshot 探测');
{
	const board = makeBoard();
	const json = serializeSnapshot(board);
	assertTrue(looksLikeSnapshot(json), '★ 正确识别快照文件');

	// 普通 JSON
	assertTrue(!looksLikeSnapshot('{"foo":1}'), '普通 JSON 不被误判');
	assertTrue(!looksLikeSnapshot('not json'), '非 JSON 不被误判');
	assertTrue(!looksLikeSnapshot(''), '空串不被误判');

	// 裸 BoardSnapshot（没有包装层）
	const bare = JSON.stringify(board);
	assertTrue(looksLikeSnapshot(bare), '裸 BoardSnapshot 也能识别');
}

// ============================================================
console.log('\n[5] 错误处理');
{
	// 非 JSON
	let threw = false;
	try {
		deserializeSnapshot('not json at all');
	}
	catch (e) {
		threw = true;
		console.log(`    非 JSON：${String(e).slice(0, 60)}`);
	}
	assertTrue(threw, '非 JSON 抛明确异常');

	// 缺少格式标记且不是裸快照
	threw = false;
	try {
		deserializeSnapshot('{"_format":"something-else","data":1}');
	}
	catch (e) {
		threw = true;
		console.log(`    错误格式：${String(e).slice(0, 80)}`);
	}
	assertTrue(threw, '错误格式标记抛异常');

	// 版本过新
	threw = false;
	try {
		deserializeSnapshot('{"_format":"copper-physics-snapshot","_version":999,"board":{}}');
	}
	catch (e) {
		threw = true;
		console.log(`    版本过新：${String(e).slice(0, 80)}`);
	}
	assertTrue(threw, '★ 版本过新抛异常（提示升级）');

	// 缺必需字段
	threw = false;
	try {
		deserializeSnapshot(
			'{"_format":"copper-physics-snapshot","_version":1,"board":{"outline":{"bbox":{}}}}',
		);
	}
	catch (e) {
		threw = true;
		console.log(`    缺字段：${String(e).slice(0, 60)}`);
	}
	assertTrue(threw, '缺必需字段抛异常');
}

// ============================================================
console.log('\n[6] 裸 BoardSnapshot 兼容');
{
	const board = makeBoard();
	const bare = JSON.stringify(board);
	const back = deserializeSnapshot(bare);

	assertEqual(back.pads.length, 2, '★ 裸 BoardSnapshot（无包装层）也能读');
	assertEqual(back.projectName, 'SMARTBAND-C6', '字段正确');
}

// ============================================================
console.log('\n[7] 体积检查（真实板规模）');
{
	// 模拟真实板：546 走线 / 76 过孔 / 196 焊盘 / 6 铺铜
	const board = makeBoard();
	board.traces = [];
	for (let i = 0; i < 546; i++) {
		board.traces.push({
			id: `t${i}`,
			net: '3V3',
			layerId: 1,
			x1: i,
			y1: i,
			x2: i + 100,
			y2: i + 100,
			widthMil: 6,
			isArc: false,
			trueLengthMil: 141,
		});
	}
	board.vias = [];
	for (let i = 0; i < 76; i++) {
		board.vias.push({
			id: `v${i}`,
			net: '3V3',
			x: i * 10,
			y: i * 10,
			holeDiameterMil: 12,
			diameterMil: 24,
			kind: 'through',
			fromLayerId: 1,
			toLayerId: 2,
		});
	}

	const json = serializeSnapshot(board);
	const sizeKB = Math.round(json.length / 1024);
	console.log(`    546 走线 + 76 过孔 → ${sizeKB}KB`);

	assertTrue(sizeKB < 2048, `体积可接受（${sizeKB}KB < 2MB）`);

	// 往返验证
	const back = deserializeSnapshot(json);
	assertEqual(back.traces.length, 546, '546 走线完整往返');
	assertEqual(back.vias.length, 76, '76 过孔完整往返');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
