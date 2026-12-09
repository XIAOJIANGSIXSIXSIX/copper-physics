/**
 * 文件导出 —— 多级降级
 *
 * ## 实测背景（EDA v4.1.117，全在线模式）
 *
 * 用户点「⑧ 导出 IR Drop 报告」和「⑪ 导出板级快照」都报「无法确定文档目录」。
 *
 * ### 路径 API 全废
 *
 * | API | 返回 |
 * |---|---|
 * | `getDocumentsPath()` | `''` 空字符串 |
 * | `getEdaPath()` | `''` |
 * | `getLibrariesPaths()` | throw「非全离线客户端环境无法调用本接口」|
 * | `getProjectsPaths()` | throw「非半、全离线客户端环境无法调用本接口」|
 *
 * ### saveFileToFileSystem 能"成功"但写不到真实磁盘
 *
 * 分类实测：
 *
 * | 目录 | 返回 |
 * |---|---|
 * | `C:/Users/<user>/Documents/` | ✓ true |
 * | `C:/Users/<user>/Downloads/` | ✓ true |
 * | `C:/Users/<user>/AppData/Local/Temp/` | ✓ true |
 * | `C:/Windows/Temp/` | ✓ true |
 * | `C:/Users/<user>/Desktop/` | ✗ false |
 * | `D:/tmp/` | ✗ false |
 *
 * **但返回 `true` 不代表文件出现在真实磁盘上。**
 *
 * 验证方式：写入后用 `readFileFromFileSystem()` 读回 —— 内容一致，
 * 但用 Windows 资源管理器/`Get-ChildItem` 看**文件不存在**。
 *
 * 结论：EDA 有一个**虚拟文件系统层**，`saveFileToFileSystem` 写进的是
 * 这层虚拟空间，不是用户能找到的真实目录。
 *
 * ### 所以正确的首选是 `saveFile`
 *
 * 官方说明：
 *
 * > 调用浏览器下载接口或 Electron 保存文件接口，将传入的文件流保存到本地
 * > notRecommendedFor: [{ role: "cli", note: "会弹保存对话框，CLI 无法交互" }]
 *
 * `saveFile` 会**弹系统保存对话框**，用户自己选位置 ——
 * 这样才能真正把文件交到用户手上。
 *
 * 它在 invoke/CLI 环境里没用（无 DOM，弹不出对话框），
 * 但在扩展 UI 环境里是正常的。
 *
 * ## 降级链
 *
 * 1. `saveFile(file, name)` —— 有 DOM（扩展 UI）时首选，弹系统对话框
 * 2. `saveFileToFileSystem(目录, ...)` —— 无 DOM 时用（写进虚拟 FS，
 *    并在提示里明确告诉用户「文件在 EDA 的虚拟文件系统里，可能在安装目录下」）
 * 3. 都失败 → 对话框显示内容让用户手动复制
 */

/** 探测结果缓存（避免每次都试一遍） */
let cachedWritableDir: string | null | undefined;

/**
 * 探测一个「可写」的目录
 *
 * 注意：返回非 null 只代表 `saveFileToFileSystem` 不报错，
 * **不代表文件会出现在真实磁盘上**（EDA 有虚拟文件系统层）。
 */
export async function findWritableDir(): Promise<string | null> {
	if (cachedWritableDir !== undefined)
		return cachedWritableDir;

	const fs = eda.sys_FileSystem;

	// 先试官方文档目录（如果平台给了的话）
	try {
		const docPath = await fs.getDocumentsPath?.();
		if (docPath && typeof docPath === 'string' && docPath.length > 0) {
			if (await tryWrite(fs, docPath)) {
				cachedWritableDir = docPath;
				return docPath;
			}
		}
	}
	catch {
		/* 继续探测 */
	}

	for (const dir of buildCandidates()) {
		if (await tryWrite(fs, dir)) {
			cachedWritableDir = dir;
			return dir;
		}
	}

	cachedWritableDir = null;
	return null;
}

