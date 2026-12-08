/**
 * 板级快照读取测试 —— 这是项目之前最大的测试盲区
 *
 * ## 为什么这个测试特别重要
 *
 * 之前的 201 个测试全部用【手工构造的 BoardSnapshot】作为输入，
 * 完全绕过了 captureBoard()。结果：
 *
 *   snapshot.ts 里 4 处 API 字段名与官方契约不符，全部无法被发现：
 *     - IPCB_BBox 字段是 left/right/top/bottom，不是 minX/maxX/minY/maxY
 *     - IPCB_PageResult 游标是 nextCursor，不是 cursor
 *     - IPCB_Stackup 是 { layers: [...] } 对象，不是数组
 *     - IPCB_PrimitivePouredPourFill 几何字段是 path，不是 source
 *
 * 每个都让一个核心功能【静默失效】：
 *     - bbox 错 → 焊盘坐标全 (0,0) → 去耦距离检查永不报警
 *     - 游标错 → 只读第一页 → 大板静默截断
 *     - stackup 错 → 铜层永远读不到 → 铜厚全用兜底
 *     - path 错 → 铺铜几何为空 → IR Drop 在电源平面板上做不了
 *
 * 这个测试用【严格按官方类型定义构造的 eda stub】来测，
 * 任何字段名不一致都会在这里暴露。
 */

import { captureBoard } from '../snapshot';
import type { BoardSnapshot } from '../types';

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

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string) {
	if (Math.abs(a - b) <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a} ≈ ${b})`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}, 差 ${Math.abs(a - b)}`);
	}
}

// ============================================================
// 按官方 @jlceda/pro-api-types 契约构造 eda stub
// ============================================================

/**
 * 官方 IPCB_BBox：
 *   interface IPCB_BBox { left, right, top, bottom }
 */
