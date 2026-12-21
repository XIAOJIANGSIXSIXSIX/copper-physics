/**
 * 从 EasyEDA 的 `.epru` / `.epro2` 工程文件读板
 *
 * ## 为什么需要这个
 *
 * 用户的 EDA 是**全在线模式**，实测：
 *
 *   getDocumentsPath()  → ''（空字符串）
 *   getEdaPath()        → ''
 *   getLibrariesPaths() → throw「非全离线客户端环境无法调用本接口」
 *   getProjectsPaths()  → throw「非半、全离线客户端环境无法调用本接口」
 *
 * 所以「导出到文档目录」这条路走不通 —— 用户点导出就报「无法确定文档目录」。
 *
 * ## 解法
 *
 * `sys_FileManager.getProjectFile(projectUuid)` 返回整个工程文件
 * （`.epro2`，实测 2.8MB），它是**标准 zip**（magic `50 4b 03 04`）。
 *
 * zip 里有：
 *
 * ```
 * IMAGE/*.webp              预览图（用不到）
 * project2.json             工程元信息（标题 / 描述 / 版本）
 * SMARTBAND-C6.epru         ★ 工程主文件，10.9MB
 * ```
 *
 * **`.epru` 解压后就是和 `.eprj3` 完全相同的记录流格式**：
 *
 * ```
 * {"type":"DOCHEAD","ticket":165359}||{"docType":"FOOTPRINT",...}
 * {"type":"META",...}||{...}
 * {"type":"LINE",...}||{...}
 * ```
 *
 * 实测：33498 行 / 10.7MB / 含 6 个 PCB 段 + 72 个 FOOTPRINT + 84 个 DEVICE。
 *
 * 所以能**直接复用 `eprj3.ts` 的解析器**，不需要用户导出任何东西。
 *
 * ## 沙箱限制
 *
 * EDA 的 invoke 环境里 **没有 `Response` / `fetch`**，所以不能用
 * `new Response(stream).arrayBuffer()` 的写法。必须用
 * `DecompressionStream` + `getReader()` 逐块读。
 */

import type { BoardSnapshot, PadInfo } from './types';
import {
	buildSnapshotFromRecords,
	parseEprj3Segments,
	parseEprj3Text,
} from './eprj3';
import { transformLocalToBoard } from './epru-pads';

/** zip 里的一个条目 */
interface ZipEntry {
	name: string;
	compSize: number;
	size: number;
	method: number;
	localOffset: number;
}

/** 工程文件的解析结果 */
export interface EpruProject {
	/** 工程元信息（来自 project2.json） */
	meta: {
		title?: string;
		description?: string;
		editorVersion?: string;
	};
	/** 工程里所有文档段 */
	documents: Array<{ docType: string; docUuid: string }>;
	/** 所有 PCB 段的索引 */
	pcbList: Array<{ docType: string; docUuid: string; index: number }>;
	/** 主文件解压后的记录流文本长度 */
	epruTextLength: number;
}

/**
 * 从 zip 字节里读中央目录
 */
function readCentralDirectory(u8: Uint8Array, dv: DataView): ZipEntry[] {
	// 找 EOCD（End Of Central Directory）签名 0x06054b50
	let eocd = -1;
	const minPos = Math.max(0, u8.length - 65558); // 22 + 65535 注释
	for (let i = u8.length - 22; i >= minPos; i--) {
		if (dv.getUint32(i, true) === 0x06054B50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0)
		throw new Error('工程文件不是合法 zip（找不到 EOCD）');

	const count = dv.getUint16(eocd + 10, true);
	const cdOffset = dv.getUint32(eocd + 16, true);

	const entries: ZipEntry[] = [];
	let p = cdOffset;

	for (let i = 0; i < count; i++) {
		if (dv.getUint32(p, true) !== 0x02014B50)
			break;

		const method = dv.getUint16(p + 10, true);
		const compSize = dv.getUint32(p + 20, true);
		const size = dv.getUint32(p + 24, true);
		const nameLen = dv.getUint16(p + 28, true);
		const extraLen = dv.getUint16(p + 30, true);
		const commentLen = dv.getUint16(p + 32, true);
		const localOffset = dv.getUint32(p + 42, true);

		const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));

		entries.push({ name, compSize, size, method, localOffset });
		p += 46 + nameLen + extraLen + commentLen;
	}

	return entries;
}

/**
 * 解压一个 zip 条目
 *
 * ⚠️ 不用 `new Response(stream)` —— EDA invoke 环境里没有 Response。
 */
