/**
 * 各类底部弹层 body 模板：添加基金、交易登记/编辑、手动净值、策略覆盖、批量导入。
 */
import {
  esc,
  fmtMoney,
  fmtPct,
  num,
  todayISO
} from '../ui.js';
import { resolveTradeNav } from '../strategy.js';
import { field, strategyCurrentLabel } from './shared.js';

export function addFundSheetBody(categories = []) {
  const today = todayISO();
  const catOptions = categories.length
    ? categories.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')
    : '';
  const catSelect = catOptions
    ? `<label class="field">
        <span>资产类别</span>
        <select name="category">
          <option value="">未分类</option>
          ${catOptions}
        </select>
        <small>可在底部「配置」页面管理类别和目标比例</small>
      </label>`
    : `<label class="field">
        <span>资产类别</span>
        <input type="text" name="category" placeholder="可留空，稍后在配置页面归类">
        <small>暂无预设类别。可在此自由填写，或先去底部「配置」页面添加分类。</small>
      </label>`;
  return `
    <form class="form" data-form="add-fund">
      <label class="field">
        <span>基金代码</span>
        <input type="text" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6"
          placeholder="如 110022" autocomplete="off" required>
        <small>6 位数字。可先查询名称与净值，也可直接手动录入。</small>
      </label>
      <div class="lookup-row">
        <button class="btn ghost small" type="button" data-action="lookup-fund">查询名称与净值</button>
        <span class="lookup-status" id="lookup-status"></span>
      </div>
      ${field({ label: '基金名称', name: 'name', placeholder: '留空则自动获取' })}
      <div class="field-grid">
        ${field({ label: '最新净值', name: 'nav', placeholder: '0.0000' })}
        ${field({ label: '净值日期', name: 'navDate', value: today, type: 'date', inputmode: 'none' })}
      </div>
      ${catSelect}

      <h3 class="form-section">初始底仓（可跳过）</h3>
      <p class="hint">填写持仓市值和收益率，系统自动反推成本、份额和成本净值。</p>
      <div class="field-grid">
        ${field({ label: '持仓日期', name: 'buyDate', value: today, type: 'date', inputmode: 'none' })}
        ${field({ label: '手续费（元）', name: 'fee', placeholder: '0' })}
      </div>
      <div class="field-grid">
        ${field({ label: '持仓市值（元）', name: 'holdingAmount', placeholder: '10500' })}
        ${field({ label: '持仓收益率（%）', name: 'returnPct', placeholder: '5', inputmode: 'text', hint: '正数=盈利，负数=亏损' })}
      </div>
      <p class="hint-line" id="base-derive-hint" hidden>
        反推结果：成本 <b id="derived-cost">—</b> 元 · 份额 <b id="derived-shares">—</b> 份 · 成本净值 <b id="derived-nav">—</b>
      </p>
      <button class="btn ghost block" type="button" data-action="open-batch-import">多只基金？批量导入底仓（代码, 金额, 收益率）</button>

      <button class="btn primary block" type="submit">保存并开始监控</button>
    </form>`;
}

