/**
 * 资产配置页：三资产再平衡（推荐方案驱动）+ 自定义分类（占比/偏差/类别管理）。
 */
import {
  esc,
  fmtMoney,
  fmtPct,
  toneClass
} from '../ui.js';
import { computeAllocation, computeThreeAssetAllocation, recommendAssetScheme } from '../strategy.js';
import { fmtFundName } from './shared.js';
import { computeQuickDirections } from './macro.js';

const PIE_COLORS = ['#0a6cff', '#34c759', '#ff9f0a', '#af52de', '#ff375f', '#5ac8fa', '#ffd60a', '#8e8e93'];

function rebalanceHtml(cat) {
  if (cat.unconfigured) return '';
  const amt = Math.abs(cat.adjustAmount);
  if (!Number.isFinite(amt) || amt < 1) return '<span class="rebal ok">已达标</span>';
  const isBuy = cat.adjustAmount > 0;
  const cls = isBuy ? 'buy' : 'sell';
  const label = isBuy ? '需买入' : '需卖出';
  return `<span class="rebal ${cls}">${label} ¥${fmtMoney(amt)}</span>`;
}

function allocPieHtml(alloc) {
  const segments = alloc.categories
    .filter((c) => c.actualValue > 0)
    .map((c) => ({
      name: c.name,
      value: c.actualValue,
      pct: c.actualPct,
      targetPct: c.targetPct,
      deviation: c.deviation
    }));
  if (alloc.uncategorizedValue > 0) {
    segments.push({
      name: '未分类',
      value: alloc.uncategorizedValue,
      pct: alloc.uncategorizedPct,
      targetPct: 0,
      deviation: null
    });
  }
  if (!segments.length) return '';

  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const R = 56;
  const C = 2 * Math.PI * R;
  let offset = 0;
  const circles = segments
    .map((seg, i) => {
      const frac = seg.value / total;
      const color = PIE_COLORS[i % PIE_COLORS.length];
      const el = `<circle r="${R}" cx="75" cy="75" fill="none" stroke="${color}" stroke-width="26"
        stroke-dasharray="${(frac * C).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-offset * C).toFixed(2)}"
        transform="rotate(-90 75 75)"></circle>`;
      offset += frac;
      return el;
    })
    .join('');

  const legend = segments
    .map((seg, i) => {
      const color = PIE_COLORS[i % PIE_COLORS.length];
      // 偏差条：中线=目标，向左延伸=低配（绿），向右延伸=超配（红）
      let devBar = '';
      if (seg.targetPct > 0 && Number.isFinite(seg.deviation) && Math.abs(seg.deviation) >= 0.05) {
        const span = Math.max(seg.targetPct, seg.pct);
        const width = Math.min(50, (Math.abs(seg.deviation) / span) * 50);
        const dir = seg.deviation > 0 ? 'over' : 'under';
        const tip = `目标 ${seg.targetPct.toFixed(1)}% · 实际 ${seg.pct.toFixed(1)}%（${dir === 'over' ? '超配' : '低配'} ${Math.abs(seg.deviation).toFixed(1)}%）`;
        devBar = `
        <div class="pie-dev-track" title="${tip}">
          <div class="pie-dev-center"></div>
          <div class="pie-dev-fill ${dir}" style="width:${width.toFixed(1)}%"></div>
        </div>`;
      }
      return `
      <div class="pie-legend-item">
        <i style="background:${color}"></i>
        <span class="pie-legend-name">${esc(seg.name)}</span>
        <b class="num">${fmtPct(seg.pct, { signed: false })}</b>
        ${devBar}
      </div>`;
    })
    .join('');

  return `
    <section class="card">
      <h2 class="card-title">持仓占比总览</h2>
      <p class="card-sub">按当前市值统计各类别资金分布。</p>
      <div class="pie-wrap">
        <div class="pie-chart-box">
          <svg viewBox="0 0 150 150" class="alloc-pie" role="img" aria-label="资产类别占比饼图">${circles}</svg>
        </div>
        <div class="pie-legend">${legend}</div>
      </div>
      <p class="macro-note">图例进度条以中线为目标基准：<span class="dev-under">向左绿色</span>=低配，<span class="dev-over">向右红色</span>=超配。</p>
    </section>`;
}

// 配置页 UI 临时状态：当前标签（三资产 / 自定义分类），不持久化
let allocTab = 'asset';

export function setAllocTab(tab) {
  allocTab = tab === 'category' ? 'category' : 'asset';
}

