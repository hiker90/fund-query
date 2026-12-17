/**
 * 策略配置页：顶部基金选择器 + 单基金视角三卡（方案详情 / 方案回测 / 参数寻优）。
 * 全局仅一套只读默认方案；单基金可通过寻优保存覆盖方案（fund.strategyCustom）。
 */
import { esc, fmtMoney, fmtPct, toneClass } from '../ui.js';
import { fundAssetKind, resolveFundStrategy, FIXED_ADD_AMOUNTS, FIXED_RESERVE_AMOUNT } from '../strategy.js';
import { field, ASSET_KIND_LABELS } from './shared.js';

/** 页面级基金选择（模块态，不持久化）：三卡共用同一只基金视角 */
let strategyFundId = '';

/** 方案回测卡模块态（不持久化）：时间段 / 最近一次结果 */
let backtestRangeKey = 'ALL'; // 'ALL' | 'M3' | 'Y1' | 'CUSTOM'
let backtestStartDate = '';
let backtestEndDate = '';
let backtestResult = null;

const BT_RANGE_LABELS = { ALL: '全部', M3: '近3月', Y1: '近1年', CUSTOM: '自选' };

/** 参数寻优卡模块态（不持久化）：时间段 / 最近一次寻优结果 */
let optimizeRangeKey = 'ALL';
let optimizeStartDate = '';
let optimizeEndDate = '';
let optimizeResult = null;

/** 切换基金视角：清空属于上一只基金的结果，避免串数据 */
export function setStrategyFund(fundId) {
  if (typeof fundId === 'string' && fundId && fundId !== strategyFundId) {
    strategyFundId = fundId;
    backtestResult = null;
    optimizeResult = null;
  }
}

export function getStrategyFundId() {
  return strategyFundId;
}

export function setBacktestResult(result) {
  backtestResult = result;
}

/** 运行回测后保持时间段选中态（app 层从 DOM 读值后调用） */
export function setBacktestRange(rangeKey, startDate, endDate) {
  if (BT_RANGE_LABELS[rangeKey]) backtestRangeKey = rangeKey;
  if (typeof startDate === 'string') backtestStartDate = startDate;
  if (typeof endDate === 'string') backtestEndDate = endDate;
}

/** 当前回测时间段选择（app 层解析过滤参数用） */
export function getBacktestRange() {
  return { key: backtestRangeKey, startDate: backtestStartDate, endDate: backtestEndDate };
}

export function setOptimizeResult(result) {
  optimizeResult = result;
}

export function getOptimizeResult() {
  return optimizeResult;
}

/** 运行寻优后保持时间段选中态（app 层从 DOM 读值后调用） */
export function setOptimizeRange(rangeKey, startDate, endDate) {
  if (BT_RANGE_LABELS[rangeKey]) optimizeRangeKey = rangeKey;
  if (typeof startDate === 'string') optimizeStartDate = startDate;
  if (typeof endDate === 'string') optimizeEndDate = endDate;
}

/** 当前寻优时间段选择（app 层解析过滤参数用） */
export function getOptimizeRange() {
  return { key: optimizeRangeKey, startDate: optimizeStartDate, endDate: optimizeEndDate };
}

/** 批量寻优模块态（不持久化）：null = 从未运行；运行中 { running, total, current, currentName }；完成后 { running: false, total, applied, failed, skipped:[{name, reason}] } */
let batchOptimizeState = null;

export function setBatchOptimizeState(next) {
  batchOptimizeState = next;
}

export function getBatchOptimizeState() {
  return batchOptimizeState;
}

/** 批量寻优卡：对全部启用策略的权益基金逐一寻优并应用第 1 名候选 */
function batchOptimizeCardHtml() {
  const st = batchOptimizeState;
  let statusHtml = '';
  if (st) {
    if (st.running) {
      statusHtml = `<p class="hint">正在寻优：${st.current} / ${st.total}${st.currentName ? `（${esc(st.currentName)}）` : ''}…</p>`;
    } else {
      const skipItems = (st.skipped || [])
        .map((s) => `<li>${esc(s.name)}：${esc(s.reason)}</li>`)
        .join('');
      statusHtml = `
        <p class="hint">完成：已应用 <b>${st.applied}</b> 只${st.failed ? `，异常 ${st.failed} 只` : ''}${(st.skipped || []).length ? `，跳过 ${(st.skipped || []).length} 只` : ''}。</p>
        ${skipItems ? `<ul class="notes-list small">${skipItems}</ul>` : ''}`;
    }
  }
  const running = Boolean(st && st.running);
  return `
    <section class="card">
      <h2 class="card-title">批量寻优</h2>
      <p class="hint">对全部启用策略的权益基金逐一运行参数寻优（walk-forward 稳健评分，各基金全量本地净值），并把每只基金的第 1 名候选保存为单基金方案。已有单基金方案会被覆盖；债券/黄金/海外与已停用策略的基金自动跳过。</p>
      ${statusHtml}
      <button class="btn ${running ? '' : 'primary'} block" type="button" data-action="batch-optimize" ${running ? 'disabled' : ''}>${running ? '批量寻优中…' : '一键寻优并应用全部基金'}</button>
    </section>`;
}

