/**
 * 真实板实测：用 PCB3（已下单打样的 Ø50mm 六层手环板）验证 L1 诊断
 *
 * 这是项目的关键证据 —— 证明它不是玩具，而是能在真实板上发现真问题。
 *
 * 数据来源：pcb3-snapshots/P3-最终-100%布通-6层铺铜.json
 *   （由 easyeda pcb dump --include-copper 导出的真实板数据）
 *
 * 这块板的状态：DRC 间距 0 违规、100% 布通、6 层铺铜全满。
 * 也就是说 —— **官方检查全绿**。
 *
 * 我们要验证的是：L1 能不能在全绿的板上发现 DRC 不查的问题。
 */

import type {
	BoardSnapshot,
	ComponentInfo,
	CopperLayer,
	PadInfo,
	PourInfo,
	TraceSegment,
	ViaInfo,
} from '../src/core/types';
import * as fs from 'node:fs';
import { isGroundNet, isPowerNet, runDiagnostics } from '../src/core/diagnostics';

/** EasyEDA dump 的原始格式 */
interface RawDump {
	components?: any[];
	copper?: {
		lines?: any[];
		vias?: any[];
		pours?: any[];
		poured?: any[];
	};
	outline?: {
		points?: any[];
		width?: number;
		height?: number;
	};
	rules?: any;
	layers?: any;
}

/**
 * 把 EasyEDA dump 转成 BoardSnapshot
 *
 * ⚠️ 这是「离线适配器」，与扩展里 snapshot.ts 的在线读取路径不同。
 *    两者应该产出一致的 BoardSnapshot，但目前没有交叉验证。
 */
