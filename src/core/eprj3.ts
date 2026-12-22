/**
 * .eprj3 文件夹工程适配器 —— 让 Copper Physics 能脱离编辑器独立运行
 *
 * ## 为什么需要这个
 *
 * 扩展只能在编辑器里跑。但同一套物理内核（`core/` 下的代码）完全不依赖
 * `eda` 对象，理论上可以脱离编辑器单独运行。
 *
 * 做了这个适配器之后：
 *   - CI 里可以跑（`copper-physics analyze board.eprj3`）
 *   - 评委可以自己复现（`npx copper-physics analyze xxx.eprj3`）
 *   - 批量分析多块板
 *
 * ## eprj3 格式（来自官方 `doc format` 的类型定义）
 *
 * **eprj3 是文件夹工程，不是 zip。** 每个文档是一个独立文件。
 *
 * 每行一条记录，格式：
 *
 *   {"type":"LINE","ticket":3,"id":"..."}||{"layerId":1,"startX":0,...}
 *   ↑ 外壳（type / ticket / id）      ↑ 载荷（各类型自己的字段）
 *
 * 行终止符是 `|` + LF（**不是 CRLF**）。`||` 是外壳/载荷分界。
 *
 * ## 关键约定
 *
 * 1. **PCB 域的坐标单位是 mil**，与扩展内的单位一致，不需要换算
 * 2. **PCB 域的 y 不做翻转**（只有原理图族要翻，见 TYAxisDirection 的说明）
 * 3. `DOCHEAD` 必须每段开头第一行，声明 docType / uuid
 * 4. `META` 是文档必备项（PCB 段也不能少）
 *
 * ## 已知限制
 *
 * - 只读，不写回（避免破坏工程）
 * - 盲埋孔的层范围从 `ruleName` 查设计规则表，本适配器暂时按通孔处理
 */

import type {
	BoardOutline,
	BoardSnapshot,
	ComponentInfo,
	CopperLayer,
	PadInfo,
	PourInfo,
	TraceSegment,
	ViaInfo,
	ViaKind,
} from './types';
import { ringsToPolygons } from './polygon-holes';

/** eprj3 记录：外壳 + 载荷 */
/** 一条 eprj3 / epru 记录：外壳 + 载荷 */
export interface Eprj3Record {
	type: string;
	id: string;
	ticket?: number;
	/** 载荷（各类型自己的字段） */
	data: Record<string, any>;
}

/** 层编号 → 层类型（来自官方 ELayerCode 枚举） */
const LAYER_CODE_NAMES: Record<number, string> = {
	1: 'Top',
	2: 'Bottom',
	3: 'TopSilkscreen',
	4: 'BottomSilkscreen',
	5: 'TopPasteMask',
	6: 'BottomPasteMask',
	7: 'TopSolderMask',
	8: 'BottomSolderMask',
	9: 'TopAssembly',
	10: 'BottomAssembly',
	11: 'BoardOutline',
	12: 'MultiLayer',
	13: 'Document',
	14: 'Mechanical',
	15: 'Inner1',
	16: 'Inner2',
	17: 'Inner3',
	18: 'Inner4',
	19: 'Inner5',
	20: 'Inner6',
	21: 'Inner7',
	22: 'Inner8',
	23: 'Inner9',
	24: 'Inner10',
	25: 'Inner11',
	26: 'Inner12',
	27: 'Inner13',
	28: 'Inner14',
	29: 'Inner15',
	30: 'Inner16',
	31: 'Inner17',
	32: 'Inner18',
	33: 'Inner19',
	34: 'Inner20',
	35: 'Inner21',
	36: 'Inner22',
	37: 'Inner23',
	38: 'Inner24',
	39: 'Inner25',
	40: 'Inner26',
	41: 'Inner27',
	42: 'Inner28',
	43: 'Inner29',
	44: 'Inner30',
	45: 'Inner31',
	46: 'Inner32',
	47: 'Hole',
};

/** 判断层号是否是铜层（顶层 / 底层 / 内层） */
function isCopperLayer(layerId: number): boolean {
	return layerId === 1 || layerId === 2 || (layerId >= 15 && layerId <= 46);
}