async function readZipEntry(
	u8: Uint8Array,
	dv: DataView,
	entry: ZipEntry,
): Promise<Uint8Array> {
	const lo = entry.localOffset;
	const nameLen = dv.getUint16(lo + 26, true);
	const extraLen = dv.getUint16(lo + 28, true);
	const dataStart = lo + 30 + nameLen + extraLen;

	const raw = u8.slice(dataStart, dataStart + entry.compSize);

	// method 0 = 存储（不压缩），8 = deflate
	if (entry.method === 0)
		return raw;

	if (entry.method !== 8)
		throw new Error(`不支持的 zip 压缩方式 ${entry.method}`);

	const ds = new DecompressionStream('deflate-raw');
	const writer = ds.writable.getWriter();
	// 不 await write —— 数据可能很大，await 会死锁
	void writer.write(raw);
	void writer.close();

	const reader = ds.readable.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done)
			break;
		chunks.push(value);
		total += value.length;
	}

	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.length;
	}
	return out;
}

/**
 * 打开工程文件，解出 `.epru` 文本
 */
async function loadEpruText(file: File): Promise<{
	epruText: string;
	meta: EpruProject['meta'];
	entries: ZipEntry[];
}> {
	const buf = await file.arrayBuffer();
	const u8 = new Uint8Array(buf);
	const dv = new DataView(buf);

	const entries = readCentralDirectory(u8, dv);

	// 元信息
	let meta: EpruProject['meta'] = {};
	const metaEntry = entries.find(e => e.name === 'project2.json');
	if (metaEntry) {
		try {
			const bytes = await readZipEntry(u8, dv, metaEntry);
			const obj = JSON.parse(new TextDecoder().decode(bytes));
			meta = {
				title: obj.title,
				description: obj.description,
				editorVersion: obj.editorVersion,
			};
		}
		catch {
			/* 元信息读不出来不影响主流程 */
		}
	}

	// 主文件
	const epruEntry = entries.find(e => e.name.toLowerCase().endsWith('.epru'));
	if (!epruEntry) {
		throw new Error(
			`工程文件里找不到 .epru 主文件。\n`
			+ `zip 内容：${entries.map(e => e.name).join(', ')}`,
		);
	}

	const bytes = await readZipEntry(u8, dv, epruEntry);
	const epruText = new TextDecoder().decode(bytes);

	return { epruText, meta, entries };
}

/**
 * 从工程 File 对象列出所有 PCB 文档
 *
 * 用于让用户选「分析哪一块板」。
 */
export async function listEpruPcbs(file: File): Promise<{
	meta: EpruProject['meta'];
	documents: Array<{ docType: string; docUuid: string }>;
	pcbList: Array<{ docUuid: string; index: number }>;
}> {
	const { epruText, meta } = await loadEpruText(file);

	const { documents } = parseEprj3Text(epruText, 'PCB', 0);

	const pcbList = documents
		.map((d, i) => ({ docType: d.docType, docUuid: d.docUuid, index: i }))
		.filter(d => d.docType === 'PCB')
		.map((d, i) => ({ docUuid: d.docUuid, index: i }));

	return { meta, documents, pcbList };
}

/**
 * 从 epru 还原焊盘（2026-12-21 解开的映射链）
 *
 * `.epru` 的 PCB 段里**没有 PAD 行** —— 焊盘几何在独立的 FOOTPRINT 段里（局部坐标）。
 * 实测（SMARTBAND-C6，42/42 器件全部命中、与 captureBoard 真值逐焊盘一致）：
 *
 *   1. 映射：PCB 段的 `ATTR { parentId: 器件id, key: "Footprint", value: "38af..." }`
 *      → value 就是 FOOTPRINT 段的 docUuid。**不是** device→footprint。
 *   2. 几何：FOOTPRINT 段的 `PAD { num, centerX, centerY, defaultPad{width,height},
 *      padAngle, layerId, hole }` —— 相对封装原点的局部坐标（mil）。
 *   3. 变换：板级 = 器件(x,y) + rotate(局部, angle)（`transformLocalToBoard`）。
 *   4. 网络：`PAD_NET` 的 id 是 `["PAD_NET", compId, padNum, suffix]` → data.padNet；
 *      且焊盘 id = `compId + suffix`（与 captureBoard 的 id 一致，如 `0e44...e14`）。
 *   5. 位号：`ATTR { parentId: 器件id, key: "Designator" }`。
 */
/** 角度归一到 (-180, 180]（EasyEDA 里 -90 与 270 等价；captureBoard 用 -90 表示） */
function normAngle(a: number): number {
	let r = a % 360;
	if (r < 0)
		r += 360;
	return r > 180 ? r - 360 : r;
}