function adaptDump(raw: RawDump): BoardSnapshot {
	const warnings: string[] = [];

	// ---- 器件 ----
	const components: ComponentInfo[] = [];
	for (const c of raw.components ?? []) {
		components.push({
			id: String(c.primitiveId ?? ''),
			designator: String(c.designator ?? ''),
			name: String(c.device ?? c.name ?? ''),
			supplierId: c.supplierId ?? undefined,
			otherProperty: (c.otherProperty ?? {}) as Record<string, any>,
			layerId: Number(c.layer ?? 1),
			x: Number(c.x ?? 0),
			y: Number(c.y ?? 0),
			rotation: Number(c.rotation ?? 0),
			padIds: (c.pads ?? []).map((p: any) => String(p.primitiveId ?? '')),
		});
	}

	// ---- 焊盘 ----
	const pads: PadInfo[] = [];
	for (const c of raw.components ?? []) {
		const des = String(c.designator ?? '');
		for (const p of c.pads ?? []) {
			pads.push({
				id: String(p.primitiveId ?? ''),
				net: (p.net ?? undefined) as string | undefined,
				layerId: Number(p.layer ?? 1),
				x: Number(p.x ?? 0),
				y: Number(p.y ?? 0),
				widthMil: Number(p.width ?? 0),
				heightMil: Number(p.height ?? 0),
				rotation: Number(p.rotation ?? 0),
				componentDesignator: des,
				padNumber: String(p.padNumber ?? ''),
				isThroughHole: Number(p.layer) === 12,
			});
		}
	}

	// ---- 走线 ----
	const traces: TraceSegment[] = [];
	for (const L of raw.copper?.lines ?? []) {
		const x1 = Number(L.startX ?? 0);
		const y1 = Number(L.startY ?? 0);
		const x2 = Number(L.endX ?? 0);
		const y2 = Number(L.endY ?? 0);
		traces.push({
			id: String(L.primitiveId ?? ''),
			net: String(L.net ?? ''),
			layerId: Number(L.layer ?? 1),
			x1,
			y1,
			x2,
			y2,
			widthMil: Number(L.lineWidth ?? 6),
			isArc: false,
			trueLengthMil: Math.hypot(x2 - x1, y2 - y1),
		});
	}

	// ---- 过孔 ----
	const vias: ViaInfo[] = [];
	for (const v of raw.copper?.vias ?? []) {
		vias.push({
			id: String(v.primitiveId ?? ''),
			net: String(v.net ?? ''),
			x: Number(v.x ?? 0),
			y: Number(v.y ?? 0),
			holeDiameterMil: Number(v.holeDiameter ?? 12),
			diameterMil: Number(v.diameter ?? 24),
			kind: 'through',
			fromLayerId: 1,
			toLayerId: 2,
		});
	}

	// ---- 铺铜 ----
	// dump 里的 pours 只有边框信息，实铜要从 poured 里看
	const pouredIds = new Set(
		(raw.copper?.poured ?? []).map((p: any) => String(p.pourPrimitiveId ?? '')),
	);
	const pours: PourInfo[] = [];
	for (const p of raw.copper?.pours ?? []) {
		const id = String(p.primitiveId ?? '');
		const hasFill = pouredIds.has(id);
		// 从 source 提取填充多边形（简化：只取边框，实铜几何需要更复杂的解析）
		const fillPolygons: number[][][] = [];
		pours.push({
			id,
			net: String(p.net ?? ''),
			layerId: Number(p.layer ?? 1),
			pourName: String(p.pourName ?? ''),
			fillPolygons,
			hasFill,
		});
	}

	// ---- 叠层 ----
	// dump 里没有叠层信息，用已知的六层板配置
	const copperLayers: CopperLayer[] = [
		{ id: 1, name: 'Top', zIndex: 0, thicknessMil: 1.37, dielectricBelowMil: 0, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
		{ id: 15, name: 'Inner1', zIndex: 1, thicknessMil: 1.37, dielectricBelowMil: 7.5, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
		{ id: 16, name: 'Inner2', zIndex: 2, thicknessMil: 1.37, dielectricBelowMil: 7.5, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
		{ id: 17, name: 'Inner3', zIndex: 3, thicknessMil: 1.37, dielectricBelowMil: 7.5, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
		{ id: 18, name: 'Inner4', zIndex: 4, thicknessMil: 1.37, dielectricBelowMil: 7.5, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
		{ id: 2, name: 'Bottom', zIndex: 5, thicknessMil: 1.37, dielectricBelowMil: 0, permittivity: 4.4, lossTangent: 0.02, material: 'FR4' },
	];
	warnings.push('叠层用已知六层配置（dump 不含叠层数据）');

	// ---- 板框 ----
	const points: number[][] = [];
	const rawPts = raw.outline?.points ?? [];
	for (const p of rawPts) {
		if (Array.isArray(p) && p.length >= 2) {
			points.push([Number(p[0]), Number(p[1])]);
		}
		else if (p && typeof p === 'object' && 'value' in p) {
			const v = (p as any).value;
			if (Array.isArray(v) && v.length >= 2)
				points.push([Number(v[0]), Number(v[1])]);
		}
	}

	let bbox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
	if (points.length > 0) {
		let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
		for (const [x, y] of points) {
			if (x < minX)
				minX = x;
			if (y < minY)
				minY = y;
			if (x > maxX)
				maxX = x;
			if (y > maxY)
				maxY = y;
		}
		bbox = { minX, minY, maxX, maxY };
	}

	return {
		timestamp: Date.now(),
		projectName: 'SMARTBAND-C6',
		documentName: 'PCB3',
		outline: { points, bbox },
		copperLayers,
		traces,
		vias,
		pads,
		pours,
		components,
		warnings,
	};
}

function main() {
	const path = process.argv[2];
	if (!path || !fs.existsSync(path)) {
		console.error('用法: node real-board-test.mjs <dump.json>');
		process.exit(1);
	}

	const raw = JSON.parse(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
	const board = adaptDump(raw);

	console.log('='.repeat(72));
	console.log('真实板实测：SMARTBAND-C6 PCB3（Ø50mm 六层手环板）');
	console.log('='.repeat(72));
	console.log('');
	console.log('板级统计：');
	console.log(`  器件    ${board.components.length}`);
	console.log(`  焊盘    ${board.pads.length}`);
	console.log(`  走线    ${board.traces.length}`);
	console.log(`  过孔    ${board.vias.length}`);
	console.log(`  铺铜    ${board.pours.length}（${board.pours.filter(p => p.hasFill).length} 有实铜）`);
	console.log(`  铜层    ${board.copperLayers.length}`);
	console.log(`  板框    ${(board.outline.bbox.maxX - board.outline.bbox.minX).toFixed(0)} × ${(board.outline.bbox.maxY - board.outline.bbox.minY).toFixed(0)} mil`);
	console.log('');

	// 网络统计
	const netPads = new Map<string, number>();
	for (const p of board.pads) {
		if (p.net)
			netPads.set(p.net, (netPads.get(p.net) ?? 0) + 1);
	}
	console.log('电源网络：');
	for (const [net, cnt] of [...netPads.entries()].sort((a, b) => b[1] - a[1])) {
		if (isPowerNet(net)) {
			console.log(`  ${net.padEnd(12)} ${String(cnt).padStart(3)} 焊盘  ${isGroundNet(net) ? '(地)' : ''}`);
		}
	}
	console.log('');

	// ★ 跑诊断
	console.log('='.repeat(72));
	console.log('L1 结构诊断结果');
	console.log('='.repeat(72));
	console.log('');

	const t0 = Date.now();
	const report = runDiagnostics(board);
	const elapsed = Date.now() - t0;

	console.log(`共 ${report.findings.length} 条问题，耗时 ${elapsed}ms`);
	console.log(`  error ${report.counts.error}  warning ${report.counts.warning}  info ${report.counts.info}`);
	console.log('');

	if (report.findings.length === 0) {
		console.log('✓ 未发现问题');
	}
	else {
		for (const f of report.findings) {
			const mark = f.severity === 'error' ? '✗' : f.severity === 'warning' ? '!' : '·';
			console.log(`${mark} [${f.severity}] ${f.ruleId}`);
			console.log(`    ${f.title}`);
			if (f.measured || f.expected) {
				console.log(`    实测 ${f.measured ?? '-'} / 期望 ${f.expected ?? '-'}`);
			}
			console.log(`    修法：${f.fix}`);
			console.log('');
		}
	}

	console.log('='.repeat(72));
}

main();