/** 层号的物理顺序（用于排序：顶层 → 内层 → 底层） */
function layerPhysicalOrder(layerId: number): number {
	if (layerId === 1)
		return 0; // 顶层
	if (layerId >= 15 && layerId <= 46)
		return layerId - 14; // 内层 1..32
	if (layerId === 2)
		return 100; // 底层
	return 500; // 其它
}

/**
 * 解析一行 eprj3 记录
 *
 * 格式：`{"type":...}||{...}|`
 *   - `||` 是外壳/载荷分界
 *   - 行尾的 `|` 是记录终止符（可能有也可能没有，取决于文件末尾）
 */
function parseRecord(line: string): Eprj3Record | null {
	const trimmed = line.trim();
	if (!trimmed)
		return null;

	// 去掉行尾的 `|`
	let body = trimmed;
	if (body.endsWith('|'))
		body = body.slice(0, -1);

	// 找 `||` 分界
	const sep = body.indexOf('||');
	if (sep < 0)
		return null;

	const headStr = body.slice(0, sep);
	const dataStr = body.slice(sep + 2);

	let head: any;
	let data: any;
	try {
		head = JSON.parse(headStr);
	}
	catch {
		return null;
	}
	try {
		data = JSON.parse(dataStr);
	}
	catch {
		// 载荷解析失败：可能是空对象或格式异常，用空对象兜底
		data = {};
	}

	return {
		type: String(head.type ?? ''),
		id: String(head.id ?? ''),
		ticket: head.ticket,
		data: data ?? {},
	};
}

export interface Eprj3Segment {
	docType: string;
	docUuid: string;
	records: Eprj3Record[];
}

/**
 * 把整份记录流切成文档段。
 *
 * 读板只要「一个 PCB 段」时用 `parseEprj3Text` 就够了；
 * 但焊盘还原要跨段访问（PCB 段的 ATTR + 独立的 FOOTPRINT 段），所以需要全部段。
 */
export function parseEprj3Segments(raw: string): Eprj3Segment[] {
	// 统一换行（官方要求 LF，但读的时候宽容一些）
	const lines = raw.split(/\r?\n/);

	const segments: Eprj3Segment[] = [];
	let current: Eprj3Segment | null = null;

	for (const line of lines) {
		const rec = parseRecord(line);
		if (!rec)
			continue;

		if (rec.type === 'DOCHEAD') {
			// 新文档段开始
			current = {
				docType: String(rec.data.docType ?? ''),
				docUuid: String(rec.data.uuid ?? ''),
				records: [],
			};
			segments.push(current);
			continue;
		}

		if (current)
			current.records.push(rec);
	}

	return segments;
}

export function parseEprj3Text(
	raw: string,
	targetDocType = 'PCB',
	targetIndex = 0,
): {
	docType: string;
	docUuid: string;
	records: Eprj3Record[];
	/** 工程里所有文档段的信息（供调用方选） */
	documents: Array<{ docType: string; docUuid: string }>;
} {
	const segments = parseEprj3Segments(raw);
	const documents = segments.map(s => ({ docType: s.docType, docUuid: s.docUuid }));

	// 挑出目标文档段
	//
	// ⚠️ 这里必须支持「多个同类文档」，因为工程里常有
	//    PCB1 / PCB2 / PCB3 / 3D壳子 等多个 PCB 段。
	//    早期版本只取第一段，读到的可能是「3D壳子」而不是想要的板。
	const matching = segments.filter(s => s.docType === targetDocType);
	const picked = matching[targetIndex];

	if (!picked) {
		return { docType: '', docUuid: '', records: [], documents };
	}

	return {
		docType: picked.docType,
		docUuid: picked.docUuid,
		records: picked.records,
		documents,
	};
}

/**
 * 从已解析的记录构建板级快照
 *
 * 这个函数不碰文件系统，所以能被两种输入复用：
 *   · `readEprj3Project`（文件路径）
 *   · `snapshotFromEpruText`（EasyEDA 内存里的 .epru 工程文本）
 */
