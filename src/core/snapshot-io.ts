/**
 * BoardSnapshot 的 JSON 序列化 / 反序列化
 *
 * ## 为什么需要这个
 *
 * 扩展在编辑器里能读板，但 CLI 只能读 eprj3 文件。而 eprj3 需要用户
 * 手工「另存为本地工程」，有些工程（尤其是云端工程）不方便导出。
 *
 * 有了快照 JSON：
 *   1. 扩展里可以「导出快照」→ 一个 .json 文件
 *   2. CLI 直接分析这个 json，不需要 eprj3
 *   3. 也可以把快照发给别人复现问题
 *
 * ## 格式设计
 *
 * 直接序列化 BoardSnapshot，但要注意：
 *   - `Map` 不能直接 JSON 化（本项目里 BoardSnapshot 没用 Map，安全）
 *   - `Float64Array` / `Uint8Array` 会变成普通数组，体积大
 *   - 所以要加一个 `_format` 标记和版本号，方便未来兼容
 */

import type { BoardSnapshot } from './types';

/** 快照文件格式版本 */
const SNAPSHOT_FORMAT = 'copper-physics-snapshot';
const SNAPSHOT_VERSION = 2;

/** 带元信息的快照文件 */
export interface SnapshotFile {
	_format: string;
	_version: number;
	_exportedAt: string;
	_exportedBy: string;
	board: BoardSnapshot;
}

/**
 * 把 BoardSnapshot 序列化成 JSON 字符串
 *
 * @param board 板级快照
 * @param options 可选配置
 * @param options.compact 是否精简（去掉铺铜几何，只保留 hasFill 标记）
 */
export function serializeSnapshot(
	board: BoardSnapshot,
	options?: { compact?: boolean },
): string {
	const compact = options?.compact ?? false;

	let b = board;

	if (compact) {
		// 精简模式：去掉铺铜的填充几何（体积最大）
		// 用途：只想看诊断结果，不需要 IR Drop 时
		b = {
			...board,
			pours: board.pours.map(p => ({
				...p,
				fillPolygons: [], // 清空几何，只保留 hasFill 标记
				fillPolygonHoles: [],
			})),
		};
	}

	const file: SnapshotFile = {
		_format: SNAPSHOT_FORMAT,
		_version: SNAPSHOT_VERSION,
		_exportedAt: new Date().toISOString(),
		_exportedBy: 'copper-physics',
		board: b,
	};

	return JSON.stringify(file, null, compact ? 0 : 2);
}

/**
 * 从 JSON 字符串反序列化
 *
 * 会做基本的结构校验，失败时抛明确异常（不返回空对象）。
 */
export function deserializeSnapshot(json: string): BoardSnapshot {
	let parsed: any;
	try {
		parsed = JSON.parse(json);
	}
	catch (e) {
		throw new Error(`快照 JSON 解析失败：${String(e)}`);
	}

	// 校验格式标记
	if (parsed?._format !== SNAPSHOT_FORMAT) {
		// 兼容：如果直接是 BoardSnapshot（没有包装层），也接受
		if (parsed && typeof parsed === 'object' && 'pads' in parsed && 'traces' in parsed) {
			return validateAndNormalize(parsed);
		}
		throw new Error(
			`不是 Copper Physics 快照文件（_format = ${parsed?._format ?? '缺失'}）。\n`
			+ `期望 "${SNAPSHOT_FORMAT}"。`,
		);
	}

	if (typeof parsed._version === 'number' && parsed._version > SNAPSHOT_VERSION) {
		throw new Error(
			`快照版本 ${parsed._version} 比当前程序支持的 ${SNAPSHOT_VERSION} 新。\n`
			+ `请升级 Copper Physics。`,
		);
	}

	if (!parsed.board) {
		throw new Error('快照文件缺少 board 字段');
	}

	return validateAndNormalize(parsed.board);
}

/** 校验必需字段并补默认值 */
function validateAndNormalize(b: any): BoardSnapshot {
	const required = ['outline', 'copperLayers', 'traces', 'vias', 'pads', 'pours', 'components'];
	for (const k of required) {
		if (!Array.isArray(b[k]) && k !== 'outline') {
			throw new Error(`快照缺少必需字段 ${k}（或不是数组）`);
		}
	}
	if (!b.outline || !b.outline.bbox) {
		throw new Error('快照缺少板框信息（outline.bbox）');
	}

	return {
		timestamp: Number(b.timestamp ?? Date.now()),
		projectName: String(b.projectName ?? ''),
		documentName: String(b.documentName ?? ''),
		outline: {
			points: Array.isArray(b.outline.points) ? b.outline.points : [],
			bbox: b.outline.bbox,
		},
		copperLayers: b.copperLayers ?? [],
		traces: b.traces ?? [],
		vias: b.vias ?? [],
		pads: b.pads ?? [],
		pours: (b.pours ?? []).map((p: any) => ({
			...p,
			fillPolygons: Array.isArray(p.fillPolygons) ? p.fillPolygons : [],
			// v2 快照才有孔洞；旧快照这里保持 undefined → copper-extract 会告警
			fillPolygonHoles: Array.isArray(p.fillPolygonHoles) ? p.fillPolygonHoles : undefined,
		})),
		components: (b.components ?? []).map((c: any) => ({
			...c,
			otherProperty: c.otherProperty ?? {},
		})),
		warnings: Array.isArray(b.warnings) ? b.warnings : [],
	};
}

/** 判断一个 JSON 字符串是否是快照文件 */
export function looksLikeSnapshot(json: string): boolean {
	const trimmed = json.trimStart();
	if (!trimmed.startsWith('{'))
		return false;

	// 快路径：前 500 字符里含格式标记
	const head = trimmed.slice(0, 500);
	if (head.includes(SNAPSHOT_FORMAT) || head.includes('"_format"'))
		return true;

	// 裸 BoardSnapshot：字段可能在任何位置，所以要查全文
	// 但只看前 200KB（避免对大文件全文扫描）
	const probe = trimmed.slice(0, 200_000);
	return probe.includes('"pads"') && probe.includes('"traces"') && probe.includes('"outline"');
}
