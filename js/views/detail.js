/**
 * 基金详情页：规则锚点、分档补仓、补仓模拟器、补仓批次、交易记录、目标与观察、
 * 定投计划、净值走势触摸查看、持仓管理。
 */
import {
  esc,
  fmtCnClock,
  fmtDate,
  fmtMoney,
  fmtNav,
  fmtPct,
  fmtShares,
  num,
  toneClass
} from '../ui.js';
import {
  computeFundTargets,
  computeMacroAdvice,
  navChartPoints,
  NAV_CHART_GEO,
  proxyEligible,
  resolvePeakStartDate,
  resolveProxy,
  SIP_WEEKDAYS,
  sipSegments,
  simulateAdd
} from '../strategy.js';
import { ASSET_KIND_LABELS, badge, field } from './shared.js';

function ladderRow(label, value, extra, kind) {
  return `
    <li class="ladder-row${kind ? ` is-${kind}` : ''}">
      <span class="ladder-label">${esc(label)}</span>
      <strong class="num">${value}</strong>
      <em>${extra}</em>
    </li>`;
}

function ruleLadder(metrics) {
  if (!metrics.avgCost || !metrics.strategy) return '';
  const nav = metrics.nav;
  const rows = [
    {
      label: `止盈线 +${metrics.strategy.takeProfitPct}%`,
      value: metrics.takeProfitNav,
      kind: 'take',
      extra: nav > 0 ? `需上涨 ${fmtPct((metrics.takeProfitNav / nav - 1) * 100, { signed: false })}` : '—'
    },
    {
      label: '持仓成本',
      value: metrics.avgCost,
      kind: 'cost',
      extra: nav > 0 ? `当前 ${fmtPct((nav / metrics.avgCost - 1) * 100)}` : '—'
    },
    {
      label: '当前净值',
      value: nav,
      kind: 'now',
      extra: fmtDate(metrics.fund.navDate)
    },
    {
      label: `止损线 -${metrics.strategy.stopLossPct}%`,
      value: metrics.stopLossNav,
      kind: 'stop',
      extra: nav > 0 ? `还可下跌 ${fmtPct((1 - metrics.stopLossNav / nav) * 100, { signed: false })}` : '—'
    }
  ].sort((a, b) => b.value - a.value);

  return `
    <section class="card">
      <h2 class="card-title">规则锚点</h2>
      <p class="card-sub">补仓后以新的平均成本重新计算</p>
      <ul class="ladder">${rows
        .map((row) =>
          ladderRow(
            row.label,
            fmtNav(row.value),
            row.extra,
            row.kind === 'now' ? 'now' : undefined
          )
        )
        .join('')}</ul>
    </section>`;
}

function tiersCard(metrics) {
  const { fund, strategy } = metrics;
  if (!strategy) return '';
  return `
    <section class="card">
      <h2 class="card-title">分档补仓</h2>
      <p class="card-sub">${
        metrics.tierAnchor
          ? `以底仓成本 ${fmtNav(metrics.tierAnchor)} 为锚，越跌越买但逐档谨慎`
          : '登记底仓后，按底仓成本计算各档触发价'
      }</p>
      <div class="tier-list">
        ${strategy.addTiers
          .map((tier, index) => {
            const executed = Boolean((fund.tierState || [])[index]);
            const triggerNav = metrics.tierAnchor
              ? metrics.tierAnchor * (1 - tier.dropPct / 100)
              : 0;
            const reached = triggerNav > 0 && metrics.nav > 0 && metrics.nav <= triggerNav;
            return `
              <div class="tier-item${executed ? ' is-done' : reached ? ' is-reached' : ''}">
                <div class="tier-main">
                  <b>第 ${index + 1} 档</b>
                  <span>下跌 ${tier.dropPct}%</span>
                </div>
                <div class="tier-num">
                  <b class="num">${triggerNav ? fmtNav(triggerNav) : '—'}</b>
                  <span>建议 ${fmtMoney(tier.amount, 0)} 元</span>
                </div>
                ${
                  executed
                    ? '<span class="tier-done">已执行</span>'
                    : `<button class="btn small${reached ? ' primary' : ' ghost'}" type="button"
                        data-action="tier-trade" data-fund="${esc(fund.id)}" data-tier="${index}"
                        data-amount="${tier.amount}" ${metrics.tierAnchor ? '' : 'disabled'}>登记补仓</button>`
                }
              </div>`;
          })
          .join('')}
      </div>
      <p class="tier-reserve">最终储备 <b class="num">${fmtMoney(strategy.reserveAmount, 0)} 元</b> · 跌超 ${strategy.reserveTriggerPct}% 后择机启用</p>
    </section>`;
}