export function buildSnapshotFromRecords(
	records: Eprj3Record[],
	meta: { projectName: string; documentName: string; warnings?: string[] },
): BoardSnapshot {
	const warnings = meta.warnings ?? [];

	// ---- 按类型分组 ----
	const byType = new Map<string, Eprj3Record[]>();
	for (const r of records) {
		if (!byType.has(r.type))
			byType.set(r.type, []);
		byType.get(r.type)!.push(r);
	}

	const get = (t: string) => byType.get(t) ?? [];

	// ---- 叠层（从 LAYER 行读）----
	const copperLayers = readLayers(get('LAYER'), warnings);

	// ---- 板框（BOARD 行的 path，或 layerId=11 的 POLY）----
	const outline = readOutline(get('BOARD'), get('POLY'), warnings);

	// ---- 走线 ----
	const traces = readTraces(get('LINE'), get('ARC'), warnings);

	// ---- 过孔 ----
	const blindRules = readBlindViaRules(get('RULE'));
	const vias = readVias(get('VIA'), copperLayers, warnings, blindRules);

	// ---- 焊盘 ----
	// eprj3 里焊盘有两类来源：
	//   1. PAD 行（独立焊盘 / 器件焊盘）
	//   2. PAD_NET 行（焊盘 ↔ 网络映射，器件焊盘的网络在这里）
	const padNets = readPadNets(get('PAD_NET'));
	const pads = readPads(get('PAD'), padNets, warnings);

	// ---- 铺铜 ----
	const pours = readPours(get('POUR'), get('POURED'), warnings);

	// ---- 器件 ----
	const components = readComponents(get('COMPONENT'), get('ATTR'), warnings);

	return {
		timestamp: Date.now(),
		projectName: meta.projectName,
		documentName: meta.documentName,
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

/** 读叠层（LAYER 行） */
function readLayers(layerRecords: Eprj3Record[], warnings: string[]): CopperLayer[] {
	const out: CopperLayer[] = [];

	for (const r of layerRecords) {
		const d = r.data;
		const layerId = Number(d.layerId ?? d.code ?? 0);
		if (!isCopperLayer(layerId))
			continue;

		// 厚度单位：官方 LAYER 行的 thickness 单位需确认，这里按 mil 处理
		// （PCB 域统一 mil，但叠层厚度历史上可能是 mm）
		const rawT = Number(d.thickness ?? 0);
		let thicknessMil = rawT;
		// 启发式：如果值很小（<1），大概率是 mm
		if (rawT > 0 && rawT < 1) {
			thicknessMil = rawT * 39.3701;
			warnings.push(
				`层 ${layerId} 厚度 ${rawT} 疑似 mm，已换算为 ${thicknessMil.toFixed(3)}mil`,
			);
		}

		out.push({
			id: layerId,
			name: String(d.name ?? d.layerName ?? LAYER_CODE_NAMES[layerId] ?? `L${layerId}`),
			zIndex: layerPhysicalOrder(layerId),
			thicknessMil: thicknessMil > 0 ? thicknessMil : 1.37,
			dielectricBelowMil: 0,
			permittivity: Number(d.permittivity ?? 4.4),
			lossTangent: Number(d.lossTangent ?? 0.02),
			material: String(d.material ?? 'FR4'),
		});
	}

	// 如果 LAYER 行里没有铜层信息，按标准六层板兜底
	if (out.length === 0) {
		warnings.push(
			'LAYER 行里没找到铜层定义，按标准六层板兜底（铜厚 1oz，FR4 4.4）',
		);
		const fallbackIds = [1, 15, 16, 17, 18, 2];
		for (const id of fallbackIds) {
			out.push({
				id,
				name: LAYER_CODE_NAMES[id] ?? `L${id}`,
				zIndex: layerPhysicalOrder(id),
				thicknessMil: 1.37,
				dielectricBelowMil: 0,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			});
		}
	}

	// 按物理顺序排序
	out.sort((a, b) => a.zIndex - b.zIndex);
	return out;
}

/** 读板框（BOARD.path 或 layerId=11 的 POLY） */
function readOutline(
	boardRecords: Eprj3Record[],
	polyRecords: Eprj3Record[],
	warnings: string[],
): BoardOutline {
	const empty: BoardOutline = {
		points: [],
		bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
	};

	let pts: number[][] = [];

	// 优先：BOARD 行的 path
	if (boardRecords.length > 0) {
		const pathData = boardRecords[0].data.path;
		pts = polygonToPoints(pathData);
	}

	// 兜底：layerId=11 的 POLY（polyType 为 BOARD_OUTLINE）
	if (pts.length < 3) {
		for (const r of polyRecords) {
			const d = r.data;
			if (Number(d.layerId) !== 11 && d.polyType !== 'BOARD_OUTLINE')
				continue;
			const p = polygonToPoints(d.path ?? d.points);
			if (p.length >= 3) {
				pts = p;
				break;
			}
		}
	}

	if (pts.length < 3) {
		warnings.push('未读到板框（BOARD.path 和 layer 11 的 POLY 都为空）');
		return empty;
	}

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

	return { points: pts, bbox: { minX, minY, maxX, maxY } };
}

/**
 * 把 eprj3 的多边形数据转成点数组
 *
 * 官方 `TPcbComplexPolygon` / `TPcbSinglePolygon` 的结构见格式文档。
 * 这里兼容几种可能的形态：
 *   - 已经是点数组：[[x,y], ...]
 *   - source 串数组：['R', x, y, w, h, rot, round] 或 [x, y, 'L', x2, y2, ...]
 *   - 对象：{ points: [...] } 或 { path: [...] }
 */
function polygonToPoints(raw: any): number[][] {
	if (!raw)
		return [];

	// 形态 1：直接是点数组
	if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
		return raw.filter(
			(p: any) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]),
		);
	}

	// 形态 2：对象里嵌 points / path
	if (typeof raw === 'object' && !Array.isArray(raw)) {
		if (Array.isArray(raw.points))
			return polygonToPoints(raw.points);
		if (Array.isArray(raw.path))
			return polygonToPoints(raw.path);
		if (Array.isArray(raw.dots)) {
			return raw.dots
				.filter((d: any) => d && Number.isFinite(d.x) && Number.isFinite(d.y))
				.map((d: any) => [Number(d.x), Number(d.y)]);
		}
	}

	// 形态 3：扁平 source 数组（同扩展里的 TPCB_PolygonSourceArray）
	if (Array.isArray(raw) && raw.length >= 4 && typeof raw[0] === 'string') {
		return parseSourceArray(raw);
	}
	if (Array.isArray(raw) && raw.length >= 4 && typeof raw[0] === 'number') {
		return parseSourceArray(raw);
	}

	return [];
}

