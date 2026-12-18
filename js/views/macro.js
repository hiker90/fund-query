/**
 * 宏观观察页：资产方向速览 + 板块热力图 + 七张宏观指标卡（含 verdict 一句话方向）+ 降级提示。
 */
import { esc, fmtPct } from '../ui.js';

// —— 板块热力图（极值聚焦默认各取前 N，展开全部为模块态）——
export const SECTOR_EXTREME_COUNT = 20;

/** 涨跌幅 → 色阶档位（1–5，对称；±0.5/±1/±2/±3/±5 为分档边界） */
export function sectorHeatLevel(pct) {
  const abs = Math.abs(Number(pct) || 0);
  return abs >= 5 ? 5 : abs >= 3 ? 4 : abs >= 2 ? 3 : abs >= 1 ? 2 : 1;
}

function sectorCellHtml(sector) {
  const dir = sector.changePct >= 0 ? 'up' : 'down';
  return `
    <button class="hm-cell hm-${dir}-${sectorHeatLevel(sector.changePct)}" type="button"
      data-action="open-sector" data-code="${esc(sector.code)}" aria-label="${esc(sector.name)} ${sector.changePct.toFixed(2)}%">
      <b>${esc(sector.name)}</b>
      <span class="num">${sector.changePct > 0 ? '+' : ''}${sector.changePct.toFixed(2)}%</span>
    </button>`;
}

export function sectorHeatmapCard(sectors, { expanded = false, refreshing = false } = {}) {
  const head = `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">板块热力图</h2>
          <p class="card-sub">当日行业板块涨跌 · 红涨绿跌 · 点按看板块详情</p>
        </div>
        <button class="icon-btn${refreshing ? ' is-busy' : ''}" type="button" data-action="macro-refresh"
          ${refreshing ? 'disabled' : ''} aria-label="刷新板块数据">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M20 12a8 8 0 1 1-2.34-5.66"/>
            <path d="M20 4v5h-5"/>
          </svg>
        </button>
      </div>`;
  if (!sectors || sectors.length === 0) {
    return `
      ${head}
      <p class="muted">${refreshing ? '板块数据加载中…' : '板块数据暂不可用，稍后自动重试。'}</p>
    </section>`;
  }
  const sorted = [...sectors].sort((a, b) => b.changePct - a.changePct);
  const n = SECTOR_EXTREME_COUNT;
  const shown = expanded ? sorted : [...sorted.slice(0, n), ...sorted.slice(-n)];
  const upTotal = sectors.reduce((sum, s) => sum + (s.upCount || 0), 0);
  const downTotal = sectors.reduce((sum, s) => sum + (s.downCount || 0), 0);
  return `
    ${head}
    <p class="card-sub num">全市场宽度：上涨 ${upTotal} 家 · 下跌 ${downTotal} 家（共 ${sectors.length} 个板块）</p>
    <div class="hm-grid">${shown.map(sectorCellHtml).join('')}</div>
    ${
      expanded
        ? ''
        : `<button class="btn ghost block" type="button" data-action="toggle-sector-expand">展开全部 ${sectors.length} 个板块</button>`
    }
    </section>`;
}

/** 板块详情 sheet：涨跌、宽度、领涨股 */
export function sectorSheet(sector) {
  const pct = sector.changePct;
  return {
    title: sector.name,
    subtitle: `板块 ${sector.code} · 当日行情`,
    body: `
      <div class="sip-summary">
        <div><span>板块涨跌</span><b class="num ${pct >= 0 ? 'up' : 'down'}">${pct > 0 ? '+' : ''}${pct.toFixed(2)}%</b></div>
        <div><span>上涨 / 下跌家数</span><b class="num">${sector.upCount} / ${sector.downCount}</b></div>
        ${sector.leader ? `<div><span>领涨股</span><b>${esc(sector.leader)} <small class="num t-up">+${
          sector.leaderPct != null ? sector.leaderPct.toFixed(2) : '—'
        }%</small></b></div>` : ''}
      </div>
      <p class="hint">板块行情来自东方财富行业板块（实时），收盘后停留在当日收盘数据。</p>`,
    tall: false
  };
}