function simulatorCard(metrics) {
  if (!metrics.strategy) return ''; // 锁定类基金无策略，不显示补仓模拟器
  const defaultAmount = metrics.nextTier
    ? metrics.nextTier.amount
    : (metrics.strategy && metrics.strategy.addTiers[0]?.amount) || 1200;
  const price = metrics.nav || metrics.avgCost;
  const result = simulateAdd(metrics.position, defaultAmount, price, metrics.strategy);
  return `
    <section class="card">
      <h2 class="card-title">补仓模拟器</h2>
      <p class="card-sub">提前看清补仓后的成本与规则线</p>
      <div class="sim-inputs">
        <label class="field">
          <span>补仓金额（元）</span>
          <input type="text" inputmode="decimal" data-sim="amount" value="${defaultAmount}" autocomplete="off">
        </label>
        <label class="field">
          <span>成交净值</span>
          <input type="text" inputmode="decimal" data-sim="price" value="${price ? price.toFixed(4) : ''}" autocomplete="off">
        </label>
      </div>
      <div id="sim-result" class="sim-result">${simResultHtml(result, metrics.strategy)}</div>
    </section>`;
}

export function simResultHtml(result, strategy) {
  if (!result || !result.valid) {
    return '<p class="sim-empty">输入补仓金额与净值后显示结果</p>';
  }
  const ratioNote = strategy
    ? `；止损止盈已按新成本重算（-${strategy.stopLossPct}% / +${strategy.takeProfitPct}%）`
    : '；该基金未启用策略，不计算规则线';
  return `
    <div class="sim-grid">
      <div><span>补仓后成本</span><b class="num">${fmtNav(result.newAvgCost)}</b></div>
      <div><span>成本变化</span><b class="num ${toneClass(result.costChangePct)}">${fmtPct(result.costChangePct)}</b></div>
      <div><span>新止损线</span><b class="num">${fmtNav(result.newStopLossNav)}</b></div>
      <div><span>新止盈线</span><b class="num">${fmtNav(result.newTakeProfitNav)}</b></div>
    </div>
    <p class="sim-note">补仓后回本需 ${fmtPct(result.breakevenPct)}${ratioNote}。</p>`;
}

function addBatchesCard(metrics) {
  if (!metrics.strategy || !metrics.addBatches.length) return ''; // 锁定类基金无补仓计划
  return `
    <section class="card">
      <h2 class="card-title">补仓批次</h2>
      <p class="card-sub">补仓份额可在反弹中独立了结，保持资金滚动</p>
      <div class="batch-list">
        ${metrics.addBatches
          .map(
            (batch) => `
          <div class="batch-item">
            <div>
              <b>${fmtDate(batch.date)} · ${fmtMoney(batch.amount, 0)} 元</b>
              <span>买入净值 ${fmtNav(batch.nav)} · ${fmtShares(batch.shares)} 份</span>
            </div>
            <strong class="num ${toneClass(batch.returnPct)}">${fmtPct(batch.returnPct)}</strong>
            ${
              batch.suggestClose
                ? `<button class="btn small primary" type="button" data-action="close-batch"
                    data-fund="${esc(metrics.fund.id)}" data-trade="${esc(batch.id)}"
                    data-shares="${batch.shares}" data-amount="${batch.amount}">了结</button>`
                : `<span class="muted small-text">${
                    metrics.strategy ? `目标 +${metrics.strategy.addPositionSellPct}%` : '未启用策略'
                  }</span>`
            }
          </div>`
          )
          .join('')}
      </div>
    </section>`;
}

