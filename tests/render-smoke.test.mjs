/**
 * 渲染冒烟测试：以最小 DOM stub 导入视图模块，渲染全部页面与弹层模板，
 * 断言关键 DOM 结构存在，防止拆分/重构后的 ReferenceError / 白屏。
 *
 * 视图函数本身是纯字符串模板，只需 stub ui.js 顶层用到的 document.addEventListener。
 * 运行：node tests/render-smoke.test.mjs
 */
import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    failures.push({ name, error });
    console.error(`  ✗ ${name}\n    ${error.message}`);
  }
}

// —— 最小 DOM stub（必须在动态 import 之前就位）——
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  getElementById() { return null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  createElement() {
    return { style: {}, setAttribute() {}, appendChild() {}, remove() {}, classList: { add() {}, remove() {} } };
  },
  head: { appendChild() {} },
  body: { appendChild() {}, classList: { add() {}, remove() {} } }
};
globalThis.window = { addEventListener() {} };

const { computeFundMetrics, topSectorMovers } = await import('../js/strategy.js');
const { cnDayKey } = await import('../js/ui.js');
const views = await import('../js/views.js');

check('cnDayKey：固定北京时区（UTC+8）日期键，与设备时区无关', () => {
  // 北京时间 2026-12-21 08:00（UTC 00:00）与 23:30（UTC 15:30）均为同一天
  assert.equal(cnDayKey(Date.UTC(2025, 11, 20, 16, 0) + 365 * 86400000), '2026-12-21');
  assert.equal(cnDayKey(new Date('2026-12-21T23:30:00+08:00').getTime()), '2026-12-21');
  // 北京时间 2026-12-22 07:00 = UTC 2026-12-21 23:00 → 北京侧已是 22 日
  assert.equal(cnDayKey(new Date('2026-12-21T23:00:00Z').getTime()), '2026-12-22');
  assert.equal(cnDayKey('bad'), '');
});

// —— 样本数据 ——
function buildNavHistory(days, baseNav = 1.2) {
  const history = [];
  const end = new Date('2026-12-07T12:00:00');
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(end.getTime() - i * 86400000);
    const date = d.toISOString().slice(0, 10);
    // 跳过周末，模拟交易日净值
    const day = d.getUTCDay();
    if (day === 0 || day === 6) continue;
    history.push({ date, nav: +(baseNav * (1 + Math.sin(i) * 0.01)).toFixed(4) });
  }
  return history;
}

function buildFund() {
  return {
    id: 'fund-1',
    code: '110022',
    name: '消费行业',
    category: '消费',
    assetClass: 'EQUITY',
    ftype: '指数型-股票',
    nav: 1.5,
    navDate: '2026-12-07',
    navUpdatedAt: Date.now(),
    navHistory: buildNavHistory(40),
    strategyOverride: null,
    peakNav: 1.55,
    tierState: [false, false, false],
    logicIntact: true,
    targetNav: 1.8,
    watchBase: { date: '2026-11-01', nav: 1.3 },
    sip: null,
    trades: [
      {
        id: 't1',
        type: 'BUY',
        source: 'BASE',
        date: '2026-11-01',
        nav: 1.2,
        amount: 10000,
        shares: 8333.33,
        fee: 0,
        note: '',
        pending: false,
        createdAt: 1
      }
    ]
  };
}

function buildState(fund) {
  return {
    version: 7,
    settings: { assetTargets: { equity: 60, bond: 30, gold: 10 } },
    categories: [{ name: '消费', targetPct: 60 }],
    funds: [fund]
  };
}

const fund = buildFund();
const state = buildState(fund);
const metrics = computeFundMetrics(fund);
const metricsMap = new Map([[fund.id, metrics]]);

const SAMPLE_MACRO = {
  equityBond: { ratio: 1.5, ratioPercentile: 62, earningsYield: 5.5, erp: 1.2, sampleSize: 1200 },
  usTermSpreadBp: 35,
  cnTermSpreadBp: 45,
  usRealRate: 1.1,
  oilYoyPct: 8,
  us10y: { price: 4.2, changePct: 0.5 },
  us2y: { price: 3.9, changePct: -0.2 },
  cn10y: { price: 2.1, changePct: 0.1 },
  cn2y: { price: 1.6, changePct: 0 },
  gold: { price: 2600, changePct: 1.2 },
  dxy: { price: 104.5 },
  oil: { price: 72.3, changePct: -0.8 },
  csi300: { pe: 12.5 },
  economy: { cpiYoy: 0.4, ppiYoy: -1.2, pmi: 50.3, pmiNonMfg: 51.2, time: '2026年11月' },
  updatedAt: Date.now()
};

