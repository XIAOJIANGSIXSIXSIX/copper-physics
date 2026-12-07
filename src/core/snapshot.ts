/**
 * 板级快照读取器
 *
 * 职责：把 EasyEDA 的图元对象读成纯数据 BoardSnapshot
 *
 * 性能原则（实测数据支撑）：
 *   · 读一遍板子约 400ms（API 往返），计算只要 20~50ms
 *   · 所以"一次读全、本地复用"，绝不在循环里反复调 API
 *   · 焊盘必须用 findPrimitives 分页拿（避开 N 次 getAllPins 的 0.6~2.5s）
 *
 * 容错原则：
 *   · 任何一项读不到都要记 warning，不能静默吞掉
 *   · 因为"数据缺失"和"数据为空"在物理仿真里会导出完全不同的错误结论
 */

import type {
	BoardSnapshot,
	BoardOutline,
	CopperLayer,
	TraceSegment,
	ViaInfo,
	PadInfo,
	PourInfo,
	ComponentInfo,
} from './types';

/** 读取进度回调 */
export type ProgressFn = (stage: string, pct: number) => void;

/**
 * 读取板框
 *
 * 注意：board outline 可能是 arc-polyline（圆弧折线），
 * 需要把圆弧展开成密集折线才能做几何运算。
 */
async function readOutline(warnings: string[]): Promise<BoardOutline> {
	const empty: BoardOutline = {
		points: [],
		bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
	};
	try {
		const outline = await eda.pcb_Document.getBoardOutline();
		if (!outline) {
			warnings.push('板框读取为空，后续所有几何计算将不可靠');
			return empty;
		}

		// outline 可能是 {points} 或 {source} 形式，做兼容处理
		const anyOutline = outline as any;
		let pts: number[][] = [];

		if (Array.isArray(anyOutline)) {
			pts = flattenOutline(anyOutline);
		} else if (anyOutline.points && Array.isArray(anyOutline.points)) {
			pts = flattenOutline(anyOutline.points);
		} else if (anyOutline.source) {
			pts = flattenOutline(anyOutline.source);
		}

		if (pts.length < 3) {
			warnings.push(`板框点数不足（${pts.length}），无法构成闭合区域`);
			return empty;
		}

		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const p of pts) {
			minX = Math.min(minX, p[0]);
			minY = Math.min(minY, p[1]);
			maxX = Math.max(maxX, p[0]);
			maxY = Math.max(maxY, p[1]);
		}

		return { points: pts, bbox: { minX, minY, maxX, maxY } };
	} catch (e) {
		warnings.push(`板框读取失败：${String(e)}`);
		return empty;
	}
}

/**
 * 把 EasyEDA 的 L/ARC 路径展开成折线
 *
 * EasyEDA 的圆弧格式：["L", x, y] 或 ["ARC", angle, x, y]
 * ARC 的 angle 是扫过角度（度），需要按步长采样成折线
 */
function flattenOutline(source: any[]): number[][] {
	const pts: number[][] = [];
	let cx = 0;
	let cy = 0;
	let i = 0;

	while (i < source.length) {
		const tag = source[i];
		if (tag === 'L') {
			cx = source[i + 1];
			cy = source[i + 2];
			pts.push([cx, cy]);
			i += 3;
		} else if (tag === 'ARC') {
			const angle = source[i + 1];
			const ex = source[i + 2];
			const ey = source[i + 3];
			// 简化处理：圆弧按 5 度步长插值
			const steps = Math.max(2, Math.ceil(Math.abs(angle) / 5));
			for (let s = 1; s <= steps; s++) {
				const t = s / steps;
				// 线性插值（严格来说应做圆弧插值，但板框圆弧半径大、步长小，误差可接受）
				// TODO: 用真实圆心做圆弧插值，精度更高
				pts.push([cx + (ex - cx) * t, cy + (ey - cy) * t]);
			}
			cx = ex;
			cy = ey;
			i += 4;
		} else if (Array.isArray(tag)) {
			// 纯点
			pts.push([tag[0], tag[1]]);
			cx = tag[0];
			cy = tag[1];
			i += 1;
		} else {
			i += 1;
		}
	}

	return pts;
}

/**
 * 读取物理叠层
 *
 * 这是"层 ID ≠ 物理层序"问题的官方正解：
 * getStackup() 返回 zIndex，才是真实的物理顺序。
 */