function tradesCard(metrics) {
  const trades = [...(metrics.fund.trades || [])].sort((a, b) => {
    const diff = String(b.date || '').localeCompare(String(a.date || ''));
    return diff !== 0 ? diff : num(b.createdAt) - num(a.createdAt);
  });

  return `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">交易记录</h2>
          <p class="card-sub">共 ${trades.length} 笔</p>
        </div>
        <button class="btn small ghost" type="button" data-action="add-trade" data-fund="${esc(metrics.fund.id)}">＋ 记一笔</button>
      </div>
      ${
        trades.length
          ? `<ul class="trade-list">${trades
              .map((trade) => {
                const isSell = trade.type === 'SELL';
                const isConvert = trade.source === 'CONVERT';
                const convertName = trade.convertFundName || trade.convertFundCode || '对手方基金';
                const sourceLabel = isConvert
                  ? isSell
                    ? `转换转出 → ${convertName}`
                    : `转换转入 ← ${convertName}`
                  : isSell
                    ? '卖出'
                    : trade.source === 'ADD'
                      ? `补仓${Number.isInteger(trade.tierIndex) ? ` · 第 ${trade.tierIndex + 1} 档` : ''}`
                      : '买入 · 底仓';
                const amountText = trade.pending && isSell ? '—' : `${isSell ? '-' : '+'}${fmtMoney(trade.amount)}`;
                const sharesText = trade.pending && !isSell ? '待确认' : `${fmtShares(trade.shares)} 份`;
                return `
                <li class="trade-item" role="button" tabindex="0" data-action="edit-trade"
                  data-fund="${esc(metrics.fund.id)}" data-trade="${esc(trade.id)}">
                  <div class="trade-left">
                    <span class="trade-dot ${isSell ? 'sell' : 'buy'}"></span>
                    <div>
                      <b>${esc(sourceLabel)}</b>${trade.pending ? '<span class="badge badge-warn">待净值</span>' : ''}
                      <small>${fmtDate(trade.date)} · ${trade.pending ? '净值待确认' : `净值 ${fmtNav(trade.nav)}`}${trade.fee ? ` · 费 ${fmtMoney(trade.fee)}` : ''}</small>
                      ${trade.note ? `<small class="trade-note">${esc(trade.note)}</small>` : ''}
                    </div>
                  </div>
                  <div class="trade-right">
                    <b class="num ${isSell ? 'sell' : ''}">${amountText}</b>
                    <small class="num">${sharesText}</small>
                  </div>
                  <button class="link-btn" type="button" data-action="delete-trade"
                    data-fund="${esc(metrics.fund.id)}" data-trade="${esc(trade.id)}">删除</button>
                </li>`;
              })
              .join('')}</ul>`
          : '<p class="empty-inline">还没有交易记录，先登记底仓买入。</p>'
      }
    </section>`;
}

/** 详情页「目标与观察」卡：目标净值差距 + 观察基准涨跌 */
function targetsCard(metrics) {
  const { fund } = metrics;
  const t = computeFundTargets(fund);

  const targetHtml = t.targetNav > 0
    ? `
      <div class="sip-summary">
        ${t.targetDate ? `<div><span>目标日期</span><b>${esc(t.targetDate)}</b></div>` : ''}
        <div><span>目标净值</span><b class="num">${fmtNav(t.targetNav)}</b></div>
        <div><span>当前净值</span><b class="num">${fmtNav(metrics.nav)}</b></div>
        <div><span>距离目标</span><b class="num ${t.targetGapPct >= 0 ? 'up' : 'down'}">${
          t.targetGapPct >= 0
            ? `<em>还需上涨</em> ${fmtPct(t.targetGapPct, { signed: true })}`
            : `<em>已超目标</em> +${fmtPct(t.targetOvershootPct)}`
        }</b></div>
      </div>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-target" data-fund="${esc(fund.id)}">修改目标</button>
        <button class="btn ghost danger-text" type="button" data-action="clear-target" data-fund="${esc(fund.id)}">清除目标</button>
      </div>`
    : `
      <p class="card-empty">未设置目标净值。</p>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-target" data-fund="${esc(fund.id)}">设置目标净值</button>
      </div>`;

  const watchHtml = t.watchBase
    ? `
      <div class="sip-summary">
        <div><span>基准日期</span><b>${esc(t.watchBase.date)}</b></div>
        <div><span>基准净值</span><b class="num">${fmtNav(t.watchBase.nav)}</b></div>
        <div><span>相对基准</span><b class="num ${toneClass(t.watchChangePct)}">${fmtPct(t.watchChangePct, { signed: true })}</b></div>
      </div>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-watch" data-fund="${esc(fund.id)}">修改基准</button>
        <button class="btn ghost danger-text" type="button" data-action="clear-watch" data-fund="${esc(fund.id)}">清除基准</button>
      </div>`
    : `
      <p class="card-empty">未设置观察基准。</p>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-watch" data-fund="${esc(fund.id)}">设置观察基准</button>
      </div>`;

  return `
    <section class="card sip-card">
      <div class="card-head">
        <div>
          <h2 class="card-title">目标与观察</h2>
          <p class="card-sub">目标净值差距 · 自选日期基准涨跌</p>
        </div>
      </div>
      <p class="card-sub">目标净值</p>
      ${targetHtml}
      <p class="card-sub">观察基准</p>
      ${watchHtml}
    </section>`;
}

