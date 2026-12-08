import antfu from '@antfu/eslint-config';

export default antfu(
	{
		stylistic: {
			indent: 'tab',
			quotes: 'single',
			semi: true,
		},

		typescript: true,

		ignores: [
			'build/dist/',
			'coverage/',
			'dist/',
			'node_modules/',
			'.eslintcache',
			'debug.log',
			// 文档与样例不参与 lint ——
			//   docs/ 里有大量代码块示例（Python / bash / 伪代码），
			//   ESLint 会把它们当成 TS 来检查，产生一万多条假错误。
			//   文档的代码块是给人看的，不需要符合项目的 TS 风格。
			'docs/**',
			'samples/**',
			'*.md',
		],

		rules: {
			'no-console': ['warn', { allow: ['log', 'warn', 'error'] }],

			// 正则里用捕获组是为了「分组」而不是「取值」是刻意写法：
			//   /([\d.]+)\s*([numµμ]?A)\b/i 里第一个组只是分组，
			//   改成非捕获组 (?:...) 会让正则更难读。
			'regexp/no-unused-capturing-group': 'off',

			// `a > b !== c` 这类组合在物理计算里很常见：
			//   if (yi > py !== yj > py && ...) 是射线法的标准写法
			//   （两个布尔比较再异或），加括号反而更难读。
			//   见 geometry.ts 的 pointInRing。
			'style/no-mixed-operators': 'off',
		},
	},

	// ---- 测试文件放宽 ----
	// 测试是「脚本」不是「库」：
	//   · 每个 [n] 小节用独立 block 做作用域隔离（no-lone-blocks 不适用）
	//   · 断言函数带参数是为了统一签名，不一定都用
	//   · new Array() 造定长数组是测试数据的自然写法
	{
		files: ['**/__tests__/**/*.ts'],
		rules: {
			'no-lone-blocks': 'off',
			'unused-imports/no-unused-vars': 'off',
			'unicorn/no-new-array': 'off',
			'style/max-statements-per-line': 'off',
		},
	},

	// ---- Node 脚本放宽 ----
	// CLI / demo / 脚本本来就是 Node 程序，直接用 process 全局是对的
	{
		files: ['src/cli/**/*.ts', 'scripts/**/*.ts', 'scripts/**/*.mjs', '*.mjs'],
		rules: {
			'node/prefer-global/process': 'off',
			'unused-imports/no-unused-vars': 'off',
			'style/max-statements-per-line': 'off',
		},
	},
);
