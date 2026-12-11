/**
 * 视图共享工具：状态徽章、规则轨道、sparkline、表单字段等跨页面复用的模板片段。
 * 纯字符串拼接，不含业务逻辑。
 */
import {
  esc,
  fmtDate,
  fmtMoney,
  fmtNav,
  fmtShares,
  num,
  toneClass
} from '../ui.js';
import { computeMacroAdvice, sparklineData } from '../strategy.js';

export const STATUS_META = {
  normal: { label: '运行中', tone: 'ok', rank: 5 },
  nearStop: { label: '接近止损', tone: 'warn', rank: 4 },
  add: { label: '可补仓', tone: 'accent', rank: 3 },
  takeProfit: { label: '触发止盈', tone: 'accent', rank: 2 },
  trailing: { label: '移动止盈', tone: 'warn', rank: 1 },
  stop: { label: '触发止损', tone: 'danger', rank: 0 },
  none: { label: '无策略', tone: 'flat', rank: 6 }
};

export function statusMeta(status) {
  return STATUS_META[status] || STATUS_META.normal;
}

export const ASSET_CLASS_LABELS = { EQUITY: '权益', BOND: '债券', GOLD: '黄金' };
export const STRATEGY_LABELS = { NORMAL: '普通', AGGRESSIVE: '激进', NONE: '不启用', GLOBAL: '跟随全局' };

/** 单基金当前策略生效文案：跟随全局（默认方案名）/ 普通 / 激进 / 不启用 */
export function strategyCurrentLabel(fund, defaultKey) {
  const cur = fund && fund.strategyOverride;
  if (cur === 'NONE') return STRATEGY_LABELS.NONE;
  if (cur === 'NORMAL' || cur === 'AGGRESSIVE') return STRATEGY_LABELS[cur];
  return `跟随全局（${defaultKey === 'AGGRESSIVE' ? STRATEGY_LABELS.AGGRESSIVE : STRATEGY_LABELS.NORMAL}）`;
}

/** 锁定类基金的 badge 标签（替代「无策略」） */
export const ASSET_KIND_LABELS = { BOND: '债券', GOLD: '黄金', OVERSEAS: '海外' };

export function badge(metrics) {
  // 债券/黄金/海外权益基金不适用分档策略 → 显示资产类型徽章而非「无策略」
  const kindLabel = ASSET_KIND_LABELS[metrics.assetKind];
  if (kindLabel) return `<span class="badge badge-accent">${kindLabel}</span>`;
  const meta = statusMeta(metrics.status);
  return `<span class="badge badge-${meta.tone}">${esc(meta.label)}</span>`;
}

/** 估值水平小胶囊：如「估值 78%·高估」；无数据显示则不出 */
export function valuationBadge(valuation) {
  if (!valuation || !valuation.label) return '';
  const pct = Math.round(num(valuation.percentile));
  return `<span class="badge badge-${valuation.tone || 'flat'} badge-mini">估值 ${pct}%·${esc(valuation.label)}</span>`;
}

function navMarkerPosition(metrics) {
  if (!metrics.avgCost || !metrics.nav) return 50;
  const low = metrics.stopLossNav * 0.98;
  const high = metrics.takeProfitNav * 1.02;
  if (high <= low) return 50;
  return Math.min(100, Math.max(0, ((metrics.nav - low) / (high - low)) * 100));
}

export function ruleTrack(metrics) {
  if (!metrics.avgCost || !metrics.strategy) return '';
  const position = navMarkerPosition(metrics);
  return `
    <div class="rule-track" aria-hidden="true">
      <span class="rule-zone"></span>
      <span class="rule-mark stop" style="left:0%"></span>
      <span class="rule-mark cost" style="left:50%"></span>
      <span class="rule-mark take" style="left:100%"></span>
      <span class="rule-nav" style="left:${position.toFixed(1)}%"></span>
    </div>
    <div class="rule-legend">
      <span>止损 ${fmtNav(metrics.stopLossNav)}</span>
      <span>成本 ${fmtNav(metrics.avgCost)}</span>
      <span>止盈 ${fmtNav(metrics.takeProfitNav)}</span>
    </div>`;
}

