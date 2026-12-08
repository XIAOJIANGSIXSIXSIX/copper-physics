/**
 * Copper Physics · 铜箔电学仿真
 *
 * 三层架构：
 *   L1 诊断层   —— 立即可用的真实价值。发现"命令成功但物理结果错"的问题。
 *                  即使仿真做不成，这一层也能直接用在下块板子上。
 *   L2 物理层   —— IR Drop / 电流密度 / 回流路径。创造原本不存在的信息。
 *   L3 预算层   —— 从规格书/AI 提取电流，喂给 L2。
 *
 * 入口只做编排，算法都在 core/ 下（不依赖 eda 对象，可单测）。
 */

import extensionConfig from '../extension.json' with { type: 'json' };
import { captureBoard } from './core/snapshot';
import {
	runDiagnostics,
	isPowerNet,
	isGroundNet,
	type DiagnosticReport,
	type Severity,
} from './core/diagnostics';
import { solveIRDrop, type IRSolveResult } from './core/ir';
import type { BoardSnapshot } from './core/types';

/** 缓存最近一次快照，避免重复读取（读一遍板子约 400ms） */
let cachedSnapshot: BoardSnapshot | null = null;
let cachedReport: DiagnosticReport | null = null;

export function activate(_status?: string, _arg?: string): void {
	// 激活时不做事，等用户主动触发
}

export function about(): void {
	eda.sys_Dialog.showInformationMessage(
		`Copper Physics v${extensionConfig.version}\n\n` +
			`在编辑器内分析 PCB 铜箔的电学行为。\n\n` +
			`L1 诊断：去耦距离 / 铺铜填充 / 层冲突 / 网络割裂\n` +
			`L2 仿真：IR Drop / 电流密度 / 回流路径`,
		'关于 Copper Physics',
	);
}

/** 统一的进度提示 */
function progress(pct: number, text: string): void {
	try {
		eda.sys_LoadingAndProgressBar?.showProgressBar?.(pct, text);
	} catch {
		/* 进度条不可用不影响主流程 */
	}
}

/** 关闭进度提示
 *
 * 注意：平台没有 hideProgressBar，把进度设到 100 即为完成态。
 */
function hideProgress(): void {
	try {
		eda.sys_LoadingAndProgressBar?.showProgressBar?.(100, '完成');
	} catch {
		/* 忽略 */
	}
}

/**
 * 快速扫描 —— 主入口
 *
 * 读板 + 跑 L1 诊断 + 显示结果
 */
export async function quickScan(): Promise<void> {
	try {
		progress(5, '读取板级数据...');
		const snapshot = await captureBoard((stage, pct) => {
			progress(5 + pct * 0.6, stage);
		});
		cachedSnapshot = snapshot;

		progress(70, '运行诊断...');
		const report = runDiagnostics(snapshot);
		cachedReport = report;

		progress(95, '整理结果...');
		const text = buildReportText(snapshot, report);

		hideProgress();
		eda.sys_Dialog.showInformationMessage(text, 'Copper Physics · 诊断报告');
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(
			`扫描失败：\n${String(e)}\n\n如果反复失败，请把这条信息反馈给开发者。`,
			'错误',
		);
	}
}

/** 只看严重问题 */
export async function showErrorsOnly(): Promise<void> {
	const { snapshot, report } = await ensureAnalyzed();
	if (!snapshot || !report) return;

	const errors = report.findings.filter((f) => f.severity === 'error');
	if (errors.length === 0) {
		eda.sys_Dialog.showInformationMessage(
			`✓ 没有发现 ERROR 级问题。\n\n（共 ${report.findings.length} 条提示）`,
			'只查严重问题',
		);
		return;
	}
	eda.sys_Dialog.showInformationMessage(
		formatFindings(errors, '仅显示 ERROR 级问题'),
		`严重问题 ${errors.length} 条`,
	);
}