function macroMetricRow(label, valueText, changeText, toneCls) {
  const changeHtml = changeText
    ? `<span class="num ${toneCls}">${esc(changeText)}</span>`
    : '<span class="num muted">—</span>';
  return `
    <div class="macro-row">
      <span class="macro-label">${esc(label)}</span>
      <span class="macro-value num">${esc(valueText)}</span>
      ${changeHtml}
    </div>`;
}

function percentileBarHtml(pct, label) {
  if (pct == null || !Number.isFinite(pct)) {
    return '<p class="muted">历史分位数据不可用。</p>';
  }
  const pos = Math.min(100, Math.max(0, pct));
  return `
    <div class="pct-block">
      <div class="pct-head">
        <span>${esc(label)}</span>
        <b class="num">${fmtPct(pct, { signed: false })}</b>
      </div>
      <div class="pct-track">
        <div class="pct-fill" style="width:${pos.toFixed(1)}%"></div>
      </div>
      <div class="pct-scale"><span>0%</span><span>50%</span><span>100%</span></div>
    </div>`;
}

function macroPageHead(refreshing) {
  return `
    <header class="topbar">
      <div class="topbar-row">
        <div>
          <p class="eyebrow">FundPilot</p>
          <h1>宏观观察</h1>
        </div>
        <button class="icon-btn${refreshing ? ' is-busy' : ''}" type="button" data-action="macro-refresh"
          ${refreshing ? 'disabled' : ''} aria-label="刷新宏观数据">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M20 12a8 8 0 1 1-2.34-5.66"/>
            <path d="M20 4v5h-5"/>
          </svg>
        </button>
      </div>
    </header>`;
}

// —— 资产方向速览推导（宏观页顶部 + 配置页三资产标签共用）——
export function computeQuickDirections(data) {
  const dirs = [];
  if (!data) return dirs;
  // 权益：股债性价比分位为主，美债曲线倒挂为防守信号
  const eb = data.equityBond;
  const usBp = data.usTermSpreadBp;
  if (!eb || !Number.isFinite(eb.ratioPercentile)) {
    dirs.push({ label: '权益', tone: 'accent', text: '估值数据暂缺，建议按现有仓位观望。' });
  } else if (eb.ratioPercentile >= 70 && !(Number.isFinite(usBp) && usBp < 0)) {
    dirs.push({ label: '权益', tone: 'ok', text: `股债性价比分位高位（${Math.round(eb.ratioPercentile)}%），权益相对吸引力强，宜维持或增配。` });
  } else if (eb.ratioPercentile <= 30) {
    dirs.push({ label: '权益', tone: 'warn', text: `股债性价比分位低位（${Math.round(eb.ratioPercentile)}%），债券相对更优，宜控制权益仓位。` });
  } else if (Number.isFinite(usBp) && usBp < 0) {
    dirs.push({ label: '权益', tone: 'warn', text: '美债收益率曲线倒挂，衰退风险上升，权益宜防守为主。' });
  } else {
    dirs.push({ label: '权益', tone: 'accent', text: '股债性价比中性，权益维持现有配置。' });
  }
  // 债券：国债期限利差（宽松预期 vs 修复预期）
  const cnBp = data.cnTermSpreadBp;
  if (!Number.isFinite(cnBp)) {
    dirs.push({ label: '债券', tone: 'accent', text: '国债数据暂缺，建议维持现有久期。' });
  } else if (cnBp <= 30) {
    dirs.push({ label: '债券', tone: 'ok', text: '国债曲线平坦，宽松预期主导，债市偏友好，宜增配。' });
  } else if (cnBp >= 60) {
    dirs.push({ label: '债券', tone: 'warn', text: '国债曲线陡峭化，经济修复预期升温，宜控制债券久期。' });
  } else {
    dirs.push({ label: '债券', tone: 'accent', text: '国债期限利差常规区间，债券维持现有配置。' });
  }
  // 黄金：美国实际利率（近似口径）
  const rate = data.usRealRate;
  if (!Number.isFinite(rate)) {
    dirs.push({ label: '黄金', tone: 'accent', text: '实际利率数据暂缺，建议按现有比例持有。' });
  } else if (rate <= 0) {
    dirs.push({ label: '黄金', tone: 'ok', text: '实际利率为负，持有黄金机会成本低，宜增配。' });
  } else if (rate >= 2) {
    dirs.push({ label: '黄金', tone: 'warn', text: '实际利率偏高，黄金机会成本大，宜减配。' });
  } else {
    dirs.push({ label: '黄金', tone: 'accent', text: '实际利率中性，黄金维持现有配置。' });
  }
  // 石油：WTI 同比位置
  const yoy = data.oilYoyPct;
  if (!Number.isFinite(yoy)) {
    dirs.push({ label: '石油', tone: 'accent', text: '油价同比数据暂缺，建议观望。' });
  } else if (yoy >= 30) {
    dirs.push({ label: '石油', tone: 'warn', text: '油价同比处于高位，注意回落风险，不宜追高。' });
  } else if (yoy <= -20) {
    dirs.push({ label: '石油', tone: 'ok', text: '油价同比处于低位，若供应端企稳存在修复机会，可少量关注。' });
  } else {
    dirs.push({ label: '石油', tone: 'accent', text: '油价处于常规区间，对配置方向无新增信号。' });
  }
  return dirs;
}

