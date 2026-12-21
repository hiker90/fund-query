/**
 * 视图聚合入口：app.js 仍通过 `import * as views from './views.js'` 访问，
 * 实际页面模板按模块拆分在 ./views/ 目录下。
 * 依赖方向：strategy ← views ← app，视图模块只 import ui / strategy。
 */
export * from './views/shared.js';
export * from './views/holdings.js';
export * from './views/trades.js';
export * from './views/detail.js';
export * from './views/macro.js';
export * from './views/market.js';
export * from './views/strategy.js';
export * from './views/allocation.js';
export * from './views/data.js';
export * from './views/sheets.js';
