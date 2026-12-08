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
import { solveMultiLayerIRDrop, type MultiLayerResult } from './core/multi-ir';
import { buildHeatmapPayload, buildCurrentHeatmapPayload, type HeatmapPayload } from './core/heatmap';
import { computeCurrentDensity, estimateTemperatureRise, type CurrentDensityResult } from './core/current';
import { computeCurrentBudget, formatCurrentBudget } from './core/current-budget';
import { serializeSnapshot } from './core/snapshot-io';
import { yieldToEventLoop, safeDelay } from './core/async-util';
import { extractCopperPolygons, polygonsBounds } from './core/copper-extract';
import type { BoardSnapshot } from './core/types';

/** 缓存最近一次快照，避免重复读取（读一遍板子约 400ms） */
// cachedSnapshot / cachedReport 已迁移到 getState()（globalThis）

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

/**
 * 关闭进度提示
 *
 * ★ 这里踩过一个严重的坑，必须记住：
 *
 *   官方文档说「当进度达到 100 时，进度条将自动销毁」，
 *   所以早期版本用 showProgressBar(100, '完成') 来关闭。
 *
 *   但实测有问题：进度条是【全局单例】。如果之前的某次调用
 *   在中间某步抛异常/提前 return，没有走到 100，
 *   那个进度条会一直留在界面上：
 *     - 用户看到进度停在某个百分比不动
 *     - 整个编辑器的菜单都点不了（被灰色遮罩挡住）
 *     - 但功能其实已经执行完了（弹窗能出来）
 *
 *   这是「看起来卡死、实际已完成」的假象，极难排查。
 *
 *   正确做法：**显式调用 destroyProgressBar()**，不依赖自动销毁。
 */
function hideProgress(): void {
	try {
		eda.sys_LoadingAndProgressBar?.destroyProgressBar?.();
	} catch {
		/* 忽略 */
	}
}

/**
 * 开始一次操作 —— 先清掉可能残留的进度条
 *
 * 为什么需要：进度条是全局单例。上一次操作如果异常中断，
 * 会留下一个卡在中间状态的进度条遮罩，挡住整个界面。
 *
 * 每次操作开始时先 destroy 一次，确保从干净状态开始。
 */
