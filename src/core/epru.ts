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

import type { BoardSnapshot } from './types';
import {
	buildSnapshotFromRecords,
	parseEprj3Text,
} from './eprj3';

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

	return buildSnapshotFromRecords(parsed.records, {
		projectName: projectName ?? meta.title ?? file.name.replace(/\.\w+$/, ''),
		documentName: parsed.docUuid || `PCB${pcbIndex + 1}`,
	});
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

		out.push({
			index: i,
			docUuid: parsed.docUuid,
			snapshot: buildSnapshotFromRecords(parsed.records, {
				projectName: name,
				documentName: parsed.docUuid || `PCB${i + 1}`,
			}),
		});
	}

	return out;
}