/** 详情页「盘中参考」卡：非债券基金一律渲染（无默认对标的主动/行业基金显示未设置态与设置入口） */
function proxyCard(metrics, proxyQuote) {
  const { fund } = metrics;
  if (!proxyEligible(fund)) return ''; // 债券基金不渲染
  const proxy = resolveProxy(fund);
  if (!proxy) {
    return `
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">盘中参考</h2>
            <p class="card-sub">对标标的实时涨跌 · 交易时段自动刷新</p>
          </div>
        </div>
        <p class="hint">该基金无默认对标标的（未采集到跟踪指数），可设置任意指数/ETF 代码或国际指数代码作为盘中参考。</p>
        <div class="button-grid">
          <button class="btn ghost" type="button" data-action="open-proxy" data-fund="${esc(fund.id)}">设置对标标的</button>
        </div>
      </section>`;
  }
  const sourceLabel = proxy.custom ? '（自定义）' : '（默认）';
  const hasQuote = proxyQuote && Number.isFinite(proxyQuote.changePct);
  const pct = hasQuote ? proxyQuote.changePct : null;
  return `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">盘中参考</h2>
          <p class="card-sub">对标标的实时涨跌 · 交易时段自动刷新</p>
        </div>
      </div>
      <div class="sip-summary">
        <div><span>对标标的</span><b>${esc(proxy.name || proxy.code)} <small>${sourceLabel}</small></b></div>
        <div><span>标的代码</span><b class="num">${esc(proxy.code)}</b></div>
        <div><span>盘中涨跌</span><b class="num ${hasQuote ? toneClass(pct) : ''}">${
          hasQuote ? `${fmtPct(pct, { signed: true })} <small>更新 ${fmtCnClock(proxyQuote.updatedAt)}</small>` : '—'
        }</b></div>
      </div>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-proxy" data-fund="${esc(fund.id)}">设置对标标的</button>
        ${
          proxy.custom
            ? `<button class="btn ghost danger-text" type="button" data-action="clear-proxy" data-fund="${esc(fund.id)}">恢复默认对标</button>`
            : ''
        }
      </div>
    </section>`;
}

/** 对标标的设置 sheet：自定义代码覆盖默认（指数基金=跟踪指数，黄金基金=AU9999） */
export function proxySheet(fund) {
  const current = resolveProxy(fund);
  const defaultDesc = !current || current.custom
    ? '无默认（主动/行业基金可自定义任意指数或 ETF 代码）'
    : `默认对标「${current.name || current.code}（${current.code}）」`;
  const custom = fund.proxyIndex;
  return {
    title: '对标标的',
    subtitle: `${fund.name || fund.code} · 盘中参考该标的涨跌`,
    body: `
      <form class="form" data-form="save-proxy" data-fund="${esc(fund.id)}">
        <p class="hint">监管要求场外基金停止提供盘中估值，可用跟踪指数或同标的 ETF 的实时行情间接参考盘中表现。${esc(defaultDesc)}。输入 6 位指数/ETF 代码（如 000300 沪深300、512690 白酒ETF）或国际指数代码（如 NDX100 纳指100、HSI 恒生），名称可留空、由行情接口自动带出。仅交易时段显示。</p>
        ${field({ label: '对标代码', name: 'proxyCode', value: custom ? String(custom.code || '') : '', placeholder: '如 000300', inputmode: 'text' })}
        <div class="proxy-suggest" data-role="proxy-suggest" hidden></div>
        ${field({ label: '标的名称', name: 'proxyName', value: custom ? String(custom.name || '') : '', placeholder: '可留空', inputmode: 'text' })}
        <button class="btn primary block" type="submit">保存对标标的</button>
      </form>
      ${custom ? `<button class="btn ghost block" type="button" data-action="clear-proxy" data-fund="${esc(fund.id)}">恢复默认对标</button>` : ''}`,
    tall: false
  };
}

/** 对标标的搜索联想候选列表：点选回填代码与名称（app.js 负责 input 事件与拉取） */
export function proxySuggestHtml(list) {
  return (list || [])
    .map(
      (s) => `
      <button class="proxy-suggest-item" type="button" data-action="pick-proxy" data-code="${esc(s.code)}" data-name="${esc(s.name)}">
        <span>${esc(s.name)}</span>
        <small>${esc(s.code)} · ${esc(s.typeName || '标的')}</small>
      </button>`
    )
    .join('');
}