/** 顶部基金选择器：三卡共用视角；切换后清空回测/寻优结果 */
function fundSelectorHtml(funds) {
  if (!funds.length) {
    return `
      <section class="card notes">
        <h2 class="card-title">选择基金</h2>
        <p class="card-empty">暂无监控基金，先到持仓页添加。</p>
      </section>`;
  }
  const options = funds
    .map(
      (f) =>
        `<option value="${esc(f.id)}" ${f.id === strategyFundId ? 'selected' : ''}>${esc(f.name || f.code)}</option>`
    )
    .join('');
  return `
    <section class="card notes">
      <h2 class="card-title">选择基金</h2>
      <label class="field">
        <span>当前基金视角</span>
        <select name="strategyFund" aria-label="策略页基金选择">${options}</select>
      </label>
      <p class="hint">下方「方案详情 / 方案回测 / 参数寻优」均针对当前所选基金。</p>
    </section>`;
}

/** 分档补仓编辑行：跌幅可调，金额固定（FIXED_ADD_AMOUNTS 对位） */
function tierEditRow(index, tier) {
  const amount = FIXED_ADD_AMOUNTS[index] ?? tier.amount;
  return `
    <div class="tier-row">
      <label class="field inline">
        <span>第 ${index + 1} 档 跌</span>
        <input type="number" step="0.5" min="0" name="tier${index}_drop" value="${tier.dropPct ?? ''}" inputmode="decimal" placeholder="5">
        <em>%</em>
      </label>
      <label class="field inline">
        <span>补</span>
        <input type="text" name="tier${index}_amount" value="${amount}" disabled>
        <em>元（固定）</em>
      </label>
    </div>`;
}