/** 按优先级构造候选目录列表 */
function buildCandidates(): string[] {
	const list: string[] = [];
	const g = globalThis as any;

	// ⚠️ 这里读 process.env 而不是用 import ——
	//    本文件要同时跑在 Node（CLI）和浏览器（扩展）里，
	//    在浏览器里 process 可能不存在，所以用可选链 + globalThis。
	//    lint 规则 node/prefer-global/process 针对的是「应该 require」的场景，
	//    这里是「可能没有 process」的场景，所以关掉那条规则。
	// eslint-disable-next-line node/prefer-global/process
	const env = g.process?.env ?? {};
	const home: string | undefined = env.USERPROFILE ?? env.HOME ?? undefined;

	if (home) {
		const h = home.replace(/\\/g, '/').replace(/\/$/, '');
		list.push(`${h}/Documents/`, `${h}/Downloads/`, `${h}/AppData/Local/Temp/`);
	}

	// 拿不到 home 时的兜底
	list.push('C:/Windows/Temp/');

	return list;
}

/** 试着往目录写一个小文件 */
async function tryWrite(fs: any, dir: string): Promise<boolean> {
	try {
		const probe = new Blob(['probe'], { type: 'text/plain' });
		const name = `cp-write-test-${Math.random().toString(36).slice(2, 8)}.tmp`;
		return (await fs.saveFileToFileSystem(dir, probe, name)) === true;
	}
	catch {
		return false;
	}
}

/** 导出结果 */
export interface ExportResult {
	method: 'saveFile' | 'fileSystem' | 'clipboard-fallback';
	message: string;
	savedPath?: string;
}

/**
 * 尝试把内容保存为文件
 */
export async function exportTextFile(
	content: string,
	fileName: string,
	mimeType: string,
	title: string,
): Promise<ExportResult> {
	const sizeKB = (content.length / 1024).toFixed(1);
	const fs = eda.sys_FileSystem;

	// ---- 方式 1：saveFile（弹系统保存对话框）----
	//
	// 判断「是否在扩展 UI 环境」：看有没有 DOM。
	// invoke 环境下 document 是 undefined，此时弹不出对话框，直接跳过。
	const hasDom = typeof document !== 'undefined';

	if (hasDom) {
		try {
			const file = new File([content], fileName, { type: mimeType });
			await fs.saveFile(file, fileName);

			return {
				method: 'saveFile',
				message:
					`${title}已交给系统保存对话框（${sizeKB}KB）。\n\n`
					+ `文件名：${fileName}\n\n`
					+ `请在弹出的对话框里选择保存位置。`,
			};
		}
		catch {
			/* 继续降级 */
		}
	}

	// ---- 方式 2：saveFileToFileSystem（写进 EDA 虚拟文件系统）----
	try {
		const dir = await findWritableDir();
		if (dir) {
			const file = new File([content], fileName, { type: mimeType });
			const ok = await fs.saveFileToFileSystem(dir, file, fileName);
			if (ok) {
				const full = `${dir.replace(/\/$/, '')}/${fileName}`;
				return {
					method: 'fileSystem',
					savedPath: full,
					message:
						`${title}已写入 EDA 文件系统（${sizeKB}KB）：\n\n${full}\n\n`
						+ `⚠️ 注意：EDA 用的是自己的虚拟文件系统，`
						+ `这个路径在 Windows 资源管理器里可能看不到。\n`
						+ `要在电脑上找到文件，请在扩展界面里再点一次导出，`
						+ `用弹出的系统保存对话框选位置。`,
				};
			}
		}
	}
	catch {
		/* 继续降级 */
	}

	// ---- 方式 3：对话框显示内容，让用户手动复制 ----
	const previewLimit = 8000;
	const preview
		= content.length > previewLimit
			? `${content.slice(0, previewLimit)}\n\n...（共 ${(content.length / 1024).toFixed(0)}KB，已截断）`
			: content;

	try {
		eda.sys_Dialog.showInformationMessage(
			`无法自动保存到文件。\n\n下面是内容，可以手动复制：\n`
			+ `${'-'.repeat(50)}\n${preview}`,
			`${title} — 手动复制`,
		);
	}
	catch {
		/* 连对话框都打不开就只能放弃 */
	}

	return {
		method: 'clipboard-fallback',
		message: `${title}无法自动保存（找不到可写目录）。\n\n内容已显示在对话框中，可以手动复制。\n大小为 ${sizeKB}KB。`,
	};
}

/** 清掉可写目录缓存（调试用） */
export function resetWritableDirCache(): void {
	cachedWritableDir = undefined;
}
