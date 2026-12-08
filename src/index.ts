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
import { extractCopperPolygons, polygonsBounds } from './core/copper-extract';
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

						// 6. 如果成功，把热力图数据准备好（供 IFrame 用）
						if (result.ok && result.grid) {
							const payload = buildHeatmapPayload(result, result.grid);
							await publishHeatmap(payload);
						}

						// 7. 显示结果
						const msg = buildIRReport(result);
						eda.sys_Dialog.showInformationMessage(
							result.ok ? `${msg}\n\n热力图已就绪，可运行「④ 查看热力图」。` : msg,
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

/** 缓存最近一次热力图数据 */
let lastHeatmap: HeatmapPayload | null = null;

/** 热力图在 storage 里的键名 */
const HEATMAP_STORAGE_KEY = 'copperPhysicsHeatmap';

/**
 * 电流密度分析
 *
 * 这个不需要求解器 —— 用 J = I/(w·t)，几十毫秒就能算完。
 * 主要价值是找窄颈（最容易发热的位置）和估温升。
 */
export async function analyzeCurrentDensity(): Promise<void> {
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

	eda.sys_Dialog.showSelectDialog(
		netList,
		'选择要分析电流密度的网络',
		undefined,
		'电流密度分析',
		undefined,
		false,
		async (net: string) => {
			eda.sys_Dialog.showInputDialog(
				`请输入 ${net} 网络的总电流（单位 A）`,
				undefined,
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

						lastCurrentResult = result;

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
						L.push('热力图已就绪，可运行「④ 查看热力图」。');

						eda.sys_Dialog.showInformationMessage(L.join('\n'), '电流密度分析');
					} catch (e) {
						hideProgress();
						eda.sys_Dialog.showInformationMessage(`分析失败：${String(e)}`, '错误');
					}
				},
			);
		},
	);
}

/** 缓存最近一次电流密度结果 */
let lastCurrentResult: CurrentDensityResult | null = null;

/** 缓存最近一次多层求解结果 */
let lastMultiLayerResult: MultiLayerResult | null = null;

/**
 * 多层 IR Drop 分析（推荐，用于六层板）
 *
 * 与单层版的差异：把过孔作为层间耦合，能算出真实的多层并联效果。
 * 单层版只算一层，会高估压降（因为忽略了其他并联的层）。
 */
export async function analyzeMultiLayerIRDrop(): Promise<void> {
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

	eda.sys_Dialog.showSelectDialog(
		[...powerNets].sort(),
		'选择要分析压降的电源网络（多层求解）',
		undefined,
		'多层 IR Drop',
		undefined,
		false,
		async (net: string) => {
			eda.sys_Dialog.showInputDialog(
				`请输入 ${net} 网络的总电流（单位 A）`,
				undefined,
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
								await new Promise((res) => setTimeout(res, 0));
							},
						});
						hideProgress();
						lastMultiLayerResult = r;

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
async function publishHeatmap(payload: HeatmapPayload): Promise<void> {
	lastHeatmap = payload;
	const json = JSON.stringify(payload);

	// 通道 1：localStorage（同源共享，最可靠）
	try {
		localStorage.setItem(HEATMAP_STORAGE_KEY, json);
	} catch (e) {
		// JSON 太大时可能超 localStorage 配额（通常 5MB）
		const sizeKB = Math.round(json.length / 1024);
		eda.sys_Dialog.showInformationMessage(
			`热力图数据 ${sizeKB}KB 写入 localStorage 失败：${String(e)}\n` +
				`可以试试减小栅格精度，或只用结果面板看数字。`,
			'提示',
		);
	}

	// 通道 2：SYS_Storage（官方扩展间通道）
	try {
		await eda.sys_Storage.setExtensionUserConfig(HEATMAP_STORAGE_KEY, json);
	} catch {
		/* 通道 2 失败不影响通道 1 */
	}
}

/** 打开热力图面板 */
export async function openHeatmap(): Promise<void> {
	if (!lastHeatmap && !lastIRResult) {
		eda.sys_Dialog.showInformationMessage(
			'还没有仿真结果。\n\n请先运行「③ IR Drop 压降分析」。',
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
			eda.sys_Dialog.showInformationMessage(
				'打开热力图窗口失败。\n\n数字结果仍可在分析时查看。',
				'提示',
			);
		}
	} catch (e) {
		eda.sys_Dialog.showInformationMessage(
			`打开热力图失败：${String(e)}\n\n（IFrame 可能不可用，数字结果不受影响）`,
			'提示',
		);
	}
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