console.log('== 渲染冒烟 ==');

check('marketPage：涨跌前 10 热力图色块与刷新入口', () => {
  const sectors = [
    { code: 'BK1', name: '半导体', changePct: 4.2 },
    { code: 'BK2', name: '白酒', changePct: 1.1 },
    { code: 'BK3', name: '银行', changePct: -2.3 }
  ];
  const html = views.marketPage({ ...topSectorMovers(sectors), total: sectors.length }, { updatedAt: Date.now() });
  assert.match(html, /市场板块/);
  assert.match(html, /领涨板块/);
  assert.match(html, /领跌板块/);
  assert.match(html, /heat-cell up l4/);  // 4.2% → 档位 4 红色块
  assert.match(html, /heat-cell down l3/); // -2.3% → 档位 3 绿色块
  assert.match(html, /半导体/);
  assert.match(html, /data-action="market-refresh"/);
  assert.match(html, /data-action="back"/);
  // 空数据空态
  const empty = views.marketPage({ up: [], down: [], total: 0 }, {});
  assert.match(empty, /暂无上涨板块/);
  assert.match(empty, /暂无下跌板块/);
});

check('holdingsPage：hero / 基金卡 / 筛选工具栏关键结构', () => {
  const html = views.holdingsPage(state, metricsMap, { filterState: null });
  assert.match(html, /持仓监控/);
  assert.match(html, /hero-card/);
  assert.match(html, /fund-card/);
  assert.match(html, /摊薄成本/);
  assert.match(html, /data-action="refresh-all"/);
  assert.match(html, /class="fab"/);
  // 目标净值偏差行（样本 targetNav=1.8 > nav=1.5 → 还需上涨）
  assert.match(html, /fund-target/);
  assert.match(html, /目标 1\.8000/);
  assert.match(html, /还需上涨/);
});

check('fundCard：未设置目标的基金不渲染目标偏差行', () => {
  const fundNoTarget = { ...buildFund(), targetNav: 0, targetBase: null };
  const m = computeFundMetrics(fundNoTarget);
  const html = views.holdingsPage(
    { ...state, funds: [fundNoTarget] },
    new Map([[fundNoTarget.id, m]]),
    { filterState: null }
  );
  assert.match(html, /fund-card/);
  assert.doesNotMatch(html, /fund-target/);
});

check('holdingsPage：触发止盈状态时渲染今日关注卡', () => {
  const html = views.holdingsPage(state, metricsMap, { filterState: null });
  // 样本净值 1.5 > 止盈线 1.44（成本 1.2 × 1.2）→ 触发止盈，今日关注应有条目
  assert.match(html, /attention-card/);
});

check('holdingsPage：区间收益激活时显示 tabs 与持仓加权汇总', () => {
  const html = views.holdingsPage(state, metricsMap, {
    filterState: null,
    period: { key: 'M1', date: '' }
  });
  assert.match(html, /近一月/);
  assert.match(html, /period-note/);
  assert.match(html, /period-summary/); // 持仓加权汇总卡
  assert.match(html, /持仓加权涨跌/);
  assert.match(html, /净值涨跌/); // fund-period 行
});