/** 解析扁平 source 数组（复用扩展里的逻辑，但这里是独立实现） */
function parseSourceArray(source: any[]): number[][] {
	const pts: number[][] = [];
	let i = 0;
	let guard = 0;
	const MAX = source.length * 10 + 1000;

	const isNum = (v: any) => typeof v === 'number' && Number.isFinite(v);

	while (i < source.length && guard++ < MAX) {
		const tok = source[i];

		// 链式圆弧：`ARC angle endX endY`（起点 = 上一个点，不再重复写 x y）
		//
		// EasyEDA 的铺铜 source 里连续圆弧会这样写：
		//   ... 607.28 1692.41 ARC 71.07 593.95 1682.88 ARC 81.86 559.76 1681.66 ...
		// 之前没处理这个分支，第二个 ARC 被当未知 token 跳过，后面的数字错位。
		if (tok === 'ARC' || tok === 'CARC') {
			const ex = Number(source[i + 2]);
			const ey = Number(source[i + 3]);
			if (Number.isFinite(ex) && Number.isFinite(ey))
				pts.push([ex, ey]);
			i += 4;
			continue;
		}

		if (tok === 'R') {
			const x = Number(source[i + 1]);
			const y = Number(source[i + 2]);
			const w = Number(source[i + 3]);
			const h = Number(source[i + 4]);
			if ([x, y, w, h].every(Number.isFinite)) {
				pts.push([x, y], [x + w, y], [x + w, y + h], [x, y + h]);
			}
			i += 7;
			continue;
		}

		if (tok === 'CIRCLE') {
			const cx = Number(source[i + 1]);
			const cy = Number(source[i + 2]);
			const r = Number(source[i + 3]);
			if ([cx, cy, r].every(Number.isFinite) && r > 0) {
				const segs = 32;
				for (let s = 0; s < segs; s++) {
					const a = (2 * Math.PI * s) / segs;
					pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
				}
			}
			i += 4;
			continue;
		}

		if (isNum(tok)) {
			const y = Number(source[i + 1]);
			if (!Number.isFinite(y)) {
				i += 1;
				continue;
			}
			const next = source[i + 2];
			if (next === 'ARC' || next === 'CARC') {
				// x y ARC angle endX endY —— 圆弧简化成直线到终点
				const ex = Number(source[i + 4]);
				const ey = Number(source[i + 5]);
				if (Number.isFinite(ex) && Number.isFinite(ey))
					pts.push([ex, ey]);
				i += 6;
				continue;
			}
			pts.push([Number(tok), y]);
			i += next === 'L' ? 3 : 2;
			continue;
		}

		i += 1;
	}

	return pts;
}

