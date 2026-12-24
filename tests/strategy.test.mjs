import assert from 'node:assert/strict';
import {
  DEFAULT_STRATEGY,
  DEFAULT_ASSET_TARGETS,
  backtestStrategy,
  classifyAssetClass,
  computeFundMetrics,
  estimateIntradayReturn,
  computeConversion,
  computeFundTargets,
  computePeriodWeightedReturn,
  computePortfolio,
  computeMacroAdvice,
  computePosition,
  computePeakNav,
  computeThreeAssetAllocation,
  computeValuationLevel,
  fundAssetKind,
  isOverseasFtype,
  isTradingTime,
  isValidProxyCode,
  proxyEligible,
  resolveProxy,
  isWeekday,
  mergeNavHistory,
  navChartHit,
  navChartPoints,
  NAV_CHART_GEO,
  nextSipDates,
  optimizeStrategyParams,
  computeOptimizerScore,
  computeAnnualVolPct,
  splitWalkForwardSeries,
  OPTIMIZER_GRID,
  OPTIMIZER_TIER_DROPS,
  buildFixedTiers,
  FIXED_ADD_AMOUNTS,
  FIXED_RESERVE_AMOUNT,
  OPTIMIZER_VOL_SCALE_LIMITS,
  OPTIMIZER_WEIGHTS,
  computeSipTrades,
  mergeSipSegments,
  recomputeSipAggregate,
  sipSegments,
  sipSyntheticTrade,
  recommendAssetScheme,
  resolveFundStrategy,
  sanitizeStrategyCustom,
  resolvePeakStartDate,
  resolveTradeNav,
  computePeriodReturn,
  resolvePeriodStartDate,
  PERIOD_PRESETS,
  resolveWatchBaseNav,
  settlePendingTrades,
  simulateAdd,
  sparklineData,
  summarizeAttention,
  topSectorMovers,
  validateStrategy
} from '../js/strategy.js';
import { VERSION, normalizeState, storageUsage } from '../js/store.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`✗ ${name}`);
    console.error(`  ${error.message}`);
  }
}