/** 目标净值设置 sheet：选日期，以该日（或其之前最近有记录交易日）的净值为目标 */
export function targetSheet(fund) {
  return {
    title: '目标净值',
    subtitle: `${fund.name || fund.code} · 以所选日期的净值作为目标`,
    body: `
      <form class="form" data-form="save-target" data-fund="${esc(fund.id)}">
        <p class="hint">以所选日期（无净值的非交易日自动取其之前最近一个有记录的交易日）的净值作为目标净值，显示当前到达目标还需上涨（或已超过）的百分比。仅限本地已有净值记录的日期。</p>
        ${field({ label: '目标日期', name: 'targetDate', type: 'date', inputmode: 'none', value: fund.targetBase && fund.targetBase.date ? fund.targetBase.date : '' })}
        <button class="btn primary block" type="submit">保存目标净值</button>
      </form>`,
    tall: false
  };
}

/** 观察基准设置 sheet：选日期，以该日（或其之前最近有记录交易日）的净值为基准 */
export function watchSheet(fund) {
  return {
    title: '观察基准',
    subtitle: `${fund.name || fund.code} · 自选日期的净值作为基准`,
    body: `
      <form class="form" data-form="save-watch" data-fund="${esc(fund.id)}">
        <p class="hint">以所选日期（无净值的非交易日自动取其之前最近一个有记录的交易日）的净值作为基准，显示当前相对基准的涨跌百分比。仅限本地已有净值记录的日期。</p>
        ${field({ label: '基准日期', name: 'baseDate', type: 'date', inputmode: 'none', value: fund.watchBase && fund.watchBase.date ? fund.watchBase.date : '' })}
        <button class="btn primary block" type="submit">保存观察基准</button>
      </form>`,
    tall: false
  };
}

/** 详情页「移动止盈峰值」卡：统计起点（默认/手动）+ 当前峰值与移动止盈线 */
function peakCard(metrics) {
  const { fund } = metrics;
  if (!metrics.strategy) return ''; // 无策略基金无移动止盈，不显示
  const isOverride = typeof fund.peakStartDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fund.peakStartDate);
  const startLabel = isOverride
    ? `${esc(fund.peakStartDate)}（手动）`
    : `${esc(resolvePeakStartDate(fund) || '全部历史')}（默认）`;
  return `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">移动止盈峰值</h2>
          <p class="card-sub">峰值取统计开始时间以来的最高净值</p>
        </div>
      </div>
      <div class="sip-summary">
        <div><span>统计开始</span><b>${startLabel}</b></div>
        <div><span>峰值净值</span><b class="num">${metrics.peakNav > 0 ? fmtNav(metrics.peakNav) : '—'}</b></div>
        <div><span>移动止盈线</span><b class="num">${metrics.trailingStopNav > 0 ? fmtNav(metrics.trailingStopNav) : '—'}</b></div>
        <div><span>回撤触发</span><b class="num">${metrics.trailingArmed ? `峰值回撤 ${metrics.strategy.trailingStopPct}%` : '未武装'}</b></div>
      </div>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-peak" data-fund="${esc(fund.id)}">修改统计起点</button>
      </div>
    </section>`;
}

/** 峰值统计起点设置 sheet：选日期，仅限本地净值记录最早日期之后 */
export function peakSheet(fund, { effectiveStart = '', minDate = '' } = {}) {
  const isOverride = typeof fund.peakStartDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fund.peakStartDate);
  return {
    title: '峰值统计起点',
    subtitle: `${fund.name || fund.code} · 移动止盈峰值自此日起统计`,
    body: `
      <form class="form" data-form="save-peak" data-fund="${esc(fund.id)}">
        <p class="hint">默认取「建仓日」与「本地净值记录最早日期」中较晚者（当前 ${esc(effectiveStart || '全部历史')}）。可手动选择其他起点覆盖默认，仅限本地净值记录最早日期（${esc(minDate || '暂无记录')}）之后。修改起点会按新窗口重算峰值。</p>
        ${field({ label: '统计开始日期', name: 'peakStartDate', type: 'date', inputmode: 'none', value: fund.peakStartDate || '', min: minDate })}
        <button class="btn primary block" type="submit">保存统计起点</button>
      </form>
      ${isOverride ? `<button class="btn ghost block" type="button" data-action="clear-peak" data-fund="${esc(fund.id)}">恢复默认起点</button>` : ''}`,
    tall: false
  };
}

