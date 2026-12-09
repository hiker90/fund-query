/**
 * 数据管理页：数据概览（含 localStorage 体积监控）、备份与迁移、关于。
 */
import { esc, fmtPct } from '../ui.js';

export function dataPage(state, storageInfo = null) {
  const tradeCount = state.funds.reduce((sum, fund) => sum + (fund.trades || []).length, 0);

  // 存储体积监控：bytes 由 app 层通过 store.storageUsage() 计算（KB 显示，>80% 配额提示警告）
  let storageHtml = '';
  if (storageInfo && storageInfo.bytes > 0) {
    const kb = storageInfo.bytes / 1024;
    const usagePct = storageInfo.quotaBytes > 0 ? (storageInfo.bytes / storageInfo.quotaBytes) * 100 : 0;
    const warnBadge = storageInfo.warn
      ? '<span class="badge badge-warn badge-mini">接近配额上限</span>'
      : '';
    storageHtml = `
      <div class="storage-line">
        <span>存储占用</span>
        <b class="num">${kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(2)} MB`}</b>
        ${warnBadge}
      </div>
      ${storageInfo.warn ? `<p class="hint-line t-warn">本地存储已使用约 ${fmtPct(usagePct, { signed: false })}，建议导出备份并清理不需要的基金与净值历史。</p>` : ''}`;
  }

  return `
    <header class="topbar">
      <div class="topbar-row">
        <div>
          <p class="eyebrow">本地优先</p>
          <h1>数据</h1>
        </div>
      </div>
    </header>
    <main class="page">
      <section class="card">
        <h2 class="card-title">数据概览</h2>
        <div class="stat-grid">
          <div><span>监控基金</span><b class="num">${state.funds.length}</b></div>
          <div><span>交易记录</span><b class="num">${tradeCount}</b></div>
          <div><span>存储位置</span><b>本机浏览器</b></div>
        </div>
        ${storageHtml}
        <p class="hint-line">清除浏览器缓存或更换设备会导致数据丢失，建议定期导出备份。</p>
      </section>

      <section class="card">
        <h2 class="card-title">备份与迁移</h2>
        <div class="button-grid">
          <button class="btn ghost" type="button" data-action="open-batch-import">批量导入底仓</button>
          <button class="btn ghost" type="button" data-action="export">导出 JSON 备份</button>
          <button class="btn ghost" type="button" data-action="import">导入 JSON 备份</button>
          <button class="btn ghost danger-text" type="button" data-action="clear-data">清空全部数据</button>
        </div>
        <input type="file" id="import-file" accept="application/json,.json" hidden>
      </section>

      <section class="card notes">
        <h2 class="card-title">关于 FundPilot</h2>
        <p class="notes-text">
          基于「一次性建仓 + 闲置资金补仓」策略整理：先确认基金逻辑未坏；闲置资金留两三成作最终储备；可补部分按 5% / 10% / 15% 分三档递增投入；每次补仓后基于新的平均成本重算止损与止盈线；补仓份额可在反弹中优先独立了结。
        </p>
        <p class="notes-text muted">
          净值来源：东方财富公开接口（手动触发）。应用不自动下单、不上传数据、不提供投资建议。版本 v1.0。
        </p>
      </section>
    </main>`;
}