function close(actual, expected, tolerance = 1e-6, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label || '数值'} 期望 ${expected}，实际 ${actual}`
  );
}

function fundWith(trades, overrides = {}) {
  return {
    id: 'f1',
    code: '110022',
    name: '测试基金',
    nav: 1,
    navDate: '2026-11-13',
    navHistory: [],
    strategyOverride: null,
    trades,
    tierState: [],
    logicIntact: true,
    ...overrides
  };
}

const buy = (date, nav, amount, extra = {}) => ({
  id: `${date}-${amount}`,
  type: 'BUY',
  date,
  nav,
  amount,
  shares: amount / nav,
  fee: 0,
  source: 'BASE',
  tierIndex: null,
  closed: false,
  createdAt: 1,
  ...extra
});

test('摊薄成本与原文示例一致：10000@1.000 + 1200@0.900 → 0.989', () => {
  const position = computePosition([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })]);
  close(position.cost, 11200, 1e-6, '剩余本金');
  close(position.avgCost, 11200 / (10000 + 1200 / 0.9), 1e-9, '平均成本');
  close(position.avgCost, 0.989, 1e-3, '平均成本对照');
});

test('补仓后规则线换锚：止损 0.870、止盈 1.187', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })]);
  fund.nav = 0.9;
  const metrics = computeFundMetrics(fund);
  close(metrics.avgCost, 11200 / (10000 + 1200 / 0.9), 1e-9, '平均成本');
  close(metrics.stopLossNav, metrics.avgCost * 0.88, 1e-9, '止损线');
  close(metrics.stopLossNav, 0.87, 1e-3, '止损线对照');
  close(metrics.takeProfitNav, metrics.avgCost * 1.2, 1e-9, '止盈线');
  close(metrics.takeProfitNav, 1.187, 2e-3, '止盈线对照');
});

test('下跌 6% 触发第一档补仓，未触发第二档', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })]);
  fund.nav = 0.94;
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.triggeredTiers.length, 1);
  assert.equal(metrics.triggeredTiers[0].index, 0);
  assert.equal(metrics.status, 'add');
  assert.equal(metrics.nextTier.index, 1);
});

test('补仓档位以底仓成本为锚，不随摊薄成本漂移', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })]);
  const metrics = computeFundMetrics(fund);
  close(metrics.baseCost, 1, 1e-9, '底仓成本');
  close(metrics.tierAnchor, 1, 1e-9, '档位锚');
  close(metrics.tiers[0].triggerNav, 0.95, 1e-9, '第一档触发净值');
  close(metrics.tiers[1].triggerNav, 0.9, 1e-9, '第二档触发净值');
});

test('卖出后成本和已实现收益正确', () => {
  const position = computePosition([
    buy('2026-01-01', 1, 10000),
    {
      id: 's1',
      type: 'SELL',
      date: '2026-03-01',
      nav: 1.2,
      amount: 4800,
      shares: 4000,
      fee: 0,
      source: 'BASE',
      createdAt: 2
    }
  ]);
  close(position.shares, 6000, 1e-6, '剩余份额');
  close(position.cost, 6000, 1e-6, '剩余成本');
  close(position.avgCost, 1, 1e-9, '卖出后成本');
  close(position.realized, 800, 1e-6, '已实现收益');
});

test('补仓模拟器重算成本与规则线', () => {
  const position = computePosition([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })]);
  const result = simulateAdd(position, 2000, 0.85, DEFAULT_STRATEGY);
  const expectedShares = 10000 + 1200 / 0.9 + 2000 / 0.85;
  const expectedCost = 13200 / expectedShares;
  assert.equal(result.valid, true);
  close(result.newShares, expectedShares, 1e-6, '补仓后份额');
  close(result.newAvgCost, expectedCost, 1e-6, '补仓后成本');
  close(result.newStopLossNav, expectedCost * 0.88, 1e-6, '新止损线');
  close(result.newTakeProfitNav, expectedCost * 1.2, 1e-6, '新止盈线');
});

test('移动止盈：峰值达到止盈线后回撤 8% 触发', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 1.18,
    navHistory: [
      { date: '2026-10-01', nav: 1.3 },
      { date: '2026-11-01', nav: 1.18 }
    ]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.peakNav, 1.3, 1e-9, '峰值净值');
  close(metrics.trailingStopNav, 1.196, 1e-9, '移动止盈线');
  assert.equal(metrics.trailingArmed, true);
  assert.equal(metrics.trailingHit, true);
  assert.equal(metrics.status, 'trailing');
});

test('resolvePeakStartDate：默认取建仓日与本地净值最早日较晚者，手动覆盖优先', () => {
  // 净值最早日早于建仓日 → 取建仓日（建仓前净值不抬峰）
  const fundA = fundWith([buy('2025-06-01', 1, 10000)], {
    navHistory: [{ date: '2025-03-01', nav: 1.2 }]
  });
  assert.equal(resolvePeakStartDate(fundA), '2025-06-01');
  // 净值最早日晚于建仓日（历史滚动截断只剩后段）→ 取净值最早日
  const fundB = fundWith([buy('2025-01-01', 1, 10000)], {
    navHistory: [{ date: '2025-08-01', nav: 1.2 }]
  });
  assert.equal(resolvePeakStartDate(fundB), '2025-08-01');
  // 手动覆盖优先于默认
  const fundC = fundWith([buy('2025-06-01', 1, 10000)], { peakStartDate: '2025-03-01' });
  assert.equal(resolvePeakStartDate(fundC), '2025-03-01');
  // 无买入、无净值历史 → ''（统计全部历史）
  assert.equal(resolvePeakStartDate(fundWith([])), '');
  // 定投起始日参与建仓日判定
  const fundSip = fundWith([], { sip: { enabled: true, freq: 'WEEKLY', weekday: 1, amount: 500, startDate: '2025-04-01', totalShares: 100, totalAmount: 500, lastDate: '2025-04-01' } });
  assert.equal(resolvePeakStartDate(fundSip), '2025-04-01');
});

test('computePeakNav：建仓前高点不计入，手动提前起点后计入', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 1.1,
    navHistory: [
      { date: '2025-08-01', nav: 1.9 }, // 建仓前高点
      { date: '2026-03-01', nav: 1.3 },
      { date: '2026-05-01', nav: 1.1 }
    ]
  });
  close(computePeakNav(fund), 1.3, 1e-9, '默认起点=建仓日，1.9 不抬峰');
  // 手动把起点提前到建仓前 → 1.9 计入峰值
  const fundEarly = { ...fund, peakStartDate: '2025-01-01' };
  close(computePeakNav(fundEarly), 1.9, 1e-9, '覆盖起点后早期高点计入');
  // 建仓日早于净值最早日（历史滚动截断）→ 建仓成交净值被窗口排除（由持久化峰值兜底）
  const fundTrunc = fundWith([buy('2025-01-01', 2.0, 10000)], {
    nav: 1.1,
    navHistory: [
      { date: '2026-03-01', nav: 1.3 },
      { date: '2026-05-01', nav: 1.1 }
    ]
  });
  close(computePeakNav(fundTrunc), 1.3, 1e-9, '窗口外建仓净值不抬峰');
});

test('移动止盈：持久化峰值兜底 navHistory 滚动截断', () => {
  // 历史高点 1.5 已被滚动截断（本地仅剩 1.3），持久化 fund.peakNav 保留真实峰值
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 1.18,
    peakNav: 1.5,
    navHistory: [{ date: '2026-10-01', nav: 1.3 }]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.peakNav, 1.5, 1e-9, '峰值取持久化值');
  assert.equal(metrics.trailingArmed, true);
  close(metrics.trailingStopNav, 1.5 * 0.92, 1e-9, '止盈线基于持久化峰值');
});

test('止损触发状态', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000)], { nav: 0.87 });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.stopLossHit, true);
  assert.equal(metrics.status, 'stop');
});

// ===== 止盈周期：卖出后抑制重复提示，净值回落至止盈线下方后重新进入新周期 =====

const profitSell = (date, nav) => ({
  id: `s-${date}`,
  type: 'SELL',
  date,
  nav,
  amount: nav * 4000,
  shares: 4000,
  fee: 0,
  source: 'BASE',
  tierIndex: null,
  closed: false,
  createdAt: 2
});

test('止盈卖出后：净值仍在上方不再重复提示止盈', () => {
  // 买入 10000@1.0 → 止盈线 1.2；已按 1.25 卖出，当前净值仍 1.25 → 不再提示
  const fund = fundWith([buy('2026-01-01', 1, 10000), profitSell('2026-11-20', 1.25)], { nav: 1.25 });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.takeProfitHit, false, '卖出后不再触发止盈提示');
  assert.equal(metrics.takeProfitDone, true, '本轮止盈已执行');
  assert.notEqual(metrics.status, 'takeProfit');
});

test('止盈卖出后：净值回落至止盈线下方，重新进入新周期可再次提示', () => {
  // 卖出 1.25 后曾回落 1.1，现又站上 1.28 → 周期已重置，正常提示
  const fund = fundWith([buy('2026-01-01', 1, 10000), profitSell('2026-11-20', 1.25)], {
    nav: 1.28,
    navHistory: [
      { date: '2026-11-25', nav: 1.1 },
      { date: '2026-11-30', nav: 1.28 }
    ]
  });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.takeProfitDone, false, '净值已回落后重置周期');
  assert.equal(metrics.takeProfitHit, true, '重新站上止盈线再次提示');
  assert.equal(metrics.status, 'takeProfit');
});

test('止盈周期：低于止盈线的卖出不计入已执行（如止损卖出）', () => {
  // 卖出价 1.1 < 止盈线 1.2，不视为止盈卖出；当前净值回到止盈线上方仍应提示
  const fund = fundWith([buy('2026-01-01', 1, 10000), profitSell('2026-11-20', 1.1)], { nav: 1.25 });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.takeProfitDone, false);
  assert.equal(metrics.takeProfitHit, true);
});

test('止盈周期：当前净值已回落至止盈线下方时立即重置（不等历史确认）', () => {
  // 卖出 1.25 后当前净值 1.15 已低于止盈线 1.2，即使历史无回落记录也重置
  const fund = fundWith([buy('2026-01-01', 1, 10000), profitSell('2026-11-20', 1.25)], { nav: 1.15 });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.takeProfitDone, false);
  assert.equal(metrics.takeProfitHit, false, '净值低于止盈线本身不触发');
});

test('策略校验：档位跌幅必须严格递增', () => {
  const errors = validateStrategy({
    ...DEFAULT_STRATEGY,
    addTiers: [
      { dropPct: 10, amount: 1000 },
      { dropPct: 5, amount: 2000 }
    ]
  });
  assert.ok(errors.some((message) => message.includes('严格递增')));
});

test('策略校验：合法默认模板无错误', () => {
  assert.deepEqual(validateStrategy(DEFAULT_STRATEGY), []);
});

// ===== 三资产再平衡 computeThreeAssetAllocation =====

function metricsOf(marketValue, shares) {
  return { position: { shares }, marketValue };
}

test('三资产：按大类聚合市值、偏差与调仓金额', () => {
  const state = {
    settings: { assetTargets: { equity: 60, bond: 30, gold: 10 } },
    funds: [
      { id: 'a', assetClass: 'EQUITY' },
      { id: 'b', assetClass: 'EQUITY' },
      { id: 'c', assetClass: 'BOND' },
      { id: 'd', assetClass: 'GOLD' }
    ]
  };
  const metricsMap = new Map([
    ['a', metricsOf(40000, 40000)],
    ['b', metricsOf(20000, 20000)],
    ['c', metricsOf(30000, 30000)],
    ['d', metricsOf(10000, 10000)]
  ]);
  const result = computeThreeAssetAllocation(state, metricsMap);
  close(result.totalMarketValue, 100000, 1e-9, '总市值');
  close(result.classes[0].actualPct, 60, 1e-9, '权益实际占比');
  close(result.classes[0].deviation, 0, 1e-9, '权益偏差');
  close(result.classes[1].deviation, 0, 1e-9, '债券偏差');
  close(result.classes[2].deviation, 0, 1e-9, '黄金偏差');
  close(result.classes[0].adjustAmount, 0, 1e-9, '权益调仓金额');
  assert.equal(result.targetTotalOk, true);
});

test('三资产：超配为正偏差、需卖出；低配为负偏差、需买入', () => {
  const state = {
    settings: { assetTargets: { equity: 50, bond: 30, gold: 20 } },
    funds: [
      { id: 'a', assetClass: 'EQUITY' },
      { id: 'b', assetClass: 'GOLD' }
    ]
  };
  const metricsMap = new Map([
    ['a', metricsOf(80000, 80000)], // 权益实际 80%，目标 50% → 超配 30%，需卖出 30000
    ['b', metricsOf(20000, 20000)]  // 黄金实际 20%，目标 20% → 达标
  ]);
  const result = computeThreeAssetAllocation(state, metricsMap);
  // classes 顺序固定为 EQUITY / BOND / GOLD
  close(result.classes[0].deviation, 30, 1e-9, '权益偏差');
  close(result.classes[0].adjustAmount, -30000, 1e-9, '权益需卖出');
  close(result.classes[2].actualPct, 20, 1e-9, '黄金实际占比');
  close(result.classes[2].adjustAmount, 0, 1e-9, '黄金达标');
  close(result.classes[1].actualPct, 0, 1e-9, '债券实际 0%');
  close(result.classes[1].deviation, -30, 1e-9, '债券低配');
  close(result.classes[1].adjustAmount, 30000, 1e-9, '债券需买入 30000');
});

test('三资产：无持仓基金不计入分母，非法 assetClass 归为权益', () => {
  const state = {
    settings: { assetTargets: { equity: 60, bond: 30, gold: 10 } },
    funds: [
      { id: 'a', assetClass: 'WRONG' },  // 非法 → EQUITY
      { id: 'b', assetClass: 'BOND' },
      { id: 'c', assetClass: 'EQUITY' }  // 无持仓 → 不计入
    ]
  };
  const metricsMap = new Map([
    ['a', metricsOf(50000, 50000)],
    ['b', metricsOf(50000, 50000)],
    ['c', metricsOf(0, 0)]
  ]);
  const result = computeThreeAssetAllocation(state, metricsMap);
  close(result.totalMarketValue, 100000, 1e-9, '总市值不含空仓基金');
  close(result.classes[0].actualPct, 50, 1e-9, '非法大类归入权益');
  close(result.classes[1].actualPct, 50, 1e-9, '债券占比');
  assert.equal(result.classes[0].fundCount, 1);
});

test('三资产：assetTargets 缺失或非法回退默认值并钳制 0–100', () => {
  const r1 = computeThreeAssetAllocation({ settings: {}, funds: [] }, new Map());
  assert.deepEqual(r1.classes.map((c) => c.targetPct),
    [DEFAULT_ASSET_TARGETS.equity, DEFAULT_ASSET_TARGETS.bond, DEFAULT_ASSET_TARGETS.gold]);
  const r2 = computeThreeAssetAllocation(
    { settings: { assetTargets: { equity: 250, bond: -5, gold: 'abc' } }, funds: [] },
    new Map()
  );
  assert.deepEqual(r2.classes.map((c) => c.targetPct), [100, 0, DEFAULT_ASSET_TARGETS.gold]);
  assert.equal(r2.targetTotalOk, false);
});

// 宏观推荐方案：规则与宏观页方向速览一致，优先级 曲线倒挂 > 分位低位 > 分位高位 > 实际利率 > 平衡
test('推荐方案：美债曲线倒挂 → 防守', () => {
  const rec = recommendAssetScheme({ equityBond: { ratioPercentile: 80 }, usTermSpreadBp: -5, usRealRate: -1 });
  assert.equal(rec.key, 'defensive');
  assert.deepEqual(rec.targets, { equity: 40, bond: 40, gold: 20 });
});

test('推荐方案：股债分位低位 → 防守；高位 → 进攻', () => {
  assert.equal(recommendAssetScheme({ equityBond: { ratioPercentile: 20 }, usTermSpreadBp: 40, usRealRate: 1.5 }).key, 'defensive');
  assert.equal(recommendAssetScheme({ equityBond: { ratioPercentile: 70 }, usTermSpreadBp: 40, usRealRate: 1.5 }).key, 'aggressive');
});

test('推荐方案：实际利率 ≤0 且分位中性 → 偏金', () => {
  const rec = recommendAssetScheme({ equityBond: { ratioPercentile: 50 }, usTermSpreadBp: 40, usRealRate: -0.3 });
  assert.equal(rec.key, 'goldHedge');
  assert.deepEqual(rec.targets, { equity: 55, bond: 25, gold: 20 });
});

test('推荐方案：宏观数据缺失或指标缺失 → 平衡兜底', () => {
  assert.equal(recommendAssetScheme(null).key, 'balanced');
  assert.equal(recommendAssetScheme({}).key, 'balanced');
  const rec = recommendAssetScheme({ equityBond: { ratioPercentile: NaN }, usRealRate: NaN, usTermSpreadBp: NaN });
  assert.equal(rec.key, 'balanced');
});

// ===== 全局默认方案 DEFAULT_STRATEGY / resolveFundStrategy / sanitizeStrategyCustom =====

test('默认方案：工厂参数符合预期（只读全局默认）', () => {
  close(DEFAULT_STRATEGY.stopLossPct, 12, 1e-9, '默认止损');
  close(DEFAULT_STRATEGY.takeProfitPct, 20, 1e-9, '默认止盈');
  close(DEFAULT_STRATEGY.takeProfitSellRatio, 40, 1e-9, '默认首层卖出');
  close(DEFAULT_STRATEGY.trailingStopPct, 8, 1e-9, '默认移动止盈');
  close(DEFAULT_STRATEGY.reserveAmount, 2000, 1e-9, '默认储备');
  close(DEFAULT_STRATEGY.reserveTriggerPct, 20, 1e-9, '默认储备触发');
  close(DEFAULT_STRATEGY.addPositionSellPct, 6, 1e-9, '默认了结');
  assert.deepEqual(
    DEFAULT_STRATEGY.addTiers.map((tier) => [tier.dropPct, tier.amount]),
    [[5, 800], [10, 1000], [15, 1200]]
  );
});

test('resolveFundStrategy：NONE → null，单基金方案优先，其余回退全局默认', () => {
  // 不启用 → null（不计算任何规则线）
  assert.equal(resolveFundStrategy({ strategyOverride: 'NONE' }), null);
  assert.equal(resolveFundStrategy(null), null);
  // 单基金方案（strategyCustom）优先于全局默认，字段合并到工厂默认之上；金额维度固定
  const custom = resolveFundStrategy({ strategyCustom: { stopLossPct: 9, addTiers: [{ dropPct: 6, amount: 1500 }] } });
  close(custom.stopLossPct, 9, 1e-9, '单基金止损生效');
  close(custom.takeProfitPct, DEFAULT_STRATEGY.takeProfitPct, 1e-9, '缺字段回退默认');
  assert.deepEqual(custom.addTiers, [{ dropPct: 6, amount: 800 }], '跌幅生效、金额强制固定');
  // 覆盖为 null / 非法字符串 / 缺失 → 全局默认
  assert.deepEqual(resolveFundStrategy({}), DEFAULT_STRATEGY);
  assert.deepEqual(resolveFundStrategy({ strategyOverride: 'oops' }), DEFAULT_STRATEGY);
  // 非法/空 strategyCustom → 全局默认
  assert.deepEqual(resolveFundStrategy({ strategyCustom: {} }), DEFAULT_STRATEGY);
  assert.deepEqual(resolveFundStrategy({ strategyCustom: 'x' }), DEFAULT_STRATEGY);
});

test('sanitizeStrategyCustom：非法字段丢弃、无有效字段返回 null', () => {
  assert.equal(sanitizeStrategyCustom(null), null);
  assert.equal(sanitizeStrategyCustom({}), null);
  assert.equal(sanitizeStrategyCustom({ stopLossPct: 'abc' }), null, '无有效字段 → null');
  const merged = sanitizeStrategyCustom({ stopLossPct: -5, takeProfitPct: 30, addTiers: [{ dropPct: 0, amount: 100 }, { dropPct: 7, amount: 800 }] });
  close(merged.stopLossPct, DEFAULT_STRATEGY.stopLossPct, 1e-9, '负数非法 → 默认');
  close(merged.takeProfitPct, 30, 1e-9, '合法字段生效');
  assert.deepEqual(merged.addTiers, [{ dropPct: 7, amount: 800 }], '非法档位丢弃、金额强制固定');
});

test('金额维度固定：档位金额强制 FIXED_ADD_AMOUNTS、储备强制 FIXED_RESERVE_AMOUNT、档位上限 3', () => {
  // 旧数据自定义金额（1500/2500/3500）+ 第 4 档 → 金额全部强制为固定常量、超出 3 档截断
  const merged = sanitizeStrategyCustom({
    reserveAmount: 9999,
    addTiers: [
      { dropPct: 3, amount: 1500 },
      { dropPct: 6, amount: 2500 },
      { dropPct: 9, amount: 3500 },
      { dropPct: 12, amount: 500 }
    ]
  });
  assert.deepEqual(merged.addTiers, [
    { dropPct: 3, amount: 800 },
    { dropPct: 6, amount: 1000 },
    { dropPct: 9, amount: 1200 }
  ], '金额强制固定、最多 3 档');
  close(merged.reserveAmount, FIXED_RESERVE_AMOUNT, 1e-9, '储备强制固定');
  // buildFixedTiers：跌幅 → 固定金额档位
  assert.deepEqual(buildFixedTiers([4, 8, 12]), [
    { dropPct: 4, amount: 800 },
    { dropPct: 8, amount: 1000 },
    { dropPct: 12, amount: 1200 }
  ]);
  assert.deepEqual(buildFixedTiers([5]), [{ dropPct: 5, amount: 800 }], '不足 3 档按对位取金额');
});

test('NONE 覆盖：不计算规则线、状态为 none、档位为空、不提示了结', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy('2026-02-01', 0.9, 1200, { source: 'ADD' })], {
    nav: 0.85,
    strategyOverride: 'NONE'
  });
  const metrics = computeFundMetrics(fund);
  assert.equal(metrics.strategy, null);
  assert.equal(metrics.status, 'none');
  close(metrics.stopLossNav, 0, 1e-9, '无止损线');
  close(metrics.takeProfitNav, 0, 1e-9, '无止盈线');
  assert.deepEqual(metrics.tiers, []);
  assert.deepEqual(metrics.triggeredTiers, []);
  assert.equal(metrics.nextTier, null);
  assert.equal(metrics.stopLossHit, false);
  assert.ok(metrics.addBatches.every((batch) => batch.suggestClose === false));
});

test('单基金方案：止损线与档位随 strategyCustom 变化（全局仍为默认）', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 0.96,
    strategyCustom: { stopLossPct: 8, addTiers: [{ dropPct: 4, amount: 1500 }, { dropPct: 8, amount: 2500 }, { dropPct: 12, amount: 3500 }] }
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.strategy.stopLossPct, 8, 1e-9, '单基金止损 8%');
  close(metrics.stopLossNav, 0.92, 1e-6, '止损线随单基金方案');
  close(metrics.tiers[0].triggerNav, 0.96, 1e-6, '第一档 4%');
});

// ===== 当日买入口径（成交净值计市值，不参与当日涨跌） =====

const now = new Date();
const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

test('当日买入：市值按成交净值计，不参与当日涨跌', () => {
  // 昨日买入 10000@1.0，今日买入 5000@1.0；当前净值 0.95（尚未更新为今日收盘）
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy(todayIso, 1, 5000)], {
    nav: 0.95,
    navDate: '2026-11-18'
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.position.shares, 15000, 1e-6, '总份额含今日买入');
  // 已结算份额 10000 × 0.95 + 今日买入 5000 × 成交净值 1.0 = 14500
  close(metrics.marketValue, 14500, 1e-6, '今日买入按成交净值计市值');
  close(metrics.holdingPnl, -500, 1e-6, '持仓盈亏不含今日涨跌');
});

test('当日买入：净值更新为今日收盘后与整体口径一致', () => {
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy(todayIso, 1, 5000)], {
    nav: 1,
    navDate: todayIso
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.marketValue, 15000, 1e-6, '今日收盘净值 = 成交净值');
  close(metrics.holdingPnl, 0, 1e-6, '今日买入份额无盈亏');
});

test('当日买入：shares 缺失时按 amount/nav 推导市值', () => {
  const trade = { id: 't1', type: 'BUY', date: todayIso, nav: 2, amount: 4000, shares: 0, fee: 0, source: 'BASE', closed: false };
  const fund = fundWith([buy('2026-01-01', 1, 10000), trade], { nav: 1.9, navDate: '2026-11-18' });
  const metrics = computeFundMetrics(fund);
  // 已结算 10000 × 1.9 + 今日买入 2000 份 × 成交净值 2 = 23000
  close(metrics.marketValue, 23000, 1e-6, 'shares 缺失按 amount/nav 推导');
});

// ===== 当日盈亏（当前净值 vs 上一交易日净值 × 已结算份额） =====

test('当日盈亏：按上一交易日净值差 × 已结算份额计算', () => {
  // 昨日 1.0 → 今日 1.05，持有 10000 份（无今日买入）→ +500
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 1.05,
    navDate: '2026-11-20',
    navHistory: [
      { date: '2026-11-19', nav: 1.0 },
      { date: '2026-11-20', nav: 1.05 }
    ]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.prevNav, 1.0, 1e-9, '上一交易日净值');
  close(metrics.todayPnl, 500, 1e-6, '当日盈亏');
  close(metrics.todayBase, 10000, 1e-6, '当日盈亏基准');
});

test('当日盈亏：当日买入份额不参与当日涨跌', () => {
  // 昨日持有 10000 份 + 今日买入 5000@1.05（不参与涨跌）→ 只算 10000 份的 0.05 差值
  const fund = fundWith([buy('2026-01-01', 1, 10000), buy(todayIso, 1.05, 5250)], {
    nav: 1.05,
    navDate: todayIso,
    navHistory: [
      { date: '2026-11-19', nav: 1.0 },
      { date: todayIso, nav: 1.05 }
    ]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.todayPnl, 500, 1e-6, '只算已结算份额的当日盈亏');
});

test('当日盈亏：无上一交易日净值时不计算（返回 0）', () => {
  // navHistory 只有当日一条（如首次使用），无法计算当日盈亏
  const fund = fundWith([buy('2026-01-01', 1, 10000)], {
    nav: 1.05,
    navDate: '2026-11-20',
    navHistory: [{ date: '2026-11-20', nav: 1.05 }]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.todayPnl, 0, 1e-9, '缺失基准不计算');
  close(metrics.todayBase, 0, 1e-9, '基准为 0');
});

test('当日盈亏：空仓基金不产生当日盈亏', () => {
  const fund = fundWith([], {
    nav: 1.05,
    navDate: '2026-11-20',
    navHistory: [
      { date: '2026-11-19', nav: 1.0 },
      { date: '2026-11-20', nav: 1.05 }
    ]
  });
  const metrics = computeFundMetrics(fund);
  close(metrics.todayPnl, 0, 1e-9, '无持仓当日盈亏为 0');
});

test('computePortfolio：当日盈亏按基准聚合为百分比', () => {
  const state = { funds: [{ id: 'a', navUpdatedAt: 0 }, { id: 'b', navUpdatedAt: 0 }] };
  const metricsMap = new Map([
    ['a', { position: { cost: 10000 }, marketValue: 10500, todayPnl: 500, todayBase: 10000 }],
    ['b', { position: { cost: 20000 }, marketValue: 19800, todayPnl: -200, todayBase: 20000 }]
  ]);
  const portfolio = computePortfolio(state, metricsMap);
  close(portfolio.todayPnl, 300, 1e-6, '当日盈亏求和');
  close(portfolio.todayPnlPct, 1, 1e-9, '300 / 30000 = 1%');
});

// ===== 净值走势触摸查看（navChartPoints / navChartHit） =====

test('navChartPoints：取近 30 天有效净值点并升序排列', () => {
  const recent = (daysAgo, nav) => ({
    date: new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10),
    nav
  });
  const fund = fundWith([], {
    navHistory: [
      recent(40, 1.0),   // 超出 30 天窗口 → 过滤
      recent(3, 1.2),
      recent(5, 1.1),    // 乱序输入 → 排序纠正
      recent(2, 0),      // 无效净值 → 过滤
      recent(1, 1.3)
    ]
  });
  const pts = navChartPoints(fund);
  assert.equal(pts.length, 3, '窗口内有效点 3 个');
  assert.ok(pts[0].date <= pts[1].date && pts[1].date <= pts[2].date, '按日期升序');
  // 不足 2 点 → 空数组
  assert.deepEqual(navChartPoints(fundWith([], { navHistory: [recent(1, 1.0)] })), []);
  assert.deepEqual(navChartPoints(fundWith([], { navHistory: [] })), []);
});

test('navChartHit：ratio 两端命中首末点，坐标与几何常量一致', () => {
  const pts = [
    { date: '2026-11-01', nav: 1.0 },
    { date: '2026-11-11', nav: 1.2 },
    { date: '2026-11-21', nav: 1.1 }
  ];
  const first = navChartHit(pts, 0);
  assert.equal(first.index, 0, 'ratio 0 → 首点');
  assert.equal(first.date, '2026-11-01');
  close(first.xPct, (NAV_CHART_GEO.PX / NAV_CHART_GEO.W) * 100, 1e-6, '首点 x 百分比');
  const last = navChartHit(pts, 1);
  assert.equal(last.index, 2, 'ratio 1 → 末点');
  close(last.xPct, ((NAV_CHART_GEO.W - NAV_CHART_GEO.PX) / NAV_CHART_GEO.W) * 100, 1e-6, '末点 x 百分比');
});

test('navChartHit：日期非等距时命中最近日期点（周末空档）', () => {
  // 日期 0 / 1 / 10 天跨度：ratio 0.9 靠近末段 → 命中第 3 点；ratio 0.05 → 第 1 点
  const pts = [
    { date: '2026-11-01', nav: 1.0 },
    { date: '2026-11-02', nav: 1.1 },
    { date: '2026-11-11', nav: 1.2 }
  ];
  assert.equal(navChartHit(pts, 0.9).index, 2, '靠末段命中末点');
  assert.equal(navChartHit(pts, 0.05).index, 0, '靠首段命中首点');
});

test('navChartHit：无效输入 → null；y 百分比在图内', () => {
  const pts = [
    { date: '2026-11-01', nav: 1.0 },
    { date: '2026-11-30', nav: 1.2 }
  ];
  const mid = navChartHit(pts, 0.5);
  assert.ok(mid.yPct > 0 && mid.yPct < 100, 'y 百分比在 0–100 内');
  assert.equal(navChartHit(pts, NaN).index, 0, '非法 ratio 按 0 钳制 → 首点');
  assert.equal(navChartHit([], 0.5), null, '点数不足');
  assert.equal(navChartHit([{ date: 'bad', nav: 1 }, { date: '2026-11-01', nav: 1 }], 0.5), null, '非法日期过滤后不足');
});

// ===== 持仓区间收益（近一周/近一月/近三月/自选） =====

test('resolvePeriodStartDate：预设 key → N 天前 ISO；自选日期原样；非法 → 空', () => {
  close((Date.parse(todayIso) - Date.parse(resolvePeriodStartDate('W1'))) / 86400000, 7, 0.05, '近一周 = 7 天前');
  close((Date.parse(todayIso) - Date.parse(resolvePeriodStartDate('M1'))) / 86400000, 30, 0.05, '近一月 = 30 天前');
  close((Date.parse(todayIso) - Date.parse(resolvePeriodStartDate('M3'))) / 86400000, 90, 0.05, '近三月 = 90 天前');
  assert.equal(resolvePeriodStartDate('2026-11-01'), '2026-11-01', '自选日期原样返回');
  assert.equal(resolvePeriodStartDate('XX'), '', '非法 key');
  assert.equal(resolvePeriodStartDate(''), '', '空输入');
  assert.deepEqual(Object.keys(PERIOD_PRESETS), ['W1', 'M1', 'M3']);
});

test('computePeriodReturn：净值区间涨跌幅，起始日周末自动取最近交易日', () => {
  // 11-01(周日) 无净值 → 兜底取 10-31；当前净值 1.2 → (1.2/1.1−1)×100
  const fund = fundWith([], {
    nav: 1.2,
    navDate: '2026-11-30',
    navHistory: [
      { date: '2026-10-31', nav: 1.1 },
      { date: '2026-11-30', nav: 1.2 }
    ]
  });
  const r = computePeriodReturn(fund, '2026-11-01');
  assert.equal(r.startDate, '2026-10-31', '起始日取最近有记录交易日');
  close(r.baseNav, 1.1, 1e-9);
  close(r.pct, (1.2 / 1.1 - 1) * 100, 1e-9, '区间涨跌幅');
});

test('computePeriodReturn：早于记录 / 晚于最新净值日 / 非法起始日 → null', () => {
  const fund = fundWith([], {
    nav: 1.2,
    navDate: '2026-11-30',
    navHistory: [{ date: '2026-11-30', nav: 1.2 }]
  });
  assert.equal(computePeriodReturn(fund, '2026-11-01'), null, '早于本地记录');
  assert.equal(computePeriodReturn(fund, '2026-12-15'), null, '晚于最新净值日');
  assert.equal(computePeriodReturn(fund, ''), null, '空起始日');
  assert.equal(computePeriodReturn(fund, 'BADKEY'), null, '非法 key');
});

// ===== 目标净值与观察基准（详情页「目标与观察」卡） =====

test('computeFundTargets：目标在上方显示还需上涨的百分比', () => {
  // 当前 1.0，目标 1.25 → 还需上涨 25%
  const fund = fundWith([], { nav: 1.0, targetNav: 1.25 });
  const t = computeFundTargets(fund);
  close(t.targetNav, 1.25, 1e-9, '目标净值');
  close(t.targetGapPct, 25, 1e-9, '距离目标 +25%');
  assert.equal(t.targetDate, '', '旧版手输无目标日期');
});

test('computeFundTargets：targetBase（按日期解析）优先于旧 targetNav', () => {
  const fund = fundWith([], { nav: 1.0, targetNav: 9.9, targetBase: { date: '2026-12-01', nav: 1.25 } });
  const t = computeFundTargets(fund);
  close(t.targetNav, 1.25, 1e-9, '以 targetBase 净值为准');
  assert.equal(t.targetDate, '2026-12-01');
  close(t.targetGapPct, 25, 1e-9, '还需上涨 25%');
});

test('computeFundTargets：已超过目标显示负差距与超出幅度', () => {
  // 当前 1.2，目标 1.0 → gap = -16.67%（回到目标需下跌），超出幅度 = +20%（相对目标）
  const fund = fundWith([], { nav: 1.2, targetNav: 1.0 });
  const t = computeFundTargets(fund);
  close(t.targetGapPct, (1.0 / 1.2 - 1) * 100, 1e-9, '距目标（相对当前）');
  close(t.targetOvershootPct, 20, 1e-9, '已超目标幅度（相对目标）');
  // 未超时 overshoot 为 null
  const below = computeFundTargets(fundWith([], { nav: 1.0, targetNav: 1.25 }));
  assert.equal(below.targetOvershootPct, null);
});

test('computeFundTargets：未设置/无效数据返回 null 或 0', () => {
  const t = computeFundTargets(fundWith([], { nav: 1.0 }));
  close(t.targetNav, 0, 1e-9, '未设置目标为 0');
  assert.equal(t.targetGapPct, null, '未设置差距为 null');
  assert.equal(t.watchBase, null, '未设置基准为 null');
  assert.equal(t.watchChangePct, null, '未设置基准涨跌为 null');
  // 非法基准（无日期/净值非正）→ 视为未设置
  const bad = computeFundTargets(fundWith([], { nav: 1.0, watchBase: { date: '', nav: 1.1 } }));
  assert.equal(bad.watchBase, null);
  const bad2 = computeFundTargets(fundWith([], { nav: 1.0, watchBase: { date: '2026-12-01', nav: 0 } }));
  assert.equal(bad2.watchBase, null);
});

test('computeFundTargets：观察基准涨跌百分比', () => {
  // 基准 1.1，当前 1.0 → -9.09%；基准 0.9，当前 1.0 → +11.11%
  const down = computeFundTargets(fundWith([], { nav: 1.0, watchBase: { date: '2026-12-01', nav: 1.1 } }));
  close(down.watchChangePct, (1.0 / 1.1 - 1) * 100, 1e-9, '相对基准下跌');
  const up = computeFundTargets(fundWith([], { nav: 1.0, watchBase: { date: '2026-12-01', nav: 0.9 } }));
  close(up.watchChangePct, (1.0 / 0.9 - 1) * 100, 1e-9, '相对基准上涨');
});

test('resolveWatchBaseNav：精确命中与周末自动取之前最近交易日', () => {
  const fund = fundWith([], {
    navHistory: [
      { date: '2026-11-27', nav: 1.1 }, // 周五
      { date: '2026-11-30', nav: 1.2 }  // 周一
    ]
  });
  const exact = resolveWatchBaseNav(fund, '2026-11-27');
  assert.equal(exact.date, '2026-11-27');
  close(exact.nav, 1.1, 1e-9, '精确命中');
  const weekend = resolveWatchBaseNav(fund, '2026-11-28'); // 周六，无净值
  assert.equal(weekend.date, '2026-11-27', '周末取之前最近交易日');
  close(weekend.nav, 1.1, 1e-9);
});

test('resolveWatchBaseNav：早于全部记录 / 晚于最新净值日 → null', () => {
  const fund = fundWith([], {
    nav: 1.2,
    navDate: '2026-11-30',
    navHistory: [{ date: '2026-11-30', nav: 1.2 }]
  });
  assert.equal(resolveWatchBaseNav(fund, '2026-11-20'), null, '早于本地记录不可作基准');
  assert.equal(resolveWatchBaseNav(fund, '2026-12-01'), null, '未来日期尚无净值');
  assert.equal(resolveWatchBaseNav(fund, ''), null, '空日期');
  // navDate 恰为所选日但不在 navHistory 中 → 用 fund.nav 兜底
  const fundNoHistory = fundWith([], { nav: 1.5, navDate: '2026-11-30', navHistory: [] });
  const fallback = resolveWatchBaseNav(fundNoHistory, '2026-11-30');
  assert.equal(fallback.date, '2026-11-30');
  close(fallback.nav, 1.5, 1e-9);
});

// ===== 基金自动归类 classifyAssetClass（F10 FTYPE → 三资产） =====

test('自动归类：债券类型 → BOND', () => {
  assert.equal(classifyAssetClass('债券型-混合二级'), 'BOND');
  assert.equal(classifyAssetClass('被动债券型基金'), 'BOND');
});

test('自动归类：黄金类型 / 指数型-其他且跟踪 AU9999 → GOLD', () => {
  assert.equal(classifyAssetClass('股票型-黄金'), 'GOLD');
  assert.equal(classifyAssetClass('指数型-其他', 'AU9999'), 'GOLD');
  assert.equal(classifyAssetClass('指数型-其他', 'au9999'), 'GOLD'); // 大小写不敏感
  // 「指数型-其他」但非黄金标的 → 权益
  assert.equal(classifyAssetClass('指数型-其他', 'H30269'), 'EQUITY');
});

test('自动归类：股票/指数/混合/QDII/空值 → EQUITY', () => {
  assert.equal(classifyAssetClass('指数型-股票'), 'EQUITY');
  assert.equal(classifyAssetClass('股票型'), 'EQUITY');
  assert.equal(classifyAssetClass('混合型-偏股'), 'EQUITY');
  assert.equal(classifyAssetClass('指数型-海外股票'), 'EQUITY');
  assert.equal(classifyAssetClass(''), 'EQUITY');
  assert.equal(classifyAssetClass(null), 'EQUITY');
  assert.equal(classifyAssetClass(undefined, ''), 'EQUITY');
});

test('自动归类：FTYPE 原值与 ftype 缺省兼容（normalizeState 补齐）', () => {
  const legacy = normalizeState({
    version: VERSION,
    funds: [{ code: '000961', name: 'x', nav: 1 }]
  });
  assert.equal(legacy.funds[0].ftype, '');
  assert.equal(legacy.funds[0].assetClass, 'EQUITY');
  assert.equal('assetClassAuto' in legacy.funds[0], false); // v4 起删除该字段
});

// ===== 手动大类取消：v3→v4 迁移（sanitizeFund 幂等重推导） =====

test('迁移 v4：手动标记不保留，FTYPE 完全决定大类', () => {
  const migrated = normalizeState({
    version: 3,
    funds: [
      { code: '110027', assetClassAuto: false, assetClass: 'BOND', ftype: '债券型-混合二级' },
      { code: '000217', assetClass: 'BOND', ftype: '指数型-其他' } // 错标债券 → 回正 EQUITY
    ]
  });
  assert.equal('assetClassAuto' in migrated.funds[0], false);
  assert.equal(migrated.funds[0].assetClass, 'BOND');
  assert.equal(migrated.funds[1].assetClass, 'EQUITY');
});

test('迁移 v4：原 GOLD 大类保留（防 AU9999 类无 indexCode 打回）', () => {
  const migrated = normalizeState({
    version: 3,
    funds: [{ code: '002207', assetClass: 'GOLD', ftype: '指数型-其他' }]
  });
  assert.equal(migrated.funds[0].assetClass, 'GOLD');
  // 幂等：重复迁移结果一致
  const again = normalizeState(migrated);
  assert.deepEqual(again.funds[0], migrated.funds[0]);
});

test('迁移 v4：FTYPE 含黄金/债券优先于原大类', () => {
  const migrated = normalizeState({
    version: 3,
    funds: [
      { code: '000217', assetClass: 'EQUITY', ftype: 'ETF联接-黄金' },
      { code: '110027', assetClass: 'EQUITY', ftype: '混合债券型二级' }
    ]
  });
  assert.equal(migrated.funds[0].assetClass, 'GOLD');
  assert.equal(migrated.funds[1].assetClass, 'BOND');
});

test('迁移 v6+：VERSION ≥ 6 且幂等（同一数据重复迁移 deepEqual）', () => {
  assert.ok(VERSION >= 6);
  const raw = {
    version: 3,
    funds: [
      { code: '000961', name: 'x', nav: 1.2, assetClass: 'BOND', ftype: '指数型-股票' },
      { code: '110022', name: 'y', nav: 2.1 }
    ]
  };
  const first = normalizeState(raw);
  const second = normalizeState(first);
  assert.deepEqual(second, first);
});

test('定投：nextSipDates 每日模式跳过周末', () => {
  // 2026-11-23 周一 ~ 2026-11-29 周日 → 工作日 23/24/25/26/27
  const dates = nextSipDates(
    { enabled: true, freq: 'DAILY', amount: 500 },
    '2026-11-23',
    '2026-11-29'
  );
  assert.deepEqual(dates, ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27']);
});

test('定投：nextSipDates 每周模式只取指定周几', () => {
  // 2026-11-23 周一 ~ 2026-11-29 周日，选周三(3) → 只有 11-25
  const dates = nextSipDates(
    { enabled: true, freq: 'WEEKLY', weekday: 3, amount: 500 },
    '2026-11-23',
    '2026-11-29'
  );
  assert.deepEqual(dates, ['2026-11-25']);
});

test('定投：nextSipDates 边界（空计划/日期倒序返回空数组）', () => {
  assert.deepEqual(nextSipDates(null, '2026-11-01', '2026-11-30'), []);
  assert.deepEqual(nextSipDates({ enabled: false, freq: 'DAILY' }, '2026-11-01', '2026-11-30'), []);
  assert.deepEqual(
    nextSipDates({ enabled: true, freq: 'DAILY' }, '2026-11-30', '2026-11-01'),
    []
  );
});

test('定投：computeSipTrades 只对有净值的交易日补投（节假日自动跳过）', () => {
  // navHistory 缺 11-26（模拟节假日）→ 定投跳过该日
  const fund = {
    navHistory: [
      { date: '2026-11-23', nav: 1.5 },
      { date: '2026-11-24', nav: 1.52 },
      { date: '2026-11-25', nav: 1.49 },
      { date: '2026-11-27', nav: 1.51 }
    ]
  };
  const trades = computeSipTrades(fund, { enabled: true, freq: 'DAILY', amount: 300, startDate: '2026-11-23', totalShares: 0, totalAmount: 0, lastDate: '' });
  assert.deepEqual(
    trades.map((t) => t.date),
    ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27'],
    '应跳过无净值的 11-26'
  );
  // 首笔：300 元 @1.5 → 200 份
  assert.ok(Math.abs(trades[0].shares - 200) < 1e-9);
  assert.equal(trades[0].amount, 300);
});

test('定投：回溯修改起始日 → recomputeSipAggregate 重算交叉区间累计', () => {
  // 净值覆盖：2026-01-01 ~ 2026-03-06（均为工作日）
  const navHistory = [
    { date: '2026-01-01', nav: 1 },
    { date: '2026-01-02', nav: 1 },
    { date: '2026-02-27', nav: 1 },
    { date: '2026-03-02', nav: 1 },
    { date: '2026-03-03', nav: 1 },
    { date: '2026-03-04', nav: 1 },
    { date: '2026-03-05', nav: 1 },
    { date: '2026-03-06', nav: 1 }
  ];
  const fund = { navHistory };
  // 老计划：2026-01-01 起每日 100，已执行到 2026-03-05（7 个交易日 → 700 元 / 700 份）
  const prev = {
    enabled: true,
    freq: 'DAILY',
    weekday: 1,
    amount: 100,
    startDate: '2026-01-01',
    segments: [{ startDate: '2026-01-01', freq: 'DAILY', weekday: 1, amount: 100 }],
    totalShares: 700,
    totalAmount: 700,
    lastDate: '2026-03-05'
  };
  const executed = computeSipTrades(fund, prev);
  assert.deepEqual(executed.map((t) => t.date), ['2026-03-06'], '老计划只剩 03-06 待执行');

  // 新计划：2026-03-01 起每日 10 → 交叉区间 03-02~03-05 由 100 修正为 10
  const next = {
    ...prev,
    amount: 10,
    segments: [
      { startDate: '2026-01-01', freq: 'DAILY', weekday: 1, amount: 100 },
      { startDate: '2026-03-01', freq: 'DAILY', weekday: 1, amount: 10 }
    ]
  };
  const agg = recomputeSipAggregate(fund, next, prev);
  // 01-01、01-02、02-27 三段按 100 = 300；03-02~03-05 四段按 10 = 40
  close(agg.totalAmount, 340, 1e-9, '交叉区间按新计划重算');
  close(agg.totalShares, 340, 1e-9, '份额同步重算（净值 1）');

  // 回算后继续执行：03-06 按新计划金额 10
  const after = computeSipTrades(fund, { ...next, totalShares: agg.totalShares, totalAmount: agg.totalAmount });
  assert.deepEqual(after.map((t) => [t.date, t.amount]), [['2026-03-06', 10]], '新分段对其后执行生效');
});

test('定投：mergeSipSegments 新计划自起始日起覆盖其后旧段（最新计划优先）', () => {
  const prev = [
    { startDate: '2026-01-05', freq: 'DAILY', weekday: 1, amount: 100 },
    { startDate: '2026-03-02', freq: 'DAILY', weekday: 1, amount: 200 }
  ];
  // 起始日落在两段之间 → 更早的 01-05 段保留，03-02 段被新计划覆盖
  assert.deepEqual(
    mergeSipSegments(prev, { startDate: '2026-02-02', freq: 'DAILY', weekday: 1, amount: 300 }),
    [
      { startDate: '2026-01-05', freq: 'DAILY', weekday: 1, amount: 100 },
      { startDate: '2026-02-02', freq: 'DAILY', weekday: 1, amount: 300 }
    ],
    '交叉区间以新计划为准'
  );
  // 起始日与某旧段相同 → 该段参数被替换（同一交易日多方案以最新为准）
  assert.deepEqual(
    mergeSipSegments(prev, { startDate: '2026-03-02', freq: 'DAILY', weekday: 1, amount: 999 }),
    [
      { startDate: '2026-01-05', freq: 'DAILY', weekday: 1, amount: 100 },
      { startDate: '2026-03-02', freq: 'DAILY', weekday: 1, amount: 999 }
    ]
  );
  // 起始日早于全部旧段 → 旧段全部被覆盖
  assert.deepEqual(
    mergeSipSegments(prev, { startDate: '2026-01-05', freq: 'WEEKLY', weekday: 3, amount: 50 }),
    [{ startDate: '2026-01-05', freq: 'WEEKLY', weekday: 3, amount: 50 }]
  );
});

test('定投：多次编辑计划后每个交易日均以最新计划为准', () => {
  // 2026-01-05 ~ 2026-03-31 工作日净值（净值恒为 1，便于按金额核对）
  const navHistory = [];
  for (let d = new Date('2026-01-05T12:00:00'); d <= new Date('2026-03-31T12:00:00'); d.setDate(d.getDate() + 1)) {
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    navHistory.push({ date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, nav: 1 });
  }
  const fund = { navHistory };
  // 与 app.js::handleSip 同口径：合并分段 → 回算交叉区间 → 执行待投
  const save = (startDate, amount) => {
    const prev = fund.sip || null;
    const segments = mergeSipSegments(prev ? sipSegments(prev) : [], { startDate, freq: 'DAILY', weekday: 1, amount });
    const next = {
      enabled: true,
      freq: 'DAILY',
      weekday: 1,
      amount,
      startDate: segments[0].startDate,
      segments,
      totalShares: prev ? prev.totalShares : 0,
      totalAmount: prev ? prev.totalAmount : 0,
      lastDate: prev ? prev.lastDate : ''
    };
    if (prev) {
      const agg = recomputeSipAggregate(fund, next, prev);
      next.totalShares = agg.totalShares;
      next.totalAmount = agg.totalAmount;
    }
    fund.sip = next;
    computeSipTrades(fund, next).forEach((item) => {
      next.totalAmount += item.amount;
      next.totalShares += item.shares;
      next.lastDate = item.date;
    });
  };
  save('2026-01-05', 100);
  save('2026-02-02', 200);
  save('2026-03-02', 300);
  save('2026-02-16', 500); // 回溯到 02-02 ~ 03-02 之间 → 两段都被覆盖
  save('2026-02-16', 700); // 起始日不变改金额 → 仍自 02-16 生效

  // 终态：01-05 起 100、02-02 起 200、02-16 起 700；03-02 段被回溯编辑覆盖
  assert.deepEqual(fund.sip.segments, [
    { startDate: '2026-01-05', freq: 'DAILY', weekday: 1, amount: 100 },
    { startDate: '2026-02-02', freq: 'DAILY', weekday: 1, amount: 200 },
    { startDate: '2026-02-16', freq: 'DAILY', weekday: 1, amount: 700 }
  ]);
  // 每个交易日只按「最近一次覆盖它的方案」计一次金额
  const expected = navHistory.reduce((sum, point) => {
    if (point.date >= '2026-02-16') return sum + 700;
    if (point.date >= '2026-02-02') return sum + 200;
    return sum + 100;
  }, 0);
  close(fund.sip.totalAmount, expected, 1e-9, '累计金额按最终方案逐日重算');
  close(fund.sip.totalShares, expected, 1e-9, '净值 1 时份额与金额一致');
  assert.equal(fund.sip.lastDate, navHistory[navHistory.length - 1].date, '无重复执行');
});

test('定投：旧累计小于窗口理论值（净值回填补齐）时不被清零', () => {
  const fund = {
    navHistory: [
      { date: '2026-01-01', nav: 1 },
      { date: '2026-01-02', nav: 1 },
      { date: '2026-02-27', nav: 1 },
      { date: '2026-03-02', nav: 1 }
    ]
  };
  // 旧累计只记录了 100（实际窗口内按旧方案应为 400）→ 差额不倒扣
  const prev = {
    enabled: true,
    segments: [{ startDate: '2026-01-01', freq: 'DAILY', weekday: 1, amount: 100 }],
    totalShares: 100,
    totalAmount: 100,
    lastDate: '2026-03-02'
  };
  const next = {
    ...prev,
    segments: [
      { startDate: '2026-01-01', freq: 'DAILY', weekday: 1, amount: 100 },
      { startDate: '2026-02-01', freq: 'DAILY', weekday: 1, amount: 50 }
    ]
  };
  const agg = recomputeSipAggregate(fund, next, prev);
  // 01-01、01-02 按 100 = 200；02-27、03-02 按 50 = 100
  close(agg.totalAmount, 300, 1e-9, '按窗口内新方案重算且不清零');
});

test('定投：分段方案按当日生效段执行（旧段金额不随后续分段变化）', () => {
  const fund = {
    navHistory: [
      { date: '2026-03-04', nav: 1 },
      { date: '2026-03-05', nav: 1 },
      { date: '2026-03-06', nav: 1 }
    ]
  };
  const sip = {
    enabled: true,
    segments: [
      { startDate: '2026-03-01', freq: 'DAILY', weekday: 1, amount: 100 },
      { startDate: '2026-03-05', freq: 'DAILY', weekday: 1, amount: 10 }
    ],
    totalShares: 0,
    totalAmount: 0,
    lastDate: ''
  };
  const rows = computeSipTrades(fund, sip);
  assert.deepEqual(rows.map((t) => [t.date, t.amount]), [
    ['2026-03-04', 100],
    ['2026-03-05', 10],
    ['2026-03-06', 10]
  ]);
});

test('定投：computeSipTrades 从最近执行日次日续投，不重复历史', () => {
  const fund = {
    navHistory: [
      { date: '2026-11-23', nav: 1.5 },
      { date: '2026-11-24', nav: 1.52 },
      { date: '2026-11-25', nav: 1.49 }
    ]
  };
  // 已定投到 11-24 → 只补 11-25
  const trades = computeSipTrades(fund, { enabled: true, freq: 'DAILY', amount: 100, startDate: '2026-11-23', totalShares: 100, totalAmount: 150, lastDate: '2026-11-24' });
  assert.deepEqual(trades.map((t) => t.date), ['2026-11-25']);
});

test('定投：computeSipTrades 起始日在净值区间之后返回空；无净值返回空', () => {
  const fund = { navHistory: [{ date: '2026-11-20', nav: 1.5 }] };
  assert.deepEqual(
    computeSipTrades(fund, { enabled: true, freq: 'DAILY', amount: 100, startDate: '2026-11-25', lastDate: '' }),
    []
  );
  assert.deepEqual(computeSipTrades({ navHistory: [] }, { enabled: true, freq: 'DAILY', amount: 100 }), []);
});

test('定投：sipSyntheticTrade 聚合合成 BUY，参与 computePosition 摊薄成本', () => {
  const sip = { enabled: true, freq: 'DAILY', amount: 500, startDate: '2026-11-01', totalShares: 700, totalAmount: 1000, lastDate: '2026-11-20' };
  const synth = sipSyntheticTrade(sip);
  assert.ok(synth, '有累计应合成记录');
  assert.equal(synth.type, 'BUY');
  assert.equal(synth.source, 'SIP');
  assert.equal(synth.amount, 1000);
  assert.equal(synth.shares, 700);
  assert.equal(synth.date, '2026-11-01');
  assert.ok(Math.abs(synth.nav - 1000 / 700) < 1e-9);
  // 合成记录 + 手动买入 → computePosition 的份额/成本正确合并
  const position = computePosition([
    { type: 'BUY', date: '2026-11-05', nav: 1.2, amount: 1200, shares: 1000, fee: 0, source: 'MANUAL' },
    synth
  ]);
  assert.ok(Math.abs(position.shares - 1700) < 1e-9);
  assert.ok(Math.abs(position.cost - 2200) < 1e-9);
  // 无累计 → null
  assert.equal(sipSyntheticTrade({ enabled: true, totalAmount: 0, totalShares: 0 }), null);
  assert.equal(sipSyntheticTrade(null), null);
});

test('定投迁移：v5 逐笔 SIP 记录聚合进 sip 并从 trades 移除（幂等）', () => {
  const migrated = normalizeState({
    version: 5,
    funds: [{
      code: '110022',
      nav: 1.5,
      navHistory: [{ date: '2026-11-20', nav: 1.5 }],
      trades: [
        { type: 'BUY', date: '2026-11-10', nav: 1.5, amount: 500, shares: 333.3333, fee: 0, source: 'SIP' },
        { type: 'BUY', date: '2026-11-11', nav: 1.6, amount: 500, shares: 312.5, fee: 0, source: 'SIP' },
        { type: 'BUY', date: '2026-11-05', nav: 1.4, amount: 10000, shares: 7142.857, fee: 0, source: 'BASE' }
      ],
      sip: { enabled: true, freq: 'DAILY', amount: 500, startDate: '2026-11-10' }
    }]
  });
  const fund = migrated.funds[0];
  // 逐笔 SIP 已移除，BASE 保留
  assert.equal(fund.trades.filter((t) => t.source === 'SIP').length, 0);
  assert.equal(fund.trades.filter((t) => t.source === 'BASE').length, 1);
  // 聚合累计 = Σ 逐笔
  assert.ok(Math.abs(fund.sip.totalAmount - 1000) < 0.01);
  assert.ok(Math.abs(fund.sip.totalShares - (333.3333 + 312.5)) < 0.01);
  assert.equal(fund.sip.lastDate, '2026-11-11');
  // 幂等：重复迁移不变
  const again = normalizeState(migrated);
  assert.deepEqual(again, migrated);
});

test('定投迁移：停用状态下的 SIP 合成 BUY 记录保留在 trades（不被误删）', () => {
  const migrated = normalizeState({
    version: 5,
    funds: [{
      code: '110022',
      nav: 1.5,
      trades: [
        { type: 'BUY', date: '2026-11-10', nav: 1.5, amount: 1000, shares: 666.6667, fee: 0, source: 'SIP' }
      ],
      sip: null
    }]
  });
  // 无启用计划 → 聚合记录是历史定投停用转换产物，保留
  assert.equal(migrated.funds[0].trades.length, 1);
  assert.equal(migrated.funds[0].trades[0].source, 'SIP');
});

test('底仓迁移：旧版 holdingBase（PNL）无 BASE 记录时自动补建交易', () => {
  // 补仓后止损线应随新成本上移 → 前提是持仓成本可从迁移数据恢复
  const migrated = normalizeState({
    version: 3,
    funds: [{
      code: '110022',
      nav: 1.5,
      navHistory: [{ date: '2026-11-20', nav: 1.5 }],
      holdingBase: { source: 'PNL', amount: 10500, pct: 5, nav: 1.5, date: '2026-10-01' }
    }]
  });
  const base = migrated.funds[0].trades.find((t) => t.type === 'BUY' && t.source === 'BASE');
  assert.ok(base, '应有补建的底仓记录');
  // 成本 = 10500 / 1.05 = 10000；份额 = 10500 / 1.5 = 7000；nav = 10000/7000 ≈ 1.4286
  assert.ok(Math.abs(base.amount - 10000) < 0.01);
  assert.ok(Math.abs(base.shares - 7000) < 0.01);
  assert.equal(base.date, '2026-10-01');
});

test('底仓迁移：holdingBase（TRADE）按投入本金 + 成交净值补建', () => {
  const migrated = normalizeState({
    version: 3,
    funds: [{
      code: '000961',
      nav: 1.2,
      holdingBase: { source: 'TRADE', amount: 12000, nav: 1.2, date: '2026-09-15' }
    }]
  });
  const base = migrated.funds[0].trades.find((t) => t.type === 'BUY' && t.source === 'BASE');
  assert.ok(base);
  assert.ok(Math.abs(base.amount - 12000) < 0.01);
  assert.ok(Math.abs(base.shares - 10000) < 0.01);
  assert.equal(base.nav, 1.2);
});

test('底仓迁移幂等：已有 BASE 记录不重复补建；重复迁移结果一致', () => {
  const withBase = normalizeState({
    version: 5,
    funds: [{
      code: '110022',
      nav: 1.5,
      trades: [{ type: 'BUY', date: '2026-11-01', nav: 1.4, amount: 9000, shares: 6428, fee: 0, source: 'BASE' }],
      holdingBase: { source: 'PNL', amount: 10500, pct: 5, nav: 1.5, date: '2026-10-01' }
    }]
  });
  // 已有 BASE 记录 → holdingBase 被忽略，不产生第二笔底仓
  const bases = withBase.funds[0].trades.filter((t) => t.type === 'BUY' && t.source === 'BASE');
  assert.equal(bases.length, 1);
  const again = normalizeState(withBase);
  assert.deepEqual(again, withBase);
});

test('底仓迁移：holdingBase 缺失/非法时保持空仓（不造数据）', () => {
  const migrated = normalizeState({
    version: 5,
    funds: [
      { code: '110022', nav: 1.5, holdingBase: { source: 'PNL', amount: 0, pct: 5, nav: 1.5 } },
      { code: '000961', nav: 1.2 }
    ]
  });
  assert.equal(migrated.funds[0].trades.length, 0);
  assert.equal(migrated.funds[1].trades.length, 0);
});

// ===== 今日关注聚合 summarizeAttention =====

function attentionMetrics(status, extra = {}) {
  return {
    fund: { id: extra.id || 'f1', name: extra.name || '测试基金', code: '000001' },
    status,
    triggeredTiers: extra.triggeredTiers || [],
    strategy: extra.strategy === undefined ? { takeProfitSellRatio: 40 } : extra.strategy,
    ...extra
  };
}

test('关注聚合：混合状态计数正确，非法状态按 normal 计数', () => {
  const summary = summarizeAttention([
    attentionMetrics('stop'),
    attentionMetrics('add'),
    attentionMetrics('add'),
    attentionMetrics('takeProfit'),
    attentionMetrics('nearStop'),
    attentionMetrics('normal'),
    attentionMetrics('none'),
    { fund: { id: 'f8', name: 'x' }, status: 'bogus' }
  ]);
  assert.deepEqual(summary.counts, {
    stop: 1, trailing: 0, takeProfit: 1, add: 2, nearStop: 1, normal: 2, none: 1
  });
  assert.equal(summary.items.length, 5);
});

test('关注聚合：条目按严重度排序（stop 最前，nearStop 最后）', () => {
  const summary = summarizeAttention([
    attentionMetrics('nearStop', { id: 'a' }),
    attentionMetrics('add', { id: 'b' }),
    attentionMetrics('stop', { id: 'c' }),
    attentionMetrics('trailing', { id: 'd' })
  ]);
  assert.deepEqual(
    summary.items.map((i) => i.status),
    ['stop', 'trailing', 'add', 'nearStop']
  );
});

test('关注聚合：takeProfit 文案带预设卖出比例；add 多档合并金额求和', () => {
  const summary = summarizeAttention([
    attentionMetrics('takeProfit', { strategy: { takeProfitSellRatio: 40 } }),
    attentionMetrics('add', {
      triggeredTiers: [
        { index: 0, amount: 1200 },
        { index: 2, amount: 2800 }
      ]
    })
  ]);
  assert.equal(summary.items[0].text, '触发止盈 → 可按预设先卖 40%');
  assert.equal(summary.items[1].text, '第 1 档、第 3 档触发 → 可补仓 4000 元');
});

test('关注聚合：normal/none 不产条目；空列表全零；名称缺失兜底基金代码', () => {
  const empty = summarizeAttention([]);
  assert.equal(empty.items.length, 0);
  assert.deepEqual(empty.counts, {
    stop: 0, trailing: 0, takeProfit: 0, add: 0, nearStop: 0, normal: 0, none: 0
  });
  const noName = summarizeAttention([{ fund: { id: 'f9', code: '888888' }, status: 'stop' }]);
  assert.equal(noName.items[0].name, '888888');
  assert.equal(summarizeAttention(null).items.length, 0);
});

// ===== 策略回测 backtestStrategy =====

function navSeries(values) {
  return values.map((nav, i) => ({
    date: `2026-01-${String(i + 1).padStart(2, '0')}`,
    nav
  }));
}

function closeTo(actual, expected, tol = 0.01, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: 期望 ${expected}±${tol}，实际 ${actual}`
  );
}

