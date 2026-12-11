/**
 * 策略配置页：普通/激进两张可编辑预置卡 + 策略回测卡 + 策略说明。
 */
import { esc, fmtMoney, fmtPct, toneClass } from '../ui.js';
import { STRATEGY_PRESETS, STRATEGY_KEYS } from '../strategy.js';
import { field, strategyCurrentLabel } from './shared.js';

/** 策略回测卡模块态（不持久化）：选中的基金 / 方案 / 时间段 / 最近一次结果 */
let backtestFundId = '';
let backtestKey = 'NORMAL';
let backtestRangeKey = 'ALL'; // 'ALL' | 'M3' | 'M6' | 'Y1' | 'CUSTOM'
let backtestStartDate = '';
let backtestEndDate = '';
let backtestResult = null;

const BT_RANGE_LABELS = { ALL: '全部', M3: '近3月', M6: '近半年', Y1: '近1年', CUSTOM: '自选' };

export function setBacktestResult(result) {
  backtestResult = result;
}

/** 运行回测后保持基金/方案选中态（app 层从 DOM 读值后调用） */
export function setBacktestSelection(fundId, key) {
  if (typeof fundId === 'string' && fundId) backtestFundId = fundId;
  if (key === 'NORMAL' || key === 'AGGRESSIVE') backtestKey = key;
}

/** 切换时间段（app 层读取当前日期输入后调用，保留已输入的自选日期） */
export function setBacktestRange(rangeKey, startDate, endDate) {
  if (BT_RANGE_LABELS[rangeKey]) backtestRangeKey = rangeKey;
  if (typeof startDate === 'string') backtestStartDate = startDate;
  if (typeof endDate === 'string') backtestEndDate = endDate;
}

/** 当前时间段选择（app 层解析过滤参数用） */
export function getBacktestRange() {
  return { key: backtestRangeKey, startDate: backtestStartDate, endDate: backtestEndDate };
}