/** 详情页定投计划卡 */
function sipCard(metrics) {
  const { fund } = metrics;
  const sip = fund.sip;
  if (!sip || !sip.enabled) {
    return `
      <section class="card sip-card">
        <div class="card-head">
          <div>
            <h2 class="card-title">定投计划</h2>
            <p class="card-sub">未启用 · 按交易日自动买入，节假日跳过</p>
          </div>
        </div>
        <div class="button-grid">
          <button class="btn ghost" type="button" data-action="open-sip" data-fund="${esc(fund.id)}">设置定投</button>
        </div>
      </section>`;
  }
  const freqLabel = sip.freq === 'WEEKLY'
    ? `每周${(SIP_WEEKDAYS.find((d) => d.value === Number(sip.weekday)) || SIP_WEEKDAYS[0]).label}`
    : '每日';
  const segments = sipSegments(sip);
  const currentStart = segments.length ? segments[segments.length - 1].startDate : '';
  return `
    <section class="card sip-card">
      <div class="card-head">
        <div>
          <h2 class="card-title">定投计划</h2>
          <p class="card-sub">进行中 · 交易日自动买入 · 修改起始日会重算其后的记录</p>
        </div>
        <span class="badge tone-ok">进行中</span>
      </div>
      <div class="sip-summary">
        <div><span>频率</span><b>${esc(freqLabel)}</b></div>
        <div><span>每期金额</span><b class="num">¥ ${fmtMoney(sip.amount)}</b></div>
        <div><span>累计定投</span><b class="num">¥ ${fmtMoney(sip.totalAmount || 0)}</b></div>
        <div><span>累计份额</span><b class="num">${fmtMoney(sip.totalShares || 0)} 份</b></div>
        <div><span>最近执行</span><b>${esc(sip.lastDate || '尚未执行')}</b></div>
        <div><span>起始日</span><b>${esc(segments.length ? segments[0].startDate : (sip.startDate || '—'))}</b></div>
      </div>
      ${segments.length > 1
        ? `<p class="hint-line">当前方案自 ${esc(currentStart)} 起生效（共 ${segments.length} 段方案，更早的定投记录按各自起始日计算）</p>`
        : ''}
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="open-sip" data-fund="${esc(fund.id)}">编辑计划</button>
        <button class="btn ghost danger-text" type="button" data-action="stop-sip" data-fund="${esc(fund.id)}">停止定投</button>
      </div>
    </section>`;
}

/** 定投设置 sheet */
function sipSheetBody(fund, today) {
  const sip = fund.sip && fund.sip.enabled ? fund.sip : { freq: 'DAILY', weekday: 1, amount: '', startDate: today };
  const isWeekly = sip.freq === 'WEEKLY';
  // 起始日期默认回填「当前生效方案」（最后一段）的起始日：只改金额时从当前方案起算，
  // 想覆盖更早记录则手动把起始日往前选
  const segments = sipSegments(sip);
  const currentStart = segments.length ? segments[segments.length - 1].startDate : '';
  return `
    <form class="form" data-form="save-sip" data-fund="${esc(fund.id)}">
      <p class="hint">启用后每次刷新会自动为已出净值的交易日补记定投买入（周末与节假日自动跳过）。</p>
      <p class="hint">起始日期即新方案生效日：该日及之后已记录的定投会按新方案重新计算，更早的记录保持不变。</p>
      <div class="segmented">
        <label><input type="radio" name="freq" value="DAILY" ${isWeekly ? '' : 'checked'} data-toggle="sip-panel"><span>每日</span></label>
        <label><input type="radio" name="freq" value="WEEKLY" ${isWeekly ? 'checked' : ''} data-toggle="sip-panel"><span>每周</span></label>
      </div>
      <div data-sip-panel="WEEKLY" ${isWeekly ? '' : 'hidden'}>
        <div class="chip-row" data-action-group="sip-weekday">
          ${SIP_WEEKDAYS.map((d) => `
            <button type="button" class="chip-option tone-accent${Number(sip.weekday) === d.value ? ' is-on' : ''}"
              data-action="pick-sip-weekday" data-day="${d.value}">${d.label}</button>`).join('')}
        </div>
      </div>
      ${field({ label: '每期金额（元）', name: 'amount', value: sip.amount || '', placeholder: '500' })}
      ${field({ label: '起始日期', name: 'startDate', value: currentStart || sip.startDate || today, type: 'date', inputmode: 'none' })}
      <button class="btn primary block" type="submit">保存定投计划</button>
    </form>`;
}

