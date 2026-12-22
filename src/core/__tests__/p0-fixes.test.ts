/**
 * P0 回归测试（2026-12-22 代码审查）
 *
 * 审查方构造了三类反例，原有 583 项测试都没抓到：
 *   P0-1 多层跨层误接：表贴焊盘被映射到所有层 → 上下层没有过孔也「并联」→ 压降虚低 50%
 *   P0-2 铺铜孔洞丢失：organizeRings 认出的 holes 在转快照 / 提取铜时被丢掉 → 避空区当实心铜
 *   P0-3 端点选择：自动选到 J3.1→U6.9（心率接口→加速度计），而 354mA 是 U1 的电流；
 *                  --source/--sink 传了也没用
 *
 * 这些是「数值不变性 / 断路」断言 —— 必须能证明：多加一层不连的铜，结果不变。
 */

import type { BoardSnapshot, CopperLayer, PadInfo, TraceSegment, ViaInfo } from '../types';
import { extractCopperPolygons, totalCopperArea } from '../copper-extract';
import { buildSnapshotFromRecords } from '../eprj3';
import { rasterize } from '../fvm';
import { pointInPolygonWithHoles } from '../geometry';
import { autoPickEndpoints, solveIRDrop } from '../ir';
import { solveMultiLayerIRDrop } from '../multi-ir';
import { ringsToPolygons } from '../polygon-holes';
import { deserializeSnapshot, serializeSnapshot } from '../snapshot-io';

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