test('回测：样本不足 20 天 → ok:false', () => {
  const result = backtestStrategy(navSeries(Array.from({ length: 10 }, () => 1)), DEFAULT_STRATEGY);
  assert.equal(result.ok, false);
  assert.ok(result.reason.includes('样本不足'));
});

test('回测：时间段过滤（startDate/endDate 截取样本，自选区间样本不足拒绝）', () => {
  // 30 天全为 1 的序列（无触发）；截取后 20 天 → 总收益 0、买入持有 0，样本区间反映截取
  const values = Array.from({ length: 30 }, () => 1);
  const series = navSeries(values); // 2026-01-01 ~ 2026-01-30
  const full = backtestStrategy(series, DEFAULT_STRATEGY);
  assert.equal(full.ok, true);
  assert.equal(full.sampleSize, 30);

  const sliced = backtestStrategy(series, DEFAULT_STRATEGY, 10000, {
    startDate: '2026-01-05',
    endDate: '2026-01-24'
  });
  assert.equal(sliced.ok, true);
  assert.equal(sliced.sampleSize, 20, '时间段截取后样本数');
  assert.equal(sliced.startDate, '2026-01-05');
  assert.equal(sliced.endDate, '2026-01-24');
  closeTo(sliced.totalReturnPct, 0, 0.01, '平盘序列区间收益');
  closeTo(sliced.buyHoldReturnPct, 0, 0.01, '平盘序列买入持有');

  // 只传其一也生效：仅 endDate（截取后仍 ≥20 个样本）
  const endOnly = backtestStrategy(series, DEFAULT_STRATEGY, 10000, { endDate: '2026-01-25' });
  assert.equal(endOnly.ok, true);
  assert.equal(endOnly.sampleSize, 25, '仅 endDate 截取');

  // 区间内样本 < 20 → ok:false，提示语区分时间段
  const tooShort = backtestStrategy(series, DEFAULT_STRATEGY, 10000, {
    startDate: '2026-01-25'
  });
  assert.equal(tooShort.ok, false);
  assert.ok(tooShort.reason.includes('时间段'), '提示所选时间段样本不足');

  // 非法日期字符串 → 忽略过滤，等同全区间
  const badDate = backtestStrategy(series, DEFAULT_STRATEGY, 10000, { startDate: 'not-a-date' });
  assert.equal(badDate.ok, true);
  assert.equal(badDate.sampleSize, 30);
});

