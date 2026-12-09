/**
 * 从文件路径读 eprj3 工程（Node 环境专用）
 *
 * ## 为什么单独一个文件
 *
 * `eprj3.ts` 现在只做**纯文本解析**，不碰 Node API（`node:fs` / `node:path`），
 * 因为解析器需要同时在两个环境运行：
 *
 *   · Node CLI（读磁盘文件）        → 用本文件
 *   · EasyEDA 扩展（读内存里的 epru）→ 用 `epru.ts`
 *
 * 如果把 `fs` 混在 `eprj3.ts` 里，浏览器端打包就会失败：
 *   `X [ERROR] Could not resolve "node:fs"`
 *
 * 所以按「I/O 与纯逻辑分离」切成两个文件。
 */

import type { BoardSnapshot } from './types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildSnapshotFromRecords,
	parseEprj3Text,
} from './eprj3';

/**
 * 读一个 eprj3 文档文件（.epcb2 / .epcb3）
 */
export function parseEprj3Document(filePath: string): {
	docType: string;
	docUuid: string;
	records: import('./eprj3').Eprj3Record[];
} {
	const raw = fs.readFileSync(filePath, 'utf8');
	return parseEprj3Text(raw);
}

/**
 * 从 eprj3 文件夹工程读出一块板
 *
 * @param projectPath `.eprj3` 文件夹路径，或直接是某个 `.epcb2` 文件路径
 * @param pcbIndex 文件夹里有多个 .epcb2 时选第几个（默认 0）
 */
export function readEprj3Project(projectPath: string, pcbIndex = 0): BoardSnapshot {
	const warnings: string[] = [];
	const t0 = Date.now();

	let pcbFile = '';

	const stat = fs.statSync(projectPath);
	if (stat.isFile()) {
		// 直接给了文件
		pcbFile = projectPath;
	}
	else {
		// 给了文件夹：找 .epcb2
		const entries = fs.readdirSync(projectPath, { withFileTypes: true });
		const candidates = entries
			.filter(e => e.isFile() && /\.epcb2?$/i.test(e.name))
			.map(e => path.join(projectPath, e.name));

		if (candidates.length === 0) {
			throw new Error(
				`在 ${projectPath} 里找不到 .epcb2 文件。\n`
				+ `eprj3 是文件夹工程，PCB 文档通常是 *.epcb2。\n`
				+ `如果工程是从云端打开的，用扩展菜单「⑪ 分析当前工程」`
				+ `（直接读内存，不需要导出）。`,
			);
		}
		if (candidates.length > 1 && pcbIndex >= candidates.length) {
			throw new Error(
				`只有 ${candidates.length} 个 .epcb2，请求第 ${pcbIndex} 个超出范围。\n`
				+ `可选：${candidates.map(c => path.basename(c)).join(', ')}`,
			);
		}
		if (candidates.length > 1) {
			warnings.push(
				`找到 ${candidates.length} 个 .epcb2，使用第 ${pcbIndex} 个：`
				+ `${path.basename(candidates[pcbIndex])}`,
			);
		}
		pcbFile = candidates[pcbIndex];
	}

	const parsed = parseEprj3Document(pcbFile);

	if (parsed.records.length === 0) {
		throw new Error(
			`${pcbFile} 里没读到有效记录（docType=${parsed.docType || '空'}）。`
			+ `请确认这是 eprj3 格式的 PCB 文档。`,
		);
	}

	const elapsedMs = Date.now() - t0;
	if (elapsedMs > 2000)
		warnings.push(`eprj3 解析耗时 ${elapsedMs}ms（文件较大，或工程在网络盘上）`);

	return buildSnapshotFromRecords(parsed.records, {
		projectName: path.basename(path.dirname(pcbFile)) || path.basename(projectPath),
		documentName: path.basename(pcbFile),
		warnings,
	});
}

/**
 * 列出 eprj3 文件夹工程里所有的 .epcb2
 */
export function listEprj3Pcbs(projectPath: string): Array<{ path: string; name: string }> {
	const stat = fs.statSync(projectPath);

	if (stat.isFile()) {
		return [{ path: projectPath, name: path.basename(projectPath) }];
	}

	return fs
		.readdirSync(projectPath, { withFileTypes: true })
		.filter(e => e.isFile() && /\.epcb2?$/i.test(e.name))
		.map(e => ({ path: path.join(projectPath, e.name), name: e.name }));
}