export function extractEpruPads(
	epruText: string,
	pcbDocUuid: string,
): { pads: PadInfo[]; warnings: string[] } {
	const warnings: string[] = [];
	const segments = parseEprj3Segments(epruText);
	const pcb = segments.find(s => s.docType === 'PCB' && s.docUuid === pcbDocUuid);
	if (!pcb)
		return { pads: [], warnings: [`epru 里找不到 PCB 段 ${pcbDocUuid}`] };

	// FOOTPRINT 段：docUuid → 焊盘模板
	const fpByUuid = new Map<string, Array<Record<string, any>>>();
	for (const s of segments) {
		if (s.docType !== 'FOOTPRINT')
			continue;
		const pads: Array<Record<string, any>> = [];
		for (const r of s.records) {
			if (r.type === 'PAD')
				pads.push(r.data);
		}
		fpByUuid.set(s.docUuid, pads);
	}

	// 器件
	const comps = new Map<string, { x: number; y: number; angle: number; layerId: number }>();
	for (const r of pcb.records) {
		if (r.type !== 'COMPONENT')
			continue;
		const d = r.data;
		comps.set(r.id, {
			x: Number(d.x ?? 0),
			y: Number(d.y ?? 0),
			angle: Number(d.angle ?? 0),
			layerId: Number(d.layerId ?? 1),
		});
	}

	// ATTR：Footprint（→ 封装 uuid）与 Designator
	const fpUuidOf = new Map<string, string>();
	const desOf = new Map<string, string>();
	for (const r of pcb.records) {
		if (r.type !== 'ATTR')
			continue;
		const pid = String(r.data.parentId ?? '');
		if (!pid)
			continue;
		if (r.data.key === 'Footprint')
			fpUuidOf.set(pid, String(r.data.value ?? ''));
		else if (r.data.key === 'Designator')
			desOf.set(pid, String(r.data.value ?? ''));
	}

	// PAD_NET：`${compId}|${padNum}` → 网络；`${compId}${suffix}` → 网络；以及同号焊盘的 suffix 顺序
	//
	// ⚠️ 同号焊盘（如 U1 的散热焊盘 9 个都叫 "49"）不能只按 num 取 suffix —— 会撞成同一个 id。
	//    实测 PAD_NET 记录顺序 = footprint 里 PAD 的顺序（e113, e118, e119…e125），所以按序分配。
	const netOf = new Map<string, string>();
	const netByPadId = new Map<string, string>();
	const suffixesByKey = new Map<string, string[]>();
	for (const r of pcb.records) {
		if (r.type !== 'PAD_NET')
			continue;
		let key: any = null;
		try {
			key = JSON.parse(r.id);
		}
		catch {
			continue;
		}
		if (!Array.isArray(key) || key[0] !== 'PAD_NET')
			continue;
		const k = `${key[1]}|${key[2]}`;
		const net = String(r.data.padNet ?? '');
		if (!netOf.has(k) || !netOf.get(k))
			netOf.set(k, net);
		if (key[3] !== undefined) {
			const sfx = String(key[3]);
			netByPadId.set(`${key[1]}${sfx}`, net);
			const list = suffixesByKey.get(k) ?? [];
			if (!list.includes(sfx))
				list.push(sfx);
			suffixesByKey.set(k, list);
		}
	}

	const pads: PadInfo[] = [];
	let missingFp = 0;
	let noNet = 0;
	let noDes = 0;
	const usedSuffix = new Map<string, number>(); // `${cid}|${num}` → 已用到的下标

	for (const [cid, comp] of comps) {
		const fpUuid = fpUuidOf.get(cid);
		const fpPads = fpUuid ? fpByUuid.get(fpUuid) : undefined;
		if (!fpPads) {
			missingFp++;
			continue;
		}
		const des = desOf.get(cid) ?? '';
		if (!des)
			noDes++;

		for (const pd of fpPads) {
			const num = String(pd.num ?? '');
			const padDef = pd.defaultPad ?? {};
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

			const k = `${cid}|${num}`;
			const list = suffixesByKey.get(k) ?? [];
			const used = usedSuffix.get(k) ?? 0;
			const suffix = list[used] ?? '';
			usedSuffix.set(k, used + 1);
			const net = (suffix ? netByPadId.get(`${cid}${suffix}`) : undefined) ?? netOf.get(k) ?? '';
			if (!net)
				noNet++;
			const id = suffix ? `${cid}${suffix}` : `${cid}_${num}`;

			const hole = pd.hole;
			const holeW = hole && typeof hole === 'object' ? Number(hole.width ?? 0) : 0;
			const holeH = hole && typeof hole === 'object' ? Number(hole.height ?? 0) : 0;
			const holeDia = hole && typeof hole === 'object' ? Number(hole.diameter ?? 0) : 0;
			const hasHole = holeW > 0 || holeH > 0 || holeDia > 0;
			// 底层器件：footprint 的 PAD layerId 是「封装自身坐标系」的 1（顶层），
			// 贴到板子底层（COMPONENT.layerId=2）时要映射成 2。通孔 12 不变。
			const rawLayer = Number(pd.layerId ?? 1);
			const layerId = rawLayer === 1 && comp.layerId === 2 ? 2 : rawLayer;

			const pt = transformLocalToBoard(
				Number(pd.centerX ?? 0),
				Number(pd.centerY ?? 0),
				comp.x,
				comp.y,
				comp.angle,
			);

			pads.push({
				id,
				net: net || undefined,
				layerId,
				x: pt.x,
				y: pt.y,
				widthMil: w,
				heightMil: h,
				rotation: normAngle(comp.angle + Number(pd.padAngle ?? 0)),
				componentDesignator: des || undefined,
				padNumber: num,
				isThroughHole: layerId === 12 || hasHole,
			});
		}
	}

	if (missingFp > 0)
		warnings.push(`${missingFp} 个器件找不到对应的 FOOTPRINT 段（ATTR Footprint 映射缺失）`);
	if (noNet > 0)
		warnings.push(`${noNet} 个焊盘没有网络名（PAD_NET 映射为空）`);
	if (noDes > 0)
		warnings.push(`${noDes} 个器件没有 Designator 属性`);

	return { pads, warnings };
}