/** 定位到某条问题涉及的对象 */
export async function jumpToFindings(): Promise<void> {
	const { snapshot, report } = await ensureAnalyzed();
	if (!snapshot || !report || report.findings.length === 0) {
		eda.sys_Dialog.showInformationMessage('没有可定位的问题，请先运行扫描。', '提示');
		return;
	}

	// 用原生单选对话框列出问题
	// 签名：showSelectDialog(options, beforeContent, afterContent, title, defaultOption, multiple, callbackFn)
	const options = report.findings.map(
		(f, i) => `${i + 1}. [${f.severity.toUpperCase()}] ${f.title}`,
	);

	try {
		eda.sys_Dialog.showSelectDialog(
			options,
			undefined,
			undefined,
			'选择要定位的问题',
			undefined,
			false,
			(value: string) => {
				const idx = options.indexOf(value);
				if (idx < 0) return;
				const f = report.findings[idx];
				if (f.position) {
					eda.pcb_Document.navigateToCoordinates?.(f.position.x, f.position.y);
				} else {
					eda.sys_Dialog.showInformationMessage(
						`这条问题没有具体坐标（涉及对象：${f.targets.join(', ')}）。\n\n可用「扫描当前板」看完整说明。`,
						'无坐标',
					);
				}
			},
		);
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(`定位功能不可用：${String(e)}`, '提示');
	}
}

/** 导出 Markdown 报告 */
export async function exportReport(): Promise<void> {
	const { snapshot, report } = await ensureAnalyzed();
	if (!snapshot || !report) return;

	try {
		const md = buildMarkdownReport(snapshot, report);
		const file = new File([md], `copper-physics-${Date.now()}.md`, {
			type: 'text/markdown',
		});
		const docPath = await eda.sys_FileSystem.getDocumentsPath?.();
		if (!docPath) {
			eda.sys_Dialog.showInformationMessage('无法确定文档目录', '导出失败');
			return;
		}
		// saveFileToFileSystem 返回 Promise<boolean>，必须 await
		const ok = await eda.sys_FileSystem.saveFileToFileSystem(`${docPath}/`, file);
		if (ok) {
			eda.sys_Dialog.showInformationMessage(`报告已导出到：\n${docPath}`, '导出成功');
		} else {
			eda.sys_Dialog.showInformationMessage(
				`导出失败（可能已存在同名文件，请重试）`,
				'导出失败',
			);
		}
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(`导出失败：${String(e)}`, '错误');
	}
}

/** 打开 IFrame 面板 */
export async function openPhysicsPanel(): Promise<void> {
	try {
		// isIFrameAlreadyExist 返回 Promise<boolean>，必须 await
		const exists = await eda.sys_IFrame.isIFrameAlreadyExist?.('copperPhysicsPanel');
		if (exists) {
			eda.sys_IFrame.showIFrame?.('copperPhysicsPanel');
			return;
		}
		eda.sys_IFrame.openIFrame('/iframe/index.html', 900, 640, 'copperPhysicsPanel', {
			title: 'Copper Physics',
		});
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(
			`打开面板失败：${String(e)}\n\n可先用「快速扫描」完成同样的事。`,
			'提示',
		);
	}
}

/** 确保已经分析过（用缓存，避免重复读板） */
async function ensureAnalyzed(): Promise<{
	snapshot: BoardSnapshot | null;
	report: DiagnosticReport | null;
}> {
	// 缓存 5 分钟内有效
	const FRESH_MS = 5 * 60 * 1000;
	if (
		cachedSnapshot &&
		cachedReport &&
		Date.now() - cachedSnapshot.timestamp < FRESH_MS
	) {
		return { snapshot: cachedSnapshot, report: cachedReport };
	}

	try {
		progress(10, '读取板级数据...');
		const snapshot = await captureBoard((stage, pct) => progress(10 + pct * 0.6, stage));
		progress(75, '运行诊断...');
		const report = runDiagnostics(snapshot);
		hideProgress();
		cachedSnapshot = snapshot;
		cachedReport = report;
		return { snapshot, report };
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(`分析失败：${String(e)}`, '错误');
		return { snapshot: null, report: null };
	}
}

