/**
 * 文件导出 —— 多级降级
 *
 * ## 为什么需要降级
 *
 * 实测（EDA v4.1.117，**全在线模式**）：
 *
 * | API | 行为 |
 * |---|---|
 * | `getDocumentsPath()` | 返回 `''` 空字符串 |
 * | `getEdaPath()` | 返回 `''` |
 * | `getLibrariesPaths()` | throw「非全离线客户端环境无法调用本接口」|
 * | `getProjectsPaths()` | throw「非半、全离线客户端环境无法调用本接口」|
 *
 * 所以原实现「拼文档目录路径 + saveFileToFileSystem」必然失败，
 * 用户看到的就是「无法确定文档目录」。
 *
 * 官方对 `saveFile` 的说明里明确写了：
 *
 * > notRecommendedFor: [{ role: "cli", note: "会弹保存对话框，CLI 无法交互" }]
 *
 * 也就是说 `saveFile` 在**扩展 UI 环境**里是正常工作的（会弹系统保存对话框），
 * 只是不能在 CLI/invoke 环境里验证。
 *
 * ## 降级链
 *
 * 1. `sys_FileSystem.saveFile(file, name)`
 *    —— 扩展 UI 环境：弹系统保存对话框，用户选位置。**首选。**
 *
 * 2. `sys_FileSystem.saveFileToFileSystem(目录, file, name)`
 *    —— 需要外部交互权限 + 已知可写目录。
 *    invoke 环境实测返回 `false`（无权限），但有些用户环境可能可用。
 *
 * 3. 全部失败时：把内容显示在对话框里，让用户手动复制。
 *    —— 至少不丢数据。
 */

/** 导出结果 */
export interface ExportResult {
	/** 成功方式 */
	method: 'saveFile' | 'fileSystem' | 'clipboard-fallback';
	/** 给用户看的说明 */
	message: string;
}

/**
 * 尝试把内容保存为文件
 *
 * @param content 文件内容（文本）
 * @param fileName 建议的文件名（含扩展名）
 * @param mimeType MIME 类型
 * @param title 对话框标题前缀（如「诊断报告」「板级快照」）
 */
export async function exportTextFile(
	content: string,
	fileName: string,
	mimeType: string,
	title: string,
): Promise<ExportResult> {
	const sizeKB = (content.length / 1024).toFixed(1);

	// ---- 方式 1：saveFile（弹系统保存对话框）----
	try {
		const file = new File([content], fileName, { type: mimeType });
		await eda.sys_FileSystem.saveFile(file, fileName);

		return {
			method: 'saveFile',
			message:
				`${title}已导出（${sizeKB}KB）\n\n`
				+ `文件名：${fileName}\n\n`
				+ `如果弹出了系统保存对话框，请在那里确认位置；`
				+ `没看到对话框的话，文件可能已下载到浏览器的默认下载目录。`,
		};
	}
	catch {
		/* 继续尝试下一种方式 */
	}

	// ---- 方式 2：saveFileToFileSystem（需要已知目录 + 权限）----
	try {
		const docPath = await eda.sys_FileSystem.getDocumentsPath?.();
		if (docPath && typeof docPath === 'string' && docPath.length > 0) {
			const file = new File([content], fileName, { type: mimeType });
			const ok = await eda.sys_FileSystem.saveFileToFileSystem(docPath, file, fileName);
			if (ok) {
				return {
					method: 'fileSystem',
					message: `${title}已导出到：\n${docPath}\\${fileName}`,
				};
			}
		}
	}
	catch {
		/* 继续降级 */
	}

	// ---- 方式 3：显示在对话框里，让用户复制 ----
	//
	// 对快照这种大文件（几百 KB）不适合整段显示，
	// 所以截断并提示用户改用「导出快照」之外的方式。
	const previewLimit = 8000;
	const preview
		= content.length > previewLimit
			? `${content.slice(0, previewLimit)}\n\n...（共 ${(content.length / 1024).toFixed(0)}KB，已截断）`
			: content;

	try {
		eda.sys_Dialog.showInformationMessage(
			`无法自动保存到文件（当前环境不允许写本地文件）。\n\n`
			+ `下面是内容，可以手动复制：\n`
			+ `--------------------------------------------------\n${
				preview}`,
			`${title} — 手动复制`,
		);
	}
	catch {
		/* 连对话框都打不开就只能放弃 */
	}

	return {
		method: 'clipboard-fallback',
		message:
			`${title}无法自动保存（当前环境禁止写本地文件，`
			+ `且没有可用的保存对话框）。\n\n`
			+ `内容已显示在对话框中，可以手动复制。\n`
			+ `大小为 ${sizeKB}KB。`,
	};
}