check('holdingsPage：区间涨跌降序排序（上涨基金在前）', () => {
  const baseHist = [
    { date: '2026-10-30', nav: 1 },
    { date: '2026-11-01', nav: 1 },
    { date: '2026-12-07', nav: 1.3 }
  ];
  const upFund = { ...buildFund(), id: 'f-up', code: '000001', name: '上涨基金', nav: 1.3, navHistory: baseHist };
  const downFund = {
    ...buildFund(),
    id: 'f-down',
    code: '000002',
    name: '下跌基金',
    nav: 0.9,
    navHistory: baseHist.map((p) => ({ ...p, nav: p.date === '2026-12-07' ? 0.9 : p.nav }))
  };
  const twoState = { ...buildState(upFund), funds: [downFund, upFund] }; // 输入顺序故意颠倒
  const twoMap = new Map([
    [downFund.id, computeFundMetrics(downFund)],
    [upFund.id, computeFundMetrics(upFund)]
  ]);
  const html = views.holdingsPage(twoState, twoMap, {
    filterState: null,
    sortBy: 'periodReturn',
    sortDir: 'desc',
    period: { key: 'CUSTOM', date: '2026-11-01' }
  });
  // 仅比较基金列表区（今日关注卡也可能出现基金名，会干扰全局索引）
  const listHtml = html.slice(html.indexOf('class="fund-list"'));
  const idxUp = listHtml.indexOf('上涨基金');
  const idxDown = listHtml.indexOf('下跌基金');
  assert.ok(idxUp >= 0 && idxDown >= 0, '两只基金均应渲染');
  assert.ok(idxUp < idxDown, '区间涨跌降序：上涨基金应排在下跌基金之前');
});

check('holdingsSortSheetBody：含区间涨跌维度与未激活提示', () => {
  const body = views.holdingsSortSheetBody('periodReturn', 'desc', false);
  assert.match(body, /区间涨跌/);
  assert.match(body, /先在持仓页激活区间/);
  const bodyActive = views.holdingsSortSheetBody('periodReturn', 'desc', true);
  assert.doesNotMatch(bodyActive, /先在持仓页激活区间/);
});

check('holdingsPage：本地净值不足时加权汇总不显示', () => {
  const sparse = { ...buildFund(), navHistory: [{ date: '2026-12-07', nav: 1.5 }] };
  const sparseState = buildState(sparse);
  const m = computeFundMetrics(sparse);
  const html = views.holdingsPage(sparseState, new Map([[sparse.id, m]]), {
    filterState: null,
    period: { key: 'M1', date: '' }
  });
  assert.doesNotMatch(html, /period-weighted/);
});

check('holdingsPage：盘中参考行渲染（对标名称 + 实时涨跌 + 估算时间标注）', () => {
  const html = views.holdingsPage(state, metricsMap, {
    filterState: null,
    proxies: new Map([[fund.id, { code: '000930', name: '中证消费', custom: false, price: 8123.4, changePct: 0.82, updatedAt: Date.UTC(2026, 11, 17, 2, 5) }]])
  });
  assert.match(html, /盘中参考 · 中证消费/);
  assert.match(html, /\+0\.82%/);
  assert.match(html, /估算 10:05/, '更新时间按北京 UTC+8 显示 HH:MM');
  // 预估持仓收益 =（估算市值 − 成本）/成本（1.5×1.0082 = 1.5123）
  assert.match(html, /预估持仓收益/);
  assert.match(html, /估算净值 1\.5123/);
  assert.match(html, /class="fund-est-main"/);
  assert.match(html, /class="fund-est-sub"/);
});

check('holdingsPage：行情缺失时盘中参考行降级显示「—」占位（不隐藏）', () => {
  const html = views.holdingsPage(state, metricsMap, {
    filterState: null,
    proxies: new Map([[fund.id, { code: 'NDX100', name: '纳斯达克100指数', custom: false, price: 0, changePct: null, updatedAt: 0 }]])
  });
  assert.match(html, /盘中参考 · 纳斯达克100指数/);
  assert.match(html, /估算/);
  assert.doesNotMatch(html, /盘中参考 · 纳斯达克100指数<\/span>\s*<b class="num\s*\w+"\s*>\s*[+-]/, '无数据时不显示涨跌数值');
});

check('holdingsPage：估值水平胶囊渲染', () => {
  const html = views.holdingsPage(state, metricsMap, {
    filterState: null,
    valuations: new Map([['110022', { percentile: 78, label: '高估', tone: 'danger' }]])
  });
  assert.match(html, /估值 78%·高估/);
});

check('holdingsPage：规则轨道图例止损/止盈为涨跌比例，成本为净值', () => {
  const html = views.holdingsPage(state, metricsMap, { filterState: null });
  assert.match(html, /止损 -12%/); // 默认方案止损 12%
  assert.match(html, /止盈 \+20%/); // 默认方案止盈 20%
  assert.match(html, /成本 1\.2000/); // 成本仍按净值展示
});