/**
 * IR Drop 分析
 *
 * 让用户选网络 + 输入电流，然后跑仿真。
 *
 * 为什么让用户手工输入电流：
 *   PCB 数据里没有电流信息。审计明确指出"器件功耗数据不可得"，
 *   所以只能靠用户输入或后续从规格书提取。
 *   这一版先做手工输入，把链路跑通。
 */
export async function analyzeIRDrop(): Promise<void> {
	// 1. 先拿到板数据
	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	// 2. 找出所有电源网络
	const powerNets = new Set<string>();
	for (const p of snapshot.pads) {
		if (p.net && isPowerNet(p.net) && !isGroundNet(p.net)) powerNets.add(p.net);
	}

	if (powerNets.size === 0) {
		eda.sys_Dialog.showInformationMessage(
			'没有找到电源网络（网络名需包含 3V3 / VBAT / VBUS / VCC 等）',
			'无法分析',
		);
		return;
	}

	const netList = [...powerNets].sort();

	// 3. 让用户选网络
	eda.sys_Dialog.showSelectDialog(
		netList,
		'选择要分析压降的电源网络',
		undefined,
		'IR Drop 分析',
		undefined,
		false,
		async (net: string) => {
			// 4. 让用户输入电流
			// 签名：showInputDialog(beforeContent, afterContent, title, type, value, otherProperty, callbackFn)
			eda.sys_Dialog.showInputDialog(
				`请输入 ${net} 网络的总电流（单位 A，例如 0.1 表示 100mA）`,
				undefined,
				'IR Drop 分析',
				'number',
				0.1,
				{ min: 0.001, max: 10, step: 0.01 },
				async (input: any) => {
					const currentA = Number(input);
					if (!Number.isFinite(currentA) || currentA <= 0) {
						eda.sys_Dialog.showInformationMessage('电流必须是正数', '输入无效');
						return;
					}

					// 5. 跑仿真
					try {
						progress(5, '准备仿真...');
						const result = await solveIRDrop(snapshot, {
							net,
							gridMil: 7.87, // 0.2mm
							currentA,
							onProgress: async (stage, pct) => {
								progress(pct, stage);
								// 让出主线程，避免界面卡死
								await new Promise((r) => setTimeout(r, 0));
							},
						});
						hideProgress();

						lastIRResult = result;
						eda.sys_Dialog.showInformationMessage(
							buildIRReport(result),
							'IR Drop 分析结果',
						);
					} catch (e) {
						hideProgress();
						eda.sys_Dialog.showInformationMessage(
							`仿真失败：${String(e)}`,
							'错误',
						);
					}
				},
			);
		},
	);
}

/** 缓存最近一次 IR 结果，供导出用 */
let lastIRResult: IRSolveResult | null = null;

/** 生成 IR Drop 报告文本 */
function buildIRReport(r: IRSolveResult): string {
	if (!r.ok) {
		return `分析失败：${r.error}\n\n${r.warnings.join('\n')}`;
	}

	const L: string[] = [];
	L.push(`网络 ${r.net}  @  ${r.currentA} A`);
	L.push('');
	L.push('压降');
	L.push(`  ${(r.maxDropV * 1000).toFixed(2)} mV  （占总压 ${r.dropPercent.toFixed(3)}%）`);
	L.push(`  等效电阻 ${(r.resistanceOhm * 1000).toFixed(2)} mΩ`);
	L.push('');
	L.push('路径');
	L.push(`  源 ${r.sources.join(', ')}`);
	L.push(`  汇 ${r.sinks.join(', ')}`);
	L.push('');
	L.push('栅格');
	L.push(`  ${r.gridInfo.nx}×${r.gridInfo.ny} = ${r.gridInfo.totalNodes} 节点`);
	L.push(`  铜节点 ${r.gridInfo.copperNodes}，边长 ${r.gridInfo.gridMil}mil`);
	L.push('求解');
	L.push(`  ${r.solverInfo.iterations} 次迭代，${r.solverInfo.solveMs}ms`);
	L.push(`  残差 ${r.solverInfo.residual.toExponential(2)}，${r.solverInfo.converged ? '已收敛' : '未收敛'}`);

	if (r.warnings.length > 0) {
		L.push('');
		L.push('提示');
		for (const w of r.warnings) L.push(`  · ${w}`);
	}

	L.push('');
	L.push('注：精度约 1%（0.2mm 栅格），用于相对判断而非精密仿真。');

	return L.join('\n');
}