/** 读走线（LINE + ARC） */
function readTraces(
	lineRecords: Eprj3Record[],
	arcRecords: Eprj3Record[],
	_warnings: string[],
): TraceSegment[] {
	const out: TraceSegment[] = [];

	for (const r of lineRecords) {
		const d = r.data;
		const layerId = Number(d.layerId ?? 0);
		if (!isCopperLayer(layerId))
			continue;

		const x1 = Number(d.startX ?? 0);
		const y1 = Number(d.startY ?? 0);
		const x2 = Number(d.endX ?? 0);
		const y2 = Number(d.endY ?? 0);

		out.push({
			id: r.id,
			net: String(d.netName ?? ''),
			layerId,
			x1,
			y1,
			x2,
			y2,
			widthMil: Number(d.width ?? 6),
			isArc: false,
			trueLengthMil: Math.hypot(x2 - x1, y2 - y1),
		});
	}

	for (const r of arcRecords) {
		const d = r.data;
		const layerId = Number(d.layerId ?? 0);
		if (!isCopperLayer(layerId))
			continue;

		const x1 = Number(d.startX ?? 0);
		const y1 = Number(d.startY ?? 0);
		const x2 = Number(d.endX ?? 0);
		const y2 = Number(d.endY ?? 0);
		const chord = Math.hypot(x2 - x1, y2 - y1);
		const angle = Math.abs(Number(d.angle ?? 0));

		// 弧长：R = chord / (2·sin(θ/2))，L = R·θ
		let arcLen = chord;
		if (angle > 0 && angle < 360) {
			const halfRad = (angle * Math.PI) / 180 / 2;
			const sinHalf = Math.sin(halfRad);
			if (sinHalf > 1e-9) {
				const R = chord / (2 * sinHalf);
				arcLen = R * ((angle * Math.PI) / 180);
			}
		}

		out.push({
			id: r.id,
			net: String(d.netName ?? ''),
			layerId,
			x1,
			y1,
			x2,
			y2,
			widthMil: Number(d.width ?? 6),
			isArc: true,
			trueLengthMil: arcLen,
		});
	}

	return out;
}