check('detailPage：详情页全部卡片结构', () => {
  const html = views.detailPage(metrics);
  assert.match(html, /净值走势/);
  assert.match(html, /chart-stage/);
  assert.match(html, /data-chart-readout/); // 固定读数条
  assert.match(html, /目标与观察/);
  assert.match(html, /移动止盈峰值/); // 峰值统计卡（启用策略时）
  assert.match(html, /统计开始/);
  assert.match(html, /定投计划/);
  assert.match(html, /规则锚点/);
  assert.match(html, /分档补仓/);
  assert.match(html, /补仓模拟器/);
  assert.match(html, /交易记录/);
  assert.match(html, /持仓管理/);
  assert.match(html, /目标净值/); // targetNav=1.8 已设置
});

check('detailPage：盘中参考卡显示对标标的与实时涨跌', () => {
  const indexedFund = { ...buildFund(), indexCode: '000930', indexName: '中证消费' };
  const m = computeFundMetrics(indexedFund);
  const html = views.detailPage(m, null, { proxyQuote: { code: '000930', name: '中证消费', custom: false, price: 8123.4, changePct: -0.53 } });
  assert.match(html, /盘中参考/);
  assert.match(html, /中证消费/);
  assert.match(html, /−0\.53%|-0\.53%/);
  assert.match(html, /设置对标标的/);
  assert.doesNotMatch(html, /恢复默认对标/); // 默认对标无恢复按钮
});

check('detailPage：债券基金不显示盘中参考卡', () => {
  const bondFund = { ...buildFund(), assetClass: 'BOND', ftype: '债券型-混合' };
  const m = computeFundMetrics(bondFund);
  const html = views.detailPage(m);
  assert.doesNotMatch(html, /盘中参考/);
});

check('detailPage：无默认对标的非债基金仍显示盘中参考卡与设置入口', () => {
  const activeFund = { ...buildFund(), ftype: '混合型-偏股' }; // 无 indexCode/proxyIndex
  const m = computeFundMetrics(activeFund);
  const html = views.detailPage(m);
  assert.match(html, /盘中参考/);
  assert.match(html, /无默认对标标的/);
  assert.match(html, /设置对标标的/);
  assert.doesNotMatch(html, /恢复默认对标/);
});

check('detailPage：锁定类基金显示宏观方向卡而非规则锚点，无峰值卡', () => {
  const bondFund = { ...buildFund(), assetClass: 'BOND', ftype: '债券型-混合' };
  const m = computeFundMetrics(bondFund);
  const html = views.detailPage(m);
  assert.match(html, /宏观方向/);
  assert.doesNotMatch(html, /规则锚点/);
  assert.doesNotMatch(html, /移动止盈峰值/); // 无策略基金不显示峰值统计卡
});

check('tradesPage：汇总与交易列表', () => {
  const html = views.tradesPage(state, metricsMap);
  assert.match(html, /交易明细/);
  assert.match(html, /累计投入/);
  assert.match(html, /filter-tab/);
  assert.match(html, /买入 · 底仓/);
});

check('strategyPage：基金选择器 + 方案详情 + 方案回测 + 策略说明', () => {
  const html = views.strategyPage(state);
  assert.match(html, /交易策略/);
  assert.match(html, /select name="strategyFund"/); // 页面级基金选择器
  assert.match(html, /方案详情/);
  assert.match(html, /启用分档策略/);
  assert.match(html, /data-action="toggle-strategy"/);
  assert.match(html, /全局默认方案/); // 未保存单基金方案时展示来源标识
  assert.match(html, /方案回测/); // navHistory ≥ 5 条
  assert.match(html, /data-action="pick-backtest-range"/);
  assert.match(html, /近3月/); // 时间段 chips
  assert.match(html, /自选/);
  assert.match(html, /data-bt-panel="dates" hidden/); // 非自选时段不显示日期面板
  assert.match(html, /data-action="run-backtest"/);
  assert.match(html, /策略说明/);
  assert.doesNotMatch(html, /普通方案|激进方案|一键应用最优方案/);
});