/** 导出 IR Drop 报告 */
export async function exportIRReport(): Promise<void> {
	if (!lastIRResult) {
		eda.sys_Dialog.showInformationMessage(
			'还没有 IR Drop 结果。请先运行「IR Drop 分析」。',
			'提示',
		);
		return;
	}

	const r = lastIRResult;
	const L: string[] = [];
	L.push('# IR Drop 分析报告');
	L.push('');
	L.push(`生成时间：${new Date().toLocaleString()}`);
	L.push('');
	L.push('| 项 | 值 |');
	L.push('|---|---|');
	L.push(`| 网络 | ${r.net} |`);
	L.push(`| 电流 | ${r.currentA} A |`);
	L.push(`| 最大压降 | ${(r.maxDropV * 1000).toFixed(3)} mV |`);
	L.push(`| 压降占比 | ${r.dropPercent.toFixed(3)}% |`);
	L.push(`| 等效电阻 | ${(r.resistanceOhm * 1000).toFixed(3)} mΩ |`);
	L.push(`| 源 | ${r.sources.join(', ')} |`);
	L.push(`| 汇 | ${r.sinks.join(', ')} |`);
	L.push(`| 栅格 | ${r.gridInfo.nx}×${r.gridInfo.ny} (${r.gridInfo.gridMil}mil) |`);
	L.push(`| 铜节点 | ${r.gridInfo.copperNodes} |`);
	L.push(`| 迭代次数 | ${r.solverInfo.iterations} |`);
	L.push(`| 求解耗时 | ${r.solverInfo.solveMs} ms |`);
	L.push(`| 收敛 | ${r.solverInfo.converged ? '是' : '否'} |`);
	L.push('');
	if (r.warnings.length > 0) {
		L.push('## 提示');
		L.push('');
		for (const w of r.warnings) L.push(`- ${w}`);
	}
	L.push('');
	L.push('---');
	L.push('');
	L.push('*由 Copper Physics 生成。精度约 1%（0.2mm 栅格）。*');

	try {
		const md = L.join('\n');
		const file = new File([md], `ir-drop-${r.net}-${Date.now()}.md`, {
			type: 'text/markdown',
		});
		const docPath = await eda.sys_FileSystem.getDocumentsPath?.();
		if (!docPath) {
			eda.sys_Dialog.showInformationMessage('无法确定文档目录', '导出失败');
			return;
		}
		const ok = await eda.sys_FileSystem.saveFileToFileSystem(`${docPath}/`, file);
		eda.sys_Dialog.showInformationMessage(
			ok ? `报告已导出到：\n${docPath}` : '导出失败（可能已存在同名文件）',
			ok ? '导出成功' : '导出失败',
		);
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(`导出失败：${String(e)}`, '错误');
	}
}