/** 方案详情卡：启用开关 + 全参数可编辑表单（保存写入单基金方案，仅本基金生效） */
function schemeCardHtml(fund) {
  if (!fund) return '';
  const kindLabel = ASSET_KIND_LABELS[fundAssetKind(fund)];
  if (kindLabel) {
    return `
      <section class="card notes">
        <h2 class="card-title">方案详情</h2>
        <p class="card-sub">${esc(kindLabel)}基金不适用分档策略，按宏观指标给出方向参考（见宏观页与详情页）。</p>
      </section>`;
  }
  const enabled = fund.strategyOverride !== 'NONE';
  const strategy = resolveFundStrategy(fund) || resolveFundStrategy({});
  const isCustom = Boolean(fund.strategyCustom);
  const titleBadge = enabled
    ? `<span class="badge ${isCustom ? 'badge-accent' : 'badge-flat'}">${isCustom ? '单基金方案' : '全局默认方案'}</span>`
    : '';
  const body = enabled
    ? `
      <p class="hint">默认按全局方案生效；修改任意参数并保存后，即为该基金生成专属方案（仅本基金生效）。可先用「参数寻优」探索，再在此微调保存最终方案。</p>
      <form class="scheme-form" data-form="fund-strategy" data-fund="${esc(fund.id)}">
        <div class="field-grid">
          ${field({ label: '止损线（%）', name: 'stopLossPct', value: String(strategy.stopLossPct), inputmode: 'decimal', hint: '跌超此比例触发止损' })}
          ${field({ label: '止盈线（%）', name: 'takeProfitPct', value: String(strategy.takeProfitPct), inputmode: 'decimal', hint: '涨超此比例触发止盈' })}
        </div>
        <div class="field-grid">
          ${field({ label: '止盈卖出比例（%）', name: 'takeProfitSellRatio', value: String(strategy.takeProfitSellRatio), inputmode: 'decimal', hint: '达止盈线时先卖出的仓位占比' })}
          ${field({ label: '移动止盈回撤（%）', name: 'trailingStopPct', value: String(strategy.trailingStopPct), inputmode: 'decimal', hint: '峰值回撤此比例时清剩余仓位' })}
        </div>
        <p class="scheme-sub">分档补仓</p>
        ${(strategy.addTiers || []).map((t, i) => tierEditRow(i, t)).join('')}
        <div class="field-grid">
          ${field({ label: '最终储备（元）', name: 'reserveAmount', value: String(FIXED_RESERVE_AMOUNT), hint: '固定金额，不可修改', disabled: true })}
          ${field({ label: '储备触发跌幅（%）', name: 'reserveTriggerPct', value: String(strategy.reserveTriggerPct), inputmode: 'decimal', hint: '需要启用储备时的跌幅阈值' })}
        </div>
        ${field({ label: '补仓了结收益率（%）', name: 'addPositionSellPct', value: String(strategy.addPositionSellPct), inputmode: 'decimal', hint: '补仓批次单独卖出的收益率阈值' })}
        <button class="btn primary block" type="submit">保存方案</button>
        <p class="hint">${isCustom ? '保存即覆盖该基金当前专属方案。' : '首次保存将基于当前生效方案生成该基金专属方案。'}</p>
      </form>`
    : '<p class="hint">已停用：仅记录成本与收益，不计算止损 / 止盈 / 分档提醒。</p>';
  return `
    <section class="card notes">
      <h2 class="card-title">方案详情 ${titleBadge}</h2>
      <label class="switch-row">
        <span>
          <b>启用分档策略</b>
          <small>${enabled ? '生效中' : '已停用'}</small>
        </span>
        <input type="checkbox" data-action="toggle-strategy" data-fund="${esc(fund.id)}" ${enabled ? 'checked' : ''}>
      </label>
      ${body}
    </section>`;
}

function backtestResultHtml(result) {
  if (!result || !result.ok) {
    return `<p class="card-empty">${esc((result && result.reason) || '选择时间段后点击运行。')}</p>`;
  }
  const c = result.counts;
  const excess = result.totalReturnPct - result.buyHoldReturnPct;
  return `
    <div class="bt-summary ${result.totalReturnPct >= 0 ? 'is-up' : 'is-down'}">
      <div class="bt-main">
        <span>策略区间收益</span>
        <b class="num ${toneClass(result.totalReturnPct)}">${fmtPct(result.totalReturnPct, { signed: true })}</b>
        <small>投入 ¥ ${fmtMoney(result.totalInvested, 0)} → 期末 ¥ ${fmtMoney(result.finalMarketValue + result.finalCash, 0)}</small>
      </div>
      <div class="bt-cmp">
        <div><span>买入持有</span><b class="num">${fmtPct(result.buyHoldReturnPct, { signed: true })}</b></div>
        <div><span>策略超额</span><b class="num ${toneClass(excess)}">${fmtPct(excess, { signed: true })}</b></div>
        <div><span>最大回撤</span><b class="num">${fmtPct(result.maxDrawdownPct)}</b></div>
      </div>
    </div>
    <div class="bt-triggers">
      <span>止损 <b>${c.stopLoss}</b></span>
      <span>止盈 <b>${c.takeProfit}</b></span>
      <span>移动止盈 <b>${c.trailing}</b></span>
      <span>补仓 <b>${c.addBuys}</b> 次 · ¥ ${fmtMoney(result.addTotalAmount, 0)}</span>
    </div>
    <p class="hint">样本 ${result.sampleSize} 天（${esc(result.startDate)} ~ ${esc(result.endDate)}）</p>`;
}

/** 时间段 chips + 自选日期（回测 / 寻优共用结构） */
function rangeControlsHtml({ group, action, panelKey, rangeKey, startDate, endDate, minDate, maxDate, inputPrefix }) {
  return `
    <div class="chip-row" data-action-group="${esc(group)}">
      ${Object.keys(BT_RANGE_LABELS)
        .map(
          (k) =>
            `<button type="button" class="chip-option tone-accent${k === rangeKey ? ' is-on' : ''}"
              data-action="${esc(action)}" data-range="${k}">${BT_RANGE_LABELS[k]}</button>`
        )
        .join('')}
    </div>
    <div class="bt-range-dates" data-${esc(panelKey)}-panel="dates" ${rangeKey === 'CUSTOM' ? '' : 'hidden'}>
      ${field({ label: '开始日期', name: `${inputPrefix}StartDate`, type: 'date', inputmode: 'none', value: startDate, min: minDate, max: maxDate })}
      ${field({ label: '结束日期', name: `${inputPrefix}EndDate`, type: 'date', inputmode: 'none', value: endDate, min: minDate, max: maxDate })}
    </div>`;
}