export function tradeSheetBody(fund, metrics, preset = {}) {
  const isSell = preset.type === 'SELL';
  const isBase = (preset.source || 'BASE') === 'BASE';
  const lockedSource = Number.isInteger(preset.tierIndex);
  const editId = preset.editTradeId || '';
  const today = todayISO();
  const defaultDate = preset.date || today;
  // 编辑模式：日期未改时沿用原记录净值，避免反推成本被最新净值覆盖；
  // 当日净值未公布（resolveTradeNav → pending）时提示暂存
  const navInfo =
    editId && preset.nav > 0
      ? { nav: preset.nav, date: defaultDate, source: 'record', pending: false }
      : resolveTradeNav(fund, defaultDate);
  const navLabel = navInfo.source === 'record' ? '（原记录）' : navInfo.source === 'latest' ? '（最新）' : '';
  const navHint = navInfo.pending
    ? '<b class="warn">⏳ 该日净值尚未公布：记录将暂存，待净值更新后按当日净值自动确认（暂存记录不参与持仓与收益计算）</b>'
    : `将使用 ${navInfo.date} 净值 <b>${navInfo.nav.toFixed(4)}</b>${navLabel}`;

  // 空基金（无份额且无交易记录）→ 只显示底仓登记（市值 + 收益率）
  const hasPosition = !!(metrics && metrics.position && metrics.position.shares > 0);
  const hasTrades = Array.isArray(fund.trades) && fund.trades.length > 0;
  if (!hasPosition && !hasTrades) {
    return `
      <form class="form" data-form="add-trade" data-mode="base" data-fund="${esc(fund.id)}">
        <p class="hint">该基金还没有持仓。填写当前市值和收益率，系统自动反推成本、份额和底仓成本净值。</p>
        <div class="field-grid">
          ${field({ label: '持仓日期', name: 'date', value: defaultDate, type: 'date', inputmode: 'none' })}
          ${field({ label: '手续费（元）', name: 'fee', value: preset.fee || '', placeholder: '0' })}
        </div>
        <div class="field-grid">
          ${field({ label: '持仓市值（元）', name: 'holdingAmount', placeholder: '10500' })}
          ${field({ label: '持仓收益率（%）', name: 'returnPct', placeholder: '5', inputmode: 'text', hint: '正数=盈利，负数=亏损' })}
        </div>
        <p class="hint-line" id="trade-nav-hint">${navHint}</p>
        <button class="btn primary block" type="submit">登记底仓</button>
      </form>`;
  }

  const submitText = editId ? '保存修改' : isSell ? '登记卖出' : '登记买入';

  return `
    <form class="form" data-form="add-trade" data-fund="${esc(fund.id)}"${
      editId ? ` data-orig-date="${esc(defaultDate)}" data-orig-nav="${preset.nav || ''}"` : ''
    }>
      ${editId ? `<input type="hidden" name="editId" value="${esc(editId)}">` : ''}
      ${
        lockedSource
          ? `<input type="hidden" name="source" value="${esc(preset.source || 'BASE')}">`
          : `<div data-source-field ${isSell ? 'hidden' : ''}>
              <label class="field">
                <span>买入性质</span>
                <select name="source">
                  <option value="BASE" ${isBase ? 'selected' : ''}>底仓买入（计入档位锚）</option>
                  <option value="ADD">补仓买入（可独立了结）</option>
                </select>
              </label>
            </div>`
      }
      <input type="hidden" name="tierIndex" value="${Number.isInteger(preset.tierIndex) ? preset.tierIndex : ''}">
      <input type="hidden" name="batchId" value="${esc(preset.batchId || '')}">

      <div class="segmented">
        <label><input type="radio" name="type" value="BUY" ${isSell ? '' : 'checked'} data-toggle="trade-panel"><span>买入 / 补仓</span></label>
        <label><input type="radio" name="type" value="SELL" ${isSell ? 'checked' : ''} data-toggle="trade-panel"><span>卖出</span></label>
      </div>

      <div class="field-grid">
        ${field({ label: '成交日期', name: 'date', value: defaultDate, type: 'date', inputmode: 'none' })}
        ${field({ label: '手续费（元）', name: 'fee', value: preset.fee || '', placeholder: '0' })}
      </div>

      <p class="hint-line" id="trade-nav-hint">${navHint}</p>

      <div data-trade-panel="BUY" ${isSell ? 'hidden' : ''}>
        ${field({ label: '买入金额（元）', name: 'amount', value: preset.amount || '', placeholder: '0.00', hint: '份额 = 金额 ÷ 当日净值' })}
      </div>
      <div data-trade-panel="SELL" ${isSell ? '' : 'hidden'}>
        ${field({ label: '卖出份额（份）', name: 'shares', value: preset.shares || '', placeholder: '0.000', hint: '卖出金额 = 份额 × 当日净值' })}
      </div>

      ${field({ label: '备注', name: 'note', value: preset.note || '', placeholder: '可选', inputmode: 'text' })}
      <button class="btn primary block" type="submit">${submitText}</button>
    </form>`;
}