function beginOperation(): void {
	try {
		eda.sys_LoadingAndProgressBar?.destroyProgressBar?.();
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
	beginOperation();
	// 先用最简路径确认扩展能跑通，再走完整流程
	try {
		progress(5, '读取板级数据...');
		console.log('[CopperPhysics] quickScan 开始');

		const snapshot = await captureBoard((stage, pct) => {
			console.log(`[CopperPhysics] 进度 ${pct}% ${stage}`);
			progress(5 + pct * 0.6, stage);
		});
		console.log(`[CopperPhysics] captureBoard 完成，焊盘 ${snapshot.pads.length}`);

		getState().snapshot = snapshot;

		progress(70, '运行诊断...');
		const report = runDiagnostics(snapshot);
		getState().report = report;
		console.log(`[CopperPhysics] 诊断完成，${report.findings.length} 条`);

		progress(95, '整理结果...');
		const text = buildReportText(snapshot, report);

		hideProgress();
		eda.sys_Dialog.showInformationMessage(text, 'Copper Physics · 诊断报告');
	} catch (e) {
		hideProgress();
		console.error('[CopperPhysics] quickScan 异常:', e);
		eda.sys_Dialog.showInformationMessage(
			`扫描失败：\n${String(e)}\n\n如果反复失败，请把这条信息反馈给开发者。`,
			'错误',
		);
	}
}

/**
 * 诊断模式 —— 逐步执行并把结果实时弹窗
 *
 * 用途：当扫描卡住时，用这个定位到底卡在哪一步。
 * 每一步都用 Promise.race 加超时，超时就把已经走过的步骤弹出来。
 */
export async function diagnosticScan(): Promise<void> {
	beginOperation();
	const log: string[] = [];
	const t0 = Date.now();

	const say = (msg: string) => {
		log.push(`[${Date.now() - t0}ms] ${msg}`);
	};

	/** 带超时的执行，超时返回 TIMEOUT 标记 */
	const step = async <T>(name: string, fn: () => Promise<T>, ms = 10000): Promise<T | 'TIMEOUT' | 'ERROR'> => {
		const s = Date.now();
		progress(0, `诊断：${name}`);
		try {
			// ⚠️ 不用 Promise.race + setTimeout 做超时 ——
			//    setTimeout 在 EDA invoke 环境里永不触发，超时保护无效。
			//    改为直接执行（诊断模式下用户能看到进度，不需要超时）
			const r = await fn();
			say(`${name}: ${r === 'TIMEOUT' ? `超时 ${Date.now() - s}ms` : `完成 ${Date.now() - s}ms`}`);
			return r;
		} catch (e) {
			say(`${name}: 异常 ${Date.now() - s}ms - ${String(e)}`);
			return 'ERROR';
		}
	};

	try {
		// 1. 文档类型
		await step('文档类型', async () => {
			const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
			say(`  documentType=${(d as any)?.documentType} title=${(d as any)?.title}`);
			return d;
		});

		// 2. 板框层
		await step('板框线', async () => {
			const l = await eda.pcb_PrimitiveLine.getAll(undefined, 11 as any);
			say(`  板框层线图元 ${(l as any)?.length ?? 0} 条`);
			return l;
		});

		// 3. 叠层
		await step('叠层', async () => {
			const s = await eda.pcb_Layer.getStackup();
			const layers = (s as any)?.layers;
			say(`  layers=${Array.isArray(layers) ? layers.length : 'not-array'} unit=${(s as any)?.unit}`);
			return s;
		});

		// 4. 走线
		await step('走线', async () => {
			const l = await eda.pcb_PrimitiveLine.getAll();
			say(`  走线 ${(l as any)?.length ?? 0} 条`);
			return l;
		}, 15000);

		// 5. 过孔
		await step('过孔', async () => {
			const v = await eda.pcb_PrimitiveVia.getAll();
			say(`  过孔 ${(v as any)?.length ?? 0} 个`);
			return v;
		});

		// 6. 器件
		await step('器件', async () => {
			const c = await eda.pcb_PrimitiveComponent.getAll();
			say(`  器件 ${(c as any)?.length ?? 0} 个`);
			return c;
		});

		// 7. 焊盘（逐个器件）
		await step(
			'焊盘',
			async () => {
				const comps = await eda.pcb_PrimitiveComponent.getAll();
				let total = 0;
				for (const c of (comps as any[]) ?? []) {
					const pins = await c.getAllPins?.();
					total += (pins as any[])?.length ?? 0;
				}
				say(`  焊盘 ${total} 个`);
				return total;
			},
			20000,
		);

		// 8. 铺铜
		await step('铺铜列表', async () => {
			const p = await eda.pcb_PrimitivePour.getAll();
			say(`  铺铜 ${(p as any)?.length ?? 0} 个`);
			return p;
		});

		// 9. 铺铜几何
		await step(
			'铺铜几何',
			async () => {
				const pours = await eda.pcb_PrimitivePour.getAll();
				let fills = 0;
				let rings = 0;
				for (const p of (pours as any[]) ?? []) {
					const region = await p.getCopperRegion?.();
					const fl = (region as any)?.getState_PourFills?.() ?? [];
					fills += fl.length;
					for (const f of fl) {
						const strict = (f as any)?.path?.getSourceStrictComplex?.() ?? [];
						rings += strict.length;
					}
				}
				say(`  fills=${fills} rings=${rings}`);
				return { fills, rings };
			},
			20000,
		);

		// 10. findPrimitives
		await step('findPrimitives', async () => {
			const page = await eda.pcb_Primitive.findPrimitives({
				types: ['Pad'] as any,
				limit: 500,
			} as any);
			say(`  items=${(page as any)?.items?.length ?? 0} hasMore=${(page as any)?.hasMore}`);
			return page;
		});

		hideProgress();
		eda.sys_Dialog.showInformationMessage(
			`诊断完成（${Date.now() - t0}ms）\n\n${log.join('\n')}`,
			'Copper Physics · 诊断结果',
		);
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(
			`诊断中断：${String(e)}\n\n已完成的步骤：\n${log.join('\n')}`,
			'诊断中断',
		);
	}
}

/**
 * 最简扫描 —— 完全不走 captureBoard，直接内联读数据
 *
 * 用于排查：如果这个能跑而 quickScan 卡住，说明问题在 captureBoard 内部。
 */
export async function minimalScan(): Promise<void> {
	beginOperation();
	const log: string[] = [];
	const t0 = Date.now();
	const say = (m: string) => log.push(`[${Date.now() - t0}ms] ${m}`);

	try {
		progress(10, '1/6 文档');
		const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		say(`文档 type=${(doc as any)?.documentType}`);

		progress(20, '2/6 器件');
		const comps = await eda.pcb_PrimitiveComponent.getAll();
		say(`器件 ${(comps as any[])?.length ?? 0}`);

		progress(40, '3/6 焊盘');
		let padCount = 0;
		const pads: any[] = [];
		for (const c of (comps as any[]) ?? []) {
			const pins = await c.getAllPins?.();
			for (const p of (pins as any[]) ?? []) {
				padCount++;
				pads.push({
					des: String(c.getState_Designator?.() ?? ''),
					padNum: String(p.getState_PadNumber?.() ?? ''),
					net: p.getState_Net?.() ?? '',
					x: Number(p.getState_X?.() ?? 0),
					y: Number(p.getState_Y?.() ?? 0),
				});
			}
		}
		say(`焊盘 ${padCount}`);

		progress(60, '4/6 走线');
		const lines = await eda.pcb_PrimitiveLine.getAll();
		say(`走线 ${(lines as any[])?.length ?? 0}`);

		progress(75, '5/6 过孔');
		const vias = await eda.pcb_PrimitiveVia.getAll();
		say(`过孔 ${(vias as any[])?.length ?? 0}`);

		progress(85, '6/6 铺铜');
		const pours = await eda.pcb_PrimitivePour.getAll();
		say(`铺铜 ${(pours as any[])?.length ?? 0}`);

		hideProgress();

		// 直接做最简单的去耦检查（不用 diagnostics.ts）
		const POWER = /3V3|VCC|VDD|VBAT|VBUS|VIN|VLED|LCD_VCC/i;
		const GND = /GND/i;
		const caps = new Set<string>();
		for (const p of pads) {
			if (/^C\d+$/i.test(p.des)) caps.add(p.des);
		}
		let decapFindings = 0;
		for (const capDes of caps) {
			const capPads = pads.filter((p) => p.des === capDes);
			const pwr = capPads.find((p) => p.net && POWER.test(p.net) && !GND.test(p.net));
			if (!pwr) continue;
			let nearest = Infinity;
			let nearestIc = '';
			for (const p of pads) {
				if (p.des === capDes) continue;
				if (p.net !== pwr.net) continue;
				const d = Math.hypot(p.x - pwr.x, p.y - pwr.y);
				if (d < nearest) {
					nearest = d;
					nearestIc = p.des;
				}
			}
			if (nearest > 100) {
				decapFindings++;
				say(`${capDes} 距 ${nearestIc} 的 ${pwr.net} 脚 ${Math.round(nearest)}mil`);
			}
		}
		say(`去耦超标 ${decapFindings} 条`);

		eda.sys_Dialog.showInformationMessage(
			`最简扫描完成（${Date.now() - t0}ms）\n\n` +
				`器件 ${(comps as any[])?.length ?? 0} / 焊盘 ${padCount} / 走线 ${(lines as any[])?.length ?? 0} / 过孔 ${(vias as any[])?.length ?? 0} / 铺铜 ${(pours as any[])?.length ?? 0}\n` +
				`去耦超标 ${decapFindings} 条\n\n` +
				log.join('\n'),
			'Copper Physics · 最简扫描',
		);
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(
			`最简扫描失败：${String(e)}\n\n${log.join('\n')}`,
			'错误',
		);
	}
}

/**
 * 电流预算 —— 从器件属性自动提取电流
 *
 * 为什么这个功能重要：IR Drop 一直需要用户手工输入电流，
 * 这是最大的实用障碍。而实测发现立创商城的器件属性里**直接带电流数据**：
 *
 *   ESP32-C6 模组   Send Current: 354mA
 *   LDO             Output Current: 500mA（★ 这是供电能力，不是耗电）
 *   加速度计        Standby Current: 500nA
 *   振动马达        Current Rating: 80mA
 *
 * 所以可以自动算，不需要 AI 读规格书。
 */
export async function showCurrentBudget(): Promise<void> {
	beginOperation();

	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	hideProgress();

	try {
		const budget = computeCurrentBudget(snapshot);
		const text = formatCurrentBudget(budget);

		// 如果提取到了数据，提示可以直接用于仿真
		let extra = '';
		const nets = [...budget.byNet.entries()].sort((a, b) => b[1] - a[1]);
		if (nets.length > 0) {
			const [topNet, topMA] = nets[0];
			extra =
				`\n\n最大负载网络：${topNet} = ${(topMA / 1000).toFixed(3)} A\n` +
				`可以直接用这个值跑 IR Drop（③ 或 ④ 菜单）。`;
		}

		eda.sys_Dialog.showInformationMessage(
			`${text}${extra}`,
			'Copper Physics · 电流预算',
		);
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(
			`电流预算计算失败：${String(e)}`,
			'错误',
		);
	}
}

/**
 * 只取严重问题 */
export async function showErrorsOnly(): Promise<void> {
	beginOperation();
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
	beginOperation();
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
			options[0], // 显式默认项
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
	beginOperation();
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

/**
 * 导出板级快照为 JSON
 *
 * 为什么需要：CLI 只能读 eprj3 文件，但有些工程（尤其是云端工程）
 * 不方便「另存为本地工程」。导出快照后就能用 CLI 分析：
 *
 *   node build/cli.mjs analyze exported-snapshot.json
 *
 * 也可以把快照发给别人复现问题。
 */
export async function exportSnapshot(): Promise<void> {
	beginOperation();

	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	hideProgress();

	try {
		// 先问用户要完整还是精简
		eda.sys_Dialog.showSelectDialog(
			['完整（含铺铜几何，可跑 IR Drop）', '精简（去掉铺铜几何，只跑诊断）'],
			'选择导出内容',
			'精简模式体积更小，但 IR Drop 需要铺铜几何',
			'导出板级快照',
			'完整（含铺铜几何，可跑 IR Drop）',
			false,
			(choice: string) => {
				if (!choice || typeof choice !== 'string') return;

				void safeDelay(60).then(() => doExportSnapshot(snapshot, choice.startsWith('精简')));
			},
		);
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(`导出失败：${String(e)}`, '错误');
	}
}

/** 实际执行快照导出 */
async function doExportSnapshot(snapshot: BoardSnapshot, compact: boolean): Promise<void> {
	try {
		const json = serializeSnapshot(snapshot, { compact });
		const sizeKB = Math.round(json.length / 1024);

		const name = `copper-physics-snapshot-${Date.now()}.json`;
		const file = new File([json], name, { type: 'application/json' });

		const docPath = await eda.sys_FileSystem.getDocumentsPath?.();
		if (!docPath) {
			eda.sys_Dialog.showInformationMessage('无法确定文档目录', '导出失败');
			return;
		}

		const ok = await eda.sys_FileSystem.saveFileToFileSystem(`${docPath}/`, file);

		if (ok) {
			eda.sys_Dialog.showInformationMessage(
				`快照已导出（${sizeKB}KB）\n\n` +
					`路径：${docPath}\n` +
					`文件名：${name}\n\n` +
					`用 CLI 分析：\n` +
					`  node build/cli.mjs analyze "${docPath}/${name}"\n` +
					`  node build/cli.mjs ir "${docPath}/${name}" -n 3V3 -i 0.5\n\n` +
					`也可以把这个文件发给别人复现问题。`,
				'导出成功',
			);
		} else {
			eda.sys_Dialog.showInformationMessage(
				'导出失败（可能已存在同名文件，请重试）',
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
		getState().snapshot &&
		getState().report &&
		Date.now() - getState().snapshot!.timestamp < FRESH_MS
	) {
		// ★ 缓存命中也要清进度条：
		//   如果上一次操作留下了遮罩，这里不清就会一直挡着对话框。
		hideProgress();
		return { snapshot: getState().snapshot, report: getState().report };
	}

	try {
		progress(10, '读取板级数据...');
		const snapshot = await captureBoard((stage, pct) => progress(10 + pct * 0.6, stage));
		progress(75, '运行诊断...');
		const report = runDiagnostics(snapshot);
		hideProgress();
		getState().snapshot = snapshot;
		getState().report = report;
		return { snapshot, report };
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(`分析失败：${String(e)}`, '错误');
		return { snapshot: null, report: null };
	} finally {
		// ★ 无论成功失败，都保证进度条被销毁。
		//   进度条是全局单例，残留的遮罩会让后续所有对话框都点不动。
		hideProgress();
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
	beginOperation();
	// 1. 先拿到板数据
	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	// ★ 关键：弹对话框之前必须确保进度条遮罩已销毁
	//
	// 进度条的灰色遮罩会盖住对话框，导致"对话框出现了但点不动"。
	// 这个 bug 极难排查：视觉上对话框在前台，但点击被遮罩吃掉了。
	//
	// ensureAnalyzed 内部虽然有 hideProgress()，但缓存命中的路径、
	// 或 captureBoard 内部异常被吞的路径，都可能漏掉。
	// 所以在每个弹框前强制清一次，成本为零。
	hideProgress();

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

	// ★ 弹框前强制清掉进度条遮罩，否则对话框会出现但点不动
	hideProgress();

	// 3. 让用户选网络
	//
	// ⚠️ 三个关键点（都踩过坑）：
	//
	//  1. defaultOption 必须显式传第一项，不能传 undefined。
	//     文档说"未指定时默认值为第一项"，但实测传 undefined 会让
	//     「确认」按钮处于未选择状态而点不动。
	//
	//  2. 回调的 value 在用户点「取消/叉」时是 undefined，必须防住。
	//
	//  3. **不能在回调里同步弹下一个对话框**。
	//     实测在 showSelectDialog 的回调里立刻调 showInputDialog，
	//     第二个框会被丢弃或与正在关闭的第一个框冲突。
	//     必须用 setTimeout(0) 让当前对话框先完成关闭流程。
	eda.sys_Dialog.showSelectDialog(
		netList,
		'选择要分析压降的电源网络',
		undefined,
		'IR Drop 分析',
		netList[0], // 显式默认项，确保「确认」可点
		false,
		(net: string) => {
			// 用户点了取消/关闭，静默返回
			if (!net || typeof net !== 'string' || !netList.includes(net)) {
				return;
			}

			// ★ 延迟到下一个事件循环，让选择框先关干净
			void safeDelay(50).then(() => askCurrentAndSolve(net));
		},
	);
}

/**
 * 第二步：问电流，然后跑求解
 *
 * 抽成独立函数有两个原因：
 *  1. 让「选择框关闭 → 弹输入框」之间能插入 setTimeout 延迟
 *  2. 避免深层嵌套回调，逻辑更清晰
 */
function askCurrentAndSolve(net: string): void {
	eda.sys_Dialog.showInputDialog(
		`请输入 ${net} 网络的总电流（单位 A，例如 0.1 表示 100mA）`,
		'典型值：传感器板 0.05~0.2A，带屏带无线 0.3~0.8A',
		'IR Drop 分析',
		'number',
		0.1,
		{ min: 0.001, max: 20, step: 0.01 },
		(value: any) => {
			// 用户点了取消，value 为 undefined
			if (value === undefined || value === null || value === '') return;

			const currentA = Number(value);
			if (!Number.isFinite(currentA) || currentA <= 0) {
				eda.sys_Dialog.showInformationMessage('电流必须是正数', '输入无效');
				return;
			}

			void runIRSolve(net, currentA);
		},
	);
}

/** 第三步：真正跑 IR Drop 求解 */
async function runIRSolve(net: string, currentA: number): Promise<void> {
	const snapshot = getState().snapshot;
	if (!snapshot) {
		eda.sys_Dialog.showInformationMessage('板级数据已失效，请重新扫描', '提示');
		return;
	}

	try {
		beginOperation();
		progress(5, '准备仿真...');
		const result = await solveIRDrop(snapshot, {
			net,
			gridMil: 7.87, // 0.2mm
			currentA,
			onProgress: async (stage, pct) => {
				progress(pct, stage);
				// ⚠️ 不用 setTimeout —— 它在 EDA invoke 环境里永不触发（实测）
				await yieldToEventLoop();
			},
		});
		hideProgress();

		getState().irResult = result;

		// 热力图数据准备好（供 IFrame 用）
		if (result.ok && result.grid) {
			const payload = buildHeatmapPayload(result, result.grid);
			await publishHeatmap(payload);
		}

		const msg = buildIRReport(result);
		eda.sys_Dialog.showInformationMessage(
			result.ok ? `${msg}\n\n热力图已就绪，可运行「⑥ 查看热力图」。` : msg,
			'IR Drop 分析结果',
		);
	} catch (e) {
		hideProgress();
		eda.sys_Dialog.showInformationMessage(`仿真失败：${String(e)}`, '错误');
	}
}

/**
 * 状态容器 —— 挂在 globalThis 上，而不是模块级变量
 *
 * ★ 为什么必须这样：
 *   扩展的菜单回调可能被平台重新绑定到新的闭包，
 *   模块级变量在不同菜单调用之间【不保证共享】。
 *   实测：③ 跑完设了 lastIRResult，点 ⑥ 查看热力图时它变成 null。
 *
 *   globalThis 是真正跨调用持久的（已实测验证：count 从 1 递增到 3）。
 *   所以把所有跨菜单共享的状态都挂在上面。
 */
interface CPState {
	irResult: IRSolveResult | null;
	heatmap: HeatmapPayload | null;
	currentResult: CurrentDensityResult | null;
	multiResult: MultiLayerResult | null;
	snapshot: BoardSnapshot | null;
	report: DiagnosticReport | null;
}

const STATE_KEY = '__copperPhysicsState__';

function getState(): CPState {
	const g = globalThis as any;
	if (!g[STATE_KEY]) {
		g[STATE_KEY] = {
			irResult: null,
			heatmap: null,
			currentResult: null,
			multiResult: null,
			snapshot: null,
			report: null,
		} as CPState;
	}
	return g[STATE_KEY] as CPState;
}

/** 最近一次 IR 结果（兼容旧的变量名，实际读写 globalThis） */
function getIRResult(): IRSolveResult | null {
	return getState().irResult;
}
function setIRResult(r: IRSolveResult | null): void {
	getState().irResult = r;
}



/** 热力图在 storage 里的键名 */
const HEATMAP_STORAGE_KEY = 'copperPhysicsHeatmap';

/**
 * 电流密度分析
 *
 * 这个不需要求解器 —— 用 J = I/(w·t)，几十毫秒就能算完。
 * 主要价值是找窄颈（最容易发热的位置）和估温升。
 */
export async function analyzeCurrentDensity(): Promise<void> {
	beginOperation();
	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	// 找电源网络
	const powerNets = new Set<string>();
	for (const p of snapshot.pads) {
		if (p.net && isPowerNet(p.net) && !isGroundNet(p.net)) powerNets.add(p.net);
	}
	if (powerNets.size === 0) {
		eda.sys_Dialog.showInformationMessage('没有找到电源网络', '无法分析');
		return;
	}

	const netList = [...powerNets].sort();

	// ★ 弹框前强制清掉进度条遮罩
	hideProgress();

	eda.sys_Dialog.showSelectDialog(
		netList,
		'选择要分析电流密度的网络',
		undefined,
		'电流密度分析',
		netList[0], // 显式默认项，否则「确认」点不动
		false,
		(net: string) => {
			if (!net || typeof net !== 'string' || !netList.includes(net)) return;

			// ★ 延迟弹下一个框：在回调里同步弹会导致第二个框被丢弃
			void safeDelay(60).then(() => askCurrentDensity(net));
		},
	);
}

/** 电流密度第二步：问电流并计算 */
function askCurrentDensity(net: string): void {
	const snapshot = getState().snapshot;
	if (!snapshot) {
		eda.sys_Dialog.showInformationMessage('板级数据已失效，请重新扫描', '提示');
		return;
	}

	eda.sys_Dialog.showInputDialog(
				`请输入 ${net} 网络的总电流（单位 A）`,
				'典型值：0.1~1A（按实际负载）',
				'电流密度分析',
				'number',
				0.5,
				{ min: 0.001, max: 20, step: 0.01 },
				async (input: any) => {
					const currentA = Number(input);
					if (!Number.isFinite(currentA) || currentA <= 0) {
						eda.sys_Dialog.showInformationMessage('电流必须是正数', '输入无效');
						return;
					}

					try {
						progress(10, '提取铜几何...');
						const warnings: string[] = [];

						// 选层：优先有铺铜实铜的层
						const netPours = snapshot.pours.filter((p) => p.net === net && p.hasFill);
						let targetLayer = 1;
						if (netPours.length > 0) {
							targetLayer = netPours[0].layerId;
						} else {
							const layerW = new Map<number, number>();
							for (const t of snapshot.traces) {
								if (t.net !== net) continue;
								layerW.set(t.layerId, (layerW.get(t.layerId) ?? 0) + t.widthMil);
							}
							let best = 0;
							for (const [l, w] of layerW) {
								if (w > best) {
									best = w;
									targetLayer = l;
								}
							}
						}

						const polys = extractCopperPolygons(snapshot, net, targetLayer, warnings);
						if (polys.length === 0) {
							hideProgress();
							eda.sys_Dialog.showInformationMessage(
								`网络 ${net} 在层 ${targetLayer} 上没有铜\n\n${warnings.join('\n')}`,
								'无法分析',
							);
							return;
						}

						progress(40, '栅格化并计算电流密度...');

						const bounds = polygonsBounds(polys);
						if (!bounds) {
							hideProgress();
							eda.sys_Dialog.showInformationMessage('铜几何包围盒计算失败', '错误');
							return;
						}

						const gridMil = 7.87;
						const margin = gridMil * 2;
						const layerInfo = snapshot.copperLayers.find((l) => l.id === targetLayer);
						const thicknessMil = layerInfo?.thicknessMil ?? 1.37;
						const isInner = targetLayer >= 15;

						const result = computeCurrentDensity(polys, {
							currentA,
							thicknessMil,
							gridMil,
							bounds: {
								minX: bounds.minX - margin,
								minY: bounds.minY - margin,
								maxX: bounds.maxX + margin,
								maxY: bounds.maxY + margin,
							},
							maxDensityAmm2: 100,
						});

						hideProgress();

						getState().currentResult = result;

						// 估算温升（用最窄处的宽度）
						const dT = estimateTemperatureRise(
							currentA,
							Math.max(result.minWidthMil, 1),
							thicknessMil,
							isInner,
						);

						// 发布热力图
						const payload = buildCurrentHeatmapPayload(result, net, currentA);
						await publishHeatmap(payload);

						// 报告
						const L: string[] = [];
						L.push(`网络 ${net} @ ${currentA} A（层 ${targetLayer}）`);
						L.push('');
						L.push(`最大电流密度  ${result.maxDensity.toFixed(1)} A/mm²`);
						L.push(`最窄处宽度    ${result.minWidthMil.toFixed(1)} mil`);
						L.push(`估算温升      ${dT.toFixed(1)} °C（${isInner ? '内层' : '外层'}）`);
						L.push(`热点数        ${result.hotspotCount}`);
						if (result.hotspots.length > 0) {
							L.push('');
							L.push('最热的位置：');
							for (const h of result.hotspots.slice(0, 5)) {
								L.push(
									`  (${h.x.toFixed(0)}, ${h.y.toFixed(0)})  ${h.density.toFixed(1)} A/mm²  ` +
										`宽 ${h.widthMil.toFixed(1)}mil`,
								);
							}
						}
						if (result.warnings.length > 0) {
							L.push('');
							for (const w of result.warnings) L.push(`· ${w}`);
						}
						L.push('');
						L.push('热力图已就绪，可运行「⑥ 查看热力图」。');

						eda.sys_Dialog.showInformationMessage(L.join('\n'), '电流密度分析');
					} catch (e) {
						hideProgress();
						eda.sys_Dialog.showInformationMessage(`分析失败：${String(e)}`, '错误');
					}
				},
			);
}





/**
 * 多层 IR Drop 分析（推荐，用于六层板）
 *
 * 与单层版的差异：把过孔作为层间耦合，能算出真实的多层并联效果。
 * 单层版只算一层，会高估压降（因为忽略了其他并联的层）。
 */
export async function analyzeMultiLayerIRDrop(): Promise<void> {
	beginOperation();
	const { snapshot } = await ensureAnalyzed();
	if (!snapshot) return;

	const powerNets = new Set<string>();
	for (const p of snapshot.pads) {
		if (p.net && isPowerNet(p.net) && !isGroundNet(p.net)) powerNets.add(p.net);
	}
	if (powerNets.size === 0) {
		eda.sys_Dialog.showInformationMessage('没有找到电源网络', '无法分析');
		return;
	}

	// ★ 弹框前强制清掉进度条遮罩
	hideProgress();

	const mlNetList = [...powerNets].sort();

	eda.sys_Dialog.showSelectDialog(
		mlNetList,
		'选一个电源网络。\n\n' +
			'「全层并联」的意思是：同一个网络在各层上的铜（表层走线 + 内层铺铜）' +
			'通过过孔连成一体，一起导电。所以只选一个网络，' +
			'程序会自动找出它在所有层的铜并一起算 —— 比只算一层更接近真实。',
		undefined,
		'多层 IR Drop',
		mlNetList[0], // 显式默认项
		false,
		(net: string) => {
			if (!net || typeof net !== 'string' || !mlNetList.includes(net)) return;

			// ★ 延迟弹下一个框，避免与正在关闭的选择框冲突
			void safeDelay(60).then(() => askMultiLayerCurrent(net));
		},
	);
}

/** 多层求解第二步：问电流并计算 */
function askMultiLayerCurrent(net: string): void {
	const snapshot = getState().snapshot;
	if (!snapshot) {
		eda.sys_Dialog.showInformationMessage('板级数据已失效，请重新扫描', '提示');
		return;
	}

	eda.sys_Dialog.showInputDialog(
				`请输入 ${net} 网络的总电流（单位 A）`,
				'典型值：0.1~0.8A（按实际负载）',
				'多层 IR Drop',
				'number',
				0.1,
				{ min: 0.001, max: 10, step: 0.01 },
				async (input: any) => {
					const currentA = Number(input);
					if (!Number.isFinite(currentA) || currentA <= 0) {
						eda.sys_Dialog.showInformationMessage('电流必须是正数', '输入无效');
						return;
					}

					try {
						progress(5, '准备多层求解...');
						const r = await solveMultiLayerIRDrop(snapshot, {
							net,
							gridMil: 7.87,
							currentA,
							onProgress: async (stage, pct) => {
								progress(pct, stage);
								await yieldToEventLoop();
							},
						});
						hideProgress();
						getState().multiResult = r;

						const L: string[] = [];
						if (!r.ok) {
							L.push(`分析失败：${r.error}`);
						} else {
							L.push(`网络 ${r.net} @ ${r.currentA} A（多层求解）`);
							L.push('');
							L.push(`最大压降    ${(r.maxDropV * 1000).toFixed(3)} mV`);
							L.push(`压降占比    ${r.dropPercent.toFixed(3)}%`);
							L.push(`等效电阻    ${(r.resistanceOhm * 1000).toFixed(3)} mΩ`);
							L.push('');
							L.push(`参与层数    ${r.solverInfo.layerCount}`);
							L.push(`总节点      ${r.solverInfo.totalNodes}`);
							L.push(`过孔连接    ${r.viaCount}`);
							if (r.skippedVias > 0) {
								L.push(`跳过过孔    ${r.skippedVias}（盲埋孔层范围未知）`);
							}
							L.push(`迭代        ${r.solverInfo.iterations}`);
							L.push(`求解耗时    ${r.solverInfo.solveMs} ms`);
							L.push('');
							L.push('各层电压范围：');
							for (const ly of r.layers) {
								L.push(
									`  L${ly.layerId} ${ly.layerName}: ` +
										`${(ly.minV * 1000).toFixed(2)} ~ ${(ly.maxV * 1000).toFixed(2)} mV ` +
										`(${ly.copperNodes} 节点)`,
								);
							}
						}
						if (r.warnings.length > 0) {
							L.push('');
							L.push('提示：');
							for (const w of r.warnings) L.push(`  · ${w}`);
						}
						L.push('');
						L.push('注：多层求解把过孔作为层间耦合，能反映真实的多层并联；');
						L.push('    但它与单层版共用同一套端到端近似（含焊盘接触电阻），');
						L.push('    绝对值偏差约 2~3%，请按相对趋势解读。');
						L.push('    盲埋孔因平台不提供层范围会跳过，结果偏保守。');

						eda.sys_Dialog.showInformationMessage(L.join('\n'), '多层 IR Drop 结果');
					} catch (e) {
						hideProgress();
						eda.sys_Dialog.showInformationMessage(`求解失败：${String(e)}`, '错误');
					}
				},
			);
}

/**
 * 把热力图数据发布到 IFrame 能读到的地方
 *
 * 为什么要双通道：
 *   官方没有任何 IFrame ↔ 主线程通信的文档保证。
 *   SYS_Storage 是官方推荐的跨上下文存储（eext-jlc-order-dfm-checker 用它传 pcbDfmReportData），
 *   但 IFrame 里能不能调 eda.sys_Storage 也不确定（eda 挂在主线程全局上）。
 *   所以同时写 localStorage —— 如果 IFrame 与主线程同源，localStorage 一定共享。
 *
 *   两条路任一生效，IFrame 就能渲染。
 */
/**
 * 把热力图数据发布出去
 *
 * ★ 实测发现：扩展沙箱里 **localStorage 是 undefined**！
 *   （`Cannot read properties of undefined (reading 'setItem')`）
 *
 *   所以只能靠内存缓存 + SYS_Storage 两条路：
 *     1. lastHeatmap（模块级变量）—— 同一次扩展生命周期内最可靠
 *     2. SYS_Storage —— 官方跨上下文通道，IFrame 可能读不到
 *
 *   如果 IFrame 渲染不了，就退化成「把数据摘要弹给用户看」，
 *   至少数字是有用的。
 */
async function publishHeatmap(payload: HeatmapPayload): Promise<void> {
	// 内存缓存 —— 最可靠，优先设置
	getState().heatmap = payload;

	let json = '';
	try {
		json = JSON.stringify(payload);
	} catch (e) {
		console.error('[CopperPhysics] 热力图序列化失败:', e);
		return;
	}

	console.log(
		`[CopperPhysics] 热力图数据: mode=${payload.mode} net=${payload.net} ` +
			`${payload.nx}x${payload.ny} ${Math.round(json.length / 1024)}KB`,
	);

	// 通道 1：SYS_Storage（官方扩展间通道）
	let storageOk = false;
	try {
		await eda.sys_Storage.setExtensionUserConfig(HEATMAP_STORAGE_KEY, json);
		storageOk = true;
	} catch (e) {
		console.warn('[CopperPhysics] SYS_Storage 写入失败:', e);
	}

	// 通道 2：localStorage（沙箱里可能是 undefined，所以必须判空）
	let localOk = false;
	try {
		const ls = (globalThis as any).localStorage;
		if (ls && typeof ls.setItem === 'function') {
			ls.setItem(HEATMAP_STORAGE_KEY, json);
			localOk = true;
		}
	} catch (e) {
		console.warn('[CopperPhysics] localStorage 写入失败:', e);
	}

	console.log(
		`[CopperPhysics] 热力图发布: SYS_Storage=${storageOk} localStorage=${localOk}`,
	);
}

/** 打开热力图面板 */
export async function openHeatmap(): Promise<void> {
	// 诊断：把缓存状态显示出来，方便排查为什么说没有结果
	const hasHeatmap = !!getState().heatmap;
	const hasIR = !!getState().irResult;
	const hasCurrent = !!getState().currentResult;
	const hasMulti = !!getState().multiResult;

	if (!hasHeatmap && !hasIR && !hasCurrent && !hasMulti) {
		eda.sys_Dialog.showInformationMessage(
			'还没有仿真结果。\n\n请先运行以下任一项：\n' +
				'  ③ IR Drop 压降（单层）\n' +
				'  ④ IR Drop 压降（多层）\n' +
				'  ⑤ 电流密度分析\n\n' +
				'跑完后本菜单会显示对应的热力图。',
			'提示',
		);
		return;
	}

	try {
		// 如果之前打开过，先显示
		const exists = await eda.sys_IFrame.isIFrameAlreadyExist?.('copperPhysicsHeatmap');
		if (exists) {
			eda.sys_IFrame.showIFrame?.('copperPhysicsHeatmap');
			return;
		}

		const opened = await eda.sys_IFrame.openIFrame(
			'/iframe/index.html',
			980,
			700,
			'copperPhysicsHeatmap',
			{
				title: '压降热力图',
				maximizeButton: true,
				minimizeButton: true,
			},
		);

		if (!opened) {
			showHeatmapFallback();
		}
	} catch (e) {
		// ★ IFrame 打开失败时降级为文字报告
		//
		// 实测会报 "扩展 IFrame 内引用的文件不存在: /iframe/index.html"，
		// 原因可能是扩展安装时没把 iframe 目录写进 IndexedDB
		// （需要卸载重装才能刷新）。
		//
		// 与其报错让用户干瞪眼，不如把热力图的数字摘要直接给出来 ——
		// 没有彩色图，但结论一样能用。
		console.warn('[CopperPhysics] IFrame 打开失败:', e);
		showHeatmapFallback();
	}
}

/**
 * 热力图降级方案：把数据摘要用对话框显示
 *
 * 当 IFrame 不可用时（文件缺失、沙箱限制等），至少让用户看到数字。
 */
function showHeatmapFallback(): void {
	const p = getState().heatmap;

	if (!p) {
		eda.sys_Dialog.showInformationMessage(
			'热力图窗口不可用，且没有缓存的仿真数据。\n\n请重新运行一次分析。',
			'提示',
		);
		return;
	}

	const L: string[] = [];
	L.push('热力图窗口不可用，以下是数据摘要：');
	L.push('');
	L.push(`网络      ${p.net}`);
	L.push(`电流      ${p.currentA} A`);
	L.push(`栅格      ${p.nx} × ${p.ny}（${p.gridMil ?? '-'} mil）`);
	L.push('');

	if (p.mode === 'current' && p.currentInfo) {
		const ci = p.currentInfo;
		L.push(`最大电流密度  ${ci.maxDensity.toFixed(1)} A/mm²`);
		L.push(`最窄处宽度    ${ci.minWidthMil.toFixed(1)} mil`);
		L.push(`热点数        ${ci.hotspotCount}`);
		if (ci.hotspots.length > 0) {
			L.push('');
			L.push('最热位置：');
			for (const h of ci.hotspots.slice(0, 5)) {
				L.push(
					`  (${h.x.toFixed(0)}, ${h.y.toFixed(0)})  ${h.density.toFixed(1)} A/mm²  宽 ${h.widthMil.toFixed(1)}mil`,
				);
			}
		}
	} else {
		L.push(`最大压降      ${(p.maxDropV * 1000).toFixed(3)} mV`);
		L.push(`压降占比      ${p.dropPercent.toFixed(3)}%`);
		L.push(`等效电阻      ${(p.resistanceOhm * 1000).toFixed(3)} mΩ`);
		L.push(`源            ${p.sources.join(', ')}`);
		L.push(`汇            ${p.sinks.join(', ')}`);
	}

	if (p.warnings.length > 0) {
		L.push('');
		L.push('提示：');
		for (const w of p.warnings) L.push(`  · ${w}`);
	}

	L.push('');
	L.push('——');
	L.push('彩色热力图需要 IFrame，当前不可用。');
	L.push('如需恢复：卸载扩展后重新安装（会刷新 IndexedDB 里的 iframe 文件）。');

	eda.sys_Dialog.showInformationMessage(L.join('\n'), 'Copper Physics · 数据摘要');
}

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
	beginOperation();
	const irRes = getState().irResult;
	if (!irRes) {
		eda.sys_Dialog.showInformationMessage(
			'还没有 IR Drop 结果。请先运行「IR Drop 分析」。',
			'提示',
		);
		return;
	}

	const r = irRes;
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