function navBounds(fund) {
  const navDates = (fund.navHistory || []).map((p) => String((p && p.date) || '')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  return { minDate: navDates[0] || '', maxDate: navDates[navDates.length - 1] || '' };
}

/** 方案回测卡：回测当前基金生效方案 vs 买入持有 */
function backtestCardHtml(fund) {
  const hasHistory = fund && Array.isArray(fund.navHistory) && fund.navHistory.length >= 5;
  if (!hasHistory) {
    return `
      <section class="card notes">
        <h2 class="card-title">方案回测</h2>
        <p class="card-empty">该基金暂无净值历史（进入持仓页刷新净值后积累，≥5 条可选）。</p>
      </section>`;
  }
  const { minDate, maxDate } = navBounds(fund);
  return `
    <section class="card notes">
      <h2 class="card-title">方案回测</h2>
      <div class="backtest-controls">
        ${rangeControlsHtml({ group: 'bt-range', action: 'pick-backtest-range', panelKey: 'bt', rangeKey: backtestRangeKey, startDate: backtestStartDate, endDate: backtestEndDate, minDate, maxDate, inputPrefix: 'bt' })}
        <div class="bt-actions">
          <button class="btn primary" type="button" data-action="run-backtest">运行回测</button>
        </div>
        <div id="backtest-result">${backtestResultHtml(backtestResult)}</div>
      </div>
    </section>`;
}

function fmtNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : '—';
}

/** 寻优结果列表：top-N 候选（单选）+ 保存为该基金方案 */
function optimizeResultHtml(result, fund) {
  const savedHint = fund && fund.strategyCustom
    ? '<p class="hint">该基金已保存单基金方案，重新保存将覆盖。</p>'
    : '<p class="hint">尚未为该基金保存专属方案（当前按全局默认方案执行）。</p>';
  if (!result) {
    return `${savedHint}
      <p class="card-empty">选择时间段后点击「开始寻优」。</p>`;
  }
  if (!result.ok) {
    return `${savedHint}
      <p class="card-empty">${esc(result.reason)}</p>`;
  }
  const rows = result.candidates
    .map((c, i) => {
      const params = c.params;
      const tiersText = (params.addTiers || []).length
        ? `补仓 ${params.addTiers.map((t) => `${t.dropPct}%→${t.amount}`).join(' · ')}`
        : '无补仓档位';
      return `
        <label class="pick-row">
          <input type="radio" name="optPick" value="${i}" ${i === 0 ? 'checked' : ''}>
          <span class="pick-name">
            <span class="pick-name-head"><b>#${i + 1}</b><span class="badge badge-accent">稳健分 ${fmtNum(c.score)}</span></span>
            <small>止损 ${params.stopLossPct}% · 止盈 ${params.takeProfitPct}% · 卖出比例 ${params.takeProfitSellRatio}% · 移动止盈 ${params.trailingStopPct}%</small>
            <small>${esc(tiersText)}</small>
            <small>收益 <span class="${toneClass(c.totalReturnPct)}">${fmtPct(c.totalReturnPct, { signed: true })}</span> · 超额 ${fmtPct(c.excessReturnPct, { signed: true })} · 年化 ${fmtPct(c.annualizedReturnPct, { signed: true })} · 回撤 ${fmtPct(c.maxDrawdownPct)} · 夏普 ${fmtNum(c.sharpe)} · 触发 ${c.tradeCount} 次</small>
          </span>
        </label>`;
    })
    .join('');
  const volText = result.volatility && result.volatility.annualPct !== null
    ? ` · 波动率归一 ×${result.volatility.scale}（年化波动率 ${Number(result.volatility.annualPct).toFixed(1)}%，阈值类参数按比例缩放）`
    : ' · 样本不足未做波动率归一';
  return `
    <div class="opt-result">
      <p class="hint">walk-forward ${result.walkForward ? result.walkForward.segments : 1} 段稳健评分（分段得分中位数 = Calmar + 超额收益 − 换手惩罚 − 软回撤惩罚，超限阈值 ${result.drawdownLimit}%）${volText} · 共回测 ${result.totalCombos} 组</p>
      ${rows}
      <button class="btn primary block" type="button" data-action="save-fund-strategy">保存为该基金方案</button>
      <p class="hint">样本 ${result.candidates[0].sampleSize} 天（${esc(result.candidates[0].startDate)} ~ ${esc(result.candidates[0].endDate)}）· 不含交易费率 · 分红按累计净值口径再投入</p>
      ${savedHint}
    </div>`;
}