/** 读过孔（VIA 行） */
function readVias(
	viaRecords: Eprj3Record[],
	copperLayers: CopperLayer[],
	warnings: string[],
	blindRules?: Map<string, BlindViaRule>,
): ViaInfo[] {
	const out: ViaInfo[] = [];

	const minLayer = copperLayers.length > 0 ? copperLayers[0].id : 1;
	const maxLayer = copperLayers.length > 0 ? copperLayers[copperLayers.length - 1].id : 2;

	let blindCount = 0;

	for (const r of viaRecords) {
		const d = r.data;

		// viaType: 0=通孔 1=盲埋孔 2=缝合孔（官方枚举）
		const typeNum = Number(d.viaType ?? 0);
		let kind: ViaKind = 'through';
		if (typeNum === 1)
			kind = 'blind';
		else if (typeNum === 2)
			kind = 'suture';

		// ★ 关键：盲埋孔的层范围由 ruleName 指向的设计规则决定
		//   这里先记录下来，层范围仍按通孔兜底（规则表解析留待后续）
		const ruleName = d.ruleName ? String(d.ruleName) : undefined;

		// ★ 盲埋孔：从规则表查真实层范围
		let fromLayerId = minLayer;
		let toLayerId = maxLayer;
		let layerRangeUnknown = false;

		if (kind === 'blind') {
			blindCount++;
			const rule = ruleName ? blindRules?.get(ruleName) : undefined;
			if (rule) {
				// 查到了：用真实的起止层
				fromLayerId = rule.staLayerId;
				toLayerId = rule.endLayerId;
			}
			else {
				// 查不到：按通孔兜底并标记
				layerRangeUnknown = true;
			}
		}

		out.push({
			id: r.id,
			net: String(d.netName ?? ''),
			x: Number(d.centerX ?? 0),
			y: Number(d.centerY ?? 0),
			holeDiameterMil: Number(d.holeDiameter ?? 12),
			diameterMil: Number(d.viaDiameter ?? 24),
			kind,
			fromLayerId,
			toLayerId,
			blindViaRuleName: ruleName,
			layerRangeUnknown,
		});
	}

	if (blindCount > 0) {
		const resolved = out.filter(v => v.kind === 'blind' && !v.layerRangeUnknown).length;
		const unresolved = blindCount - resolved;

		if (unresolved === 0) {
			warnings.push(`${blindCount} 个盲埋孔的层范围已从设计规则表解析成功`);
		}
		else {
			warnings.push(
				`${blindCount} 个盲埋孔中 ${resolved} 个层范围已解析，`
				+ `${unresolved} 个因规则表缺失按通孔处理 —— 连通性判断可能偏乐观`,
			);
		}
	}

	return out;
}

/**
 * 盲埋孔规则表
 *
 * 从设计规则里读出「规则名 → 起始层/结束层」的映射。
 *
 * ## 为什么需要这个
 *
 * eprj3 的 `VIA` 行只给 `ruleName`（规则名），**不给层范围**。
 * 层范围在设计规则的 `BLIND` 类型里：
 *
 * ```
 * [ERuleType.BLIND]: {
 *     blinds: Array<{
 *         name: string;        // 规则名 —— 对应 VIA.ruleName
 *         staLayerId: number;  // 起始层
 *         endLayerId: number;  // 结束层
 *         viaSizeRule: string;
 *     }>
 * }
 * ```
 *
 * 之前版本拿不到层范围只能按通孔处理（连通性偏乐观），
 * 现在能查表了。
 */
interface BlindViaRule {
	name: string;
	staLayerId: number;
	endLayerId: number;
}

/** 从 RULE 记录里提取盲埋孔规则表 */
function readBlindViaRules(ruleRecords: Eprj3Record[]): Map<string, BlindViaRule> {
	const map = new Map<string, BlindViaRule>();

	for (const r of ruleRecords) {
		// RULE 的 id 是键式 id：["RULE", 规则类型, 规则名]
		let ruleType = '';
		let ruleName = '';
		if (r.id.startsWith('[')) {
			try {
				const arr = JSON.parse(r.id);
				if (Array.isArray(arr) && arr.length >= 3) {
					ruleType = String(arr[1]);
					ruleName = String(arr[2]);
				}
			}
			catch {
				/* ignore */
			}
		}

		// 只关心 BLIND 类型
		if (!ruleType.toUpperCase().includes('BLIND'))
			continue;

		// ruleContext 里找 blinds 数组
		const ctx = r.data.ruleContext ?? r.data;
		const blinds = ctx?.blinds ?? ctx?.BLIND?.blinds;

		if (Array.isArray(blinds)) {
			for (const b of blinds) {
				if (!b)
					continue;
				const name = String(b.name ?? ruleName ?? '');
				const sta = Number(b.staLayerId);
				const end = Number(b.endLayerId);
				if (name && Number.isFinite(sta) && Number.isFinite(end)) {
					map.set(name, { name, staLayerId: sta, endLayerId: end });
				}
			}
		}
	}

	return map;
}
function readPadNets(padNetRecords: Eprj3Record[]): Map<string, string> {
	// key: `${componentId}:${padNum}:${padId}` → netName
	// 也建一份按 padId 的索引
	const map = new Map<string, string>();
	for (const r of padNetRecords) {
		const d = r.data;
		const net = String(d.padNet ?? d.netName ?? '');
		const compId = String(d.componentId ?? '');
		const padNum = String(d.padNum ?? '');
		const padId = String(d.padId ?? '');

		if (padId)
			map.set(padId, net);
		if (compId && padNum)
			map.set(`${compId}:${padNum}`, net);
	}
	return map;
}