export function macroPage(data, { refreshing = false, sectors = null, sectorsRefreshing = false, sectorExpanded = false } = {}) {
  if (!data) {
    return `
    ${macroPageHead(refreshing)}
    <main class="page">
      <section class="card macro-loading">
        <div class="spinner"></div>
        <p class="muted">正在加载宏观数据…</p>
      </section>
    </main>`;
  }

  const chg = (item, unit = '') => {
    if (!item || !Number.isFinite(item.changePct) || item.changePct === 0) return { text: '', cls: '' };
    const cls = item.changePct > 0 ? 'up' : 'down';
    return { text: `${item.changePct > 0 ? '+' : ''}${item.changePct.toFixed(2)}${unit}`, cls };
  };
  const fmtBp = (bp) => (Number.isFinite(bp) ? `${bp > 0 ? '+' : ''}${Math.round(bp)} bp` : '—');
  const bpCls = (bp) => (Number.isFinite(bp) ? (bp >= 0 ? 'up' : 'down') : '');
  const fmtPctVal = (v) => (Number.isFinite(v) ? `${v.toFixed(2)}%` : '—');

  // —— 每张卡片一句话资产平衡方向（verdict）——
  const equityBondVerdict = (eb) => {
    if (!eb || !Number.isFinite(eb.ratioPercentile)) return null;
    const p = eb.ratioPercentile;
    if (p >= 70) return { tone: 'ok', text: '权益相对债券吸引力处于历史高位，宜增配权益、适当减配债券。' };
    if (p <= 30) return { tone: 'warn', text: '股债性价比处于历史低位，债券更占优，宜增配债券、控制权益仓位。' };
    return { tone: 'accent', text: '股债性价比处于中性区间，维持现有股债比例即可。' };
  };
  const realRateVerdict = (rate) => {
    if (!Number.isFinite(rate)) return null;
    if (rate >= 2) return { tone: 'warn', text: '实际利率偏高，持有黄金的机会成本大，宜减配黄金、增配债券。' };
    if (rate <= 0) return { tone: 'ok', text: '实际利率为负，黄金配置价值上升，宜增配黄金、适当减配债券。' };
    return { tone: 'accent', text: '实际利率处于中性区间，黄金与债券维持现有比例即可。' };
  };
  const usSpreadVerdict = (bp) => {
    if (!Number.isFinite(bp)) return null;
    if (bp < 0) return { tone: 'danger', text: '美债收益率曲线倒挂，衰退风险上升，宜降低权益敞口、增配债券与黄金。' };
    if (bp < 20) return { tone: 'warn', text: '美债曲线明显走平，警惕经济放缓，宜逐步控制权益仓位。' };
    return { tone: 'ok', text: '美债曲线形态正常，权益环境尚可，维持现有配置。' };
  };
  const cnSpreadVerdict = (bp) => {
    if (!Number.isFinite(bp)) return null;
    if (bp >= 60) return { tone: 'warn', text: '国债曲线陡峭化，经济修复预期强，宜控制债券久期、增配权益。' };
    if (bp <= 30) return { tone: 'ok', text: '国债曲线平坦，宽松预期占主导，债券偏友好，宜增配债券。' };
    return { tone: 'accent', text: '国债期限利差处于常规区间，股债维持现有比例即可。' };
  };
  const economyVerdict = (eco) => {
    if (!eco || !Number.isFinite(eco.pmi)) return null;
    if (eco.pmi >= 51) return { tone: 'ok', text: `制造业景气扩张（PMI ${eco.pmi.toFixed(1)}），经济动能强，权益环境友好，宜维持或增配权益。` };
    if (eco.pmi >= 50) return { tone: 'accent', text: `制造业处于扩张区间（PMI ${eco.pmi.toFixed(1)}），经济平稳，股债维持现有比例即可。` };
    if (eco.pmi >= 49) return { tone: 'warn', text: `制造业回落至荣枯线下（PMI ${eco.pmi.toFixed(1)}），经济动能减弱，关注后续能否回升，暂不加仓。` };
    return { tone: 'ok', text: `制造业景气收缩（PMI ${eco.pmi.toFixed(1)}），经济下行压力较大，债券偏友好，宜增配债券、控制权益仓位。` };
  };

  const quickDirCard = `
    <section class="card">
      <h2 class="card-title">资产方向速览</h2>
      <p class="card-sub">基于下方宏观指标自动推导，仅供参考</p>
      <div class="quick-dir-list">
        ${computeQuickDirections(data).map((d) => `<div class="quick-dir-row"><b class="t-${d.tone}">${esc(d.label)}</b><span>${esc(d.text)}</span></div>`).join('')}
      </div>
    </section>`;

  const card = ({ grad, title, sub, rows, extra = '', v = null, note = '' }) => `
    <section class="card macro-card ${grad}">
      <h2 class="card-title">${esc(title)}</h2>
      ${sub ? `<p class="card-sub">${esc(sub)}</p>` : ''}
      ${rows.map((r) => macroMetricRow(r.label, r.value, r.change || '', r.cls || '')).join('')}
      ${extra}
      ${v ? `<p class="macro-verdict"><b class="t-${v.tone}">◆</b> ${esc(v.text)}</p>` : ''}
      ${note ? `<p class="macro-note">${esc(note)}</p>` : ''}
    </section>`;

  // 1. 股债性价比（权益 vs 债券）
  const eb = data.equityBond;
  const cardEb = card({
    grad: 'grad-violet',
    title: '股债性价比 · 权益 vs 债券',
    rows: eb
      ? [
          { label: 'PE-TTM（近似·计算因子）', value: data.csi300.pe > 0 ? data.csi300.pe.toFixed(1) : '—' },
          { label: '盈利收益率 = 1 ÷ PE-TTM', value: fmtPctVal(eb.earningsYield) },
          { label: '股债收益比', value: eb.ratio.toFixed(2) },
          { label: '风险溢价 ERP', value: `${eb.erp >= 0 ? '+' : ''}${eb.erp.toFixed(2)}%` }
        ]
      : [{ label: 'PE-TTM（近似·计算因子）', value: data.csi300.pe > 0 ? data.csi300.pe.toFixed(1) : '—' }],
    extra: eb ? percentileBarHtml(eb.ratioPercentile, '股债收益比 5 年分位') : '',
    v: equityBondVerdict(eb),
    note: eb
      ? `盈利收益率 = 1 ÷ PE-TTM，PE 取行情近似口径、盈利采用当前值近似估算；分位基于近 5 年日频数据（样本 ${eb.sampleSize} 个）。`
      : '历史序列暂不可用，请稍后刷新重试。'
  });

  // 2. 美国实际利率（黄金 vs 债券）
  const cardReal = card({
    grad: 'grad-blue',
    title: '美国实际利率 · 黄金 vs 债券',
    rows: [
      { label: '美国10年期国债收益率', value: fmtPctVal(data.us10y.price), change: chg(data.us10y, '%').text, cls: chg(data.us10y, '%').cls },
      { label: 'WTI 同比（通胀近似）', value: fmtPctVal(data.oilYoyPct) },
      { label: '实际利率（近似）', value: fmtPctVal(data.usRealRate) }
    ],
    v: realRateVerdict(data.usRealRate),
    note: '实际利率 = US10Y − WTI同比。美国通胀预期无免费公开接口，以 WTI 同比近似，仅供参考。'
  });

  // 3. 美债期限利差（权益风险总敞口）
  const cardUsSpread = card({
    grad: 'grad-blue',
    title: '美债期限利差 · 权益风险总敞口',
    rows: [
      { label: '美国10Y', value: fmtPctVal(data.us10y.price) },
      { label: '美国2Y', value: fmtPctVal(data.us2y.price) },
      { label: '10Y − 2Y 利差', value: fmtBp(data.usTermSpreadBp), cls: bpCls(data.usTermSpreadBp) }
    ],
    v: usSpreadVerdict(data.usTermSpreadBp),
    note: '美债期限利差采用 10Y−2Y 口径，短端对货币政策更敏感。'
  });

  // 4. 中国国债期限利差（债券友好度）
  const cardCnSpread = card({
    grad: 'grad-teal',
    title: '中国期限利差 · 债券友好度',
    rows: [
      { label: '中国10Y', value: fmtPctVal(data.cn10y.price), change: chg(data.cn10y, '%').text, cls: chg(data.cn10y, '%').cls },
      { label: '中国2Y', value: fmtPctVal(data.cn2y.price) },
      { label: '10Y − 2Y 利差', value: fmtBp(data.cnTermSpreadBp), cls: bpCls(data.cnTermSpreadBp) }
    ],
    v: cnSpreadVerdict(data.cnTermSpreadBp),
    note: '中债期限利差采用 10Y−2Y 口径，短端对资金面更敏感。'
  });

  // 5. 通胀与景气（经济周期锚：GDP/CPI/PPI/PMI）
  const eco = data.economy;
  const scissors = eco && Number.isFinite(eco.cpiYoy) && Number.isFinite(eco.ppiYoy) ? eco.ppiYoy - eco.cpiYoy : NaN;
  const cardEconomy = card({
    grad: 'grad-teal',
    title: '通胀与景气 · 经济周期锚',
    rows: [
      { label: 'GDP 同比', value: fmtPctVal(eco ? eco.gdpYoy : NaN) },
      { label: 'CPI 同比', value: fmtPctVal(eco ? eco.cpiYoy : NaN) },
      { label: 'PPI 同比', value: fmtPctVal(eco ? eco.ppiYoy : NaN) },
      { label: 'PPI−CPI 剪刀差', value: fmtPctVal(scissors), cls: Number.isFinite(scissors) ? (scissors >= 0 ? 'up' : 'down') : '' },
      { label: '制造业 PMI', value: eco && Number.isFinite(eco.pmi) ? eco.pmi.toFixed(1) : '—' },
      { label: '非制造业 PMI', value: eco && Number.isFinite(eco.pmiNonMfg) ? eco.pmiNonMfg.toFixed(1) : '—' }
    ],
    v: economyVerdict(eco),
    note: eco
      ? `${eco.time}数据；GDP 为季度更新，CPI/PPI/PMI 为月度；PMI 以 50 为荣枯线，剪刀差为正代表上游成本压力偏大。`
      : '经济数据暂不可用，请稍后刷新重试。'
  });

  // 6. 黄金价格（方向沿用实际利率锚；美元指数并入本卡展示）
  const gd = chg(data.gold, '%');
  const cardGold = card({
    grad: 'grad-gold',
    title: 'COMEX 黄金 · 避险与实际利率锚',
    rows: [
      { label: 'COMEX 黄金', value: data.gold.price > 0 ? `$${data.gold.price.toFixed(1)}` : '—', change: gd.text, cls: gd.cls },
      { label: '美元指数', value: data.dxy.price > 0 ? data.dxy.price.toFixed(2) : '—' },
      { label: '美国实际利率（近似）', value: fmtPctVal(data.usRealRate) }
    ],
    v: realRateVerdict(data.usRealRate),
    note: '黄金与实际利率负相关、与美元大体反向；方向判断采用实际利率近似口径（详见实际利率卡）。'
  });

  // 7. 石油价格（WTI 同比位置）
  const ol = chg(data.oil, '%');
  const oilYoy = data.oilYoyPct;
  const oilVerdict = !Number.isFinite(oilYoy)
    ? { tone: 'accent', text: '油价同比数据暂缺，建议观望。' }
    : oilYoy >= 30
      ? { tone: 'warn', text: `油价同比 +${oilYoy.toFixed(0)}% 处于高位，注意回落风险，不宜追高。` }
      : oilYoy <= -20
        ? { tone: 'ok', text: `油价同比 ${oilYoy.toFixed(0)}% 处于低位，若供应端企稳存在修复机会，可少量关注。` }
        : { tone: 'accent', text: '油价处于常规区间，对配置方向无新增信号。' };
  const cardOil = card({
    grad: 'grad-gold',
    title: 'NYMEX 原油 · 通胀与周期锚',
    rows: [
      { label: 'NYMEX 原油', value: data.oil.price > 0 ? `$${data.oil.price.toFixed(2)}` : '—', change: ol.text, cls: ol.cls },
      { label: 'WTI 同比（365 天）', value: fmtPctVal(oilYoy) }
    ],
    v: oilVerdict,
    note: 'WTI 同比是通胀预期的近似代理，同时用于实际利率的计算因子（详见实际利率卡）。'
  });

  const updated = new Date(data.updatedAt).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });

  // 降级提示：数据源兜底生效时明确告知口径
  const degradedNotes = [];
  if (data.quotesFailed) degradedNotes.push('东财行情不可用，国债收益率与美元指数暂缺');
  if (data.proxyUsed) degradedNotes.push('黄金/原油/沪深300 为天天基金估值代理，仅日涨跌可用');
  if (data.peMissing) degradedNotes.push('沪深300 PE 暂不可用，股债性价比降级');
  if (data.historyMissing) degradedNotes.push('历史序列暂不可用，分位/同比/实际利率降级');
  if (data.economyMissing) degradedNotes.push('GDP/CPI/PPI/PMI 经济数据暂不可用');
  const degradedHtml = degradedNotes.length
    ? `<p class="macro-note t-warn">⚠ 降级模式：${esc(degradedNotes.join('；'))}。</p>`
    : '';

  return `
    ${macroPageHead(refreshing)}
    <main class="page">
      ${quickDirCard}
      ${sectorHeatmapCard(sectors, { expanded: sectorExpanded, refreshing: sectorsRefreshing })}
      ${cardEb}
      ${cardReal}
      ${cardUsSpread}
      ${cardCnSpread}
      ${cardEconomy}
      ${cardGold}
      ${cardOil}
      ${degradedHtml}
      <p class="footnote">数据来源：东方财富公开接口 · 更新于 ${esc(updated)} · 仅供参考，不构成投资建议。</p>
    </main>`;
}