export function allocationPage(state, metricsMap, expandedCats = new Set(), macroData = null, expandedAssets = new Set()) {
  const alloc = computeAllocation(state, metricsMap);
  const targetTotalDeviation = Math.abs(alloc.configuredTargetTotal - 100);
  const targetTone =
    alloc.configuredTargetTotal === 0 ? '' : targetTotalDeviation < 2 ? 'badge-ok' : targetTotalDeviation < 10 ? 'badge-accent' : 'badge-danger';

  const hasData = alloc.totalMarketValue > 0;
  const hasConfig = state.categories.length > 0;

  // 每个类别的可视化行
  const categoryRows = alloc.categories.length
    ? alloc.categories
        .map((cat) => {
          // 条形图：渐变轨道同持仓页 rule-track，竖线=目标，圆点=实际占比
          const barTargetLeft = cat.targetPct; // 目标线位置 0~100
          const barActualWidth = Math.min(cat.actualPct, 100);
          const sign = cat.deviation > 0 ? '+' : '';
          const isOpen = expandedCats.has(cat.name);
          return `
          <section class="alloc-row${cat.unconfigured ? ' is-unconfigured' : ''}${isOpen ? ' is-open' : ''}"
            data-category="${esc(cat.name)}">
            <div class="alloc-head" data-action="toggle-alloc" data-category="${esc(cat.name)}"
              role="button" tabindex="0" aria-expanded="${isOpen}">
              <div class="alloc-head-left">
                <b>${esc(cat.name)}</b>
                ${cat.unconfigured ? '<span class="alloc-tag">未设目标</span>' : ''}
                <span class="muted">${cat.fundCount} 只</span>
              </div>
              <div class="alloc-head-right">
                <span class="num">${fmtMoney(cat.actualValue)}</span>
                <span class="num ${toneClass(cat.deviation)}">${sign}${fmtPct(cat.deviation)}</span>
                <svg class="alloc-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9 6l6 6-6 6" />
                </svg>
              </div>
            </div>
            ${rebalanceHtml(cat)}
            <div class="alloc-bar-wrap">
              <div class="alloc-bar-track">
                <span class="alloc-bar-target" style="left:${barTargetLeft}%"></span>
                <span class="alloc-bar-nav" style="left:${barActualWidth}%"></span>
              </div>
              <div class="alloc-bar-labels">
                <span>实际 ${fmtPct(cat.actualPct, { signed: false })}</span>
                <span class="target-label">目标 ${fmtPct(cat.targetPct, { signed: false })}</span>
              </div>
            </div>
            ${
              cat.funds.length > 0
                ? `<div class="alloc-funds"${isOpen ? '' : ' hidden'}>
                    ${cat.funds
                      .map(
                        (f) => `
                    <div class="alloc-fund-item">
                      <span>${esc(fmtFundName(f.fund))}</span>
                      <b class="num">${fmtMoney(f.marketValue)}</b>
                      <button class="link-btn" type="button" data-action="unassign-category" data-fund="${esc(f.fund.id)}">移除</button>
                    </div>`
                      )
                      .join('')}
                   </div>`
                : ''
            }
          </section>`;
        })
        .join('')
    : '';

  // 未分类基金
  const uncategorizedBlock =
    alloc.uncategorizedFunds.length > 0
      ? `
      <section class="card">
        <h2 class="card-title">未分类资产</h2>
        <p class="card-sub">${fmtPct(alloc.uncategorizedPct, { signed: false })} · ${alloc.uncategorizedFunds.length} 只</p>
        <div class="uncat-list">
          ${alloc.uncategorizedFunds
            .map(
              (item) => `
            <div class="uncat-item">
              <span>${esc(fmtFundName(item.fund))}</span>
              <b class="num">${fmtMoney(item.marketValue)}</b>
              <select data-action="assign-category" data-fund="${esc(item.fund.id)}">
                <option value="">分配到…</option>
                ${state.categories
                  .map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`)
                  .join('')}
              </select>
            </div>`
            )
            .join('')}
        </div>
      </section>`
      : '';

  // 顶部 hero
  const heroStatus = !hasData
    ? '先添加基金并登记底仓，配置页面才会显示占比'
    : !hasConfig
      ? '添加分类并设置目标比例，开始跟踪资产配置'
      : targetTotalDeviation >= 20
        ? '⚠️ 目标合计远离 100%，建议调整'
        : '✓ 目标配置正常';

  // 类别编辑表单行（支持上下移动调整展示顺序）
  const categoryEditorRows = state.categories
    .map(
      (cat, i) => `
      <div class="cat-edit-row">
        <input type="text" name="cat-name" value="${esc(cat.name)}" placeholder="类别名，如 指数型"
          data-old-name="${esc(cat.name)}">
        <input type="text" name="cat-target" value="${esc(String(cat.targetPct))}"
          inputmode="decimal" placeholder="目标 %">
        <span class="cat-order-btns">
          <button class="icon-btn small" type="button" data-action="move-category" data-index="${i}"
            data-dir="-1" aria-label="上移"${i === 0 ? ' disabled' : ''}>↑</button>
          <button class="icon-btn small" type="button" data-action="move-category" data-index="${i}"
            data-dir="1" aria-label="下移"${i === state.categories.length - 1 ? ' disabled' : ''}>↓</button>
          <button class="icon-btn small" type="button" data-action="remove-category"
            data-name="${esc(cat.name)}" aria-label="删除该类别">✕</button>
        </span>
      </div>`
    )
    .join('');

  // 三资产再平衡（权益 / 债券 / 黄金）+ 宏观方向建议 + 推荐方案自动切换
  const macroHints = macroData
    ? Object.fromEntries(
        computeQuickDirections(macroData)
          .filter((d) => ['权益', '债券', '黄金'].includes(d.label))
          .map((d) => [d.label, d])
      )
    : null;
  const rec = recommendAssetScheme(macroData);
  // 三资产目标比例仅由预置推荐方案决定（宏观数据缺失时按「平衡」方案兜底），不支持手动自定义
  const effectiveState = { ...state, settings: { ...state.settings, assetTargets: { ...rec.targets } } };
  const three = computeThreeAssetAllocation(effectiveState, metricsMap);
  const assetRows = three.classes
    .map((cls) => {
      const sign = cls.deviation > 0 ? '+' : '';
      const isOpen = expandedAssets.has(cls.key);
      const barTargetLeft = cls.targetPct; // 目标线位置 0~100
      const barActualWidth = Math.min(cls.actualPct, 100);
      const hint = macroHints && macroHints[cls.label]
        ? `<p class="macro-note">宏观：<b class="t-${macroHints[cls.label].tone}">◆</b> ${esc(macroHints[cls.label].text)}</p>`
        : '';
      const fundsItems = cls.funds
        .map(
          (f) => `
        <div class="asset-fund-item">
          <span>${esc(fmtFundName(f.fund))}</span>
          <b class="num">${fmtMoney(f.marketValue)}</b>
        </div>`
        )
        .join('');
      return `
      <section class="alloc-row${isOpen ? ' is-open' : ''}" data-class="${esc(cls.key)}">
        <div class="alloc-head" data-action="toggle-asset" data-class="${esc(cls.key)}"
          role="button" tabindex="0" aria-expanded="${isOpen}">
          <div class="alloc-head-left">
            <b>${esc(cls.label)}</b>
            <span class="muted">${cls.fundCount} 只</span>
          </div>
          <div class="alloc-head-right">
            <span class="num">${fmtMoney(cls.actualValue)}</span>
            <span class="num ${toneClass(cls.deviation)}">${sign}${fmtPct(cls.deviation)}</span>
            <svg class="alloc-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 6l6 6-6 6" />
            </svg>
          </div>
        </div>
        ${rebalanceHtml(cls)}
        <div class="alloc-bar-wrap">
          <div class="alloc-bar-track">
            <span class="alloc-bar-target" style="left:${barTargetLeft}%"></span>
            <span class="alloc-bar-nav" style="left:${barActualWidth}%"></span>
          </div>
          <div class="alloc-bar-labels">
            <span>实际 ${fmtPct(cls.actualPct, { signed: false })}</span>
            <span class="target-label">目标 ${fmtPct(cls.targetPct, { signed: false })}</span>
          </div>
        </div>
        <div class="alloc-funds"${isOpen ? '' : ' hidden'}>
          ${fundsItems}
        </div>
        ${hint}
      </section>`;
    })
    .join('');

  const schemeBlock = `
      <section class="card">
        <h2 class="card-title">宏观推荐方案</h2>
        <p class="card-sub">当前方案：<b class="t-accent">${esc(rec.label)}</b>（权益 ${rec.targets.equity}% / 债券 ${rec.targets.bond}% / 黄金 ${rec.targets.gold}%）</p>
        ${
          macroData
            ? `<p class="macro-note"><b class="t-accent">◆</b> ${esc(rec.reason)}</p>
      <p class="macro-note">三资产目标比例由推荐方案自动决定，宏观变化时自动切换；基金大类由基金类型自动归类。</p>`
            : '<p class="macro-note">宏观数据暂缺，当前按「平衡」方案兜底；进入「宏观」页加载数据后自动切换。</p>'
        }
      </section>`;

  const threeAssetBlock = `
      ${schemeBlock}
      <section class="card">
        <h2 class="card-title">三资产再平衡</h2>
        <p class="card-sub">按权益 / 债券 / 黄金三个大类统计偏差与调仓金额；点击行展开基金明细。</p>
        <div class="alloc-list">${assetRows}</div>
        <p class="macro-note">目标合计 <b class="num ${three.targetTotalOk ? 'ok' : 'warn'}">${fmtPct(three.targetTotal, { signed: false })}</b>。大类由基金类型自动归类，无需手动维护。</p>
      </section>`;

  return `
    <header class="topbar">
      <div class="topbar-row">
        <div>
          <p class="eyebrow">资产配置</p>
          <h1>配置</h1>
        </div>
      </div>
    </header>
    <main class="page">
      <div class="filter-tabs" role="tablist" aria-label="配置页标签">
        <button class="filter-tab${allocTab === 'asset' ? ' is-active' : ''}" type="button" data-action="alloc-tab" data-tab="asset">三资产</button>
        <button class="filter-tab${allocTab === 'category' ? ' is-active' : ''}" type="button" data-action="alloc-tab" data-tab="category">自定义分类</button>
      </div>

      <section class="hero-card">
        <p class="hero-label">总资产市值</p>
        <strong class="hero-value num">¥ ${fmtMoney(alloc.totalMarketValue)}</strong>
        ${
          allocTab === 'asset'
            ? `<p class="hero-note">${esc(!hasData ? '先添加基金并登记底仓，配置页才会显示占比' : '✓ 底仓数据就绪')}</p>`
            : `<div class="hero-chips">
          <div>
            <span>已配置目标合计</span>
            <b class="num ${targetTone}">${fmtPct(alloc.configuredTargetTotal, { signed: false })}</b>
          </div>
          <div>
            <span>未分类</span>
            <b class="num">${fmtPct(alloc.uncategorizedPct, { signed: false })}</b>
          </div>
        </div>
        <p class="hero-note">${esc(heroStatus)}</p>`
        }
      </section>

      ${
        allocTab === 'asset'
          ? hasData
            ? `${threeAssetBlock}
      <p class="footnote">宏观方向建议来自「宏观」页指标推导，仅供参考；占比按当前市值计算，无持仓的基金不计入分母。</p>`
            : '<p class="empty-inline">登记底仓后才能计算三资产再平衡。</p>'
          : `
      ${hasData ? allocPieHtml(alloc) : ''}

      ${
        hasData && !hasConfig
          ? '<section class="empty-inline"><p>还没有配置分类，先添加一个类别和目标比例。</p></section>'
          : hasData
            ? `<section class="card">
                <h2 class="card-title">类别占比与偏差</h2>
                <p class="card-sub">灰色竖线=目标位置，彩色填充=实际占比。正偏差=超配，负偏差=低配。</p>
                <div class="alloc-list">${categoryRows || '<p class="empty-inline">暂无分类资产。</p>'}</div>
              </section>`
            : '<p class="empty-inline">登记底仓后才能计算资产配置。</p>'
      }

      ${uncategorizedBlock}

      <section class="card">
        <h2 class="card-title">类别管理</h2>
        <p class="card-sub">添加、重命名、删除分类并设定目标比例。目标合计不必恰好 100%。</p>
        <form class="form" data-form="categories">
          <div class="cat-edit-list">${categoryEditorRows || '<p class="empty-inline">还没有类别，加一个吧。</p>'}</div>
          <div class="cat-edit-add">
            <label class="field-label">新类别</label>
            <input type="text" name="newCatName" placeholder="类别名，如 指数型 / 行业主题 / 债券" autocomplete="off">
            <input type="text" name="newCatTarget" placeholder="目标%" inputmode="decimal" autocomplete="off" title="目标占比 %">
            <button class="btn ghost small" type="submit" title="添加类别" aria-label="添加类别">＋</button>
          </div>
          <button class="btn primary block" type="submit">保存类别设置</button>
        </form>
      </section>

      <p class="footnote">占比按当前市值计算；无持仓的基金不计入配置分母。</p>`
      }
    </main>`;
}