check('strategyPage：方案详情展示单基金方案与可编辑档位', () => {
  const customFund = {
    ...fund,
    strategyCustom: { stopLossPct: 9, addTiers: [{ dropPct: 6, amount: 1500 }, { dropPct: 10, amount: 2000 }, { dropPct: 15, amount: 2800 }] }
  };
  const html = views.strategyPage(buildState(customFund));
  assert.match(html, /单基金方案/); // 标题来源徽标
  assert.match(html, /data-form="fund-strategy"/); // 全参数编辑表单
  assert.match(html, /name="stopLossPct"/);
  assert.match(html, /name="takeProfitSellRatio"/);
  assert.match(html, /name="reserveAmount" value="2000"/); // 储备金额固定（disabled 输入）
  assert.match(html, /name="tier0_drop"/);
  assert.match(html, /name="tier2_amount" value="1200"/); // 补仓金额固定（档位跌幅可调）
  assert.match(html, /固定金额，不可修改/);
  assert.match(html, /保存方案/);
  assert.doesNotMatch(html, /恢复全局默认/); // v1.37 移除恢复按钮
  // 停用策略态
  const offHtml = views.strategyPage(buildState({ ...fund, strategyOverride: 'NONE' }));
  assert.match(offHtml, /已停用：仅记录成本与收益/);
});

check('strategyPage：回测结果汇总块（bt-summary / bt-triggers）', () => {
  views.setBacktestResult({
    ok: true,
    totalReturnPct: 12.3,
    buyHoldReturnPct: 8.1,
    maxDrawdownPct: 9.8,
    totalInvested: 10000,
    finalMarketValue: 11000,
    finalCash: 230,
    counts: { stopLoss: 0, takeProfit: 1, trailing: 0, addBuys: 2 },
    addTotalAmount: 3200,
    sampleSize: 240,
    startDate: '2026-01-02',
    endDate: '2026-12-07'
  });
  const html = views.strategyPage(state);
  assert.match(html, /bt-summary/);
  assert.match(html, /策略区间收益/);
  assert.match(html, /策略超额/);
  assert.match(html, /买入持有/);
  assert.match(html, /最大回撤/);
  assert.match(html, /bt-triggers/);
  assert.match(html, /样本 240 天/);
  views.setBacktestResult(null); // 复位，避免影响其他用例
});

check('strategyPage：参数寻优卡（时间段 + 默认提示）', () => {
  const html = views.strategyPage(state);
  assert.match(html, /参数寻优/);
  assert.match(html, /data-action="pick-opt-range"/);
  assert.match(html, /data-opt-panel="dates" hidden/); // 非自选时段不显示日期面板
  assert.match(html, /data-action="run-optimize"/);
  assert.match(html, /尚未为该基金保存专属方案/);
});

check('strategyPage：寻优结果列表（候选单选 + 保存为该基金方案）', () => {
  views.setOptimizeResult({
    ok: true,
    drawdownLimit: 30,
    volatility: { annualPct: 24.6, scale: 1.23 },
    walkForward: { segments: 3 },
    totalCombos: 806,
    candidates: [{
      params: { stopLossPct: 10, takeProfitPct: 25, takeProfitSellRatio: 40, trailingStopPct: 8, addTiers: [{ dropPct: 5, amount: 800 }, { dropPct: 10, amount: 1000 }, { dropPct: 15, amount: 1200 }] },
      score: 1.85,
      segScores: [1.9, 1.8, 1.85],
      totalReturnPct: 15.2,
      buyHoldReturnPct: 9.1,
      excessReturnPct: 6.1,
      maxDrawdownPct: 8.4,
      annualizedReturnPct: 18.5,
      sharpe: 1.2,
      calmar: 2.2,
      counts: { stopLoss: 0, takeProfit: 1, trailing: 0, addBuys: 2 },
      tradeCount: 3,
      turnover: 0.0125,
      sampleSize: 240,
      startDate: '2026-01-02',
      endDate: '2026-12-07'
    }]
  });
  const html = views.strategyPage(state);
  assert.match(html, /name="optPick" value="0" checked/); // 首候选默认选中
  assert.match(html, /稳健分 1\.85/);
  assert.match(html, /walk-forward 3 段稳健评分/);
  assert.match(html, /波动率归一 ×1\.23/);
  assert.match(html, /止损 10% · 止盈 25% · 卖出比例 40% · 移动止盈 8%/);
  assert.match(html, /补仓 5%→800 · 10%→1000 · 15%→1200/);
  assert.match(html, /超额 \+6\.10%/);
  assert.match(html, /不含交易费率 · 分红按累计净值口径再投入/);
  assert.match(html, /data-action="save-fund-strategy"/);
  assert.match(html, /保存为该基金方案/);
  assert.match(html, /共回测 806 组/);
  views.setOptimizeResult(null); // 复位
});