function backtestResultHtml(result) {
  if (!result || !result.ok) {
    return `<p class="card-empty">${esc((result && result.reason) || '选择基金、方案与时间段后点击运行。')}</p>`;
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

/** 策略页「策略回测」卡：限有净值历史的基金；基金/方案/时间段选择持久化（不因运行或重渲染重置） */
function backtestCardHtml(funds) {
  const eligible = (funds || []).filter((f) => Array.isArray(f.navHistory) && f.navHistory.length >= 5);
  if (eligible.length === 0) {
    return `
      <section class="card notes">
        <h2 class="card-title">策略回测</h2>
        <p class="card-empty">暂无基金有净值历史（进入持仓页刷新净值后积累，≥5 条可选）。</p>
      </section>`;
  }
  const selected = eligible.find((f) => f.id === backtestFundId) || eligible[0];
  backtestFundId = selected.id;
  const options = eligible
    .map(
      (f) =>
        `<option value="${esc(f.id)}" ${f.id === selected.id ? 'selected' : ''}>${esc(f.name || f.code)}</option>`
    )
    .join('');
  const keyOptions = ['NORMAL', 'AGGRESSIVE']
    .map(
      (key) =>
        `<option value="${key}" ${key === backtestKey ? 'selected' : ''}>${key === 'AGGRESSIVE' ? '激进方案' : '普通方案'}</option>`
    )
    .join('');
  // 自选日期上下限 = 当前选中基金本地净值记录范围
  const navDates = (selected.navHistory || []).map((p) => String(p && p.date || '')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const minDate = navDates[0] || '';
  const maxDate = navDates[navDates.length - 1] || '';
  return `
    <section class="card notes">
      <h2 class="card-title">策略回测</h2>
      <div class="backtest-controls">
        <div class="bt-selects">
          <select name="backtestFund" aria-label="回测基金">${options}</select>
          <select name="backtestKey" aria-label="回测方案">${keyOptions}</select>
        </div>
        <div class="chip-row" data-action-group="bt-range">
          ${Object.keys(BT_RANGE_LABELS)
            .map(
              (k) =>
                `<button type="button" class="chip-option tone-accent${k === backtestRangeKey ? ' is-on' : ''}"
                  data-action="pick-backtest-range" data-range="${k}">${BT_RANGE_LABELS[k]}</button>`
            )
            .join('')}
        </div>
        <div class="bt-range-dates" data-bt-panel="dates" ${backtestRangeKey === 'CUSTOM' ? '' : 'hidden'}>
          ${field({ label: '开始日期', name: 'btStartDate', type: 'date', inputmode: 'none', value: backtestStartDate, min: minDate, max: maxDate })}
          ${field({ label: '结束日期', name: 'btEndDate', type: 'date', inputmode: 'none', value: backtestEndDate, min: minDate, max: maxDate })}
        </div>
        <div class="bt-actions">
          <button class="btn primary" type="button" data-action="run-backtest">运行回测</button>
          <button class="btn ghost" type="button" data-action="auto-apply-best" title="按全部时间回测结果为每只基金应用更优方案">一键应用最优方案</button>
        </div>
        <p class="hint">一键应用：弹窗内对全部适用权益基金回测全部时间普通 / 激进方案，勾选后应用推荐策略；样本不足或持平的基金跳过。</p>
      </div>
      <div id="backtest-result">${backtestResultHtml(backtestResult)}</div>
    </section>`;
}

/** 一键应用：第一步介绍（点击「开始回测」后执行批量回测） */
export function autoApplyIntroBody(eligibleCount) {
  return `
    <div class="form">
      <p class="card-sub">将对 ${eligibleCount} 只适用权益基金分别回测全部时间的普通 / 激进方案，并按回测结果推荐每只基金收益更高的策略。</p>
      <p class="hint-line">样本不足 20 天或两方案收益持平的基金会被跳过；应用后覆盖现有单基金策略设置。</p>
      <button class="btn primary block" type="button" data-action="auto-apply-run">开始回测</button>
    </div>`;
}

/** 一键应用：批量回测加载态 */
export function autoApplyLoadingBody() {
  return `
    <div class="form">
      <p class="card-empty">正在回测全部适用基金（普通 / 激进两轮），请稍候…</p>
    </div>`;
}

/**
 * 一键应用：回测结果复选列表（默认全选推荐项），提交应用推荐策略。
 * results: [{ fund, normal, aggressive, best }]，best=null 的基金显示为跳过行。
 */
export function autoApplyResultSheetBody(results, defaultKey) {
  const list = results || [];
  const recommended = list.filter((r) => r.best);
  const rows = list
    .map((r) => {
      const f = r.fund;
      const name = esc(f.name || f.code);
      const codeLine = `${esc(f.code)} · 当前：${esc(strategyCurrentLabel(f, defaultKey))}`;
      if (!r.best) {
        const reason = (r.normal && r.aggressive && r.normal.ok && r.aggressive.ok) ? '两方案收益持平' : '净值样本不足';
        return `
          <div class="pick-row is-skip">
            <span class="pick-name">
              <span class="pick-name-head"><b>${name}</b><span class="badge badge-flat">跳过</span></span>
              <small>${codeLine} · ${reason}</small>
            </span>
          </div>`;
      }
      const rec = r.best === 'AGGRESSIVE' ? r.aggressive : r.normal;
      const excess = rec.totalReturnPct - rec.buyHoldReturnPct;
      return `
        <label class="pick-row">
          <input type="checkbox" name="applyIds" value="${esc(f.id)}:${r.best}" checked>
          <span class="pick-name">
            <span class="pick-name-head"><b>${name}</b><span class="badge badge-accent">推荐·${r.best === 'AGGRESSIVE' ? '激进' : '普通'}</span></span>
            <small>回测收益 ${fmtPct(rec.totalReturnPct, { signed: true })} · 超额 <span class="${toneClass(excess)}">${fmtPct(excess, { signed: true })}</span> · ${codeLine}</small>
          </span>
        </label>`;
    })
    .join('');
  const allChecked = recommended.length > 0;

  return `
    <form class="form" data-form="auto-apply-results">
      <p class="card-sub">回测完成：${recommended.length} 只有推荐策略${list.length > recommended.length ? `，${list.length - recommended.length} 只跳过` : ''}。勾选基金后应用其推荐策略。</p>
      <label class="pick-row pick-all">
        <input type="checkbox" data-action="batch-apply-all" ${allChecked ? 'checked' : ''}>
        <span class="pick-name"><b>全选</b></span>
      </label>
      ${rows}
      <p class="hint-line">回测口径：全部时间 · 初始 10000 元 · 对比同期买入持有；应用后单只基金仍可在详情页单独修改。</p>
      <button class="btn primary block" type="submit">应用推荐策略</button>
    </form>`;
}

/** 可编辑策略卡：普通 / 激进，支持参数修改、恢复默认、选中全局默认 */
function presetCardEditable(key, preset, isCurrent) {
  if (!preset) return '';
  const label = key === 'AGGRESSIVE' ? '激进' : '普通';
  const desc = key === 'AGGRESSIVE' ? '止损更窄、止盈更高、补仓更早' : '节奏均衡，适合多数场景';
  const t = preset;
  // 档位编辑行（固定 3 行，不足空行、超过截断）
  const tierRows = [0, 1, 2].map((i) => {
    const tier = (t.addTiers && t.addTiers[i]) || {};
    return `
      <div class="tier-row">
        <label class="field inline">
          <span>跌</span>
          <input type="number" step="0.5" min="0" name="${key}__tier${i}_drop" value="${tier.dropPct ?? ''}" placeholder="5">
          <em>%</em>
        </label>
        <label class="field inline">
          <span>补</span>
          <input type="number" step="100" min="0" name="${key}__tier${i}_amount" value="${tier.amount ?? ''}" placeholder="1200">
          <em>元</em>
        </label>
      </div>`;
  }).join('');

  return `
    <section class="card preset-card preset-card-editable" data-preset="${key}">
      <header class="preset-head editable">
        <label class="radio-default">
          <input type="radio" name="defaultStrategy" value="${key}" ${isCurrent ? 'checked' : ''}>
          <b>${label}方案</b>
          ${isCurrent ? '<span class="badge badge-accent">当前默认</span>' : ''}
        </label>
        <div class="preset-head-actions">
          <button type="button" class="icon-btn small" data-action="apply-preset-batch" data-key="${key}"
            title="应用到持仓" aria-label="应用到持仓基金">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>
            </svg>
          </button>
          <button type="button" class="icon-btn small" data-action="reset-preset" data-key="${key}"
            title="恢复默认" aria-label="恢复默认参数">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>
            </svg>
          </button>
        </div>
      </header>
      <small class="preset-desc">${esc(desc)}</small>

      <div class="preset-fields">
        <div class="field-grid">
          ${field({ label: '止损线', name: `${key}__stopLossPct`, placeholder: '12', value: String(t.stopLossPct), inputmode: 'decimal', hint: '跌超此比例触发止损' })}
          ${field({ label: '止盈线', name: `${key}__takeProfitPct`, placeholder: '20', value: String(t.takeProfitPct), inputmode: 'decimal', hint: '涨超此比例触发止盈' })}
        </div>
        <div class="field-grid">
          ${field({ label: '止盈卖出比例', name: `${key}__takeProfitSellRatio`, placeholder: '40', value: String(t.takeProfitSellRatio), inputmode: 'decimal', hint: '达止盈线时先卖出的仓位占比（%）' })}
          ${field({ label: '移动止盈回撤', name: `${key}__trailingStopPct`, placeholder: '8', value: String(t.trailingStopPct), inputmode: 'decimal', hint: '峰值回撤此比例时清剩余仓位（%）' })}
        </div>

        <h4 class="preset-sub-title">分档补仓</h4>
        <div class="tiers-block" data-key="${key}">
          ${tierRows}
        </div>

        <div class="field-grid">
          ${field({ label: '最终储备', name: `${key}__reserveAmount`, placeholder: '2400', value: String(t.reserveAmount), inputmode: 'decimal', hint: '前几档用完后，剩余储备金额（元）' })}
          ${field({ label: '储备触发跌幅', name: `${key}__reserveTriggerPct`, placeholder: '20', value: String(t.reserveTriggerPct), inputmode: 'decimal', hint: '需要启用储备时的跌幅阈值（%）' })}
        </div>
        ${field({ label: '补仓了结收益率', name: `${key}__addPositionSellPct`, placeholder: '6', value: String(t.addPositionSellPct), inputmode: 'decimal', hint: '补仓批次单独卖出的收益率阈值（%）' })}
      </div>
    </section>`;
}

export function strategyPage(state) {
  const currentKey = state.settings.defaultStrategy === 'AGGRESSIVE' ? 'AGGRESSIVE' : 'NORMAL';
  const customStrategies = state.settings.strategies || {
    NORMAL: STRATEGY_PRESETS.NORMAL,
    AGGRESSIVE: STRATEGY_PRESETS.AGGRESSIVE
  };
  const presetCards = STRATEGY_KEYS
    .map((key) => presetCardEditable(key, customStrategies[key], currentKey === key))
    .join('');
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
      <form class="form" data-form="strategy">
        <p class="page-desc">调整止损/止盈/分档补仓等参数，保存后新参数对所有跟随该方案的基金生效。</p>
        ${presetCards}
        <button class="btn primary block" type="submit">保存所有方案</button>
      </form>

      ${backtestCardHtml(state.funds || [])}

      <section class="card notes">
        <h2 class="card-title">策略说明</h2>
        <ul class="notes-list">
          <li><b>两方案独立：</b>普通 / 激进 两套参数均可自由调整；单只权益基金可在详情页选择「跟随全局 / 普通 / 激进 / 不启用」。</li>
          <li><b>策略不适用于三类基金：</b>债券 / 黄金 / 海外（QDII）权益基金不适用分档策略，系统按宏观指标给出方向参考（见宏观页），详情页不提供策略覆盖。</li>
          <li><b>不启用的含义：</b>选择「不启用」后该基金不再计算止损 / 止盈 / 分档提醒，仅记录成本与收益。</li>
          <li><b>先判断该不该补：</b>基金经理变更、策略漂移、规模接近清盘或指数规则重大调整时，不动用补仓资金。</li>
          <li><b>补仓后必须换锚：</b>止损线与止盈线按新的平均成本重算，而不是继续套用首次买入价。</li>
          <li><b>移动止盈只跟最高点：</b>回撤阈值不随成本变化，但仓位变重后绝对盈亏会放大。</li>
          <li><b>补仓可独立了结：</b>低位筹码反弹达标后先卖出，回收资金回到储备池。</li>
        </ul>
      </section>
    </main>`;
}