test('回测：分红再投（cumNav 口径）——除息日按当日净值再投入，成本摊薄、invested 不变', () => {
  // 10 天平盘 1.0 → 第 11 天除息：nav 1.0→0.97（每份分红 0.03），cumNav 保持 1.0；
  // 随后净值修复回 1.0，cumNav = 1.03。首日全仓 10000 元 = 10000 份，
  // 分红再投 = 10000×0.03 = 300 元 → 买入 300/0.97 份，总份额 ≈ 10309.28
  const points = [];
  for (let i = 0; i < 10; i++) points.push({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, nav: 1.0, cumNav: 1.0 });
  points.push({ date: '2026-01-11', nav: 0.97, cumNav: 1.0 });
  for (let i = 11; i < 25; i++) points.push({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, nav: 1.0, cumNav: 1.03 });
  const result = backtestStrategy(points, DEFAULT_STRATEGY);
  assert.equal(result.ok, true);
  assert.equal(result.counts.dividends, 1, '一次分红事件');
  assert.equal(result.counts.stopLoss + result.counts.takeProfit + result.counts.trailing + result.counts.addBuys, 0, '0.97 高于补仓触发价 0.95，无策略触发');
  assert.equal(result.totalInvested, 10000, '再投入不计入 invested');
  closeTo(result.dividendTotal, 300, 0.01, '分红金额');
  closeTo(result.finalMarketValue, 10000 * (1 + 0.03 / 0.97), 0.5, '再投份额按除息日净值买入后修复回 1.0');
  closeTo(result.totalReturnPct, ((10000 * (1 + 0.03 / 0.97) - 10000) / 10000) * 100, 0.05, '总收益含再投增益');
  closeTo(result.buyHoldReturnPct, 3, 0.01, '买入持有按累计净值口径 1.0→1.03');
});