check('strategyPage：批量寻优卡（进度与结果摘要）', () => {
  // 运行中
  views.setBatchOptimizeState({ running: true, total: 3, current: 2, currentName: '000001 测试基金', applied: 0, failed: 0, skipped: [] });
  let html = views.strategyPage(state);
  assert.match(html, /批量寻优/);
  assert.match(html, /data-action="batch-optimize" disabled/);
  assert.match(html, /正在寻优：2 \/ 3（000001 测试基金）/);
  // 完成
  views.setBatchOptimizeState({
    running: false, total: 3, current: 3, currentName: '',
    applied: 2, failed: 0, skipped: [{ name: '000002 测试二', reason: '净值样本不足 20 天，暂无法寻优' }]
  });
  html = views.strategyPage(state);
  assert.match(html, /一键寻优并应用全部基金/);
  assert.match(html, /已应用 <b>2<\/b> 只/);
  assert.match(html, /跳过 1 只/);
  assert.match(html, /000002 测试二：净值样本不足 20 天，暂无法寻优/);
  views.setBatchOptimizeState(null); // 复位
});

check('allocationPage：三资产标签渲染推荐方案 + 再平衡', () => {
  const html = views.allocationPage(state, metricsMap);
  assert.match(html, /三资产再平衡/);
  assert.match(html, /宏观推荐方案/);
  assert.match(html, /filter-tab/);
});

check('allocationPage：自定义分类标签渲染类别管理', () => {
  views.setAllocTab('category');
  const html = views.allocationPage(state, metricsMap);
  assert.match(html, /类别管理/);
  assert.match(html, /已配置目标合计/);
  views.setAllocTab('asset'); // 复位
});

check('dataPage：渲染存储占用监控行', () => {
  const html = views.dataPage(state, { bytes: 512 * 1024, quotaBytes: 5 * 1024 * 1024, warn: false });
  assert.match(html, /数据概览/);
  assert.match(html, /存储占用/);
  assert.match(html, /512\.0 KB/);
  assert.doesNotMatch(html, /接近配额上限/);
});

check('dataPage：接近配额时显示警告', () => {
  const html = views.dataPage(state, { bytes: 4.6 * 1024 * 1024, quotaBytes: 5 * 1024 * 1024, warn: true });
  assert.match(html, /接近配额上限/);
});

check('dataPage：无 storageInfo 时不渲染存储行', () => {
  const html = views.dataPage(state);
  assert.doesNotMatch(html, /存储占用/);
});

check('macroPage：加载态渲染', () => {
  const html = views.macroPage(null);
  assert.match(html, /正在加载宏观数据/);
});

check('macroPage：数据态渲染速览 + 七张指标卡', () => {
  const html = views.macroPage(SAMPLE_MACRO);
  assert.match(html, /资产方向速览/);
  assert.match(html, /股债性价比/);
  assert.match(html, /美国实际利率/);
  assert.match(html, /美债期限利差/);
  assert.match(html, /中国期限利差/);
  assert.match(html, /通胀与景气/);
  assert.match(html, /COMEX 黄金/);
  assert.match(html, /NYMEX 原油/);
});

check('弹层模板：period / target / watch / sip sheet', () => {
  assert.match(views.periodSheet('2026-11-01').body, /save-period/);
  assert.match(views.targetSheet(fund).body, /save-target/);
  assert.match(views.watchSheet(fund).body, /save-watch/);
  assert.match(views.sipSheet(fund, '2026-12-08').body, /save-sip/);
  const proxyBody = views.proxySheet(fund).body;
  assert.match(proxyBody, /save-proxy/);
  assert.match(proxyBody, /data-role="proxy-suggest"/); // 联想候选列表容器
  const suggest = views.proxySuggestHtml([{ code: 'NDX100', name: '纳斯达克100', typeName: '指数', quoteId: '100.NDX100' }]);
  assert.match(suggest, /pick-proxy/);
  assert.match(suggest, /纳斯达克100/);
  assert.match(suggest, /NDX100 · 指数/);
  const peakBody = views.peakSheet(fund, { effectiveStart: '2026-01-01', minDate: '2025-06-01' }).body;
  assert.match(peakBody, /save-peak/);
  assert.match(peakBody, /min="2025-06-01"/); // 起点仅限本地最早净值日之后
});