/** 读焊盘（PAD 行） */
function readPads(
	padRecords: Eprj3Record[],
	padNets: Map<string, string>,
	warnings: string[],
): PadInfo[] {
	const out: PadInfo[] = [];
	let noNet = 0;

	for (const r of padRecords) {
		const d = r.data;

		// 网络：PAD 行的 netName，或从 PAD_NET 映射查
		let net = String(d.netName ?? '');
		if (!net) {
			net = padNets.get(r.id) ?? padNets.get(String(d.num ?? '')) ?? '';
		}
		if (!net)
			noNet++;

		// 尺寸：defaultPad 里有 padType + width/height 或 diameter
		const padDef = d.defaultPad ?? {};
		let w = Number(padDef.width ?? 0);
		let h = Number(padDef.height ?? 0);
		const dia = Number(padDef.diameter ?? 0);
		if (w <= 0 && dia > 0)
			w = dia;
		if (h <= 0 && dia > 0)
			h = dia;
		if (w <= 0)
			w = 20;
		if (h <= 0)
			h = w;

		out.push({
			id: r.id,
			net: net || undefined,
			layerId: Number(d.layerId ?? 1),
			x: Number(d.centerX ?? 0),
			y: Number(d.centerY ?? 0),
			widthMil: w,
			heightMil: h,
			rotation: Number(d.padAngle ?? 0),
			componentDesignator: undefined, // 后面从 COMPONENT 补
			padNumber: String(d.num ?? ''),
			isThroughHole: Number(d.layerId) === 12,
		});
	}

	if (noNet > 0) {
		warnings.push(`${noNet} 个焊盘没有网络名（PAD.netName 和 PAD_NET 映射都为空）`);
	}

	return out;
}

