/**
 * 导出功能回归测试
 *
 * ## 这个测试防的是什么
 *
 * 用户反馈菜单 ⑧（导出诊断报告）和 ⑪（导出板级快照）都报
 * 「无法确定文档目录」。
 *
 * 实测根因（EDA v4.1.117，全在线模式）：
 *
 *   getDocumentsPath()  → ''（空字符串）
 *   getEdaPath()        → ''
 *   getLibrariesPaths() → throw「非全离线客户端环境无法调用本接口」
 *   getProjectsPaths()  → throw「非半、全离线客户端环境无法调用本接口」
 *
 * 原实现是「拼文档目录路径 + saveFileToFileSystem」，在全在线模式下必定失败。
 *
 * 修复：改用多级降级的 exportTextFile：
 *   1. saveFile（弹系统保存对话框）—— 首选
 *   2. saveFileToFileSystem（需要已知目录 + 权限）
 *   3. 对话框显示内容让用户手动复制 —— 保证不丢数据
 *
 * 这个测试验证降级链的**逻辑正确性**（不依赖真实 EDA 环境）。
 */

import { exportTextFile } from '../export-file';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

/**
 * 造一个假的 eda 环境
 *
 * 每种策略可以单独设成成功或失败，用来测降级链。
 */
function makeFakeEda(opts: {
	saveFile?: 'ok' | 'throw';
	saveFileToFileSystem?: 'ok' | 'false' | 'throw';
	docPath?: string;
}) {
	const calls: string[] = [];

	const fake = {
		sys_FileSystem: {
			async saveFile(_file: any, _name: string) {
				calls.push('saveFile');
				if (opts.saveFile === 'throw')
					throw new Error('saveFile not available');
				return undefined;
			},
			async saveFileToFileSystem(_dir: string, _file: any, _name: string) {
				calls.push('saveFileToFileSystem');
				if (opts.saveFileToFileSystem === 'throw')
					throw new Error('permission denied');
				return opts.saveFileToFileSystem === 'ok';
			},
			async getDocumentsPath() {
				calls.push('getDocumentsPath');
				return opts.docPath ?? '';
			},
		},
		sys_Dialog: {
			showInformationMessage(_msg: string, _title?: string) {
				calls.push('showInformationMessage');
			},
		},
	};

	return { fake, calls };
}

/** 临时替换 globalThis.eda */
async function withFakeEda<T>(fake: any, fn: () => Promise<T>): Promise<T> {
	const g = globalThis as any;
	const prev = g.eda;
	g.eda = fake;
	try {
		return await fn();
	}
	finally {
		g.eda = prev;
	}
}

console.log('\n' + '='.repeat(70));
console.log('导出功能回归测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 首选路径：saveFile 成功');
{
	const { fake, calls } = makeFakeEda({ saveFile: 'ok' });

	const r = await withFakeEda(fake, () =>
		exportTextFile('# 测试报告', 'report.md', 'text/markdown', '诊断报告'));

	assertEqual(r.method, 'saveFile', '★ 用 saveFile');
	assertTrue(calls.includes('saveFile'), '调用了 saveFile');
	assertTrue(!calls.includes('getDocumentsPath'), '★ 没有调 getDocumentsPath（避免空路径 bug）');
	assertTrue(r.message.includes('report.md'), '提示里含文件名');
}

// ============================================================
console.log('\n[2] saveFile 失败 → 尝试 saveFileToFileSystem');
{
	const { fake, calls } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'ok',
		docPath: 'D:/Documents',
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	assertEqual(r.method, 'fileSystem', '★ 降级到 saveFileToFileSystem');
	assertTrue(calls.includes('saveFile'), '先试了 saveFile');
	assertTrue(calls.includes('saveFileToFileSystem'), '再试了 saveFileToFileSystem');
}