export function manualNavSheetBody(fund) {
  return `
    <form class="form" data-form="manual-nav" data-fund="${esc(fund.id)}">
      <div class="field-grid">
        ${field({ label: '最新净值', name: 'nav', value: fund.nav ? fund.nav.toFixed(4) : '', placeholder: '0.0000', required: true })}
        ${field({ label: '净值日期', name: 'navDate', value: fund.navDate || todayISO(), type: 'date', inputmode: 'none' })}
      </div>
      <p class="hint-line">接口不可用时使用。手动净值会累加到本地净值历史。</p>
      <button class="btn primary block" type="submit">保存净值</button>
    </form>`;
}

export function overrideSheetBody(fund, defaultKey) {
  const current = typeof fund.strategyOverride === 'string' ? fund.strategyOverride : '';
  const globalLabel = defaultKey === 'AGGRESSIVE' ? '激进' : '普通';
  // 当前生效方案：覆盖为 NORMAL/AGGRESSIVE 时取覆盖值，NONE 不启用，其余跟随全局
  const effKey = fund.strategyOverride === 'NORMAL' || fund.strategyOverride === 'AGGRESSIVE'
    ? fund.strategyOverride
    : defaultKey === 'AGGRESSIVE' ? 'AGGRESSIVE' : 'NORMAL';
  const effectiveLabel = fund.strategyOverride === 'NONE' ? '不启用' : effKey === 'AGGRESSIVE' ? '激进' : '普通';

  return `
    <form class="form" data-form="override" data-fund="${esc(fund.id)}">
      <section class="card">
        <h2 class="card-title">策略方案</h2>
        <p class="card-sub">当前生效：${esc(effectiveLabel)}${current ? '' : '（跟随全局）'}</p>
        <label class="field">
          <span>选择方案</span>
          <select name="strategyOverride">
            <option value="" ${current === '' ? 'selected' : ''}>跟随全局（${esc(globalLabel)}）</option>
            <option value="NORMAL" ${current === 'NORMAL' ? 'selected' : ''}>普通</option>
            <option value="AGGRESSIVE" ${current === 'AGGRESSIVE' ? 'selected' : ''}>激进</option>
            <option value="NONE" ${current === 'NONE' ? 'selected' : ''}>不启用（仅记录成本）</option>
          </select>
        </label>
        <p class="hint-line">「不启用」后该基金不再计算止损 / 止盈 / 分档提醒，也不参与预警排序。</p>
      </section>
      <button class="btn primary block" type="submit">保存</button>
    </form>`;
}

/**
 * 批量应用策略弹层：把普通/激进方案一键应用到勾选的权益基金
 * （覆盖单基金策略覆盖；债券/黄金/海外基金已由 app 层过滤不在列表中）。
 */
