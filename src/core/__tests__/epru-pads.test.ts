/**
 * epru 焊盘还原回归测试（2026-12-21 解开的映射链）
 *
 * `.epru` 的 PCB 段没有 PAD 行 —— 焊盘在独立 FOOTPRINT 段（局部坐标）。
 * 映射链：
 *   ATTR { parentId: compId, key:"Footprint" } → FOOTPRINT 段 docUuid
 *   FOOTPRINT.PAD { num, centerX, centerY, defaultPad, padAngle, layerId, hole }
 *   PAD_NET id = ["PAD_NET", compId, padNum, suffix] → padNet；pad id = compId + suffix
 *   板级 = comp.(x,y) + rotate(local, angle)；底层器件（layerId=2）焊盘 layerId 也要变成 2
 *
 * 实测：SMARTBAND-C6 PCB3（38 器件 / 196 焊盘）与 captureBoard 真值逐字段 196/196 一致。
 */

import { extractEpruPads } from '../epru';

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
	if (Math.abs(a - b) <= tol) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b} (±${tol})`);
	}
}

/** 拼一行 epru 记录：{"type":...,"id":...}||{data}| */
function line(type: string, id: string, data: any): string {
	return `{"type":${JSON.stringify(type)},"id":${JSON.stringify(id)}}||${JSON.stringify(data)}|`;
}

function main(): void {
	// ------------------------------------------------------------
	// 1) 基本映射：C1 式两端 0603 电容（angle=-90）
	// ------------------------------------------------------------
	console.log('\n[1] ATTR Footprint → FOOTPRINT 段 → 旋转平移 → 板级焊盘');
	{
		const t: string[] = [];
		t.push(line('DOCHEAD', '', { docType: 'FOOTPRINT', uuid: 'fp1' }));
		t.push(line('PAD', 'p1', { num: '1', centerX: -27.56, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { padType: 'RECT', width: 31.496, height: 35.433 } }));
		t.push(line('PAD', 'p2', { num: '2', centerX: 27.56, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { padType: 'RECT', width: 31.496, height: 35.433 } }));

		t.push(line('DOCHEAD', '', { docType: 'PCB', uuid: 'pcb1' }));
		t.push(line('COMPONENT', 'compA', { x: 465, y: 727.38, angle: -90, layerId: 1 }));
		t.push(line('ATTR', 'a1', { parentId: 'compA', key: 'Footprint', value: 'fp1' }));
		t.push(line('ATTR', 'a2', { parentId: 'compA', key: 'Designator', value: 'C1' }));
		t.push(line('PAD_NET', JSON.stringify(['PAD_NET', 'compA', '1', 'e15']), { padNet: 'VIN_CHG' }));
		t.push(line('PAD_NET', JSON.stringify(['PAD_NET', 'compA', '2', 'e14']), { padNet: 'GND' }));

		const { pads, warnings } = extractEpruPads(t.join('\n'), 'pcb1');
		console.log(`    还原 ${pads.length} 个焊盘, warnings=${warnings.length}`);
		assertTrue(pads.length === 2, '还原出 2 个焊盘');

		const p1 = pads.find(p => p.padNumber === '1');
		const p2 = pads.find(p => p.padNumber === '2');
		assertTrue(!!p1 && !!p2, '焊盘号 1 / 2 都在');
		if (p1 && p2) {
			assertTrue(p1.id === 'compAe15', `pad id = compId + suffix（${p1.id}）`);
			assertTrue(p1.net === 'VIN_CHG', 'pad1 网络 = VIN_CHG（来自 PAD_NET）');
			assertTrue(p2.net === 'GND', 'pad2 网络 = GND');
			assertClose(p1.x, 465, 0.01, 'pad1 x = 465（angle=-90 旋转后）');
			assertClose(p1.y, 754.94, 0.05, 'pad1 y ≈ 754.94（=727.38+27.56，与 captureBoard 754.90 一致）');
			assertClose(p2.y, 699.82, 0.05, 'pad2 y ≈ 699.82（=727.38-27.56）');
			assertClose(p1.widthMil, 31.496, 1e-6, '宽度 31.496mil 保留');
			assertClose(p1.heightMil, 35.433, 1e-6, '高度 35.433mil 保留');
			assertTrue(p1.rotation === -90, 'rotation 归一为 -90（不是 270）');
			assertTrue(p1.componentDesignator === 'C1', '位号来自 ATTR Designator');
			assertTrue(p1.layerId === 1 && !p1.isThroughHole, '顶层 SMD：layerId=1, 非通孔');
		}
	}

	// ------------------------------------------------------------
	// 2) 同号焊盘（散热焊盘 9 个都叫 "49"）→ suffix 按 PAD_NET 顺序分配，id 不撞
	// ------------------------------------------------------------
	console.log('\n[2] 同号焊盘：suffix 按 PAD_NET 记录顺序分配（U1 散热焊盘式）');
	{
		const t: string[] = [];
		t.push(line('DOCHEAD', '', { docType: 'FOOTPRINT', uuid: 'fp2' }));
		t.push(line('PAD', 'q1', { num: '49', centerX: -10, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { width: 57, height: 57 } }));
		t.push(line('PAD', 'q2', { num: '49', centerX: 0, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { width: 57, height: 57 } }));
		t.push(line('PAD', 'q3', { num: '49', centerX: 10, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { width: 57, height: 57 } }));
		t.push(line('DOCHEAD', '', { docType: 'PCB', uuid: 'pcb2' }));
		t.push(line('COMPONENT', 'compB', { x: 100, y: 100, angle: 0, layerId: 1 }));
		t.push(line('ATTR', 'b1', { parentId: 'compB', key: 'Footprint', value: 'fp2' }));
		t.push(line('ATTR', 'b2', { parentId: 'compB', key: 'Designator', value: 'U1' }));
		for (const sfx of ['e113', 'e118', 'e119'])
			t.push(line('PAD_NET', JSON.stringify(['PAD_NET', 'compB', '49', sfx]), { padNet: 'GND' }));

		const { pads } = extractEpruPads(t.join('\n'), 'pcb2');
		const ids = pads.map(p => p.id);
		assertTrue(pads.length === 3, '3 个同号焊盘都在');
		assertTrue(new Set(ids).size === 3, `id 互不相同（${ids.join(', ')}）`);
		assertTrue(ids[0] === 'compBe113' && ids[1] === 'compBe118' && ids[2] === 'compBe119', 'suffix 按 PAD_NET 顺序 = footprint PAD 顺序');
		assertTrue(pads.every(p => p.net === 'GND'), '三个焊盘网络都 = GND');
	}

	// ------------------------------------------------------------
	// 3) 底层器件（layerId=2）→ 焊盘 layerId 也映射成 2；通孔焊盘 layerId=12
	// ------------------------------------------------------------
	console.log('\n[3] 底层器件焊盘 layerId → 2；通孔焊盘 layerId=12');
	{
		const t: string[] = [];
		t.push(line('DOCHEAD', '', { docType: 'FOOTPRINT', uuid: 'fp3' }));
		t.push(line('PAD', 'r1', { num: '1', centerX: -50, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { width: 39, height: 35 } }));
		t.push(line('PAD', 'r2', { num: '2', centerX: 50, centerY: 0, padAngle: 0, layerId: 1, hole: null, defaultPad: { width: 39, height: 35 } }));
		t.push(line('PAD', 'r3', { num: 'TH', centerX: 0, centerY: 80, padAngle: 0, layerId: 12, hole: { holeType: 'ROUND', width: 20, height: 20 }, defaultPad: { width: 30, height: 30 } }));
		t.push(line('DOCHEAD', '', { docType: 'PCB', uuid: 'pcb3' }));
		t.push(line('COMPONENT', 'compC', { x: 200, y: 100, angle: 90, layerId: 2 }));
		t.push(line('ATTR', 'c1', { parentId: 'compC', key: 'Footprint', value: 'fp3' }));
		t.push(line('ATTR', 'c2', { parentId: 'compC', key: 'Designator', value: 'J3' }));

		const { pads } = extractEpruPads(t.join('\n'), 'pcb3');
		const p1 = pads.find(p => p.padNumber === '1');
		const p2 = pads.find(p => p.padNumber === '2');
		const th = pads.find(p => p.padNumber === 'TH');
		assertTrue(!!p1 && !!p2 && !!th, '三个焊盘都在');
		if (p1 && p2 && th) {
			assertTrue(p1.layerId === 2 && p2.layerId === 2, '底层器件：SMD 焊盘 layerId=2');
			assertClose(p1.x, 200, 0.01, 'angle=90：pad1 x = 200');
			assertClose(p1.y, 50, 0.01, 'angle=90：pad1 y = 100 + (-50) = 50');
			assertClose(p2.y, 150, 0.01, 'angle=90：pad2 y = 150');
			assertTrue(th.layerId === 12 && th.isThroughHole, '通孔焊盘 layerId=12, isThroughHole=true');
			// 局部 (0, 80) 旋转 90° → (-80, 0) → 板级 (200-80, 100) = (120, 100)
			assertClose(th.x, 120, 0.01, '通孔 angle=90：x = 200 - 80 = 120');
			assertClose(th.y, 100, 0.01, '通孔 angle=90：y = 100');
		}
	}

	// ------------------------------------------------------------
	// 4) 缺 Footprint 映射时不崩、给 warning
	// ------------------------------------------------------------
	console.log('\n[4] 没有 Footprint 属性的器件 → 跳过并 warning');
	{
		const t: string[] = [];
		t.push(line('DOCHEAD', '', { docType: 'PCB', uuid: 'pcb4' }));
		t.push(line('COMPONENT', 'compD', { x: 0, y: 0, angle: 0, layerId: 1 }));
		const { pads, warnings } = extractEpruPads(t.join('\n'), 'pcb4');
		assertTrue(pads.length === 0, '无映射 → 0 个焊盘（不崩）');
		assertTrue(warnings.some(w => w.includes('FOOTPRINT')), '给出「找不到 FOOTPRINT」warning');
	}

	console.log(`\n${'='.repeat(70)}`);
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(70));

	if (failed > 0)
		process.exit(1);
}

main();