export function sipSheet(fund, today) {
  return {
    title: '定投计划',
    subtitle: `${fund.name || fund.code} · 周末与节假日自动跳过`,
    body: sipSheetBody(fund, today),
    tall: false
  };
}

function manageCard(metrics) {
  const { fund } = metrics;
  const lockedKind = Boolean(ASSET_KIND_LABELS[metrics.assetKind]); // 锁定类基金隐藏策略入口
  return `
    <section class="card">
      <h2 class="card-title">持仓管理</h2>
      <label class="switch-row">
        <span>
          <b>基金逻辑未恶化</b>
          <small>补仓前必须确认经理、策略、规模与指数规则无重大变化</small>
        </span>
        <input type="checkbox" data-action="toggle-logic" data-fund="${esc(fund.id)}" ${fund.logicIntact ? 'checked' : ''}>
      </label>
      <div class="button-grid">
        <button class="btn ghost" type="button" data-action="manual-nav" data-fund="${esc(fund.id)}">手动录入净值</button>
        ${lockedKind ? '' : '<button class="btn ghost" type="button" data-action="reset-tiers" data-fund="' + esc(fund.id) + '">重置补仓档位</button>'}
        <button class="btn ghost danger-text" type="button" data-action="delete-fund" data-fund="${esc(fund.id)}">删除基金</button>
      </div>
    </section>`;
}

/** 宏观方向卡（详情页，锁定类基金专用）：替代策略规则卡组 */
function macroAdviceCard(metrics, macro) {
  const kindLabel = ASSET_KIND_LABELS[metrics.assetKind];
  const advice = computeMacroAdvice(metrics.assetKind, macro);
  if (!kindLabel || !advice) return '';
  return `
    <section class="card">
      <h2 class="card-title">宏观方向</h2>
      <p class="card-sub">${esc(kindLabel)}基金不适用分档策略，按宏观指标给出方向参考</p>
      <p class="fund-hint is-alert"><b class="t-${advice.tone}">◆</b> ${esc(advice.text)}</p>
      <p class="card-empty">方向依据：债券看中债期限利差，黄金/海外看美债实际利率与曲线形态；宏观数据缺失时维持现有配置。</p>
    </section>`;
}

/** 近一月净值走势卡：SVG 折线 + 面积 + 触摸查看净值点（cursor 为预置 DOM，手势直接更新） */
function navChartCard(fund) {
  const pts = navChartPoints(fund);

  if (pts.length < 2) {
    return `
      <section class="card nav-chart">
        <div class="card-head">
          <div>
            <h2 class="card-title">净值走势</h2>
            <p class="card-sub">近一月</p>
          </div>
        </div>
        <p class="empty-inline">走势数据不足，刷新净值后会自动积累。</p>
      </section>`;
  }

  const { W, H, PX, PY } = NAV_CHART_GEO;
  const t0n = Date.parse(pts[0].date);
  const t1n = Date.parse(pts[pts.length - 1].date);
  const navs = pts.map((p) => p.nav);
  let min = Math.min(...navs);
  let max = Math.max(...navs);
  if (max - min < 1e-6) {
    max = min * 1.001 + 0.001;
    min = min * 0.999;
  }
  const span = Math.max(t1n - t0n, 86400000);
  const xy = pts.map((p) => [
    PX + ((Date.parse(p.date) - t0n) / span) * (W - 2 * PX),
    PY + (1 - (p.nav - min) / (max - min)) * (H - 2 * PY)
  ]);
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const lastPt = xy[xy.length - 1];
  const areaPath =
    `M ${xy[0][0].toFixed(1)} ${H - PY} ` +
    xy.map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ') +
    ` L ${lastPt[0].toFixed(1)} ${H - PY} Z`;
  const dir = pts[pts.length - 1].nav >= pts[0].nav ? 'up' : 'down';
  const chgPct = ((pts[pts.length - 1].nav / pts[0].nav - 1) * 100);

  return `
    <section class="card nav-chart">
      <div class="card-head">
        <div>
          <h2 class="card-title">净值走势</h2>
          <p class="card-sub">${fmtDate(pts[0].date)} → ${fmtDate(pts[pts.length - 1].date)} · 共 ${pts.length} 个净值点</p>
        </div>
        <strong class="num ${toneClass(chgPct)}">${fmtPct(chgPct, { signed: true })}</strong>
      </div>
      <div class="chart-readout" data-chart-readout>
        <span data-chart-readout-date>${esc(fmtDate(pts[pts.length - 1].date))}</span>
        <b class="num" data-chart-readout-nav>${fmtNav(pts[pts.length - 1].nav)}</b>
      </div>
      <div class="chart-stage" data-chart="${esc(fund.id)}">
        <svg class="nav-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          <path class="nav-chart-area ${dir}" d="${areaPath}" fill-opacity="0.08"/>
          <polyline class="nav-chart-line ${dir}" points="${line}"/>
          <circle class="nav-chart-dot ${dir}" cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="3"/>
        </svg>
        <div class="chart-cursor" data-chart-cursor hidden>
          <i class="chart-cursor-line"></i>
          <em class="chart-cursor-dot"></em>
        </div>
      </div>
      <div class="nav-chart-foot">
        <span>最低 <b class="num">${fmtNav(min)}</b></span>
        <span>最高 <b class="num">${fmtNav(max)}</b></span>
        <span>最新 <b class="num">${fmtNav(pts[pts.length - 1].nav)}</b></span>
      </div>
      <p class="chart-hint">触摸图表可查看每个净值点</p>
    </section>`;
}