/** 给快照补上 epru 焊盘（PCB 段没有 PAD 行 → 从 FOOTPRINT 段还原） */
function attachEpruPads(snapshot: BoardSnapshot, epruText: string, pcbDocUuid: string): BoardSnapshot {
	if (snapshot.pads.length > 0 || !pcbDocUuid)
		return snapshot;
	const { pads, warnings } = extractEpruPads(epruText, pcbDocUuid);
	if (pads.length === 0)
		return snapshot;
	snapshot.pads = pads;
	for (const w of warnings) snapshot.warnings.push(w);
	// 器件的 padIds 补上（id = compId + suffix）
	for (const c of snapshot.components) {
		const ids: string[] = [];
		for (const p of pads) {
			if (p.id.startsWith(c.id))
				ids.push(p.id);
		}
		if (ids.length > 0)
			c.padIds = ids;
	}
	return snapshot;
}

/**
 * 从工程 File 对象读出一块板
 *
 * @param file `sys_FileManager.getProjectFile(uuid)` 返回的 File
 * @param pcbIndex 第几个 PCB 段（默认 0）
 * @param projectName 工程名（默认用 zip 元信息里的 title）
 */
export async function readEpruBoard(
	file: File,
	pcbIndex = 0,
	projectName?: string,
): Promise<BoardSnapshot> {
	const { epruText, meta } = await loadEpruText(file);

	const parsed = parseEprj3Text(epruText, 'PCB', pcbIndex);

	const pcbCount = parsed.documents.filter(d => d.docType === 'PCB').length;

	if (parsed.records.length === 0) {
		throw new Error(
			`工程里没读到 PCB 记录（PCB 段数=${pcbCount}，请求第 ${pcbIndex} 个）。\n`
			+ `文档类型清单：${[...new Set(parsed.documents.map(d => d.docType))].join(', ')}`,
		);
	}

	const snapshot = buildSnapshotFromRecords(parsed.records, {
		projectName: projectName ?? meta.title ?? file.name.replace(/\.\w+$/, ''),
		documentName: parsed.docUuid || `PCB${pcbIndex + 1}`,
	});
	return attachEpruPads(snapshot, epruText, parsed.docUuid);
}

/**
 * 一次性读出所有 PCB 段
 *
 * 有些用户想一次分析多块板（比如比价不同版本）。
 */
export async function readAllEpruBoards(
	file: File,
	projectName?: string,
): Promise<
	Array<{ index: number; docUuid: string; snapshot: BoardSnapshot }>
> {
	const { epruText, meta } = await loadEpruText(file);
	const name = projectName ?? meta.title ?? file.name.replace(/\.\w+$/, '');

	const probe = parseEprj3Text(epruText, 'PCB', 0);
	const pcbCount = probe.documents.filter(d => d.docType === 'PCB').length;

	const out: Array<{ index: number; docUuid: string; snapshot: BoardSnapshot }> = [];

	for (let i = 0; i < pcbCount; i++) {
		const parsed = parseEprj3Text(epruText, 'PCB', i);
		if (parsed.records.length === 0)
			continue;

		const snapshot = buildSnapshotFromRecords(parsed.records, {
			projectName: name,
			documentName: parsed.docUuid || `PCB${i + 1}`,
		});
		out.push({
			index: i,
			docUuid: parsed.docUuid,
			snapshot: attachEpruPads(snapshot, epruText, parsed.docUuid),
		});
	}

	return out;
}