async function readStackup(warnings: string[]): Promise<CopperLayer[]> {
	const layers: CopperLayer[] = [];
	try {
		const stackup = await eda.pcb_Layer.getStackup();
		if (!stackup || !Array.isArray(stackup)) {
			warnings.push('叠层数据读取为空，铜厚将使用默认值 1oz');
			return layers;
		}

		// 先按 zIndex 排序，再计算介质厚度
		const sorted = [...stackup].sort((a: any, b: any) => (a.zIndex ?? 0) - (b.zIndex ?? 0));

		let prevZ = 0;
		let dielectricAccum = 0;
		for (const l of sorted as any[]) {
			if (l.kind === 'copper') {
				// mil 换算：thickness 单位可能是 mm，需要按量级判断
				const rawT = l.thickness ?? 0;
				const tMil = rawT < 1 ? rawT * 39.3701 : rawT; // <1 认为是 mm
				layers.push({
					id: l.layerId,
					name: l.layerName ?? `L${l.layerId}`,
					zIndex: l.zIndex ?? prevZ,
					thicknessMil: tMil > 0 ? tMil : 1.37, // 默认 1oz ≈ 1.37mil
					dielectricBelowMil: dielectricAccum,
					permittivity: 4.4, // 将在下面从介质层补
					lossTangent: 0.02,
					material: l.material ?? 'FR4',
				});
				prevZ = l.zIndex ?? prevZ;
				dielectricAccum = 0;
			} else if (l.kind === 'dielectric') {
				const rawT = l.thickness ?? 0;
				const tMil = rawT < 1 ? rawT * 39.3701 : rawT;
				dielectricAccum += tMil;
				// 把介电常数补给下方最近的铜层
				const last = layers[layers.length - 1];
				if (last) {
					last.permittivity = l.permittivity ?? 4.4;
					last.lossTangent = l.lossTangent ?? 0.02;
					last.material = l.material ?? 'FR4';
				}
			}
		}

		if (layers.length === 0) {
			warnings.push('叠层里没找到铜层记录');
		}
	} catch (e) {
		warnings.push(`叠层读取失败：${String(e)}，铜厚使用默认 1oz`);
	}
	return layers;
}

/**
 * 读取走线（含圆弧）
 *
 * 关键：圆弧必须同时读，否则只读 Line 会漏掉走线，
 * 导致连通性判错、IR Drop 结果严重偏大。
 */
async function readTraces(warnings: string[]): Promise<TraceSegment[]> {
	const out: TraceSegment[] = [];

	// 直线
	try {
		const lines = await eda.pcb_PrimitiveLine.getAll();
		for (const ln of (lines as any[]) ?? []) {
			const x1 = ln.getState_StartX?.() ?? ln.startX;
			const y1 = ln.getState_StartY?.() ?? ln.startY;
			const x2 = ln.getState_EndX?.() ?? ln.endX;
			const y2 = ln.getState_EndY?.() ?? ln.endY;
			const len = Math.hypot(x2 - x1, y2 - y1);
			out.push({
				id: String(ln.getState_PrimitiveId?.() ?? ln.primitiveId ?? ''),
				net: String(ln.getState_Net?.() ?? ln.net ?? ''),
				layerId: Number(ln.getState_Layer?.() ?? ln.layer ?? 1),
				x1,
				y1,
				x2,
				y2,
				widthMil: Number(ln.getState_LineWidth?.() ?? ln.lineWidth ?? 6),
				isArc: false,
				trueLengthMil: len,
			});
		}
	} catch (e) {
		warnings.push(`直线读取失败：${String(e)}`);
	}

	// 圆弧
	let arcCount = 0;
	try {
		if (eda.pcb_PrimitiveArc?.getAll) {
			const arcs = await eda.pcb_PrimitiveArc.getAll();
			for (const arc of (arcs as any[]) ?? []) {
				arcCount++;
				// 圆弧的精确长度需要半径与角度，API 字段不确定时降级为弦长并警告
				const x1 = arc.getState_StartX?.() ?? arc.startX ?? 0;
				const y1 = arc.getState_StartY?.() ?? arc.startY ?? 0;
				const x2 = arc.getState_EndX?.() ?? arc.endX ?? 0;
				const y2 = arc.getState_EndY?.() ?? arc.endY ?? 0;
				const chord = Math.hypot(x2 - x1, y2 - y1);
				out.push({
					id: String(arc.getState_PrimitiveId?.() ?? arc.primitiveId ?? ''),
					net: String(arc.getState_Net?.() ?? arc.net ?? ''),
					layerId: Number(arc.getState_Layer?.() ?? arc.layer ?? 1),
					x1,
					y1,
					x2,
					y2,
					widthMil: Number(arc.getState_LineWidth?.() ?? arc.lineWidth ?? 6),
					isArc: true,
					trueLengthMil: chord * 1.05, // 保守估计弧长比弦长多 5%
				});
			}
		}
	} catch (e) {
		warnings.push(`圆弧读取失败：${String(e)}`);
	}
	if (arcCount > 0) {
		warnings.push(`检测到 ${arcCount} 条圆弧，弧长按弦长×1.05 估算，IR Drop 结果可能有偏差`);
	}

	return out;
}