function assertClose(a: number, b: number, relTol: number, msg: string): void {
	const rel = b !== 0 ? Math.abs(a - b) / Math.abs(b) : Math.abs(a);
	if (rel <= relTol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toPrecision(6)} ≈ ${b.toPrecision(6)})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}（容差 ${(relTol * 100).toFixed(2)}%）`);
	}
}

function LAYER(id: number, zIndex: number): CopperLayer {
	return {
		id,
		name: `L${id}`,
		zIndex,
		thicknessMil: 1.37,
		dielectricBelowMil: 8,
		permittivity: 4.4,
		lossTangent: 0.02,
		material: 'FR4',
	};
}

function PAD(id: string, x: number, layerId: number): PadInfo {
	return {
		id,
		net: '3V3',
		layerId,
		x,
		y: 20,
		widthMil: 20,
		heightMil: 20,
		rotation: 0,
		isThroughHole: false,
		padNumber: '1',
	};
}

function TRACE(layerId: number, x1: number, x2: number, id?: string): TraceSegment {
	return {
		id: id ?? `trace${layerId}`,
		net: '3V3',
		layerId,
		x1,
		y1: 20,
		x2,
		y2: 20,
		widthMil: 40,
		isArc: false,
		trueLengthMil: x2 - x1,
	};
}

function makeModel(): BoardSnapshot {
	return {
		timestamp: 0,
		projectName: 'p0',
		documentName: 'p0',
		outline: {
			points: [[0, 0], [400, 0], [400, 40], [0, 40]],
			bbox: { minX: 0, minY: 0, maxX: 400, maxY: 40 },
		},
		copperLayers: [LAYER(1, 0), LAYER(15, 1), LAYER(2, 2)],
		traces: [TRACE(1, 0, 400), TRACE(2, 0, 400)],
		vias: [],
		pours: [],
		pads: [PAD('s', 20, 1), PAD('t', 380, 2)],
		components: [],
		warnings: [],
	};
}

function multi(m: BoardSnapshot, src = 's', sink = 't') {
	return solveMultiLayerIRDrop(m, { net: '3V3', currentA: 1, gridMil: 5, sourcePads: [src], sinkPads: [sink] });
}

function padOnBoard(board: BoardSnapshot, id: string): PadInfo {
	const p = board.pads.find(x => x.id === id);
	if (!p)
		throw new Error(`no pad ${id}`);
	return p;
}

async function main(): Promise<void> {
	console.log(`\n${'='.repeat(70)}`);
	console.log('P0 回归测试（代码审查 2026-12-22）');
	console.log('='.repeat(70));

	// ============================================================
	// P0-1 多层跨层误接
	// ============================================================
	console.log('\n[P0-1] 表贴焊盘只能接自己所在层；没有过孔就不能导通');

	// 基准：只有顶层铜带，源汇都在顶层
	const base = makeModel();
	base.traces = [TRACE(1, 0, 400)];
	base.pads = [PAD('s', 20, 1), PAD('t', 380, 1)];
	const rBase = await multi(base);
	console.log(`    基准（仅顶层）: ok=${rBase.ok}  ${(rBase.maxDropV * 1000).toFixed(4)} mV`);
	assertTrue(rBase.ok, '基准（仅顶层铜）求解成功');
	const baseMV = rBase.maxDropV * 1000;
	assertClose(baseMV, 4.4131, 0.02, '基准压降 ≈ 4.413 mV');

	// ① 底层再加一条同形铜带（无过孔）→ 结果必须与基准一致
	const twoLayer = makeModel();
	twoLayer.pads = [PAD('s', 20, 1), PAD('t', 380, 1)];
	const rTwo = await multi(twoLayer);
	console.log(`    +底层铜（无过孔）: ok=${rTwo.ok}  ${(rTwo.maxDropV * 1000).toFixed(4)} mV`);
	assertTrue(rTwo.ok, '加一层不连的铜仍能求解');
	assertClose(rTwo.maxDropV, rBase.maxDropV, 1e-6, '★ 底层无连接铜不改变压降（不变性）');

	// ② 源在顶层、汇在底层，无过孔 → 必须报断路
	const opp = makeModel();
	const rOpp = await multi(opp);
	console.log(`    源顶层/汇底层无过孔: ok=${rOpp.ok}  ${(rOpp.error ?? '').split('\n')[0]}`);
	assertTrue(!rOpp.ok, '★ 源汇分属两层且无过孔 → 报断路（不是假导通）');
	assertTrue(Number.isNaN(rOpp.maxDropV), '断路时不返回假的压降数值');

	// ③ 上下层各一段铜，只有 1→15 的盲孔 → 底层汇接不到 → 断路
	const split = makeModel();
	split.traces = [TRACE(1, 0, 210, 't1'), TRACE(2, 190, 400, 't2')];
	const blindVia: ViaInfo = {
		id: 'v',
		net: '3V3',
		x: 200,
		y: 20,
		diameterMil: 24,
		holeDiameterMil: 12,
		kind: 'blind',
		fromLayerId: 1,
		toLayerId: 15,
		layerRangeUnknown: false,
	};
	const rBlind = await multi({ ...split, vias: [blindVia] });
	console.log(`    盲孔 1→15: ok=${rBlind.ok}  ${(rBlind.error ?? '').split('\n')[0]}`);
	assertTrue(!rBlind.ok, '★ 盲孔只连 1→15，底层负载应为断路');

	// ④ 同样的铜，改成 1→2 的贯通孔 → 应连通
	const thruVia: ViaInfo = { ...blindVia, kind: 'through', toLayerId: 2 };
	const rThru = await multi({ ...split, vias: [thruVia] });
	console.log(`    贯通孔 1→2: ok=${rThru.ok}  ${(rThru.maxDropV * 1000).toFixed(4)} mV`);
	assertTrue(rThru.ok, '贯通孔 1→2 → 连通');
	assertClose(rThru.maxDropV * 1000, 5.0567, 0.02, '贯通孔压降 ≈ 5.057 mV');

	// ⑤ 同一侧（顶层）双层的源汇、无过孔 → 与基准一致（底层仍不参与）
	const sameSide = makeModel();
	sameSide.pads = [PAD('s', 20, 1), PAD('t', 380, 1)];
	const rSame = await multi(sameSide);
	assertClose(rSame.maxDropV, rBase.maxDropV, 1e-6, '同侧双层无过孔 → 与基准一致');

	// ⑥ 层顺序按 zIndex（1→15→2），不是数字大小；盲孔 1→15 不能连到 z=2 的层 2
	const order = makeModel();
	order.traces = [TRACE(1, 0, 400), TRACE(15, 0, 400), TRACE(2, 0, 400)];
	order.pads = [PAD('s', 20, 1), PAD('t', 380, 1)];
	order.vias = [blindVia]; // 1→15，物理层序 z=0..1
	const rOrder = await multi(order);
	console.log(`    3 层都有铜 + 盲孔 1→15: ok=${rOrder.ok} viaCount=${rOrder.viaCount}`);
	assertTrue(rOrder.ok, '3 层都有铜 + 盲孔 1→15 → 源汇同层，可解');
	assertTrue(rOrder.viaCount === 1, `盲孔 1→15 只连 1 对（1→15），实际 ${rOrder.viaCount} 对`);
	assertTrue(rOrder.warnings.some(w => w.includes('孤立铜块')), '层 2 的铜是孤立的 → 提示不参与导电');

	// ============================================================
	// P0-2 铺铜孔洞
	// ============================================================
	console.log('\n[P0-2] 铺铜孔洞：解析 → 快照往返 → 提取铜 → 栅格化');
	{
		const rect = (x: number, y: number, w: number, h: number) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
		const rings = [rect(0, 0, 100, 100), rect(30, 30, 40, 40)];
		const board = buildSnapshotFromRecords(
			[
				{ id: 'p', type: 'POUR', data: { netName: '3V3', layerId: 1 } } as any,
				{ id: '["POURED","p"]', type: 'POURED', data: { path: rings } } as any,
			],
			{ projectName: 'ring', documentName: 'ring' },
		);
		const geom = extractCopperPolygons(board, '3V3', 1);
		const before = ringsToPolygons(rings)[0].holes.length;
		console.log(`    环解析 holes=${before}, 提取后 holes=${geom[0]?.holes.length ?? 0}`);
		assertTrue(before === 1, '环解析：识别出 1 个孔');
		assertTrue((geom[0]?.holes.length ?? 0) === 1, '★ 提取铜时孔洞还在（以前是 0）');
		assertTrue(!geom.some(p => pointInPolygonWithHoles(50, 50, p)), '★ 孔中心 (50,50) 不导电（以前判有铜）');
		assertTrue(geom.some(p => pointInPolygonWithHoles(10, 10, p)), '孔外的铜仍然导电');

		const area = totalCopperArea(geom);
		assertClose(area, 8400, 1e-6, '铜面积 = 100×100 − 40×40 = 8400 mil²');

		// 快照往返
		const rt = deserializeSnapshot(serializeSnapshot(board));
		const geom2 = extractCopperPolygons(rt, '3V3', 1);
		assertTrue((geom2[0]?.holes.length ?? 0) === 1, '快照 JSON 往返后孔洞仍在');
		assertTrue(!geom2.some(p => pointInPolygonWithHoles(50, 50, p)), '往返后孔中心仍不导电');

		// 栅格化：孔中心不应有铜
		const grid = rasterize(
			{ gridMil: 5, thicknessMil: 1.37, bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 } },
			geom,
		);
		// 找 (50,50) 所在格
		const ix = Math.floor((50 - grid.originX) / grid.gridMil);
		const iy = Math.floor((50 - grid.originY) / grid.gridMil);
		const centerCopper = grid.copper[iy * grid.nx + ix];
		assertTrue(!centerCopper, '★ 栅格化后孔中心格无铜');

		// 旧快照（没有 fillPolygonHoles）→ 告警而不是静默
		const legacy: any = JSON.parse(serializeSnapshot(board));
		for (const p of legacy.board.pours) delete p.fillPolygonHoles;
		const w: string[] = [];
		const geomLegacy = extractCopperPolygons(deserializeSnapshot(JSON.stringify(legacy)), '3V3', 1, w);
		assertTrue(geomLegacy[0]?.holes.length === 0, '旧快照没有孔洞信息 → 按实心（兼容）');
		assertTrue(w.some(x => x.includes('孔洞')), '旧快照缺少孔洞 → 给出精度告警');
	}

	// ============================================================
	// P0-3 端点选择
	// ============================================================
	console.log('\n[P0-3] 端点选择：电流预算 → 负载；稳压器 → 源');
	{
		// 用真实样板（SMARTBAND-C6）
		const fs = await import('node:fs');
		const path = await import('node:path');
		const samplePath = path.join(process.cwd(), 'samples', 'SMARTBAND-C6-PCB3.json');
		if (!fs.existsSync(samplePath)) {
			console.log('    (跳过：找不到 samples/SMARTBAND-C6-PCB3.json)');
		}
		else {
			const sample = deserializeSnapshot(fs.readFileSync(samplePath, 'utf8'));
			const ep = autoPickEndpoints(sample, '3V3');
			console.log(`    自动: ${ep.sources.join(',')} → ${ep.sinks.join(',')}`);
			assertTrue(ep.sources[0] === 'U2.5', '★ 自动源 = U2.5（3.3V 稳压器输出）');
			assertTrue(ep.sinks[0] === 'U1.3', '★ 自动汇 = U1.3（354mA 电流预算的器件 U1）');
			assertTrue(ep.warnings.some(w => w.includes('稳压器')), '警告里写明「稳压器」理由');

			// 显式指定必须生效
			const auto = await solveIRDrop(sample, { net: '3V3', currentA: 0.354, gridMil: 7.87 });
			const exp = await solveIRDrop(sample, {
				net: '3V3',
				currentA: 0.354,
				gridMil: 7.87,
				sourcePads: ['J3.1'],
				sinkPads: ['U6.9'],
			});
			console.log(`    auto: ${auto.sources[0]}→${auto.sinks[0]} ${(auto.maxDropV * 1000).toFixed(4)} mV`);
			console.log(`    explicit J3.1→U6.9: ${exp.sources[0]}→${exp.sinks[0]} ${(exp.maxDropV * 1000).toFixed(4)} mV`);
			assertTrue(exp.ok && exp.sources[0] === 'J3.1' && exp.sinks[0] === 'U6.9', '显式端点被采用（以前被忽略）');
			assertTrue(auto.ok && auto.sources[0] === 'U2.5' && auto.sinks[0] === 'U1.3', '自动端点 = U2.5→U1.3');
			assertTrue(Math.abs(exp.maxDropV - auto.maxDropV) / auto.maxDropV > 0.2, '两条路径结果明显不同（说明端点真的生效）');
			assertClose(exp.maxDropV * 1000, 0.4246, 0.02, 'J3.1→U6.9 压降 ≈ 0.4246 mV');
			assertClose(auto.maxDropV * 1000, 0.2305, 0.02, 'U2.5→U1.3 压降 ≈ 0.2305 mV');

			// 多个端点 → 明确拒绝
			const ep2 = autoPickEndpoints(sample, '3V3', ['U2.5', 'U1.3'], ['U6.9']);
			assertTrue(!!ep2.error && ep2.error.includes('只支持 1 个源'), '多个源焊盘 → 明确拒绝（不静默取第一个）');
			const ep3 = autoPickEndpoints(sample, '3V3', ['U2.5'], ['U6.9', 'U1.3']);
			assertTrue(!!ep3.error && ep3.error.includes('只支持 1 个汇'), '多个汇焊盘 → 明确拒绝');

			// 不存在的焊盘 → 明确报错
			const ep4 = autoPickEndpoints(sample, '3V3', ['U9.9'], ['U1.3']);
			assertTrue(!!ep4.error && ep4.error.includes('找不到源焊盘'), '不存在的源焊盘 → 明确报错');
		}
	}

	console.log(`\n${'='.repeat(70)}`);
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(70));

	if (failed > 0)
		process.exit(1);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