test('回测：无 cumNav 的旧数据序列 → 不建模分红，行为与旧口径一致', () => {
  const values = [];
  for (let i = 0; i < 10; i++) values.push(1.0);
  values.push(0.97);
  for (let i = 11; i < 25; i++) values.push(1.0);
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.counts.dividends, 0);
  assert.equal(result.dividendTotal, 0);
  closeTo(result.totalReturnPct, 0, 0.01, '无分红建模时平盘往返收益为 0');
  closeTo(result.buyHoldReturnPct, 0, 0.01, '回退单位净值口径');
});

test('回测：cumNav 舍入噪声（<5e-4）不误判为分红', () => {
  const points = [];
  for (let i = 0; i < 12; i++) points.push({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, nav: 1.0, cumNav: 1.0 });
  points.push({ date: '2026-01-13', nav: 1.0, cumNav: 1.0001 });
  for (let i = 13; i < 25; i++) points.push({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, nav: 1.0, cumNav: 1.0001 });
  const result = backtestStrategy(points, DEFAULT_STRATEGY);
  assert.equal(result.counts.dividends, 0, 'ΔcumNav−Δnav = 1e-4 低于阈值');
});

test('回测：单日急跌破止损线 → 清仓离场，无补仓（补仓只在持仓时执行）', () => {
  // 首日 1.0 全仓买入 10000 元 = 10000 份；次日 0.85 ≤ 止损线 0.88 → 按 0.85 清仓
  const values = [1.0, 0.85];
  while (values.length < 20) values.push(0.85);
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.ok, true);
  assert.equal(result.counts.stopLoss, 1);
  assert.equal(result.counts.addBuys, 0);
  assert.equal(result.counts.takeProfit, 0);
  assert.equal(result.counts.trailing, 0);
  closeTo(result.finalCash, 8500, 0.01, 'finalCash');
  closeTo(result.finalMarketValue, 0, 0.01, 'finalMarketValue');
  closeTo(result.totalReturnPct, -15, 0.01, 'totalReturnPct');
  closeTo(result.buyHoldReturnPct, -15, 0.01, 'buyHoldReturnPct');
  closeTo(result.maxDrawdownPct, 15, 0.01, 'maxDrawdownPct');
});

test('回测：单边上涨 → 首次达止盈线卖出 40%，峰值回撤未达不触发移动止盈', () => {
  // 1.0 起步每日 +0.02：day10 nav=1.2 触发止盈卖 4000 份×1.2=4800 元，剩 6000 份；末值 1.38
  const values = Array.from({ length: 20 }, (_, i) => 1.0 + 0.02 * i);
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.counts.takeProfit, 1);
  assert.equal(result.counts.trailing, 0);
  assert.equal(result.counts.addBuys, 0);
  closeTo(result.finalCash, 4800, 0.01, 'finalCash');
  closeTo(result.finalMarketValue, 6000 * 1.38, 0.01, 'finalMarketValue');
  closeTo(result.totalReturnPct, 30.8, 0.01, 'totalReturnPct'); // (8280+4800−10000)/10000
  closeTo(result.buyHoldReturnPct, 38, 0.01, 'buyHoldReturnPct');
  closeTo(result.maxDrawdownPct, 0, 0.01, 'maxDrawdownPct');
});

test('回测：先跌 5%/10% 再反弹 → 两档补仓、成本摊低、收益跑赢买入持有', () => {
  const values = [
    1.0, 0.98, 0.95, 0.92, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9,
    0.92, 0.95, 0.98, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0
  ];
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.counts.addBuys, 2);
  assert.equal(result.counts.stopLoss, 0);
  closeTo(result.addTotalAmount, 1800, 0.01, 'addTotalAmount');
  // 摊薄成本 = 11800 / (10000 + 800/0.95 + 1000/0.9) ≈ 0.98718
  closeTo(result.finalAvgCost, 11800 / (10000 + 800 / 0.95 + 1000 / 0.9), 1e-6, 'finalAvgCost');
  closeTo(result.totalInvested, 11800, 0.01, 'totalInvested');
  assert.ok(result.totalReturnPct > 0, `反弹回本后应盈利，实际 ${result.totalReturnPct}`);
  assert.ok(result.totalReturnPct > result.buyHoldReturnPct, '补仓摊低后应跑赢买入持有（0%）');
});

test('回测：缓幅震荡无信号 → 策略收益 ≈ 买入持有，触发次数全零', () => {
  const values = Array.from({ length: 20 }, (_, i) => 1.0 + 0.002 * i); // 缓涨至 1.038
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.deepEqual(result.counts, { stopLoss: 0, takeProfit: 0, trailing: 0, addBuys: 0, dividends: 0 });
  closeTo(result.totalReturnPct, result.buyHoldReturnPct, 0.01, 'totalReturnPct vs buyHold');
});

test('回测：逐日缓跌至 0.8784 → 5%/10% 两档补仓后成本换锚，止损线降至未触发', () => {
  const values = Array.from({ length: 20 }, (_, i) => 1.0 - 0.0064 * i); // 末值 0.8784
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.counts.addBuys, 2);
  assert.equal(result.counts.stopLoss, 0);
  closeTo(result.addTotalAmount, 1800, 0.01, 'addTotalAmount');
  // 5% 档首日 nav=0.9488（day8）、10% 档首日 nav=0.8976（day16）
  // 期末市值 = (10000 + 800/0.9488 + 1000/0.8976) × 0.8784
  closeTo(
    result.finalMarketValue,
    (10000 + 800 / 0.9488 + 1000 / 0.8976) * 0.8784,
    0.01,
    'finalMarketValue'
  );
});

test('回测：非法策略输入兜底默认方案；脏数据（null/负值/格式错）被过滤', () => {
  const values = Array.from({ length: 23 }, (_, i) => 1.0 + 0.002 * i);
  const series = navSeries(values);
  series[3] = null;
  series[5] = { date: 'bad-date', nav: 1.0 };
  series[7] = { date: '2026-01-08', nav: -1 };
  const r1 = backtestStrategy(series, 'BAD_STRATEGY');
  assert.equal(r1.ok, true);
  assert.equal(r1.sampleSize, 20); // 23 − 3 条脏数据
  const r2 = backtestStrategy([null, { date: 'x', nav: 0 }], DEFAULT_STRATEGY);
  assert.equal(r2.ok, false);
});

// ===== 净值走势 sparklineData =====

test('sparkline：样本 <5 → null；有效样本归一化到 68×24 视口内', () => {
  assert.equal(sparklineData([1, 2, 3, 4]), null);
  assert.equal(sparklineData(null), null);
  const data = sparklineData([1, 1.1, 1.2, 1.3, 1.4, 1.5]);
  assert.equal(data.dir, 'up');
  for (const pair of data.points.split(' ')) {
    const [x, y] = pair.split(',').map(Number);
    assert.ok(x >= 1 && x <= 67 && y >= 1 && y <= 23, `点 (${x},${y}) 应在视口内`);
  }
});

test('sparkline：首尾定色（涨 up / 跌 down / 平 flat）、脏数据过滤、只取尾部 60 点', () => {
  assert.equal(sparklineData([1.5, 1.4, 1.3, 1.2, 1.1]).dir, 'down');
  const flat = sparklineData([1, 1, 1, 1, 1]);
  assert.equal(flat.dir, 'flat');
  assert.ok(flat.points.split(' ')[0].endsWith(`,12.00`), 'max===min 走水平中线 y=12'); // H/2=12
  const dirty = sparklineData([1, null, 0, -1, 1.2, 1.3, 1.4, 1.5]);
  assert.equal(dirty.dir, 'up'); // null/0/-1 被过滤，剩 5 个有效点
  const many = sparklineData(Array.from({ length: 80 }, (_, i) => 1 + i * 0.01));
  assert.equal(many.points.split(' ').length, 60); // 尾部 60 点
});

// ===== 市场板块热力图 topSectorMovers =====

test('topSectorMovers：涨跌各取前 N，涨降序/跌升序，零值与非法值排除', () => {
  const rows = [
    { code: 'BK1', name: '半导体', changePct: 4.2 },
    { code: 'BK2', name: '白酒', changePct: 1.1 },
    { code: 'BK3', name: '银行', changePct: -2.3 },
    { code: 'BK4', name: '煤炭', changePct: -0.5 },
    { code: 'BK5', name: '券商', changePct: 0 },
    { code: 'BK6', name: '停牌板块', changePct: NaN }
  ];
  const { up, down } = topSectorMovers(rows);
  assert.deepEqual(up.map((r) => r.name), ['半导体', '白酒'], '仅正涨幅，按涨幅降序');
  assert.deepEqual(down.map((r) => r.name), ['银行', '煤炭'], '仅负涨幅，按跌幅升序（最跌在前）');
  // 上限截断
  const many = Array.from({ length: 30 }, (_, i) => ({ code: `BK${i}`, name: `板块${i}`, changePct: i - 15 + 0.5 }));
  const top = topSectorMovers(many, 10);
  assert.equal(top.up.length, 10);
  assert.equal(top.down.length, 10);
  assert.equal(top.up[0].changePct, 14.5);
  assert.equal(top.down[0].changePct, -14.5);
  // 空输入与全零
  assert.deepEqual(topSectorMovers([]), { up: [], down: [] });
  assert.deepEqual(topSectorMovers(null), { up: [], down: [] });
  assert.deepEqual(topSectorMovers([{ name: '券商', changePct: 0 }]), { up: [], down: [] });
});

// ===== 海外识别与策略锁定（fundAssetKind / computeMacroAdvice） =====

test('isOverseasFtype：海外/QDII → true；QDII 债基、空值、普通类型 → false', () => {
  assert.equal(isOverseasFtype('指数型-海外股票'), true);
  assert.equal(isOverseasFtype('QDII'), true);
  assert.equal(isOverseasFtype('qdii-股票'), true);
  assert.equal(isOverseasFtype('债券型-海外'), false); // QDII 债基归 BOND
  assert.equal(isOverseasFtype(''), false);
  assert.equal(isOverseasFtype(null), false);
  assert.equal(isOverseasFtype('指数型-股票'), false);
});

test('fundAssetKind：BOND/GOLD 锁定；海外 ftype → OVERSEAS；ftype 债券兜底；空 → EQUITY', () => {
  assert.equal(fundAssetKind({ assetClass: 'BOND', ftype: '指数型-股票' }), 'BOND');
  assert.equal(fundAssetKind({ assetClass: 'GOLD', ftype: '' }), 'GOLD');
  assert.equal(fundAssetKind({ assetClass: 'EQUITY', ftype: '指数型-海外股票' }), 'OVERSEAS');
  assert.equal(fundAssetKind({ assetClass: 'EQUITY', ftype: '混合债券型二级' }), 'BOND');
  assert.equal(fundAssetKind({ ftype: '' }), 'EQUITY');
  assert.equal(fundAssetKind(null), 'EQUITY');
});

function lockedFund(assetClass, ftype, override = null) {
  return {
    id: 'f1',
    code: '000001',
    name: '测试',
    assetClass,
    ftype,
    strategyOverride: override,
    trades: [{ id: 't1', type: 'BUY', source: 'MANUAL', date: '2026-01-10', nav: 1.0, amount: 10000, fee: 0, shares: 10000 }]
  };
}

