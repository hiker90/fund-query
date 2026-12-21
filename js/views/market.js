/**
 * 市场板块热力图页：东财二级行业板块当日涨跌，涨/跌各取 TOP10 以色块呈现。
 * 纯字符串模板，不含业务逻辑；颜色全部走 CSS 变量（--up / --down）。
 */
import { esc, fmtPct } from '../ui.js';

/** 涨跌幅 → 档位 1–4（色块深浅，|涨跌| ≥3% 最深） */
function heatLevel(pct) {
  const abs = Math.abs(pct);
  if (abs >= 3) return 4;
  if (abs >= 2) return 3;
  if (abs >= 1) return 2;
  return 1;
}

function heatCell(item) {
  const isUp = item.changePct >= 0;
  return `
    <div class="heat-cell ${isUp ? 'up' : 'down'} l${heatLevel(item.changePct)}">
      <span class="heat-name">${esc(item.name)}</span>
      <span class="heat-pct num">${fmtPct(item.changePct, { signed: true })}</span>
    </div>`;
}

function heatSection(title, items, emptyText) {
  return `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">${esc(title)}</h2>
        </div>
        <span class="badge flat">${items.length} 个</span>
      </div>
      ${
        items.length
          ? `<div class="heat-grid">${items.map(heatCell).join('')}</div>`
          : `<p class="hint">${esc(emptyText)}</p>`
      }
    </section>`;
}

/**
 * @param {{up: Array, down: Array}} movers  topSectorMovers 结果
 * @param {{loading?: boolean, updatedAt?: number, error?: string}} opts
 */
export function marketPage({ up = [], down = [], total = 0 } = {}, { loading = false, updatedAt = 0, error = '' } = {}) {
  const clock = updatedAt
    ? new Date(updatedAt).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      })
    : '';
  return `
    <header class="topbar">
      <div class="topbar-row">
        <button class="icon-btn" type="button" data-action="back" aria-label="返回">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 18l-6-6 6-6"/>
          </svg>
        </button>
        <div class="topbar-title">
          <h1>市场板块</h1>
          <p>二级行业 · 当日涨跌${clock ? ` · ${esc(clock)}` : ''}</p>
        </div>
        <button class="icon-btn${loading ? ' is-busy' : ''}" type="button" data-action="market-refresh"
          ${loading ? 'disabled' : ''} aria-label="刷新板块行情">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M20 12a8 8 0 1 1-2.34-5.66"/>
            <path d="M20 4v5h-5"/>
          </svg>
        </button>
      </div>
    </header>
    <main class="page">
      ${
        loading && !total
          ? `<section class="card macro-loading"><div class="spinner"></div><p class="muted">正在加载板块行情…</p></section>`
          : error && !total
            ? `<section class="card"><p class="hint t-warn">⚠ ${esc(error)}</p></section>`
            : ''
      }
      ${heatSection('领涨板块', up, '今日暂无上涨板块')}
      ${heatSection('领跌板块', down, '今日暂无下跌板块')}
      <p class="footnote">数据来源：东方财富公开接口 · 二级行业分类共 ${total || 0} 个板块 · 色块深浅表示涨跌幅大小 · 仅供参考，不构成投资建议。</p>
    </main>`;
}
