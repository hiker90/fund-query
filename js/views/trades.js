/**
 * 交易明细页：全部基金交易按时间倒序一览，支持买入/卖出筛选与按月分组。
 */
import {
  esc,
  fmtDate,
  fmtMoney,
  fmtNav,
  fmtShares,
  num
} from '../ui.js';

let tradesFilterType = 'ALL'; // 'ALL' | 'BUY' | 'SELL'

export function setTradesFilterType(type) {
  tradesFilterType = ['ALL', 'BUY', 'SELL'].includes(type) ? type : 'ALL';
}

export function tradesPage(state, metricsMap) {
  const funds = state.funds || [];

  // 汇总全部交易记录（带基金信息）
  const allTrades = [];
  funds.forEach((fund) => {
    (fund.trades || []).forEach((trade) => {
      allTrades.push({ trade, fund });
    });
    // 进行中的定投以一条聚合记录参与明细与汇总（累计不落逐笔）
    const sip = fund.sip;
    if (sip && sip.enabled && sip.totalAmount > 0 && sip.totalShares > 0) {
      allTrades.push({
        trade: {
          type: 'BUY',
          date: sip.lastDate || sip.startDate || '',
          nav: sip.totalAmount / sip.totalShares,
          amount: sip.totalAmount,
          shares: sip.totalShares,
          fee: 0,
          source: 'SIP',
          note: `定投累计（${sip.startDate || '—'} 至 ${sip.lastDate || '—'}）`,
          createdAt: 0
        },
        fund
      });
    }
  });
  // 时间倒序（同日按创建时间倒序）
  allTrades.sort((a, b) => {
    const diff = String(b.trade.date || '').localeCompare(String(a.trade.date || ''));
    return diff !== 0 ? diff : num(b.trade.createdAt) - num(a.trade.createdAt);
  });

  const filtered =
    tradesFilterType === 'ALL' ? allTrades : allTrades.filter((item) => item.trade.type === tradesFilterType);

  // 统计（暂存记录计入条数便于查看，但不参与投入/回收金额汇总）
  let buyAmount = 0;
  let sellAmount = 0;
  let buyCount = 0;
  let sellCount = 0;
  allTrades.forEach(({ trade }) => {
    if (trade.type === 'SELL') {
      sellCount += 1;
      if (!trade.pending) sellAmount += trade.amount;
    } else {
      buyCount += 1;
      if (!trade.pending) buyAmount += trade.amount;
    }
  });

  // 类型筛选 tab
  const tabs = [
    { key: 'ALL', label: '全部', count: allTrades.length },
    { key: 'BUY', label: '买入', count: buyCount },
    { key: 'SELL', label: '卖出', count: sellCount }
  ];
  const tabBar = `
    <div class="filter-tabs">
      ${tabs
        .map(
          (t) => `<button type="button" class="filter-tab${tradesFilterType === t.key ? ' is-active' : ''}"
            data-action="trades-filter" data-type="${t.key}">${t.label}<em>${t.count}</em></button>`
        )
        .join('')}
    </div>`;

  // 按月分组渲染
  let lastMonth = '';
  const rows = filtered.map(({ trade, fund }) => {
    const month = String(trade.date || '').slice(0, 7); // YYYY-MM
    const monthHeader =
      month !== lastMonth
        ? `<li class="trade-month"><span>${esc(month.replace('-', ' 年 '))} 月</span></li>`
        : '';
    lastMonth = month;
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
          : trade.source === 'SIP'
            ? '定投买入'
            : '买入 · 底仓';
    // 暂存记录：净值未定 → 已知的一侧正常展示，未知的一侧显示待确认
    // （按金额买入：金额已知/份额待确认；按份额买入与卖出：份额已知/金额待确认）
    const navText = trade.pending ? '净值待确认' : `净值 ${fmtNav(trade.nav)}`;
    const amountKnown = !trade.pending || num(trade.amount) > 0;
    const sharesKnown = !trade.pending || num(trade.shares) > 0;
    const amountText = amountKnown ? `${isSell ? '-' : '+'}${fmtMoney(trade.amount)}` : '—';
    const sharesText = sharesKnown ? `${fmtShares(trade.shares)} 份` : '待确认';
    return `${monthHeader}
      <li class="trade-item" role="button" tabindex="0" data-action="open-fund" data-id="${esc(fund.id)}">
        <div class="trade-left">
          <span class="trade-dot ${isSell ? 'sell' : 'buy'}"></span>
          <div>
            <b>${esc(fund.name || fund.code)}</b>${trade.pending ? '<span class="badge badge-warn">待净值</span>' : ''}
            <small>${esc(fund.code)} · ${esc(sourceLabel)} · ${navText}${trade.fee ? ` · 费 ${fmtMoney(trade.fee)}` : ''}</small>
            ${trade.note ? `<small class="trade-note">${esc(trade.note)}</small>` : ''}
          </div>
        </div>
        <div class="trade-right">
          <b class="num ${isSell ? 'sell' : ''}">${amountText}</b>
          <small class="num">${fmtDate(trade.date)} · ${sharesText}</small>
        </div>
      </li>`;
  });

  return `
    <header class="topbar">
      <div class="topbar-row">
        <button class="icon-btn" type="button" data-action="back" aria-label="返回">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 18l-6-6 6-6"/>
          </svg>
        </button>
        <div class="topbar-title">
          <h1>交易明细</h1>
          <p>全部基金 · 按时间倒序</p>
        </div>
        <span class="icon-btn" style="visibility:hidden" aria-hidden="true"></span>
      </div>
    </header>
    <main class="page">
      <section class="hero-card">
        <p class="hero-label">累计投入 / 卖出回收</p>
        <strong class="hero-value num">¥ ${fmtMoney(buyAmount)}</strong>
        <div class="hero-chips">
          <div>
            <span>卖出回收</span>
            <b class="num">¥ ${fmtMoney(sellAmount)}</b>
          </div>
          <div>
            <span>净投入</span>
            <b class="num">¥ ${fmtMoney(buyAmount - sellAmount)}</b>
          </div>
        </div>
        <p class="hero-note">买入 ${buyCount} 笔 · 卖出 ${sellCount} 笔</p>
      </section>

      ${tabBar}
      ${
        rows.length
          ? `<ul class="trade-list all-trades">${rows.join('')}</ul>`
          : `<div class="empty-state compact"><p>${tradesFilterType === 'ALL' ? '还没有任何交易记录' : `没有${tradesFilterType === 'BUY' ? '买入' : '卖出'}记录`}</p></div>`
      }
      <p class="footnote">点击任意记录可进入对应基金详情。</p>
    </main>`;
}