export function nextTierHint(metrics) {
  if (!metrics.avgCost) return '尚未录入持仓，先在详情页登记一笔买入';
  if (!metrics.strategy) return '该基金未启用策略，仅记录持仓成本与收益';
  if (metrics.triggeredTiers.length > 0) {
    const indexes = metrics.triggeredTiers.map((tier) => `第 ${tier.index + 1} 档`).join('、');
    const total = metrics.triggeredTiers.reduce((sum, tier) => sum + tier.amount, 0);
    return `已触及 ${indexes}，计划补仓 ${fmtMoney(total, 0)} 元`;
  }
  if (metrics.nextTier) {
    return `下一档：跌至 ${fmtNav(metrics.nextTier.triggerNav)}（-${metrics.nextTier.dropPct}%）补 ${fmtMoney(metrics.nextTier.amount, 0)} 元`;
  }
  return '所有补仓档位均已执行，保留最终储备';
}

/** 净值走势 sparkline（68×24 SVG polyline）：sparklineData 为 null 时返回空串不占位 */
export function sparklineSvg(history) {
  const data = sparklineData(history);
  if (!data) return '';
  return `<svg class="spark ${data.dir}" width="68" height="24" viewBox="0 0 68 24" aria-hidden="true"><polyline points="${data.points}"/></svg>`;
}

/** 宏观方向提示行（锁定类基金）：替代补仓 hint */
export function macroAdviceHint(metrics, macro) {
  const advice = computeMacroAdvice(metrics.assetKind, macro);
  if (!advice) return '';
  const prefix = `${ASSET_KIND_LABELS[metrics.assetKind]}基金不适用分档策略`;
  return `<p class="fund-hint"><b class="t-${advice.tone}">◆</b> ${esc(prefix)} · ${esc(advice.text)}</p>`;
}

export function emptyState() {
  return `
    <div class="empty-state">
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 48 48" width="48" height="48" fill="none">
          <rect x="5" y="9" width="38" height="30" rx="8" stroke="currentColor" stroke-width="2"/>
          <path d="M13 31l7-8 6 5 9-11" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
      <h2>还没有监控的基金</h2>
      <p>输入 6 位基金代码即可开始，净值支持自动拉取或手动录入。</p>
      <button class="btn primary" type="button" data-action="add-fund">添加第一只基金</button>
    </div>`;
}

/** 表单字段（label + input + hint） */
export function field({
  label,
  name,
  value = '',
  hint = '',
  inputmode = 'decimal',
  type = 'text',
  placeholder = '',
  autocomplete = 'off',
  required = false,
  min = '',
  max = ''
}) {
  return `
    <label class="field">
      <span>${esc(label)}</span>
      <input type="${type}" name="${esc(name)}" value="${esc(value)}" placeholder="${esc(placeholder)}"
        inputmode="${inputmode}" autocomplete="${autocomplete}" ${required ? 'required' : ''}
        ${min ? `min="${esc(min)}"` : ''} ${max ? `max="${esc(max)}"` : ''}>
      ${hint ? `<small>${esc(hint)}</small>` : ''}
    </label>`;
}

/** 筛选/排序 sheet 里的多选 chip */
export function chipOption(group, value, label, checked, tone) {
  const v = String(value);
  const extras = tone ? ` tone-${tone}` : '';
  return `<label class="chip-option${checked ? ' is-on' : ''}${extras}" data-group="${group}" data-value="${esc(v)}">
    <input type="checkbox" data-group="${group}" data-value="${esc(v)}" ${checked ? 'checked' : ''} hidden>
    <span>${esc(label)}</span>
  </label>`;
}

export function fmtFundName(fund) {
  return `${fund.name || '—'} · ${fund.code}`;
}