test('computeFundMetrics：债券/黄金/海外基金策略强制锁定为 null（override 无效）', () => {
  for (const [assetClass, ftype, kind] of [
    ['BOND', '债券型-混合二级', 'BOND'],
    ['GOLD', 'ETF联接-黄金', 'GOLD'],
    ['EQUITY', '指数型-海外股票', 'OVERSEAS']
  ]) {
    const metrics = computeFundMetrics(lockedFund(assetClass, ftype, 'AGGRESSIVE'));
    assert.equal(metrics.assetKind, kind, kind);
    assert.equal(metrics.strategy, null, `${kind} 应无策略`);
    assert.equal(metrics.status, 'none', `${kind} 状态应为 none`);
    assert.equal(metrics.stopLossNav, 0);
    assert.equal(metrics.tiers.length, 0);
    assert.equal(metrics.nearStop, false);
  }
  // EQUITY 不受影响：跟随全局 NORMAL
  const equity = computeFundMetrics(lockedFund('EQUITY', '指数型-股票'));
  assert.equal(equity.assetKind, 'EQUITY');
  assert.ok(equity.strategy);
});

test('computeMacroAdvice：BOND 三段（30/60 边界）+ 数据缺失 flat', () => {
  assert.equal(computeMacroAdvice('EQUITY', {}), null);
  assert.equal(computeMacroAdvice('BOND', null).tone, 'flat');
  assert.equal(computeMacroAdvice('BOND', {}).tone, 'flat');
  assert.equal(computeMacroAdvice('BOND', { cnTermSpreadBp: 20 }).tone, 'ok');
  assert.equal(computeMacroAdvice('BOND', { cnTermSpreadBp: 30 }).tone, 'ok'); // 边界含 30
  assert.equal(computeMacroAdvice('BOND', { cnTermSpreadBp: 45 }).tone, 'accent');
  assert.equal(computeMacroAdvice('BOND', { cnTermSpreadBp: 60 }).tone, 'warn'); // 边界含 60
  assert.equal(computeMacroAdvice('BOND', { cnTermSpreadBp: 75 }).tone, 'warn');
});

test('computeMacroAdvice：GOLD 0/2 边界；OVERSEAS 倒挂升级 warn；EQUITY null', () => {
  assert.equal(computeMacroAdvice('GOLD', { usRealRate: 0 }).tone, 'ok');
  assert.equal(computeMacroAdvice('GOLD', { usRealRate: 1 }).tone, 'accent');
  assert.equal(computeMacroAdvice('GOLD', { usRealRate: 2 }).tone, 'warn');
  assert.equal(computeMacroAdvice('GOLD', { usRealRate: NaN }).tone, 'flat');

  const friendly = computeMacroAdvice('OVERSEAS', { usRealRate: -0.5, usTermSpreadBp: 40 });
  assert.equal(friendly.tone, 'ok');
  const inverted = computeMacroAdvice('OVERSEAS', { usRealRate: 1, usTermSpreadBp: -20 });
  assert.equal(inverted.tone, 'warn'); // 中性被倒挂升级为 warn
  assert.ok(inverted.text.includes('倒挂'));
  const stressed = computeMacroAdvice('OVERSEAS', { usRealRate: 2.5, usTermSpreadBp: 30 });
  assert.equal(stressed.tone, 'warn');
});

// ===== 估值水平 computeValuationLevel（通用序列分位 + 分级 + 债券取反） =====

test('估值水平：高估 ≥70、低估 ≤30、中间正常（缺省当前值取序列末项）', () => {
  const build = (currentVal) => {
    const list = [];
    for (let i = 1; i <= 23; i += 1) list.push(i);
    list.push(currentVal); // 末项 = 当前值
    return list;
  };

  const high = computeValuationLevel(build(30)); // 24 条全部 ≤ 30 → 100%
  close(high.percentile, 100, 1e-9, '最高分位');
  assert.equal(high.label, '高估');
  assert.equal(high.tone, 'warn');

  const low = computeValuationLevel(build(5)); // ≤5 的 5 条 + 当前 → 6/24 = 25%
  close(low.percentile, 25, 1e-9, '低分位');
  assert.equal(low.label, '低估');
  assert.equal(low.tone, 'down');

  const mid = computeValuationLevel(build(12.5)); // ≤12.5：1–12 共 12 条 + 当前 → 13/24 ≈ 54.17%
  close(mid.percentile, (13 / 24) * 100, 1e-6, '中位分位');
  assert.equal(mid.label, '正常');
  assert.equal(mid.tone, 'flat');
});

test('估值水平：显式传入当前值 + 边界值 30 与 70', () => {
  const list = [1, 2, 3, 4, 5, 6, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63];

  // ≤56：1–6 共 6 条 + 50–56 共 7 条 = 13 → 13/20 = 65% → 正常
  close(computeValuationLevel(list, 56).percentile, 65, 1e-9, '65% 正常');
  assert.equal(computeValuationLevel(list, 56).label, '正常');

  // 边界 70：≤57 = 14 条 → 14/20 = 70% → 高估
  close(computeValuationLevel(list, 57).percentile, 70, 1e-9, '边界 70%');
  assert.equal(computeValuationLevel(list, 57).label, '高估');

  // 边界 30：≤6 = 6 条（含当前 6）→ 6/20 = 30% → 低估
  const b30 = [1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7];
  close(computeValuationLevel(b30, 6).percentile, 30, 1e-9, '边界 30%');
  assert.equal(computeValuationLevel(b30, 6).label, '低估');
});

test('估值水平：债券口径 invert=true 分位取反（收益率低=债贵=高估）', () => {
  // 20 条收益率样本：≤2.0 仅当前 1 条 → 原分位 5%（低估区间），取反后 95% → 高估
  const yields = [2.0, 3.0, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 4.0, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8];
  const inverted = computeValuationLevel(yields, 2.0, { invert: true });
  close(inverted.percentile, 95, 1e-9, '100 − 5 = 95');
  assert.equal(inverted.label, '高估');
  assert.equal(inverted.tone, 'warn');

  // 不取反时同序列为低估
  const normal = computeValuationLevel(yields, 2.0);
  close(normal.percentile, 5, 1e-9, '原分位 5%');
  assert.equal(normal.label, '低估');
});

test('估值水平：指数价格分位 ≡ 常数盈利 PE 分位（价格同比例序列等价）', () => {
  // 价格序列与「价格 × 100 / 固定盈利」的 PE 序列分位完全一致
  const prices = Array.from({ length: 40 }, (_, i) => 3000 + i * 10); // 单调上涨
  const peFromPrices = prices.map((p) => p / 100); // EPS=100 的常数盈利近似
  close(computeValuationLevel(prices, prices[39]).percentile, 100, 1e-9, '价格分位');
  close(computeValuationLevel(peFromPrices, peFromPrices[39]).percentile, 100, 1e-9, 'PE 分位');
  assert.equal(computeValuationLevel(prices, prices[39]).label, computeValuationLevel(peFromPrices, peFromPrices[39]).label);
});

test('估值水平：样本不足 20 / 空 / 非法输入 / 非法当前值 → null', () => {
  assert.equal(computeValuationLevel([]), null);
  assert.equal(computeValuationLevel(null), null);
  assert.equal(computeValuationLevel(undefined), null);
  assert.equal(computeValuationLevel('oops'), null);
  assert.equal(computeValuationLevel([1, 2, 3]), null);
  const nineteen = Array.from({ length: 19 }, (_, i) => 1 + i / 100);
  assert.equal(computeValuationLevel(nineteen), null);
  assert.equal(computeValuationLevel(nineteen, 1.05), null); // 样本仍不足

  // 非法值（0/NaN/负数）被过滤，不影响分母
  const mixed = [0, Number.NaN, -1, ...Array.from({ length: 20 }, (_, i) => i + 1)];
  close(computeValuationLevel(mixed, 20).percentile, 100, 1e-9, '过滤后分母 20');

  // 过滤后样本不足 → null
  assert.equal(computeValuationLevel([0, Number.NaN, 1, 2, 3]), null);
});

// ===== store.normalizeState 策略迁移（v7：移除预置与全局 OPTIMAL，单基金 strategyCustom） =====

test('迁移：settings.defaultStrategy / settings.strategies 移除，version 升级', () => {
  const state = normalizeState({
    version: 6,
    settings: {
      defaultStrategy: 'AGGRESSIVE',
      strategies: { NORMAL: { stopLossPct: 12 }, AGGRESSIVE: { stopLossPct: 8 }, OPTIMAL: null }
    },
    funds: []
  });
  assert.equal(state.settings.defaultStrategy, undefined, 'defaultStrategy 已移除');
  assert.equal(state.settings.strategies, undefined, 'strategies 已移除');
  assert.equal(state.version, VERSION);
});

test('迁移：fund 级覆盖（对象/OPTIMAL/NONE/预置字符串/非法）→ strategyCustom / null / NONE', () => {
  const state = normalizeState({
    version: 6,
    settings: { strategies: { OPTIMAL: { stopLossPct: 9, addTiers: [{ dropPct: 6, amount: 1500 }] } } },
    funds: [
      { id: 'a', code: '000001', strategyOverride: { stopLossPct: 10, takeProfitPct: 30 } }, // 旧对象型 → strategyCustom
      { id: 'b', code: '000002', strategyOverride: 'OPTIMAL' }, // OPTIMAL → strategyCustom = 旧全局 OPTIMAL
      { id: 'c', code: '000003', strategyOverride: 'NONE' }, // NONE 保留
      { id: 'd', code: '000004', strategyOverride: 'NORMAL' }, // 预置字符串 → null 跟随全局
      { id: 'e', code: '000005', strategyOverride: 'oops' }, // 非法字符串 → null
      { id: 'f', code: '000006', strategyCustom: { stopLossPct: 7 } }, // 已有 strategyCustom 为权威
      { id: 'g', code: '000007' } // 缺失 → null
    ]
  });
  const fundOf = (id) => state.funds.find((fund) => fund.id === id);
  assert.equal(fundOf('a').strategyOverride, null);
  close(fundOf('a').strategyCustom.stopLossPct, 10, 1e-9, '对象型覆盖转单基金方案');
  close(fundOf('a').strategyCustom.takeProfitPct, 30, 1e-9, '对象型覆盖字段保留');
  assert.equal(fundOf('b').strategyOverride, null);
  close(fundOf('b').strategyCustom.stopLossPct, 9, 1e-9, 'OPTIMAL 覆盖转单基金方案（寻优参数不丢失）');
  assert.deepEqual(fundOf('b').strategyCustom.addTiers, [{ dropPct: 6, amount: 800 }]);
  assert.equal(fundOf('c').strategyOverride, 'NONE', '不启用保留');
  assert.equal(fundOf('d').strategyOverride, null, '预置 key → 跟随全局');
  assert.equal(fundOf('e').strategyOverride, null);
  assert.equal(fundOf('f').strategyOverride, null);
  close(fundOf('f').strategyCustom.stopLossPct, 7, 1e-9, '已有 strategyCustom 为权威');
  assert.equal(fundOf('g').strategyCustom, null);
});

test('迁移：策略迁移幂等（对迁移结果重复 normalize 完全一致）', () => {
  const raw = {
    version: 6,
    settings: { strategies: { OPTIMAL: { stopLossPct: 9, takeProfitPct: 25 } } },
    funds: [
      { id: 'a', code: '000001', strategyOverride: 'OPTIMAL', trades: [buy('2026-01-01', 1, 1000)] },
      { id: 'b', code: '000002', strategyOverride: 'NONE' },
      { id: 'c', code: '000003', strategyOverride: 'AGGRESSIVE' }
    ]
  };
  const once = normalizeState(raw);
  const twice = normalizeState(JSON.parse(JSON.stringify(once)));
  assert.deepEqual(twice, once);
  assert.equal(once.funds[0].strategyOverride, null);
  close(once.funds[0].strategyCustom.stopLossPct, 9, 1e-9, 'OPTIMAL → strategyCustom');
  assert.equal(once.funds[1].strategyOverride, 'NONE');
  assert.equal(once.funds[2].strategyOverride, null);
  assert.equal(once.funds[2].strategyCustom, null, '预置覆盖迁移后跟随全局');
});

/* ============================ 交易暂存（pending） ============================ */

test('resolveTradeNav：当日净值已在历史中 → 确认且 nav 为当日净值', () => {
  const fund = { navHistory: [{ date: '2026-11-25', nav: 1.2345 }], nav: 9.9, navDate: '2026-11-26' };
  const r = resolveTradeNav(fund, '2026-11-25');
  assert.equal(r.pending, false);
  close(r.nav, 1.2345, 1e-9, '当日净值');
});

test('resolveTradeNav：当日净值未公布（date > 最新净值日）→ pending 暂存', () => {
  const fund = { navHistory: [{ date: '2026-11-25', nav: 1.2345 }], nav: 1.2345, navDate: '2026-11-25' };
  const r = resolveTradeNav(fund, '2026-11-26');
  assert.equal(r.pending, true);
  assert.equal(r.nav, 0);
});

test('resolveTradeNav：回填早于历史最早日的老交易 → 用最新净值兜底确认（老口径）', () => {
  const fund = { navHistory: [{ date: '2026-11-01', nav: 2 }], nav: 3, navDate: '2026-11-26' };
  const r = resolveTradeNav(fund, '2026-10-15');
  assert.equal(r.pending, false);
  close(r.nav, 3, 1e-9, '兜底最新净值');
});

test('resolveTradeNav：基金无任何净值 → pending（不再报错阻断记账）', () => {
  const r = resolveTradeNav({ navHistory: [], nav: 0, navDate: '' }, '2026-11-26');
  assert.equal(r.pending, true);
});

test('settlePendingTrades：BUY 暂存记录以当日净值结算份额', () => {
  const fund = {
    navHistory: [{ date: '2026-11-25', nav: 1.2 }],
    nav: 1.2,
    navDate: '2026-11-25',
    trades: [
      buy('2026-11-24', 1, 1000),
      { ...buy('2026-11-25', 0, 1200), shares: 0, pending: true }
    ]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 1);
  assert.equal(trades[1].pending, false);
  close(trades[1].nav, 1.2, 1e-9, '结算净值');
  close(trades[1].shares, 1200 / 1.2, 1e-9, '结算份额 = 金额 ÷ 当日净值');
  // 持仓计算：结算前 pending 不参与；结算后参与
  close(computePosition(fund.trades).cost, 1000, 1e-9, '暂存买入不参与持仓成本');
  close(computePosition(trades).cost, 2200, 1e-9, '结算后计入持仓成本');
});

test('settlePendingTrades：按份额买入暂存记录以当日净值结算金额', () => {
  const fund = {
    navHistory: [{ date: '2026-11-25', nav: 1.5 }],
    nav: 1.5,
    navDate: '2026-11-25',
    trades: [
      buy('2026-11-20', 1.5, 1500),
      // 份额买入：份额已知（500 份），金额待净值确认 → 与卖出暂存同构
      { ...buy('2026-11-25', 0, 0), shares: 500, amount: 0, buyByShares: true, pending: true }
    ]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 1);
  assert.equal(trades[1].pending, false);
  close(trades[1].nav, 1.5, 1e-9, '结算净值');
  close(trades[1].amount, 750, 1e-9, '结算金额 = 份额 × 当日净值');
  close(trades[1].shares, 500, 1e-9, '份额保持不变');
  close(computePosition(fund.trades).shares, 1000, 1e-9, '暂存份额买入不参与持仓');
  close(computePosition(trades).shares, 1500, 1e-9, '结算后份额计入持仓');
});

test('estimateIntradayReturn：按估算净值折算持仓总收益率', () => {
  const metrics = {
    nav: 1.2,
    settledShares: 1000,
    todayNavValue: 0,
    position: { cost: 1000 }
  };
  const est = estimateIntradayReturn(metrics, 2);
  close(est.estNav, 1.224, 1e-9, '估算净值 = 净值 × (1 + 盘中涨跌)');
  close(est.estValue, 1224, 1e-6, '估算市值');
  close(est.pnlPct, 22.4, 1e-6, '预估持仓收益率');
  // 当日买入份额按成交净值计价，不随盘中涨跌
  const withTodayBuy = { ...metrics, settledShares: 500, todayNavValue: 600, position: { cost: 1200 } };
  const zero = estimateIntradayReturn(withTodayBuy, 0);
  close(zero.estValue, 1200, 1e-6, '无波动时估算市值 = 当日买入市值 + 存量市值');
  close(zero.pnlPct, 0, 1e-9, '无波动时收益率为 0');
  // 非法输入
  assert.equal(estimateIntradayReturn({ ...metrics, position: { cost: 0 } }, 1), null, '无持仓不估算');
  assert.equal(estimateIntradayReturn(metrics, NaN), null, '涨跌非法返回 null');
  assert.equal(estimateIntradayReturn({ ...metrics, nav: 0 }, 1), null, '净值缺失返回 null');
});