// ============================================================
console.log('\n[3] 全在线模式：docPath 为空 → 跳过第二种，直接降级到手动复制');
{
	const { fake, calls } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'ok',
		docPath: '', // ★ 全在线模式的真实情况
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	assertEqual(r.method, 'clipboard-fallback', '★ 空路径时降级到手动复制');
	assertTrue(calls.includes('showInformationMessage'), '弹出了内容对话框');
	assertTrue(r.message.includes('手动复制'), '提示里说明要手动复制');
}

// ============================================================
console.log('\n[4] 三种方式都失败 → 仍然返回手动复制（不抛异常）');
{
	const { fake } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'throw',
		docPath: '',
	});

	let threw = false;
	let r: any = null;
	try {
		r = await withFakeEda(fake, () =>
			exportTextFile('内容', 'x.md', 'text/markdown', '报告'));
	}
	catch {
		threw = true;
	}

	assertTrue(!threw, '★ 不抛异常（导出失败不应该让整个菜单崩）');
	assertEqual(r?.method, 'clipboard-fallback', '返回手动复制方案');
}

// ============================================================
console.log('\n[5] saveFileToFileSystem 返回 false → 继续降级');
{
	const { fake } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'false', // 返回 false 而不是抛异常
		docPath: 'D:/Documents',
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	assertEqual(r.method, 'clipboard-fallback', '★ 返回 false 时也降级');
}

// ============================================================
console.log('\n[6] 大文件降级时不把全文塞进对话框');
{
	const bigContent = 'x'.repeat(50000); // 50KB
	const { fake } = makeFakeEda({ saveFile: 'throw' });

	let dialogMsg = '';
	const fake2 = {
		...fake,
		sys_Dialog: {
			showInformationMessage(msg: string) {
				dialogMsg = msg;
			},
		},
	};

	await withFakeEda(fake2, () =>
		exportTextFile(bigContent, 'big.json', 'application/json', '快照'));

	assertTrue(dialogMsg.includes('已截断'), '★ 大文件对话框里标注了截断');
	assertTrue(dialogMsg.length < 20000, `对话框内容不超过 20KB（实际 ${dialogMsg.length} 字符）`);
}

// ============================================================
console.log('\n[7] 小文件降级时完整显示');
{
	const smallContent = '{"a":1}';
	const { fake } = makeFakeEda({ saveFile: 'throw' });

	let dialogMsg = '';
	const fake2 = {
		...fake,
		sys_Dialog: {
			showInformationMessage(msg: string) {
				dialogMsg = msg;
			},
		},
	};

	await withFakeEda(fake2, () =>
		exportTextFile(smallContent, 'small.json', 'application/json', '快照'));

	assertTrue(dialogMsg.includes('{"a":1}'), '★ 小文件完整显示内容');
	assertTrue(!dialogMsg.includes('已截断'), '没有截断提示');
}

// ============================================================
console.log('\n[8] 代码里不再依赖 getDocumentsPath 拼路径');
{
	const fs = await import('node:fs');
	const path = await import('node:path');
	const srcPath = path.join(process.cwd(), 'src', 'index.ts');

	if (!fs.existsSync(srcPath)) {
		console.log('    找不到 src/index.ts，跳过');
	}
	else {
		const src = fs.readFileSync(srcPath, 'utf8');

		// 应该有 exportTextFile 调用
		const hasExportFn = src.includes('exportTextFile(');
		assertTrue(hasExportFn, '★ index.ts 用了 exportTextFile');

		// 不应该再有「拼 docPath + saveFileToFileSystem」的旧逻辑
		// （允许出现在注释里，但不允许在代码里）
		const codeLines = src.split('\n').filter(l => !l.trim().startsWith('//'));
		const oldPattern = codeLines.some(
			l => l.includes('saveFileToFileSystem') && l.includes('docPath'),
		);
		assertTrue(!oldPattern, '★ 不再用 docPath 拼路径（这是原 bug）');
	}
}

console.log('\n' + '='.repeat(70));
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