/** 参数寻优卡：网格搜索当前基金的全局默认参数，可保存为单基金方案 */
function optimizeCardHtml(fund) {
  const hasHistory = fund && Array.isArray(fund.navHistory) && fund.navHistory.length >= 5;
  if (!hasHistory) {
    return `
      <section class="card notes">
        <h2 class="card-title">参数寻优</h2>
        <p class="card-empty">该基金暂无净值历史（进入持仓页刷新净值后积累，≥5 条可选）。</p>
      </section>`;
  }
  const { minDate, maxDate } = navBounds(fund);
  return `
    <section class="card notes">
      <h2 class="card-title">参数寻优</h2>
      <div class="backtest-controls">
        ${rangeControlsHtml({ group: 'opt-range', action: 'pick-opt-range', panelKey: 'opt', rangeKey: optimizeRangeKey, startDate: optimizeStartDate, endDate: optimizeEndDate, minDate, maxDate, inputPrefix: 'opt' })}
        <div class="bt-actions">
          <button class="btn primary" type="button" data-action="run-optimize">开始寻优</button>
        </div>
        ${optimizeResultHtml(optimizeResult, fund)}
      </div>
    </section>`;
}

export function strategyPage(state) {
  const funds = state.funds || [];
  let fund = funds.find((f) => f.id === strategyFundId) || null;
  if (!fund && funds.length) {
    fund = funds[0];
    strategyFundId = fund.id;
  }
  return `
    <header class="topbar">
      <div class="topbar-row">
        <div>
          <p class="eyebrow">策略方案</p>
          <h1>交易策略</h1>
        </div>
      </div>
    </header>
    <main class="page">
      ${fundSelectorHtml(funds)}
      ${batchOptimizeCardHtml()}
      ${fund ? schemeCardHtml(fund) : ''}
      ${fund ? backtestCardHtml(fund) : ''}
      ${fund ? optimizeCardHtml(fund) : ''}

      <section class="card notes">
        <h2 class="card-title">策略说明</h2>
        <ul class="notes-list">
          <li><b>全局默认方案：</b>系统内置一套默认参数（只读），所有启用策略的权益基金默认按它执行。</li>
          <li><b>单基金方案：</b>在「参数寻优」或「方案详情」中保存的专属档位/参数仅当前基金生效；重新保存即覆盖。</li>
          <li><b>参数寻优：</b>walk-forward 分段稳健评分 + 两阶段搜索（含补仓档位跌幅，金额固定），阈值类参数按基金年化波动率归一；按稳健分（分段 Calmar 中位数 + 超额收益 − 换手 − 软回撤惩罚）排序。</li>
          <li><b>批量寻优：</b>一键对全部启用策略的权益基金寻优并应用各自最优参数（覆盖已有单基金方案），锁定类与停用策略的基金跳过。</li>
          <li><b>策略不适用于三类基金：</b>债券 / 黄金 / 海外（QDII）权益基金不适用分档策略，系统按宏观指标给出方向参考（见宏观页）。</li>
          <li><b>不启用的含义：</b>关闭「启用分档策略」后该基金不再计算止损 / 止盈 / 分档提醒，仅记录成本与收益。</li>
          <li><b>先判断该不该补：</b>基金经理变更、策略漂移、规模接近清盘或指数规则重大调整时，不动用补仓资金。</li>
          <li><b>补仓后必须换锚：</b>止损线与止盈线按新的平均成本重算，而不是继续套用首次买入价。</li>
          <li><b>移动止盈只跟最高点：</b>回撤阈值不随成本变化，但仓位变重后绝对盈亏会放大。</li>
          <li><b>补仓可独立了结：</b>低位筹码反弹达标后先卖出，回收资金回到储备池。</li>
        </ul>
      </section>
    </main>`;
}