test('computeConversion：转出份额 × 源净值 = 转出金额，再按目标净值折算转入份额', () => {
  const source = fundWith([buy('2026-11-01', 1, 10000)], {
    nav: 1.2,
    navDate: '2026-11-25',
    navHistory: [{ date: '2026-11-25', nav: 1.2 }]
  });
  const target = {
    ...fundWith([], { id: 'f2', code: '000002', nav: 2, navDate: '2026-11-25' }),
    navHistory: [{ date: '2026-11-25', nav: 2 }]
  };
  const plan = computeConversion(source, target, '2026-11-25', 500);
  assert.equal(plan.ok, true);
  close(plan.sourceNav, 1.2, 1e-9, '转出净值');
  close(plan.targetNav, 2, 1e-9, '转入净值');
  close(plan.amount, 600, 1e-9, '转出金额 = 500 × 1.2');
  close(plan.targetShares, 300, 1e-9, '转入份额 = 600 ÷ 2');
  assert.equal(plan.targetPending, false);
});

test('computeConversion：源基金当日净值未公布 → 允许登记，标记源/目标暂存', () => {
  const source = fundWith([buy('2026-11-01', 1, 10000)], { nav: 1.2, navDate: '2026-11-24', navHistory: [] });
  const target = fundWith([], { id: 'f2', code: '000002', nav: 2, navDate: '2026-11-25' });
  const plan = computeConversion(source, target, '2026-11-25', 500);
  assert.equal(plan.ok, true, '净值未公布时仍可登记转换');
  assert.equal(plan.sourcePending, true, '源基金转出记录待结算');
  close(plan.amount, 0, 1e-9, '金额待源净值确定');
  assert.equal(plan.targetPending, true, '转入记录同步暂存');
  close(plan.targetShares, 0, 1e-9, '转入份额待金额与目标净值确定');
});

test('settlePendingTrades：转换转入记录金额未回填时保持暂存（不按 0 份额结算）', () => {
  const fund = {
    navHistory: [{ date: '2026-11-25', nav: 2 }],
    trades: [
      {
        id: 'c1',
        type: 'BUY',
        date: '2026-11-25',
        nav: 0,
        amount: 0,
        shares: 0,
        fee: 0,
        source: 'CONVERT',
        pending: true,
        convertId: 'x',
        createdAt: 1
      }
    ]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 0, '金额未知时不结算');
  assert.equal(trades[0].pending, true);
  assert.equal(trades[0].shares, 0);
  // 金额回填后（源基金转出结算）再按目标净值结算份额
  const filled = settlePendingTrades({ ...fund, trades: [{ ...fund.trades[0], amount: 1000 }] });
  assert.equal(filled.settledCount, 1);
  close(filled.trades[0].shares, 500, 1e-9, '份额 = 转入金额 ÷ 目标净值');
});

test('computeConversion：目标基金净值未公布 → 金额确定、转入份额待结算', () => {
  const source = fundWith([buy('2026-11-01', 1, 10000)], {
    nav: 1.2,
    navDate: '2026-11-25',
    navHistory: [{ date: '2026-11-25', nav: 1.2 }]
  });
  const target = fundWith([], { id: 'f2', code: '000002', nav: 2, navDate: '2026-11-24', navHistory: [] });
  const plan = computeConversion(source, target, '2026-11-25', 500);
  assert.equal(plan.ok, true);
  assert.equal(plan.targetPending, true);
  close(plan.amount, 600, 1e-9, '转出金额仍按源基金净值确定');
  close(plan.targetShares, 0, 1e-9, '转入份额待净值结算');
});

test('computeConversion：非法输入（同基金 / 零份额 / 缺目标）拒绝', () => {
  const fund = fundWith([buy('2026-11-01', 1, 10000)], {
    nav: 1.2,
    navDate: '2026-11-25',
    navHistory: [{ date: '2026-11-25', nav: 1.2 }]
  });
  assert.equal(computeConversion(fund, { ...fund }, '2026-11-25', 100).ok, false, '转入基金不能是当前基金');
  assert.equal(computeConversion(fund, null, '2026-11-25', 100).ok, false, '缺少目标基金');
  assert.equal(computeConversion(fund, { ...fund, id: 'f2', code: '000002' }, '2026-11-25', 0).ok, false, '份额必须大于 0');
});

test('settlePendingTrades：SELL 暂存记录以当日净值结算金额', () => {
  const fund = {
    navHistory: [{ date: '2026-11-25', nav: 2 }],
    nav: 2,
    navDate: '2026-11-25',
    trades: [
      buy('2026-11-20', 1, 2000),
      { ...buy('2026-11-25', 0, 0), type: 'SELL', shares: 300, amount: 0, pending: true }
    ]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 1);
  assert.equal(trades[1].pending, false);
  close(trades[1].amount, 600, 1e-9, '结算金额 = 份额 × 当日净值');
  close(computePosition(trades).shares, 1700, 1e-9, '结算后卖出才减少份额');
});

test('settlePendingTrades：周末/节假日暂存交易 → 用下一交易日净值确认', () => {
  const fund = {
    navHistory: [
      { date: '2026-11-27', nav: 1 },
      { date: '2026-11-30', nav: 1.5 }
    ],
    nav: 1.5,
    navDate: '2026-11-30',
    trades: [{ ...buy('2026-11-28', 0, 1000), shares: 0, pending: true }]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 1);
  close(trades[0].nav, 1.5, 1e-9, '下一交易日净值');
  close(trades[0].shares, 1000 / 1.5, 1e-9, '份额');
});

test('settlePendingTrades：净值尚未到达的暂存记录保持 pending，纯函数不改入参', () => {
  const pendingTrade = { ...buy('2026-11-26', 0, 500), shares: 0, pending: true };
  const fund = {
    navHistory: [{ date: '2026-11-25', nav: 1 }],
    nav: 1,
    navDate: '2026-11-25',
    trades: [pendingTrade]
  };
  const { trades, settledCount } = settlePendingTrades(fund);
  assert.equal(settledCount, 0);
  assert.equal(trades[0].pending, true);
  assert.equal(fund.trades[0], pendingTrade); // 未结算时不改动原数组元素
});

test('computeFundMetrics：暂存买入不参与当日买入市值与持仓', () => {
  const fund = fundWith([
    buy('2026-11-20', 1, 10000),
    { ...buy('2026-11-25', 0, 1200), shares: 0, pending: true }
  ]);
  fund.nav = 1.1;
  fund.navDate = '2026-11-25';
  const metrics = computeFundMetrics(fund);
  close(metrics.position.cost, 10000, 1e-9, '持仓成本不含暂存');
  close(metrics.marketValue, 11000, 1e-6, '市值不含暂存买入');
});

// ===== 区间收益持仓加权汇总（computePeriodWeightedReturn）=====

test('computePeriodWeightedReturn：按当前已结算份额加权', () => {
  // 份额 1000，nav 1.2，baseNav 1.0 → gain 200, base 1000, pct 20%
  const r = computePeriodWeightedReturn([{ shares: 1000, nav: 1.2, baseNav: 1.0 }]);
  close(r.gain, 200, 1e-9, '加权盈亏');
  close(r.base, 1000, 1e-9, '加权基准');
  close(r.pct, 20, 1e-9, '加权涨跌');
});

test('computePeriodWeightedReturn：多只基金求和', () => {
  const r = computePeriodWeightedReturn([
    { shares: 1000, nav: 1.2, baseNav: 1.0 },
    { shares: 500, nav: 0.9, baseNav: 1.0 }
  ]);
  close(r.gain, 150, 1e-9, '盈亏相加');
  close(r.base, 1500, 1e-9, '基准相加');
  close(r.pct, 10, 1e-9, '加权百分比');
});

test('computePeriodWeightedReturn：非法条目跳过，全部无效返回 null', () => {
  assert.equal(computePeriodWeightedReturn([{ shares: 0, nav: 1.2, baseNav: 1.0 }]), null);
  assert.equal(computePeriodWeightedReturn([{ shares: 100, nav: 0, baseNav: 1.0 }]), null);
  assert.equal(computePeriodWeightedReturn([]), null);
  assert.equal(computePeriodWeightedReturn(null), null);
});

// ===== 历史净值回填合并（mergeNavHistory）=====

test('mergeNavHistory：空历史 + 回填数据 → 升序全量', () => {
  const merged = mergeNavHistory(
    [],
    [{ date: '2026-12-05', nav: 1.2 }, { date: '2026-12-04', nav: 1.1 }]
  );
  assert.deepEqual(merged.map((p) => p.date), ['2026-12-04', '2026-12-05']);
  assert.deepEqual(merged.map((p) => p.nav), [1.1, 1.2]);
});

test('mergeNavHistory：同日净值接口优先覆盖', () => {
  const merged = mergeNavHistory(
    [{ date: '2026-12-04', nav: 1.0 }, { date: '2026-12-05', nav: 1.2 }],
    [{ date: '2026-12-04', nav: 1.05 }]
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].nav, 1.05); // 接口净值视为权威
  assert.equal(merged[1].nav, 1.2);
});

test('mergeNavHistory：非法点丢弃 + keep 截断保留最近', () => {
  const merged = mergeNavHistory(
    [{ date: '2026-12-04', nav: 1.0 }],
    [
      { date: 'bad-date', nav: 1.1 },
      { date: '2026-12-05', nav: -1 },
      { date: '2026-12-06', nav: 1.3 },
      { date: '2026-12-07', nav: 1.4 }
    ],
    { keep: 2 }
  );
  assert.deepEqual(merged.map((p) => p.date), ['2026-12-06', '2026-12-07']);
});

test('mergeNavHistory：现有历史为 null/非数组不报错', () => {
  const merged = mergeNavHistory(null, [{ date: '2026-12-04', nav: 1.1 }]);
  assert.equal(merged.length, 1);
});

test('mergeNavHistory：cumNav 累计净值逐点保留，同日接口优先、缺失沿用已有值', () => {
  const merged = mergeNavHistory(
    [{ date: '2026-12-04', nav: 1.0, cumNav: 2.0 }, { date: '2026-12-05', nav: 1.2 }],
    [{ date: '2026-12-04', nav: 1.05, cumNav: 2.05 }, { date: '2026-12-05', nav: 1.2, cumNav: 2.25 }, { date: '2026-12-06', nav: 1.3 }]
  );
  assert.deepEqual(merged.map((p) => p.date), ['2026-12-04', '2026-12-05', '2026-12-06']);
  assert.deepEqual(merged.map((p) => p.cumNav), [2.05, 2.25, undefined], '接口 cumNav 权威，无 cumNav 点不携带字段');

  // 同日接口缺 cumNav 时沿用本地已有值（分红信息不丢）
  const m2 = mergeNavHistory(
    [{ date: '2026-12-04', nav: 1.0, cumNav: 2.0 }],
    [{ date: '2026-12-04', nav: 1.05 }]
  );
  assert.equal(m2[0].nav, 1.05);
  assert.equal(m2[0].cumNav, 2.0);

  // 非法 cumNav（≤0/非数值）不携带
  const m3 = mergeNavHistory([], [{ date: '2026-12-04', nav: 1.0, cumNav: 0 }, { date: '2026-12-05', nav: 1.1, cumNav: 'x' }]);
  assert.deepEqual(m3, [{ date: '2026-12-04', nav: 1.0 }, { date: '2026-12-05', nav: 1.1 }]);
});

// ===== localStorage 体积监控（storageUsage）=====

test('storageUsage：字节数与配额口径', () => {
  const usage = storageUsage({ funds: [], categories: [], settings: {} });
  assert.ok(usage.bytes > 0, '有序列化即有体积');
  assert.equal(usage.quotaBytes, 5 * 1024 * 1024);
  assert.equal(usage.warn, false, '小体积不告警');
});

test('storageUsage：超 80% 配额告警', () => {
  const big = { funds: [], padding: 'x'.repeat(5 * 1024 * 1024) };
  const usage = storageUsage(big);
  assert.equal(usage.warn, true, '超 4MB 告警');
  assert.ok(usage.bytes >= 5 * 1024 * 1024);
});

// ===== 回测风险收益指标（年化 / 夏普 / Calmar）=====

test('回测：新增年化/夏普/Calmar/tradeCount 字段，平盘序列年化≈0', () => {
  // 40 天净值恒为 1 → 无波动无收益：年化 0、夏普 0、Calmar 0、触发 0 次
  const values = Array.from({ length: 40 }, () => 1);
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.ok, true);
  closeTo(result.annualizedReturnPct, 0, 0.01, '平盘序列年化');
  assert.equal(result.sharpe, 0, '零波动夏普为 0');
  assert.equal(result.calmar, 0, '零回撤 Calmar 为 0');
  assert.equal(result.tradeCount, 0, '无触发次数');
});

test('回测：上涨序列年化为正、Calmar = 年化 ÷ 最大回撤', () => {
  // 60 天每日 +0.5% → 单边上涨无回撤触发；totalReturnPct > 0、年化 > 0
  const values = Array.from({ length: 60 }, (_, i) => +(1 * Math.pow(1.005, i)).toFixed(6));
  const result = backtestStrategy(navSeries(values), DEFAULT_STRATEGY);
  assert.equal(result.ok, true);
  assert.ok(result.annualizedReturnPct > 0, '上涨序列年化为正');
  assert.ok(result.maxDrawdownPct >= 0);
  if (result.maxDrawdownPct > 0) {
    closeTo(result.calmar, result.annualizedReturnPct / result.maxDrawdownPct, 0.01, 'Calmar 口径');
  }
});

// ===== 单基金方案（寻优保存 → strategyCustom 解析 / 迁移） =====

test('单基金方案：strategyCustom 解析取寻优参数，缺字段回退全局默认', () => {
  const optimal = { stopLossPct: 9, takeProfitPct: 22, takeProfitSellRatio: 35, trailingStopPct: 7, addTiers: [{ dropPct: 6, amount: 1500 }] };
  const resolved = resolveFundStrategy({ strategyCustom: optimal });
  assert.equal(resolved.stopLossPct, 9, '单基金方案生效');
  assert.equal(resolved.addTiers[0].dropPct, 6, '寻优保存的补仓档位生效');

  const fallback = resolveFundStrategy({ strategyCustom: null });
  assert.equal(fallback.stopLossPct, DEFAULT_STRATEGY.stopLossPct, '未保存 → 全局默认方案');

  const noCustom = resolveFundStrategy({});
  assert.equal(noCustom.stopLossPct, DEFAULT_STRATEGY.stopLossPct, '无单基金方案 → 工厂默认');
});

test('单基金方案：store 迁移幂等（strategyCustom 已存在为权威、非法清洗）', () => {
  const state = normalizeState({
    version: VERSION,
    funds: [
      { id: 'a', code: '000001', name: 'A', strategyCustom: { stopLossPct: 9, addTiers: [{ dropPct: 6, amount: 1500 }] } },
      { id: 'b', code: '000002', name: 'B', strategyCustom: { stopLossPct: 'bad' } }
    ],
    settings: { strategies: { OPTIMAL: { stopLossPct: 11 } } }
  });
  close(state.funds[0].strategyCustom.stopLossPct, 9, 1e-9, '合法方案保留');
  assert.deepEqual(state.funds[0].strategyCustom.addTiers, [{ dropPct: 6, amount: 800 }]);
  assert.equal(state.funds[1].strategyCustom, null, '无有效字段的方案清 null（不静默种子默认参数）');
  assert.equal(state.settings.strategies, undefined, '全局 OPTIMAL 不再落库');

  const again = normalizeState(state);
  assert.deepEqual(again, state, '重复 normalize 幂等');
});

// ===== 参数寻优 optimizeStrategyParams =====

// ===== 参数寻优（walk-forward 稳健评分 + 两阶段搜索 + 软回撤惩罚）=====