export function detailPage(metrics, macro = null, { proxyQuote = null } = {}) {
  const { fund } = metrics;
  const hasPosition = metrics.avgCost > 0;
  const addCount = (fund.trades || []).filter((trade) => trade.type === 'BUY' && trade.source === 'ADD').length;

  return `
    <header class="topbar">
      <div class="topbar-row">
        <button class="icon-btn" type="button" data-action="back" aria-label="返回">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 18l-6-6 6-6"/>
          </svg>
        </button>
        <div class="topbar-title">
          <h1>${esc(fund.name || fund.code)}</h1>
          <p>${esc(fund.code)} · ${fund.logicIntact ? '逻辑未变' : '需复核逻辑'}</p>
        </div>
        <button class="icon-btn" type="button" data-action="refresh-fund" data-fund="${esc(fund.id)}" aria-label="刷新净值">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M20 12a8 8 0 1 1-2.34-5.66"/>
            <path d="M20 4v5h-5"/>
          </svg>
        </button>
      </div>
    </header>
    <main class="page">
      <section class="detail-hero">
        <div class="detail-hero-top">
          <div>
            <p>${hasPosition ? '持仓收益' : '最新净值'}</p>
            <strong class="num ${hasPosition ? toneClass(metrics.holdingPnl) : ''}">${
              hasPosition ? `${metrics.holdingPnl >= 0 ? '+' : ''}${fmtMoney(metrics.holdingPnl)}` : fmtNav(metrics.nav)
            }</strong>
          </div>
          <div class="detail-nav">
            <span class="badge badge-accent">${fmtNav(metrics.nav)}</span>
            <small>${fmtDate(fund.navDate)}</small>
          </div>
        </div>
        <div class="detail-stats">
          <div><span>持仓收益率</span><b class="num ${hasPosition ? toneClass(metrics.holdingPnl) : ''}">${hasPosition ? fmtPct(metrics.holdingPnlPct) : '—'}</b></div>
          <div><span>摊薄成本</span><b class="num">${hasPosition ? fmtNav(metrics.avgCost) : '—'}</b></div>
          <div><span>持仓市值</span><b class="num">${hasPosition ? fmtMoney(metrics.marketValue) : '—'}</b></div>
          <div><span>剩余份额</span><b class="num">${hasPosition ? fmtShares(metrics.position.shares) : '—'}</b></div>
          <div><span>剩余本金</span><b class="num">${hasPosition ? fmtMoney(metrics.position.cost) : '—'}</b></div>
          <div><span>已实现收益</span><b class="num ${toneClass(metrics.position.realized)}">${fmtMoney(metrics.position.realized)}</b></div>
        </div>
        ${badge(metrics)}
        ${hasPosition ? `<p class="detail-foot">补仓 ${addCount} 次 · 记录 ${(fund.trades || []).length} 笔</p>` : '<p class="detail-foot">登记首笔买入后开始计算成本与规则线</p>'}
      </section>

      ${navChartCard(fund)}
      ${proxyCard(metrics, proxyQuote)}
      ${targetsCard(metrics)}
      ${peakCard(metrics)}
      ${sipCard(metrics)}
      ${ASSET_KIND_LABELS[metrics.assetKind] ? macroAdviceCard(metrics, macro) : ruleLadder(metrics)}
      ${tiersCard(metrics)}
      ${simulatorCard(metrics)}
      ${addBatchesCard(metrics)}
      ${tradesCard(metrics)}
      ${manageCard(metrics)}

      <p class="footnote">规则提醒仅供参考，不构成投资建议。</p>
    </main>`;
}