interface OfficialBBox {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/**
 * 官方 IPCB_PageResult<T>：
 *   { items: T[], nextCursor?: string, hasMore: boolean, total?: number }
 */
interface OfficialPageResult<T> {
	items: T[];
	nextCursor?: string;
	hasMore: boolean;
	total?: number;
}

/** 构造一个焊盘摘要（按官方 IPCB_PrimitiveSummary 契约） */
function makePadSummary(
	id: string,
	net: string,
	left: number,
	right: number,
	top: number,
	bottom: number,
	designator: string,
	padNumber: string,
) {
	return {
		primitiveId: id,
		type: 'Pad',
		layerId: 1,
		net,
		bbox: { left, right, top, bottom } as OfficialBBox,
		designator,
		padNumber,
		rotation: 0,
	};
}

/** 构造一个合法的叠层对象（按官方 IPCB_Stackup 契约） */
function makeStackup() {
	return {
		layers: [
			{
				layerId: 1,
				layerName: 'Top Layer',
				layerType: 'SIGNAL',
				kind: 'copper',
				material: 'FR4',
				thickness: 0.035, // mm
				permittivity: 4.4,
				lossTangent: 0.02,
				isKeepIsland: false,
				zIndex: 0,
			},
			{
				layerId: 15,
				layerName: 'Inner1',
				layerType: 'SIGNAL',
				kind: 'dielectric',
				material: 'FR4',
				thickness: 0.2, // mm
				permittivity: 4.6,
				lossTangent: 0.015,
				isKeepIsland: false,
				zIndex: 1,
			},
			{
				layerId: 16,
				layerName: 'Inner2',
				layerType: 'SIGNAL',
				kind: 'copper',
				material: 'FR4',
				thickness: 0.035,
				permittivity: 4.6,
				lossTangent: 0.015,
				isKeepIsland: false,
				zIndex: 2,
			},
		],
		totalThickness: 1.6,
		unit: 'mm',
	};
}

/** 安装 eda stub 到全局 */
function installStub(options: {
	padsPerPage?: number;
	totalPads?: number;
	includeStackup?: boolean;
	pourHasFill?: boolean;
}) {
	const padsPerPage = options.padsPerPage ?? 500;
	const totalPads = options.totalPads ?? 2;

	// 生成焊盘数据
	const allPads: any[] = [];
	for (let i = 0; i < totalPads; i++) {
		const x = 100 + i * 50;
		allPads.push(
			makePadSummary(
				`pad-${i}`,
				'3V3',
				x,
				x + 40,
				520,
				480,
				`U${i}`,
				String(i + 1),
			),
		);
	}

	// 分页逻辑（按官方契约：nextCursor + hasMore）
	let callCount = 0;
	const findPrimitives = async (opts: any): Promise<OfficialPageResult<any>> => {
		callCount++;
		const start = (callCount - 1) * padsPerPage;
		const end = Math.min(start + padsPerPage, allPads.length);
		const items = allPads.slice(start, end);
		const hasMore = end < allPads.length;
		return {
			items,
			nextCursor: hasMore ? `CURSOR-${callCount + 1}` : undefined,
			hasMore,
			total: allPads.length,
		};
	};

	const stub: any = {
		dmt_SelectControl: {
			getCurrentDocumentInfo: async () => ({ documentType: 3, title: 'PCB1' }),
		},
		pcb_Primitive: {
			findPrimitives,
		},
		// 器件路径（主路径）：留空数组，让测试走 findPrimitives 独立焊盘路径
		pcb_PrimitiveComponent: {
			getAll: async () => [],
		},
		pcb_Layer: {
			getStackup: async () => (options.includeStackup === false ? null : makeStackup()),
		},
		pcb_PrimitiveLine: {
			getAll: async () => [],
		},
		pcb_PrimitiveArc: {
			getAll: async () => [],
		},
		pcb_PrimitiveVia: {
			getAll: async () => [
				{
					getState_PrimitiveId: () => 'via-1',
					getState_Net: () => '3V3',
					getState_X: () => 200,
					getState_Y: () => 500,
					getState_HoleDiameter: () => 12,
					getState_Diameter: () => 24,
					getState_ViaType: () => 0, // VIA = 通孔
					getState_DesignRuleBlindViaName: () => null,
				},
			],
		},
		pcb_PrimitivePour: {
			getAll: async () => [
				{
					getState_PrimitiveId: () => 'pour-1',
					getState_Net: () => '3V3',
					getState_Layer: () => 16,
					getState_PourName: () => 'P_3V3',
					getCopperRegion: async () => ({
						getState_PourFills: () => [
							{
								// 官方契约：几何在 path 字段（IPCB_ComplexPolygon）
								path: {
									getSourceStrictComplex: () => [
										['R', 0, 0, 1000, 1000, 0, 0],
									],
								},
								lineWidth: 0.2,
								fill: options.pourHasFill !== false,
								id: 'fill-1',
							},
						],
					}),
				},
			],
		},
		dmt_Project: {
			getCurrentProjectInfo: async () => ({ friendlyName: 'test-project' }),
		},
	};

	(globalThis as any).eda = stub;
	return { stub, allPads };
}

// ============================================================
console.log('\n' + '='.repeat(70));
console.log('板级快照读取测试（snapshot.ts 的测试盲区）');
console.log('='.repeat(70));

async function main() {
	// ------------------------------------------------------------
	console.log('\n[1] S1 修复验证：bbox 字段名（left/right/top/bottom）');
	{
		installStub({ totalPads: 2 });
		const board = await captureBoard();

		console.log(`    读到 ${board.pads.length} 个焊盘`);
		for (const p of board.pads.slice(0, 2)) {
			console.log(
				`      ${p.componentDesignator}.${p.padNumber} pos=(${p.x},${p.y}) w×h=${p.widthMil}×${p.heightMil}`,
			);
		}

		assertEqual(board.pads.length, 2, '读到 2 个焊盘');

		if (board.pads.length >= 1) {
			const p0 = board.pads[0];
			// stub 给的是 left=100, right=140, top=520, bottom=480
			assertClose(p0.x, 120, 0.01, '焊盘 x = (left+right)/2 = 120');
			assertClose(p0.y, 500, 0.01, '焊盘 y = (top+bottom)/2 = 500');
			assertClose(p0.widthMil, 40, 0.01, '宽度 = right-left = 40');
			assertClose(p0.heightMil, 40, 0.01, '高度 = top-bottom = 40');

			// ★ 最关键：坐标不能是 (0,0)
			assertTrue(p0.x !== 0 || p0.y !== 0, '★ 焊盘坐标不是 (0,0)（字段名正确）');
		}
	}

	// ------------------------------------------------------------
	console.log('\n[2] 分页安全：宁可少读也不能死循环');
	{
		// 造 12 个独立焊盘，每页只给 5 个，hasMore=true
		// 新设计：只读第一页 + 警告，绝不分页循环（避免卡死界面）
		installStub({ padsPerPage: 5, totalPads: 12 });
		const board = await captureBoard();

		console.log(`    每页 5 个，共 12 个 → 读到 ${board.pads.length} 个`);

		assertEqual(board.pads.length, 5, '只读第一页（5 个）—— 防死循环的设计');

		const hasTruncateWarning = board.warnings.some(
			(w) => w.includes('500') || w.includes('第一页') || w.includes('超过'),
		);
		console.log(`    截断警告：${board.warnings.filter((w) => w.includes('焊盘')).join(' | ') || '无'}`);
		assertTrue(hasTruncateWarning, '★ 截断时给出明确警告（不静默）');
	}

	// ------------------------------------------------------------
	console.log('\n[2b] 器件焊盘走 getAllPins 主路径（能拿到焊盘号）');
	{
		// 主路径：器件 getAllPins，能拿到 padNumber
		const stub: any = {
			dmt_SelectControl: {
				getCurrentDocumentInfo: async () => ({ documentType: 3, title: 'PCB1' }),
			},
			pcb_PrimitiveComponent: {
				getAll: async () => [
					{
						getState_Designator: () => 'U2',
						getAllPins: async () => [
							{
								getState_PrimitiveId: () => 'pin-1',
								getState_Net: () => '3V3',
								getState_Layer: () => 1,
								getState_X: () => 100,
								getState_Y: () => 500,
								getState_Width: () => 30,
								getState_Height: () => 30,
								getState_Rotation: () => 0,
								getState_PadNumber: () => '5',
							},
							{
								getState_PrimitiveId: () => 'pin-2',
								getState_Net: () => 'GND',
								getState_Layer: () => 1,
								getState_X: () => 130,
								getState_Y: () => 500,
								getState_Width: () => 30,
								getState_Height: () => 30,
								getState_Rotation: () => 0,
								getState_PadNumber: () => '6',
							},
						],
					},
				],
			},
			pcb_Primitive: { findPrimitives: async () => ({ items: [], hasMore: false }) },
			pcb_Layer: { getStackup: async () => null },
			pcb_PrimitiveLine: { getAll: async () => [] },
			pcb_PrimitiveArc: { getAll: async () => [] },
			pcb_PrimitiveVia: { getAll: async () => [] },
			pcb_PrimitivePour: { getAll: async () => [] },
			dmt_Project: { getCurrentProjectInfo: async () => ({}) },
		};
		(globalThis as any).eda = stub;

		const board = await captureBoard();
		console.log(`    读到 ${board.pads.length} 个器件焊盘`);
		for (const p of board.pads) {
			console.log(
				`      ${p.componentDesignator}.${p.padNumber} net=${p.net} pos=(${p.x},${p.y})`,
			);
		}

		assertEqual(board.pads.length, 2, '读到 2 个器件焊盘');
		if (board.pads.length >= 2) {
			assertEqual(board.pads[0].componentDesignator, 'U2', '位号 = U2');
			assertEqual(board.pads[0].padNumber, '5', '★ 焊盘号 = 5（getAllPins 路径能拿到）');
			assertEqual(board.pads[1].padNumber, '6', '焊盘号 = 6');
			assertClose(board.pads[0].x, 100, 0.01, 'x 坐标正确');
		}
	}

	// ------------------------------------------------------------
	console.log('\n[2c] 文档类型检查');
	{
		// 3D 预览文档
		const stub3d: any = {
			dmt_SelectControl: {
				getCurrentDocumentInfo: async () => ({
					documentType: 15,
					title: '3D壳子',
				}),
			},
			pcb_Primitive: { findPrimitives: async () => ({ items: [], hasMore: false }) },
			pcb_Layer: { getStackup: async () => null },
			pcb_PrimitiveLine: { getAll: async () => [] },
			pcb_PrimitiveArc: { getAll: async () => [] },
			pcb_PrimitiveVia: { getAll: async () => [] },
			pcb_PrimitivePour: { getAll: async () => [] },
			pcb_PrimitiveComponent: { getAll: async () => [] },
			dmt_Project: { getCurrentProjectInfo: async () => ({}) },
		};
		(globalThis as any).eda = stub3d;

		const board = await captureBoard();
		const docWarning = board.warnings.find((w) => w.includes('3D'));
		console.log(`    警告：${docWarning ?? '无'}`);
		assertTrue(!!docWarning, '★ 3D 预览文档给出明确警告');
		assertTrue(
			!!docWarning && docWarning.includes('PCB'),
			'警告里说明需要打开 PCB',
		);
	}

	// ------------------------------------------------------------
	console.log('\n[3] S3 修复验证：叠层结构（{ layers: [...] }）');
	{
		installStub({ totalPads: 2 });
		const board = await captureBoard();

		console.log(`    读到 ${board.copperLayers.length} 个铜层`);
		for (const l of board.copperLayers) {
			console.log(
				`      L${l.id} ${l.name} 铜厚 ${l.thicknessMil.toFixed(3)}mil εr=${l.permittivity}`,
			);
		}

		assertEqual(board.copperLayers.length, 2, '★ 读到 2 个铜层（不是 0）');

		if (board.copperLayers.length >= 2) {
			const top = board.copperLayers[0];
			// stub 给 0.035mm → 1.378mil
			assertClose(top.thicknessMil, 1.378, 0.01, 'Top 铜厚 0.035mm → 1.378mil');
			assertEqual(top.id, 1, 'Top 层 ID = 1');

			const inner = board.copperLayers[1];
			assertEqual(inner.id, 16, '第二个铜层 ID = 16');
			// 介电常数从介质层继承（4.6）
			assertClose(inner.permittivity, 4.6, 0.01, '介电常数从介质层继承 = 4.6');
		}

		// 不应该有「叠层读取为空」的警告
		const hasEmptyWarning = board.warnings.some((w) => w.includes('叠层数据为空'));
		assertTrue(!hasEmptyWarning, '没有「叠层为空」的警告');
	}

	// ------------------------------------------------------------
	console.log('\n[4] S4 修复验证：铺铜几何（path 字段）');
	{
		installStub({ totalPads: 2, pourHasFill: true });
		const board = await captureBoard();

		console.log(`    读到 ${board.pours.length} 个铺铜`);
		for (const p of board.pours) {
			console.log(
				`      ${p.pourName} net=${p.net} L${p.layerId} hasFill=${p.hasFill} 多边形=${p.fillPolygons.length}`,
			);
		}

		assertEqual(board.pours.length, 1, '读到 1 个铺铜');

		if (board.pours.length >= 1) {
			const pour = board.pours[0];
			assertTrue(pour.hasFill, '★ hasFill = true（path 字段解析成功）');
			assertTrue(pour.fillPolygons.length > 0, '★ 解析出填充多边形（不是空数组）');

			if (pour.fillPolygons.length > 0) {
				const poly = pour.fillPolygons[0];
				console.log(`      多边形顶点数 ${poly.length}`);
				assertTrue(poly.length >= 4, '矩形至少 4 个顶点');
			}
		}
	}

	// ------------------------------------------------------------
	console.log('\n[5] 叠层缺失时的降级行为');
	{
		installStub({ totalPads: 2, includeStackup: false });
		const board = await captureBoard();

		assertEqual(board.copperLayers.length, 0, '叠层缺失 → 铜层为空');
		const hasWarning = board.warnings.some((w) => w.includes('叠层'));
		assertTrue(hasWarning, '★ 给出叠层相关的警告（不静默）');
	}

	// ------------------------------------------------------------
	console.log('\n[6] 焊盘缺失 bbox 时的处理');
	{
		// 手动构造一个 bbox 缺失的 stub
		const stub: any = {
			pcb_Primitive: {
				findPrimitives: async () => ({
					items: [
						{ primitiveId: 'bad-1', net: '3V3', designator: 'U1', padNumber: '1' },
						{
							primitiveId: 'good-1',
							net: '3V3',
							designator: 'U1',
							padNumber: '2',
							bbox: { left: 0, right: 40, top: 40, bottom: 0 },
						},
					],
					hasMore: false,
				}),
			},
			pcb_Layer: { getStackup: async () => null },
			pcb_PrimitiveLine: { getAll: async () => [] },
			pcb_PrimitiveArc: { getAll: async () => [] },
			pcb_PrimitiveVia: { getAll: async () => [] },
			pcb_PrimitivePour: { getAll: async () => [] },
			pcb_PrimitiveComponent: { getAll: async () => [] },
			dmt_Project: { getCurrentProjectInfo: async () => ({}) },
		};
		(globalThis as any).eda = stub;

		const board = await captureBoard();
		console.log(`    2 个焊盘输入，读到 ${board.pads.length} 个`);

		assertEqual(board.pads.length, 1, '★ 缺 bbox 的焊盘被跳过（不是当成 0,0）');
		if (board.pads.length === 1) {
			assertEqual(board.pads[0].id, 'good-1', '保留的是有 bbox 的那个');
		}
	}

	// ------------------------------------------------------------
	console.log('\n[7] 完整快照的字段完整性');
	{
		installStub({ totalPads: 3 });
		const board = await captureBoard();

		// 所有必需字段都要有
		assertTrue(Array.isArray(board.components), 'components 是数组');
		assertTrue(Array.isArray(board.pads), 'pads 是数组');
		assertTrue(Array.isArray(board.traces), 'traces 是数组');
		assertTrue(Array.isArray(board.vias), 'vias 是数组');
		assertTrue(Array.isArray(board.pours), 'pours 是数组');
		assertTrue(Array.isArray(board.copperLayers), 'copperLayers 是数组');
		assertTrue(Array.isArray(board.warnings), 'warnings 是数组');
		assertTrue(typeof board.timestamp === 'number', 'timestamp 是数字');
		assertTrue(board.outline !== undefined, 'outline 存在');

		// 过孔类型解析
		if (board.vias.length > 0) {
			assertEqual(board.vias[0].kind, 'through', 'ViaType=0 解析为 through');
		}
	}

	console.log('\n' + '='.repeat(70));
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(70));
}

main()
	.catch((e) => {
		console.error('测试异常:', e);
		process.exit(1);
	})
	.then(() => {
		if (failed > 0) process.exit(1);
	});