/** 震荡行情序列：上涨-下跌-反弹-回落四段，产生补仓/止盈/移动止盈差异 */
function waveSeries() {
  const values = [1.0];
  for (let i = 0; i < 20; i++) values.push(+(values[values.length - 1] * 1.012).toFixed(6)); // 涨至 ~1.27
  for (let i = 0; i < 20; i++) values.push(+(values[values.length - 1] * 0.985).toFixed(6)); // 跌至 ~0.93
  for (let i = 0; i < 20; i++) values.push(+(values[values.length - 1] * 1.01).toFixed(6));  // 反弹
  for (let i = 0; i < 20; i++) values.push(+(values[values.length - 1] * 0.995).toFixed(6)); // 回落
  return values;
}

test('walk-forward 分段：60+ 点均分 3 段、不足退化为单段', () => {
  const s60 = Array.from({ length: 60 }, (_, i) => ({ date: `d${i}`, nav: 1 }));
  const segs = splitWalkForwardSeries(s60);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs.map((s) => s.length), [20, 20, 20]);
  const s80 = Array.from({ length: 80 }, (_, i) => ({ date: `d${i}`, nav: 1 }));
  const segs80 = splitWalkForwardSeries(s80);
  assert.deepEqual(segs80.map((s) => s.length), [26, 26, 28], '余数并入末段');
  assert.equal(splitWalkForwardSeries(Array.from({ length: 59 }, (_, i) => ({ date: `d${i}`, nav: 1 }))).length, 1, '不足 3×20 → 单段');
  assert.equal(splitWalkForwardSeries([]).length, 1, '空序列 → 单段');
});

test('computeOptimizerScore：超额加分、换手扣分、回撤超限软惩罚（不剔除）', () => {
  const base = {
    ok: true, totalReturnPct: 20, buyHoldReturnPct: 10, maxDrawdownPct: 10,
    calmar: 2.0, tradeCount: 5, sampleSize: 500
  };
  const w = OPTIMIZER_WEIGHTS;
  const s0 = computeOptimizerScore(base, 30, w);
  // calmar 2.0 + 超额 10%/100 ×1 − 换手 5/500 ×20 − 回撤未超限
  close(s0, 2.0 + 0.1 - 0.2, 1e-9, '基础分');

  const better = computeOptimizerScore({ ...base, totalReturnPct: 25 }, 30, w);
  assert.ok(better > s0, '超额收益更高 → 分更高');

  const churning = computeOptimizerScore({ ...base, tradeCount: 50 }, 30, w);
  assert.ok(churning < s0, '换手翻 10 倍 → 分更低（抑制零费率下的高换手偏爱）');

  const deepDd = computeOptimizerScore({ ...base, maxDrawdownPct: 40 }, 30, w);
  close(deepDd, 2.0 + 0.1 - 0.2 - 0.3, 1e-9, '回撤超限 10% → 软惩罚 0.3，仍参与排序不剔除');

  assert.equal(computeOptimizerScore({ ok: false }, 30, w), null, '回测失败 → null');
});

test('computeAnnualVolPct：日收益标准差 × √252 × 100，样本不足 null', () => {
  // 恒定 +1% 日收益 → 标准差 0 → 年化 0
  const flat = Array.from({ length: 40 }, (_, i) => ({ date: `d${i}`, nav: Math.pow(1.01, i) }));
  close(computeAnnualVolPct(flat), 0, 1e-6, '恒定收益年化波动率 0');
  // ±2% 交替（精确收益因子 1.02 / 0.98，40 个收益正负各半）→ 样本方差（n−1 分母）sd = 2%×√(40/39)
  const alt = [{ date: 'd0', nav: 1 }];
  for (let i = 0; i < 40; i++) {
    const prev = alt[alt.length - 1].nav;
    alt.push({ date: `d${i + 1}`, nav: i % 2 === 0 ? prev * 1.02 : prev * 0.98 });
  }
  close(
    computeAnnualVolPct(alt),
    0.02 * Math.sqrt(40 / 39) * Math.sqrt(252) * 100,
    1e-9,
    '±2% 交替年化波动率（样本方差口径）'
  );
  assert.equal(computeAnnualVolPct([{ date: 'd0', nav: 1 }]), null, '收益样本 <20 → null');
  assert.equal(computeAnnualVolPct(null), null, '非法输入 → null');
});

test('寻优：波动率归一——高波动序列阈值放大、低样本不归一、卖出比不缩放', () => {
  // 高波动：±3% 交替 → 年化 ≈ 47.6% → scale = 47.6/20 顶格 2
  const values = [1.0];
  for (let i = 0; i < 79; i++) {
    const prev = values[values.length - 1];
    values.push(i % 2 === 0 ? +(prev * 1.03).toFixed(6) : +(prev / 1.03).toFixed(6));
  }
  const hi = optimizeStrategyParams(navSeries(values));
  assert.equal(hi.ok, true);
  assert.equal(hi.volatility.scale, OPTIMIZER_VOL_SCALE_LIMITS.max, '年化波动率 ≈47.6% → 缩放顶格 2');
  const scaledStop = OPTIMIZER_GRID.stopLossPct.map((v) => v * 2);
  const minScaledDrop = Math.round(OPTIMIZER_TIER_DROPS[0][0] * 2 * 2) / 2;
  hi.candidates.forEach((c) => {
    assert.ok(scaledStop.includes(c.params.stopLossPct), '止损网格整体放大 2 倍');
    assert.ok(OPTIMIZER_GRID.takeProfitSellRatio.includes(c.params.takeProfitSellRatio), '卖出比为份额比例不缩放');
    assert.ok(
      c.params.addTiers.every((t) => t.dropPct >= minScaledDrop - 1),
      '档位跌幅同步放大（细搜 ±1 邻域容忍）'
    );
    assert.ok(c.params.addTiers.every((t, i) => t.amount === FIXED_ADD_AMOUNTS[i]), '补仓金额恒为固定常量');
  });

  // 20 点序列（收益样本 19 < 20）→ 不归一
  const lo = optimizeStrategyParams(navSeries(Array.from({ length: 20 }, (_, i) => 1 + 0.01 * i)));
  assert.equal(lo.volatility.annualPct, null, '收益样本 <20 → 不归一');
  assert.equal(lo.volatility.scale, 1);
  lo.candidates.forEach((c) => {
    assert.ok(OPTIMIZER_GRID.stopLossPct.includes(c.params.stopLossPct), '网格保持原值');
  });
});

test('寻优：两阶段搜索产出 top-N 候选（含补仓档位），按稳健分降序', () => {
  const values = waveSeries();
  const result = optimizeStrategyParams(navSeries(values));
  assert.equal(result.ok, true);
  assert.ok(result.candidates.length > 0 && result.candidates.length <= 5, 'top-N ≤ 5');
  assert.equal(result.walkForward.segments, 3, '80 点 → walk-forward 3 段');
  // 粗搜 192 × 档位跌幅预设 4 = 768 组；细搜追加邻域（标量 ±1 档 + 跌幅 ±1）→ 总评估数 > 768
  assert.ok(result.totalCombos > 192 * OPTIMIZER_TIER_DROPS.length, '两阶段总评估数超过粗搜组合数');
  for (let i = 1; i < result.candidates.length; i++) {
    assert.ok(result.candidates[i - 1].score >= result.candidates[i].score, '按稳健分降序');
  }
  const scale = result.volatility.scale;
  const scaledStop = OPTIMIZER_GRID.stopLossPct.map((v) => Math.round(v * scale * 2) / 2);
  const minScaledDrop = Math.round(OPTIMIZER_TIER_DROPS[0][0] * scale * 2) / 2;
  result.candidates.forEach((c) => {
    assert.ok(scaledStop.includes(c.params.stopLossPct), '止损参数落在波动率缩放后的网格内');
    const drops = c.params.addTiers.map((t) => t.dropPct);
    assert.ok(drops.every((d) => d > 0), '档位跌幅为正');
    for (let i = 1; i < drops.length; i++) {
      assert.ok(drops[i] > drops[i - 1], '档位跌幅严格递增');
    }
    assert.ok(drops.every((d) => d >= minScaledDrop - 1), '跌幅不低于缩放后最小预设（细搜 ±1 容忍）');
    assert.ok(c.params.addTiers.every((t, i) => t.amount === FIXED_ADD_AMOUNTS[i]), '补仓金额恒为固定常量');
    assert.ok(Array.isArray(c.params.addTiers) && c.params.addTiers.length === 3, '补仓档位参与搜索（3 档）');
    assert.ok(Array.isArray(c.segScores) && c.segScores.length === 3, '候选携带分段得分');
    assert.ok(Number.isFinite(c.excessReturnPct), '候选携带超额收益');
    assert.ok(c.sampleSize >= 20);
    // 展示指标为全窗口口径：样本 = 输入序列全长
    assert.equal(c.sampleSize, values.length);
  });
});

test('寻优：短样本退化为单窗口评估；崩盘序列软惩罚下仍有候选（无 relaxed）', () => {
  const values = waveSeries().slice(0, 50); // 20~59 点 → 单段
  const single = optimizeStrategyParams(navSeries(values));
  assert.equal(single.ok, true);
  assert.equal(single.walkForward.segments, 1, '50 点 → 单窗口评估');
  assert.equal(single.candidates[0].segScores.length, 1);

  // 崩盘序列（每日 -1.2%）→ 全部组合回撤高：软惩罚扣分但不剔除，恒有候选
  const crash = Array.from({ length: 40 }, (_, i) => +(1 * Math.pow(0.988, i + 1)).toFixed(6));
  const strict = optimizeStrategyParams(navSeries(crash), null, { maxDrawdownLimit: 0.001 });
  assert.equal(strict.ok, true);
  assert.equal(strict.relaxed, undefined, '硬过滤与 relaxed 语义已移除');
  assert.ok(strict.candidates.length > 0, '软惩罚下仍有候选');
});

test('寻优：样本不足 ok:false；稳健评分抗单段过拟合（劣段拖低中位数）', () => {
  const short = optimizeStrategyParams(navSeries(Array.from({ length: 10 }, () => 1)), null);
  assert.equal(short.ok, false);
  assert.ok(short.reason.includes('样本不足'));

  // 前段缓涨（利好低止盈高卖出比）+ 后段急跌（惩罚高仓位参数）：
  // 稳健分 = 分段中位数，只赢前段的参数被后段拖低
  const values = [];
  for (let i = 0; i < 30; i++) values.push(+(1 * Math.pow(1.01, i + 1)).toFixed(6));
  for (let i = 0; i < 30; i++) values.push(+(values[29] * Math.pow(0.97, i + 1)).toFixed(6));
  const result = optimizeStrategyParams(navSeries(values));
  assert.equal(result.ok, true);
  result.candidates.forEach((c) => {
    assert.equal(Math.min(...c.segScores) <= c.score, true, '中位数 ≥ 最差段得分');
  });
});

// ===== 盘中对标标的（proxy）=====

test('isTradingTime：A股连续竞价时段（固定按北京 UTC+8 判定，与设备时区无关）', () => {
  // 周三 2026-12-16（北京时间）：09:30 CST = 01:30Z，11:30 CST = 03:30Z，13:00 CST = 05:00Z，15:00 CST = 07:00Z
  assert.equal(isTradingTime(new Date('2026-12-16T01:30:00Z')), true, '09:30 开盘');
  assert.equal(isTradingTime(new Date('2026-12-16T01:29:59Z')), false, '09:29:59 盘前');
  assert.equal(isTradingTime(new Date('2026-12-16T03:29:00Z')), true, '11:29 仍在早盘');
  assert.equal(isTradingTime(new Date('2026-12-16T03:30:00Z')), false, '11:30 午休开始');
  assert.equal(isTradingTime(new Date('2026-12-16T04:59:00Z')), false, '12:59 仍在午休');
  assert.equal(isTradingTime(new Date('2026-12-16T05:00:00Z')), true, '13:00 午盘开盘');
  assert.equal(isTradingTime(new Date('2026-12-16T06:59:00Z')), true, '14:59 仍在午盘');
  assert.equal(isTradingTime(new Date('2026-12-16T07:00:00Z')), false, '15:00 收盘');
  assert.equal(isTradingTime(new Date('2026-12-16T00:00:00Z')), false, '盘前');
  assert.equal(isTradingTime(new Date('2026-12-19T02:00:00Z')), false, '周六（北京）不交易');
  assert.equal(isTradingTime(new Date('2026-12-20T02:00:00Z')), false, '周日（北京）不交易');
  // 跨设备时区一致性：同一时刻在不同时区 Date 上判定结果相同（北京周六 == UTC 周五晚）
  assert.equal(isTradingTime(new Date('2026-12-19T17:30:00Z')), false, '北京周六凌晨（UTC 周五傍晚）不交易');
});

test('proxyEligible：EQUITY/GOLD/OVERSEAS 支持，BOND 排除', () => {
  assert.equal(proxyEligible({ assetClass: 'EQUITY', ftype: '指数型-股票' }), true);
  assert.equal(proxyEligible({ assetClass: 'GOLD', ftype: '指数型-其他' }), true);
  assert.equal(proxyEligible({ assetClass: 'BOND', ftype: '债券型-混合' }), false);
  assert.equal(proxyEligible({ assetClass: 'EQUITY', ftype: 'QDII' }), true, '海外/QDII 默认对标国际指数');
  assert.equal(proxyEligible(null), false);
});

test('isValidProxyCode：6 位指数/ETF 代码与字母开头 2–8 位字母数字合法（含短国际代码）', () => {
  assert.equal(isValidProxyCode('000300'), true);
  assert.equal(isValidProxyCode('510300'), true);
  assert.equal(isValidProxyCode('AU9999'), true);
  assert.equal(isValidProxyCode('abc123'), true);
  assert.equal(isValidProxyCode('HSI'), true, '恒生指数 3 位字母代码');
  assert.equal(isValidProxyCode('SPX'), true, '标普500 3 位字母代码');
  assert.equal(isValidProxyCode('NDX'), true, '纳指综合 3 位字母代码');
  assert.equal(isValidProxyCode('NDX100'), true);
  assert.equal(isValidProxyCode('12345'), false, '5 位数字不合法');
  assert.equal(isValidProxyCode('123456789'), false, '9 位不合法');
  assert.equal(isValidProxyCode('A'), false, '单字符不合法');
  assert.equal(isValidProxyCode(''), false);
  assert.equal(isValidProxyCode(null), false);
});

test('resolveProxy：自定义优先 > 黄金默认 AU9999 > 跟踪指数 > 无对标', () => {
  // 自定义覆盖默认
  const custom = resolveProxy({ assetClass: 'GOLD', ftype: '指数型-其他', proxyIndex: { code: '518880', name: '黄金ETF' } });
  assert.deepEqual(custom, { code: '518880', name: '黄金ETF', custom: true });

  // 黄金基金默认 AU9999
  assert.deepEqual(resolveProxy({ assetClass: 'GOLD', ftype: '指数型-其他' }), { code: 'AU9999', name: '黄金9999', custom: false });

  // 指数基金默认跟踪指数（F10 落库的 indexCode/indexName）
  assert.deepEqual(
    resolveProxy({ assetClass: 'EQUITY', ftype: '指数型-股票', indexCode: '399997', indexName: '中证白酒' }),
    { code: '399997', name: '中证白酒', custom: false }
  );

  // 海外/QDII 基金默认对标国际指数（F10 INDEXCODE 字母代码，如纳指100 NDX100）
  assert.deepEqual(
    resolveProxy({ assetClass: 'EQUITY', ftype: '指数型-海外股票', indexCode: 'NDX100', indexName: '纳斯达克100指数' }),
    { code: 'NDX100', name: '纳斯达克100指数', custom: false }
  );

  // 主动/行业基金无 indexCode 且未自定义 → null
  assert.equal(resolveProxy({ assetClass: 'EQUITY', ftype: '混合型-偏股' }), null);

  // 非法自定义代码回退默认（黄金）
  const bad = resolveProxy({ assetClass: 'GOLD', ftype: '指数型-其他', proxyIndex: { code: '12', name: '' } });
  assert.equal(bad.custom, false);

  // 债券基金恒为 null
  assert.equal(resolveProxy({ assetClass: 'BOND', ftype: '债券型-混合', proxyIndex: { code: '000300', name: '' } }), null);
});

console.log(`\n${passed} 通过，${failed} 失败`);
if (failed > 0) process.exitCode = 1;