check('弹层模板：添加基金 / 交易 / 手动净值 / 批量导入（字符串型）', () => {
  assert.match(views.addFundSheetBody(state.categories), /add-fund/);
  assert.match(views.tradeSheetBody(fund, metrics), /add-trade/);
  assert.match(views.manualNavSheetBody(fund), /manual-nav/);
  assert.match(views.batchImportSheetBody(), /batch-import/);
});

check('弹层模板：买入计价方式分段（按金额/按份额）', () => {
  const body = views.tradeSheetBody(fund, metrics, { type: 'BUY' });
  assert.match(body, /data-buy-mode/);
  assert.match(body, /name="buyMode" value="AMOUNT" checked/); // 默认按金额
  assert.match(body, /name="buyMode" value="SHARES"/);
  assert.match(body, /data-buy-input="AMOUNT"/);
  assert.match(body, /data-buy-input="SHARES" hidden/); // 默认隐藏份额输入
  assert.match(body, /name="buyShares"/);
  // 编辑份额买入记录时回填份额并切到按份额模式
  const editBody = views.tradeSheetBody(fund, metrics, {
    type: 'BUY',
    editId: 't1',
    shares: 500,
    buyByShares: true
  });
  assert.match(editBody, /name="buyMode" value="SHARES" checked/);
  assert.match(editBody, /name="buyShares" value="500"/);
});

check('弹层模板：转换面板（转入基金选择 + 转出份额）', () => {
  const body = views.tradeSheetBody(fund, metrics, {
    type: 'CONVERT',
    funds: [
      { id: fund.id, code: '110022', name: '易方达消费行业股票A' },
      { id: 'other', code: '000002', name: '华夏成长混合' }
    ]
  });
  assert.match(body, /name="type" value="CONVERT" checked/);
  // 三段式分段：转换排在卖出之前，同行三等分
  assert.ok(
    body.indexOf('value="CONVERT"') < body.indexOf('value="SELL"'),
    '转换按钮应位于卖出之前'
  );
  assert.match(body, /class="segmented segmented-3"/);
  assert.match(body, /data-trade-panel="CONVERT"/);
  assert.match(body, /name="convertFund"/);
  assert.match(body, /华夏成长混合（000002）/); // 候选转入基金
  assert.doesNotMatch(body, /<option value="f1"/); // 排除当前基金自身
  assert.match(body, /name="convertShares"/);
  assert.match(body, /登记转换/);
  // 无其他基金时给出引导提示
  const empty = views.tradeSheetBody(fund, metrics, { type: 'CONVERT', funds: [] });
  assert.match(empty, /暂无可转入的基金/);
});

check('弹层模板：批量导入预览行渲染', () => {
  const html = views.batchPreviewHtml(
    { rows: [{ lineNo: 1, code: '110022', amount: 10500, returnPct: 5.2 }], errors: [] },
    state
  );
  assert.match(html, /可导入 0 只/); // 110022 已存在 → dup
  assert.match(html, /is-dup/);
});

check('holdingsFilterSheetBody / holdingsSortSheetBody 渲染（v7 无策略维度）', () => {
  const filterBody = views.holdingsFilterSheetBody(state, {
    statuses: new Set(),
    ftypes: new Set(),
    assetClasses: new Set(),
    categories: new Set()
  });
  assert.match(filterBody, /基金状态/);
  assert.doesNotMatch(filterBody, /hf-strat/);
  assert.doesNotMatch(filterBody, /<h4>策略<\/h4>/);
  const sortBody = views.holdingsSortSheetBody('status', 'asc');
  assert.match(sortBody, /排序维度/);
});

check('simResultHtml：无效输入返回占位文案', () => {
  assert.match(views.simResultHtml(null, null), /输入补仓金额与净值后显示结果/);
});

console.log(`\n通过 ${passed} / ${passed + failed}`);
if (failed > 0) {
  process.exit(1);
}