/** 控制台输出的报告文本 */
function buildReportText(s: BoardSnapshot, r: DiagnosticReport): string {
	const L: string[] = [];

	// 结论先行
	if (r.counts.error > 0) {
		L.push(`发现 ${r.counts.error} 个必须修的问题`);
	} else if (r.counts.warning > 0) {
		L.push(`没有严重问题，${r.counts.warning} 条建议关注`);
	} else {
		L.push(`✓ 未发现结构性问题`);
	}
	L.push('');

	// 统计
	L.push(
		`器件 ${s.components.length} · 焊盘 ${s.pads.length} · 走线 ${s.traces.length} · ` +
			`过孔 ${s.vias.length} · 铺铜 ${s.pours.length}/${s.pours.filter((p) => p.hasFill).length} 有实铜`,
	);
	L.push(`诊断耗时 ${r.durationMs}ms`);
	L.push('');

	// 问题列表（最多显示 10 条）
	const shown = r.findings.slice(0, 10);
	if (shown.length > 0) {
		L.push(formatFindings(shown, '问题清单'));
	}
	if (r.findings.length > shown.length) {
		L.push('');
		L.push(`...还有 ${r.findings.length - shown.length} 条，用「导出报告」看完整清单`);
	}

	// 数据质量警告
	if (s.warnings.length > 0) {
		L.push('');
		L.push(`⚠ 数据读取警告 ${s.warnings.length} 条（结果可能不准）：`);
		for (const w of s.warnings.slice(0, 4)) L.push(`  · ${w}`);
	}

	return L.join('\n');
}

/** 格式化一组发现 */
function formatFindings(findings: DiagnosticReport['findings'], title: string): string {
	const L: string[] = [title, ''];
	const marks: Record<Severity, string> = { error: '✗', warning: '!', info: '·' };
	for (const f of findings) {
		L.push(`${marks[f.severity]} ${f.title}`);
		if (f.measured || f.expected) {
			L.push(`    实测 ${f.measured ?? '-'} / 期望 ${f.expected ?? '-'}`);
		}
		L.push(`    修法：${f.fix}`);
		L.push('');
	}
	return L.join('\n');
}

/** Markdown 报告 */
function buildMarkdownReport(s: BoardSnapshot, r: DiagnosticReport): string {
	const L: string[] = [];
	L.push('# Copper Physics 诊断报告');
	L.push('');
	L.push(`生成时间：${new Date(s.timestamp).toLocaleString()}`);
	if (s.projectName) L.push(`工程：${s.projectName}`);
	L.push('');
	L.push(`## 结论`);
	L.push('');
	L.push(`- 严重问题 **${r.counts.error}** 条`);
	L.push(`- 建议关注 **${r.counts.warning}** 条`);
	L.push(`- 提示 **${r.counts.info}** 条`);
	L.push('');
	L.push(`## 板级统计`);
	L.push('');
	L.push('| 项 | 值 |');
	L.push('|---|---|');
	L.push(`| 器件 | ${s.components.length} |`);
	L.push(`| 焊盘 | ${s.pads.length} |`);
	L.push(`| 走线 | ${s.traces.length} |`);
	L.push(`| 过孔 | ${s.vias.length} |`);
	L.push(`| 铺铜 | ${s.pours.length}（${s.pours.filter((p) => p.hasFill).length} 有实铜） |`);
	L.push(`| 铜层 | ${s.copperLayers.length} |`);
	L.push('');

	if (r.findings.length > 0) {
		L.push('## 问题清单');
		L.push('');
		for (const f of r.findings) {
			L.push(`### ${f.severity === 'error' ? '✗' : f.severity === 'warning' ? '!' : '·'} ${f.title}`);
			L.push('');
			L.push(`- **规则**：\`${f.ruleId}\``);
			if (f.measured) L.push(`- **实测**：${f.measured}`);
			if (f.expected) L.push(`- **期望**：${f.expected}`);
			if (f.targets.length > 0) L.push(`- **涉及**：${f.targets.join(', ')}`);
			L.push(`- **原因**：${f.detail}`);
			L.push(`- **修法**：${f.fix}`);
			L.push('');
		}
	}

	if (s.warnings.length > 0) {
		L.push('## 数据质量警告');
		L.push('');
		for (const w of s.warnings) L.push(`- ${w}`);
		L.push('');
	}

	L.push('---');
	L.push('');
	L.push('*由 Copper Physics 生成。L1 诊断层已启用；IR Drop 仿真（L2）开发中。*');
	return L.join('\n');
}