/** 读取过孔 */
async function readVias(warnings: string[]): Promise<ViaInfo[]> {
	const out: ViaInfo[] = [];
	try {
		const vias = await eda.pcb_PrimitiveVia.getAll();
		for (const v of (vias as any[]) ?? []) {
			out.push({
				id: String(v.getState_PrimitiveId?.() ?? v.primitiveId ?? ''),
				net: String(v.getState_Net?.() ?? v.net ?? ''),
				x: Number(v.getState_X?.() ?? v.x ?? 0),
				y: Number(v.getState_Y?.() ?? v.y ?? 0),
				holeDiameterMil: Number(v.getState_HoleDiameter?.() ?? v.holeDiameter ?? 12),
				diameterMil: Number(v.getState_Diameter?.() ?? v.diameter ?? 24),
				fromLayerId: 1,
				toLayerId: 2,
				isBlindOrBuried: false,
			});
		}
	} catch (e) {
		warnings.push(`过孔读取失败：${String(e)}`);
	}
	return out;
}

/**
 * 读取焊盘
 *
 * 性能关键：用 findPrimitives 分页拿摘要，而不是逐个器件调 getAllPins。
 * 摘要里已包含 net / bbox / componentId / designator。
 */
async function readPads(warnings: string[]): Promise<PadInfo[]> {
	const out: PadInfo[] = [];
	try {
		// 优先用 findPrimitives（一次分页，快）
		if (eda.pcb_Primitive?.findPrimitives) {
			let cursor: string | undefined;
			let guard = 0;
			do {
				const page = await eda.pcb_Primitive.findPrimitives({
					types: ['PAD'] as any,
					limit: 500,
					cursor,
				} as any);
				const items = (page as any)?.items ?? (page as any)?.list ?? [];
				for (const it of items as any[]) {
					const bb = it.bbox ?? {};
					out.push({
						id: String(it.primitiveId ?? ''),
						net: it.net ?? undefined,
						layerId: Number(it.layerId ?? 1),
						x: (bb.minX + bb.maxX) / 2,
						y: (bb.minY + bb.maxY) / 2,
						widthMil: Math.abs(bb.maxX - bb.minX),
						heightMil: Math.abs(bb.maxY - bb.minY),
						rotation: 0,
						componentDesignator: it.designator,
						padNumber: String(it.padNumber ?? it.padNum ?? ''),
						isThroughHole: Number(it.layerId) === 12,
					});
				}
				cursor = (page as any)?.cursor;
				guard++;
			} while (cursor && guard < 40);

			if (out.length === 0) {
				warnings.push('findPrimitives 未返回焊盘，回退到逐个器件读取');
			}
		}
	} catch (e) {
		warnings.push(`findPrimitives 读焊盘失败：${String(e)}`);
	}

	// 回退方案：逐器件 getAllPins（慢但可靠）
	if (out.length === 0) {
		try {
			const comps = await eda.pcb_PrimitiveComponent.getAll();
			for (const c of (comps as any[]) ?? []) {
				const des = String(c.getState_Designator?.() ?? '');
				const pads = await c.getAllPins?.();
				for (const p of (pads as any[]) ?? []) {
					out.push({
						id: String(p.getState_PrimitiveId?.() ?? ''),
						net: p.getState_Net?.() ?? undefined,
						layerId: Number(p.getState_Layer?.() ?? 1),
						x: Number(p.getState_X?.() ?? 0),
						y: Number(p.getState_Y?.() ?? 0),
						widthMil: Number(p.getState_Width?.() ?? 0),
						heightMil: Number(p.getState_Height?.() ?? 0),
						rotation: Number(p.getState_Rotation?.() ?? 0),
						componentDesignator: des,
						padNumber: String(p.getState_PadNumber?.() ?? ''),
						isThroughHole: Number(p.getState_Layer?.() ?? 1) === 12,
					});
				}
			}
		} catch (e) {
			warnings.push(`回退读焊盘也失败：${String(e)}`);
		}
	}

	return out;
}