export function batchApplySheetBody(key, funds, defaultKey) {
  const label = key === 'AGGRESSIVE' ? '激进' : '普通';
  // 列表展示全部策略适用基金，仅预勾选当前已固定使用该方案的基金
  const list = funds || [];
  const rows = list
    .map((f) => `
        <label class="pick-row">
          <input type="checkbox" name="fundIds" value="${esc(f.id)}" ${f.strategyOverride === key ? 'checked' : ''}>
          <span class="pick-name">
            <b>${esc(f.name || f.code)}</b>
            <small>${esc(f.code)} · 当前：${esc(strategyCurrentLabel(f, defaultKey))}</small>
          </span>
        </label>`)
    .join('');
  const allChecked = list.length > 0 && list.every((f) => f.strategyOverride === key);

  return `
    <form class="form" data-form="batch-apply-strategy" data-key="${esc(key)}">
      <section class="card">
        <p class="card-sub">已勾选当前使用「${esc(label)}方案」的基金；继续勾选其他基金后提交，所选基金的策略覆盖将统一改为「${esc(label)}方案」。</p>
        <label class="pick-row pick-all">
          <input type="checkbox" data-action="batch-apply-all" ${allChecked ? 'checked' : ''}>
          <span class="pick-name"><b>全选</b></span>
        </label>
        ${rows}
        <p class="hint-line">债券 / 黄金 / 海外（QDII）基金不适用分档策略，不在列表中；单只基金仍可在详情页单独修改。</p>
      </section>
      <button class="btn primary block" type="submit">应用到所选基金</button>
    </form>`;
}

export function batchImportSheetBody() {
  return `
    <form class="form" data-form="batch-import">
      <label class="field">
        <span>持仓数据（每行：代码, 持仓金额, 持仓收益率）</span>
        <textarea name="payload" rows="7"
          placeholder="# 示例（收益率可省略，支持负数）&#10;110022,10500,5.2&#10;161725,8200,-3.1&#10;005827,12000"
          autocomplete="off" spellcheck="false"></textarea>
        <small>支持从 Excel 直接复制粘贴（逗号 / Tab 分隔）。名称与净值导入时自动联网查询。</small>
      </label>
      <div class="lookup-row">
        <button class="btn ghost small" type="button" data-action="batch-parse">解析预览</button>
        <button class="btn ghost small" type="button" data-action="batch-import-file">加载本地文件</button>
        <input type="file" accept=".csv,.txt,text/csv,text/plain" data-action="batch-import-file" hidden />
        <span class="lookup-status" id="batch-parse-status"></span>
      </div>
      <div id="batch-preview"></div>
      <button class="btn primary block" type="button" id="batch-import-btn" data-action="batch-import-confirm" hidden>确认导入</button>
    </form>`;
}

export function batchPreviewHtml(result, state) {
  const existing = new Set(state.funds.map((f) => f.code));
  const items = [
    ...result.rows.map((row) => ({
      ...row,
      status: existing.has(row.code) ? 'dup' : 'ok'
    })),
    ...result.errors.map((err) => ({ ...err, status: 'error' }))
  ].sort((a, b) => a.lineNo - b.lineNo);

  if (!items.length) return '<p class="empty-inline">没有解析到有效数据行。</p>';

  const rows = items
    .map((item) => {
      if (item.status === 'error') {
        return `
        <div class="batch-row is-error">
          <span class="batch-line">L${item.lineNo}</span>
          <span class="batch-code">${esc(item.code || '—')}</span>
          <span class="batch-reason">${esc(item.reason)}</span>
        </div>`;
      }
      if (item.status === 'dup') {
        return `
        <div class="batch-row is-dup">
          <span class="batch-line">L${item.lineNo}</span>
          <span class="batch-code">${esc(item.code)}</span>
          <span class="batch-reason">已在监控列表，将跳过</span>
        </div>`;
      }
      return `
        <div class="batch-row is-ok">
          <span class="batch-line">L${item.lineNo}</span>
          <span class="batch-code">${esc(item.code)}</span>
          <span class="batch-detail num">¥${fmtMoney(item.amount)} · ${fmtPct(item.returnPct)}</span>
        </div>`;
    })
    .join('');

  const okCount = result.rows.filter((r) => !existing.has(r.code)).length;
  const dupCount = result.rows.length - okCount;
  const summary = `可导入 ${okCount} 只${dupCount ? `，重复跳过 ${dupCount} 只` : ''}${
    result.errors.length ? `，错误 ${result.errors.length} 行` : ''
  }`;

  return `
    <div class="batch-summary">${summary}</div>
    <div class="batch-list">${rows}</div>`;
}
