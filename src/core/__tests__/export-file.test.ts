/**
 * 导出功能回归测试
 *
 * ## 这个测试防的是什么
 *
 * 用户反馈菜单 ⑧（导出 IR Drop 报告）和 ⑪（导出板级快照）都报
 * 「无法确定文档目录」。
 *
 * 实测根因（EDA v4.1.117，全在线模式）：
 *
 *   getDocumentsPath()  → ''（空字符串）
 *   getEdaPath()        → ''
 *   getLibrariesPaths() → throw「非全离线客户端环境无法调用本接口」
 *   getProjectsPaths()  → throw「非半、全离线客户端环境无法调用本接口」
 *
 * 但继续探测发现 **`saveFileToFileSystem` 在特定目录是可用的**：
 *
 *   ✓ C:/Users/<user>/Documents/
 *   ✓ C:/Users/<user>/Downloads/
 *   ✓ C:/Users/<user>/AppData/Local/Temp/
 *   ✓ C:/Windows/Temp/
 *   ✗ C:/Users/<user>/Desktop/
 *   ✗ D:/tmp/
 *
 * 所以修复是「自动探测可写目录」+ 三级降级链。
 */

import { exportTextFile, resetWritableDirCache } from '../export-file';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

/**
 * 造一个假的 eda 环境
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
	resetWritableDirCache();
	try {
		return await fn();
	}
	finally {
		g.eda = prev;
		resetWritableDirCache();
	}
}

console.log(`\n${'='.repeat(70)}`);
console.log('导出功能回归测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 首选 saveFile（系统「另存为」对话框）→ 不再看 document 是否存在');
{
	const { fake, calls } = makeFakeEda({ saveFile: 'ok', saveFileToFileSystem: 'ok' });

	const r = await withFakeEda(fake, () =>
		exportTextFile('# 测试报告', 'report.md', 'text/markdown', '诊断报告'));

	// ★ 2026-12-21：EDA 扩展沙箱里 document 也是 undefined，
	//   旧逻辑 `typeof document !== 'undefined'` 会把 saveFile 永久跳过。
	//   现在无条件先试 saveFile（会弹原生另存为窗口）。
	assertEqual(r.method, 'saveFile', '★ 首选 saveFile（系统保存框）');
	assertTrue(calls.includes('saveFile'), '调用了 saveFile');
	assertTrue(!calls.includes('saveFileToFileSystem'), '成功时不写虚拟文件系统');
	assertTrue(r.message.includes('report.md'), '提示里含文件名');
}

// ============================================================
console.log('\n[2] 全在线模式：docPath 为空时仍能靠探测落盘');
{
	const { fake, calls } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'ok',
		docPath: '', // ★ 全在线模式的真实情况：官方目录为空
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	// ★ 关键：即使 getDocumentsPath() 返回空，也能靠探测找到可写目录
	assertEqual(r.method, 'fileSystem', '★ 空 docPath 时仍能落盘（靠探测）');
	assertTrue(calls.includes('getDocumentsPath'), '试过官方文档目录');
	assertTrue(calls.includes('saveFileToFileSystem'), '用 saveFileToFileSystem 落盘');
	assertTrue(!!r.savedPath, '返回了实际保存路径');
}

// ============================================================
console.log('\n[3] 所有目录都不可写 → 降级到手动复制');
{
	const { fake, calls } = makeFakeEda({
		saveFile: 'throw',
		saveFileToFileSystem: 'false', // 所有目录都写不进去
		docPath: '',
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	assertEqual(r.method, 'clipboard-fallback', '★ 无可写目录时降级到手动复制');
	assertTrue(calls.includes('showInformationMessage'), '弹出了内容对话框');
	assertTrue(r.message.includes('手动复制'), '提示里说明要手动复制');
}

// ============================================================
console.log('\n[4] 所有方式都抛异常 → 仍然返回手动复制（不抛异常）');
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
		saveFileToFileSystem: 'false',
		docPath: 'C:/Users/test/Documents/',
	});

	const r = await withFakeEda(fake, () =>
		exportTextFile('内容', 'x.md', 'text/markdown', '报告'));

	assertEqual(r.method, 'clipboard-fallback', '★ 返回 false 时也降级');
}

// ============================================================
console.log('\n[6] 大文件降级时不把全文塞进对话框');
{
	const bigContent = 'x'.repeat(50000); // 50KB
	const { fake } = makeFakeEda({ saveFile: 'throw', saveFileToFileSystem: 'false' });

	let dialogMsg = '';
	fake.sys_Dialog.showInformationMessage = (msg: string) => {
		dialogMsg = msg;
	};

	await withFakeEda(fake, () =>
		exportTextFile(bigContent, 'big.json', 'application/json', '快照'));

	assertTrue(dialogMsg.includes('已截断'), '★ 大文件对话框里标注了截断');
	assertTrue(dialogMsg.length < 20000, `对话框内容不超过 20KB（实际 ${dialogMsg.length} 字符）`);
}

// ============================================================
console.log('\n[7] 小文件降级时完整显示');
{
	const smallContent = '{"a":1}';
	const { fake } = makeFakeEda({ saveFile: 'throw', saveFileToFileSystem: 'false' });

	let dialogMsg = '';
	fake.sys_Dialog.showInformationMessage = (msg: string) => {
		dialogMsg = msg;
	};

	await withFakeEda(fake, () =>
		exportTextFile(smallContent, 'small.json', 'application/json', '快照'));

	assertTrue(dialogMsg.includes('{"a":1}'), '★ 小文件完整显示内容');
	assertTrue(!dialogMsg.includes('已截断'), '没有截断提示');
}

// ============================================================
console.log('\n[8] 可写目录探测有缓存（不会每次都试写）');
{
	// saveFile 抛错 → 才会走 fileSystem 探测路径（测试缓存）
	const { fake, calls } = makeFakeEda({ saveFile: 'throw', saveFileToFileSystem: 'ok', docPath: '' });

	await withFakeEda(fake, async () => {
		await exportTextFile('a', 'a.md', 'text/markdown', 'A');
		const firstCount = calls.filter(c => c === 'saveFileToFileSystem').length;

		await exportTextFile('b', 'b.md', 'text/markdown', 'B');
		const secondCount = calls.filter(c => c === 'saveFileToFileSystem').length;

		console.log(`    第一次 ${firstCount} 次调用，第二次累计 ${secondCount} 次`);
		// 第二次应该只多 1 次（真正写入），不重复探测
		assertTrue(
			secondCount - firstCount <= 1,
			`★ 第二次没有重复探测（多 ${secondCount - firstCount} 次）`,
		);
	});
}

// ============================================================
console.log('\n[9] 代码里不再依赖 getDocumentsPath 拼路径');
{
	const fs = await import('node:fs');
	const path = await import('node:path');
	const srcPath = path.join(process.cwd(), 'src', 'index.ts');

	if (!fs.existsSync(srcPath)) {
		console.log('    找不到 src/index.ts，跳过');
	}
	else {
		const src = fs.readFileSync(srcPath, 'utf8');

		assertTrue(src.includes('exportTextFile('), '★ index.ts 用了 exportTextFile');

		// 不应该再有「拼 docPath + saveFileToFileSystem」的旧逻辑
		const codeLines = src.split('\n').filter(l => !l.trim().startsWith('//'));
		const oldPattern = codeLines.some(
			l => l.includes('saveFileToFileSystem') && l.includes('docPath'),
		);
		assertTrue(!oldPattern, '★ 不再用 docPath 拼路径（这是原 bug）');
	}
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