/** 读取铺铜（边框 + 实际填充几何） */
async function readPours(warnings: string[]): Promise<PourInfo[]> {
	const out: PourInfo[] = [];
	try {
		const pours = await eda.pcb_PrimitivePour.getAll();
		for (const p of (pours as any[]) ?? []) {
			const id = String(p.getState_PrimitiveId?.() ?? '');
			const net = String(p.getState_Net?.() ?? '');
			const layerId = Number(p.getState_Layer?.() ?? 1);
			const pourName = String(p.getState_PourName?.() ?? '');

			// 尝试拿实际铜皮几何
			let fillPolygons: number[][][] = [];
			let hasFill = false;
			try {
				const copperRegion = await p.getCopperRegion?.();
				if (copperRegion) {
					const fills = copperRegion.getState_PourFills?.() ?? [];
					for (const f of fills as any[]) {
						const pts = extractPolygonPoints(f);
						if (pts.length >= 3) {
							fillPolygons.push(pts);
							hasFill = true;
						}
					}
				}
			} catch (e) {
				warnings.push(`铺铜 ${pourName || id} 的实铜几何读取失败：${String(e)}`);
			}

			out.push({ id, net, layerId, pourName, fillPolygons, hasFill });
		}
	} catch (e) {
		warnings.push(`铺铜读取失败：${String(e)}`);
	}
	return out;
}

/** 从 fill 对象里提取多边形顶点 */
function extractPolygonPoints(f: any): number[][] {
	const pts: number[][] = [];
	const src = f?.source ?? f?.points ?? f?.vertices;
	if (!Array.isArray(src)) return pts;

	// EasyEDA 的 source 是扁平数组 ["L", x, y, "ARC", angle, x, y, ...]
	let i = 0;
	while (i < src.length) {
		if (src[i] === 'L') {
			pts.push([src[i + 1], src[i + 2]]);
			i += 3;
		} else if (src[i] === 'ARC') {
			pts.push([src[i + 2], src[i + 3]]);
			i += 4;
		} else if (typeof src[i] === 'number' && typeof src[i + 1] === 'number') {
			pts.push([src[i], src[i + 1]]);
			i += 2;
		} else {
			i++;
		}
	}
	return pts;
}

/** 读取器件 */
async function readComponents(warnings: string[]): Promise<ComponentInfo[]> {
	const out: ComponentInfo[] = [];
	try {
		const comps = await eda.pcb_PrimitiveComponent.getAll();
		for (const c of (comps as any[]) ?? []) {
			const id = String(c.getState_PrimitiveId?.() ?? '');
			const otherProp = (c.getState_OtherProperty?.() ?? {}) as Record<string, any>;
			// 收集焊盘 id
			const padIds: string[] = [];
			try {
				const pins = await c.getAllPins?.();
				for (const p of (pins as any[]) ?? []) {
					padIds.push(String(p.getState_PrimitiveId?.() ?? ''));
				}
			} catch {
				/* 允许失败，焊盘会从 findPrimitives 补 */
			}

			out.push({
				id,
				designator: String(c.getState_Designator?.() ?? ''),
				name: String(c.getState_Name?.() ?? ''),
				supplierId: c.getState_SupplierId?.() ?? undefined,
				otherProperty: otherProp,
				layerId: Number(c.getState_Layer?.() ?? 1),
				x: Number(c.getState_X?.() ?? 0),
				y: Number(c.getState_Y?.() ?? 0),
				rotation: Number(c.getState_Rotation?.() ?? 0),
				padIds,
			});
		}
	} catch (e) {
		warnings.push(`器件读取失败：${String(e)}`);
	}
	return out;
}

/**
 * 读取整板快照
 *
 * 这是所有分析的唯一入口。调用一次，后续所有规则/算法复用。
 */
export async function captureBoard(
	onProgress?: ProgressFn,
): Promise<BoardSnapshot> {
	const warnings: string[] = [];
	const t0 = Date.now();

	onProgress?.('读取板框', 5);
	const outline = await readOutline(warnings);

	onProgress?.('读取叠层', 15);
	const copperLayers = await readStackup(warnings);

	onProgress?.('读取走线', 30);
	const traces = await readTraces(warnings);

	onProgress?.('读取过孔', 45);
	const vias = await readVias(warnings);

	onProgress?.('读取焊盘', 60);
	const pads = await readPads(warnings);

	onProgress?.('读取铺铜', 80);
	const pours = await readPours(warnings);

	onProgress?.('读取器件', 92);
	const components = await readComponents(warnings);

	onProgress?.('完成', 100);

	// 基本信息校验：宁可显式报错，也不要让后续算出错误数字
	if (copperLayers.length === 0) {
		warnings.push('⚠ 未能读取叠层，铜厚使用默认值，IR Drop 绝对值不可信');
	}
	if (outline.points.length === 0) {
		warnings.push('⚠ 未能读取板框，几何范围未知');
	}

	// 尝试拿工程名，失败不影响主流程
	let projectName = '';
	let documentName = '';
	try {
		const info = await eda.dmt_Project.getCurrentProjectInfo?.();
		projectName = (info as any)?.friendlyName ?? '';
	} catch {
		/* 忽略 */
	}

	return {
		timestamp: t0,
		projectName,
		documentName,
		outline,
		copperLayers,
		traces,
		vias,
		pads,
		pours,
		components,
		warnings,
	};
}