/** 读铺铜（POUR 边框 + POURED 结果） */
function readPours(
	pourRecords: Eprj3Record[],
	pouredRecords: Eprj3Record[],
	warnings: string[],
): PourInfo[] {
	const out: PourInfo[] = [];

	// POURED 按父 POUR 的 id 索引
	const pouredByParent = new Map<string, Eprj3Record[]>();
	for (const r of pouredRecords) {
		// id 形态是 ["POURED", 父pourId]
		let parentId = '';
		if (r.id.startsWith('[')) {
			try {
				const arr = JSON.parse(r.id);
				if (Array.isArray(arr) && arr.length >= 2)
					parentId = String(arr[1]);
			}
			catch {
				/* ignore */
			}
		}
		if (!parentId)
			continue;
		if (!pouredByParent.has(parentId))
			pouredByParent.set(parentId, []);
		pouredByParent.get(parentId)!.push(r);
	}

	for (const r of pourRecords) {
		const d = r.data;
		const layerId = Number(d.layerId ?? 0);
		const net = String(d.netName ?? '');

		const fillPolygons: number[][][] = [];
		const fillPolygonHoles: number[][][][] = [];
		let hasFill = false;

		// 从 POURED 结果里取实铜几何
		//
		// ★ 关键改进：铺铜的 path 可能含多个环（外轮廓 + 孔洞 + 独立岛），
		//   早期只取第一个环，导致孔洞被当实心（电阻偏小）、
		//   其他岛丢失（铜面积低估）。
		//
		//   现在用奇偶嵌套判定把所有环组织成「铜岛 + 孔洞」。
		const poured = pouredByParent.get(r.id) ?? [];
		for (const p of poured) {
			// TPourFill 的字段：path / fill / lineWidth / id
			const rawPath = p.data.path;

			// 情况 A：path 是环的数组（多环）
			if (Array.isArray(rawPath) && rawPath.length > 0 && Array.isArray(rawPath[0])) {
				// 判断是「点数组」还是「环数组」
				const first = rawPath[0];
				const isRingList
					= Array.isArray(first)
						&& first.length > 0
						&& Array.isArray(first[0])
						&& typeof first[0][0] === 'number';

				if (isRingList) {
					// 多环：组织成铜岛
					const polys = ringsToPolygons(rawPath as number[][][]);
					for (const poly of polys) {
						if (poly.outer.length >= 3) {
							fillPolygons.push(poly.outer);
							fillPolygonHoles.push(poly.holes); // ★ v1.12：孔洞不再丢
							hasFill = true;
						}
					}
					continue;
				}
			}

			// 情况 B：单个多边形（点数组或 source 串）
			const pts = polygonToPoints(rawPath);
			if (pts.length >= 3) {
				fillPolygons.push(pts);
				fillPolygonHoles.push([]);
				hasFill = true;
			}
		}

		out.push({
			id: r.id,
			net,
			layerId,
			pourName: String(d.name ?? ''),
			fillPolygons,
			fillPolygonHoles,
			hasFill,
		});
	}

	if (pourRecords.length > 0 && out.every(p => !p.hasFill)) {
		warnings.push(
			`${pourRecords.length} 个铺铜边框都没有对应的 POURED 实铜记录。`
			+ `可能是工程里还没计算铺铜，或 POURED 数据在别的文档。`,
		);
	}

	return out;
}

/** 读器件（COMPONENT + ATTR） */
function readComponents(
	compRecords: Eprj3Record[],
	attrRecords: Eprj3Record[],
	_warnings: string[],
): ComponentInfo[] {
	// ATTR 按 parentId 分组
	const attrsByParent = new Map<string, Eprj3Record[]>();
	for (const r of attrRecords) {
		const pid = String(r.data.parentId ?? '');
		if (!pid)
			continue;
		if (!attrsByParent.has(pid))
			attrsByParent.set(pid, []);
		attrsByParent.get(pid)!.push(r);
	}

	const out: ComponentInfo[] = [];

	for (const r of compRecords) {
		const d = r.data;

		// attrs 是逐键 JSON 字符串（官方说明：TMPcbComponent.attrs）
		const otherProperty: Record<string, any> = {};
		const rawAttrs = d.attrs;
		if (rawAttrs && typeof rawAttrs === 'object') {
			for (const [k, v] of Object.entries(rawAttrs)) {
				// 值可能是 JSON 字符串，尝试解析
				if (typeof v === 'string' && v.startsWith('{')) {
					try {
						otherProperty[k] = JSON.parse(v);
					}
					catch {
						otherProperty[k] = v;
					}
				}
				else {
					otherProperty[k] = v;
				}
			}
		}

		// 位号 / 名称：从 ATTR 行补（key 为 Designator / Device）
		const attrs = attrsByParent.get(r.id) ?? [];
		let designator = '';
		let name = '';
		for (const a of attrs) {
			const key = String(a.data.key ?? '');
			const val = String(a.data.value ?? '');
			if (key === 'Designator')
				designator = val;
			else if (key === 'Device' || key === 'DeviceName')
				name = val;
			otherProperty[key] = val;
		}

		out.push({
			id: r.id,
			designator,
			name,
			otherProperty,
			layerId: Number(d.layerId ?? 1),
			x: Number(d.centerX ?? d.x ?? 0),
			y: Number(d.centerY ?? d.y ?? 0),
			rotation: Number(d.angle ?? d.rotation ?? 0),
			padIds: [],
		});
	}

	return out;
}
