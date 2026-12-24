/**
 * 纯计算模块：持仓成本、策略规则线、分档补仓、移动止盈、补仓模拟、估值水平。
 * 不依赖 DOM，可被浏览器与 Node 测试直接复用。
 */

/**
 * 全局默认策略方案（工厂默认值，只读，不可在界面编辑）。
 * 单基金可通过参数寻优保存覆盖方案（fund.strategyCustom），结构与此一致。
 */
/** 补仓金额维度固定常量：三档金额（合计 3000 元）与最终储备，仅档位跌幅可调/寻优 */
export const FIXED_ADD_AMOUNTS = Object.freeze([800, 1000, 1200]);
export const FIXED_RESERVE_AMOUNT = 2000;

export const DEFAULT_STRATEGY = Object.freeze({
  stopLossPct: 12,
  takeProfitPct: 20,
  takeProfitSellRatio: 40,
  trailingStopPct: 8,
  addTiers: FIXED_ADD_AMOUNTS.map((amount, i) => ({ dropPct: [5, 10, 15][i], amount })),
  reserveAmount: FIXED_RESERVE_AMOUNT,
  reserveTriggerPct: 20,
  addPositionSellPct: 6
});

const EPS = 1e-9;
// 分红判定阈值：LJJZ 与单位净值均为 4 位小数，ΔLJJZ−Δnav 的舍入噪声上限 ~2e-4，
// 真实分红每份通常 ≥ 0.5%，取 5e-4 阈值滤噪
const DIVIDEND_MIN_DIV = 5e-4;

export function num(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

/** 深拷贝工厂默认方案（保留 addTiers 结构） */
export function cloneDefaultStrategy() {
  return {
    ...DEFAULT_STRATEGY,
    addTiers: (DEFAULT_STRATEGY.addTiers || []).map((t) => ({ ...t }))
  };
}

/**
 * 单基金自定义方案清洗（merge 到工厂默认之上，缺字段回退默认）。
 * - raw 缺失/非法/无有效字段 → null（跟随全局默认）
 * - 金额维度固定：档位金额强制 FIXED_ADD_AMOUNTS（最多 3 档，超出截断）、reserveAmount 强制
 *   FIXED_RESERVE_AMOUNT——只保留跌幅等可调维度；全部档位非法时保留默认档位
 */
export function sanitizeStrategyCustom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const merged = cloneDefaultStrategy();
  let touched = false;
  for (const f of ['stopLossPct', 'takeProfitPct', 'takeProfitSellRatio', 'trailingStopPct',
                   'reserveTriggerPct', 'addPositionSellPct']) {
    const v = Number(raw[f]);
    if (Number.isFinite(v) && v >= 0) {
      merged[f] = v;
      touched = true;
    }
  }
  if (Array.isArray(raw.addTiers) && raw.addTiers.length > 0) {
    const drops = raw.addTiers
      .map((t) => Number(t && t.dropPct))
      .filter((d) => Number.isFinite(d) && d > 0)
      .slice(0, FIXED_ADD_AMOUNTS.length);
    if (drops.length > 0) {
      merged.addTiers = drops.map((dropPct, i) => ({ dropPct, amount: FIXED_ADD_AMOUNTS[i] }));
      touched = true;
    }
  }
  return touched ? merged : null;
}

/**
 * 单基金策略解析唯一入口。
 * - fund.strategyOverride === 'NONE' → null（不启用策略）
 * - fund.strategyCustom（寻优保存的单基金方案）→ 清洗后生效
 * - 其余 → 全局默认方案（工厂只读）
 */
export function resolveFundStrategy(fund) {
  if (!fund || fund.strategyOverride === 'NONE') return null;
  const custom = sanitizeStrategyCustom(fund && fund.strategyCustom);
  return custom || cloneDefaultStrategy();
}

/** 本地日期 YYYY-MM-DD（纯函数，无 DOM 依赖） */
export function todayISO() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/* ============================ 定投（SIP） ============================ */

export const SIP_WEEKDAYS = Object.freeze([
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' }
]);

/** 日期字符串 → 是否工作日（周一~周五；节假日靠净值缺失兜底过滤） */
export function isWeekday(dateStr) {
  const day = new Date(`${dateStr}T12:00:00`).getDay();
  return day >= 1 && day <= 5;
}

/**
 * 生成 [fromDate, toDate] 闭区间内某定投计划应执行的全部交易日（YYYY-MM-DD 升序）。
 * 每日 → 区间内全部工作日；每周 → 区间内指定 weekday 的工作日（weekday ∈ 1–5）。
 */
export function nextSipDates(sip, fromDate, toDate) {
  if (!sip || !sip.enabled || !fromDate || !toDate || fromDate > toDate) return [];
  const dates = [];
  const cursor = new Date(`${fromDate}T12:00:00`);
  const end = new Date(`${toDate}T12:00:00`);
  while (cursor <= end) {
    const iso = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    if (isWeekday(iso) && (sip.freq !== 'WEEKLY' || cursor.getDay() === Number(sip.weekday))) {
      dates.push(iso);
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

/**
 * 定投计划分段：返回按 startDate 升序的方案列表。
 * 兼容旧版单段字段（freq/weekday/amount/startDate）。
 */
export function sipSegments(sip) {
  if (!sip || !sip.enabled) return [];
  const list = (Array.isArray(sip.segments) ? sip.segments : [])
    .filter((seg) => seg && /^\d{4}-\d{2}-\d{2}$/.test(String(seg.startDate || '')) && num(seg.amount) > 0)
    .map((seg) => ({
      startDate: String(seg.startDate),
      freq: seg.freq === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
      weekday: Number(seg.weekday) >= 1 && Number(seg.weekday) <= 5 ? Number(seg.weekday) : 1,
      amount: num(seg.amount)
    }))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  if (list.length > 0) return list;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(sip.startDate || '')) && num(sip.amount) > 0) {
    return [{
      startDate: String(sip.startDate),
      freq: sip.freq === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
      weekday: Number(sip.weekday) >= 1 && Number(sip.weekday) <= 5 ? Number(sip.weekday) : 1,
      amount: num(sip.amount)
    }];
  }
  return [];
}

/**
 * 合并新方案段（纯函数）：新计划自其起始日起生效，
 * 该日及之后覆盖的全部旧段被丢弃（同一交易日多段覆盖时以最新计划为准），更早的旧段保留。
 * 起始日相同视为同一段（新参数覆盖旧参数）。
 */
export function mergeSipSegments(prevSegments, nextSegment) {
  const base = (Array.isArray(prevSegments) ? prevSegments : []).filter((seg) => seg && seg.startDate);
  if (!nextSegment || !/^\d{4}-\d{2}-\d{2}$/.test(String(nextSegment.startDate || ''))) {
    return base;
  }
  const seg = {
    startDate: String(nextSegment.startDate),
    freq: nextSegment.freq === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
    weekday: Number(nextSegment.weekday) >= 1 && Number(nextSegment.weekday) <= 5 ? Number(nextSegment.weekday) : 1,
    amount: num(nextSegment.amount)
  };
  return [...base.filter((item) => item.startDate < seg.startDate), seg];
}

/** 取某日生效的定投方案段（最后一个 startDate ≤ date 的段） */
export function sipSegmentAt(segments, date) {
  let hit = null;
  for (const seg of segments || []) {
    if (seg && seg.startDate <= date) hit = seg;
    else break;
  }
  return hit;
}

/** 某日是否属于该方案段的定投日（工作日 + 每周模式匹配周几） */
function isSipDay(seg, dateStr) {
  if (!seg || !isWeekday(dateStr)) return false;
  if (seg.freq !== 'WEEKLY') return true;
  return new Date(`${dateStr}T12:00:00`).getDay() === Number(seg.weekday);
}

/**
 * 计算某基金待执行的定投列表（v6 聚合模式：调用方累加进 sip.totalShares/totalAmount/lastDate）：
 * - 起点 = max(计划起始日, 最近执行日次日, navHistory 首日)；从未执行过 → 从计划起始日起
 * - 终点 = navHistory 最后一个净值日（今天净值未出则天然跳过，待下次执行时补投）
 * - 仅对「当日有净值」的日期生成（法定节假日无净值自动跳过；周末被 isSipDay 过滤）
 * - 金额/频率按当日生效的分段方案（sipSegments），计划变更自新段起始日生效
 * 返回 [{ date, nav, amount, shares }]（升序）
 */
export function computeSipTrades(fund, sip) {
  if (!sip || !sip.enabled) return [];
  const segments = sipSegments(sip);
  if (segments.length === 0) return [];
  const history = (Array.isArray(fund.navHistory) ? fund.navHistory : [])
    .filter((item) => item && item.date && item.nav > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (history.length === 0) return [];

  const navMap = new Map(history.map((item) => [item.date, item.nav]));
  const firstNavDate = history[0].date;
  const lastNavDate = history[history.length - 1].date;
  const startCandidates = [segments[0].startDate || firstNavDate, firstNavDate];
  if (sip.lastDate) startCandidates.push(nextDay(sip.lastDate));
  const fromDate = startCandidates.sort()[Math.max(0, startCandidates.length - 1)];
  if (fromDate > lastNavDate) return [];

  const result = [];
  const cursor = new Date(`${fromDate}T12:00:00`);
  const end = new Date(`${lastNavDate}T12:00:00`);
  while (cursor <= end) {
    const iso = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    const seg = sipSegmentAt(segments, iso);
    const nav = navMap.get(iso);
    if (seg && nav && isSipDay(seg, iso)) {
      result.push({ date: iso, nav, amount: seg.amount, shares: seg.amount / nav });
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return result;
}

/**
 * 回溯修改定投计划后的累计回算：
 * 对「本地净值可覆盖」的窗口 [max(首段起始日, 净值首日), 最近执行日] 用新分段重新累加，
 * 窗口之前的历史累计按差额保留（旧累计 − 旧分段在该窗口的累计）。
 * 纯函数：返回 { totalShares, totalAmount }。
 */
export function recomputeSipAggregate(fund, sip, prevSip) {
  const prev = prevSip || {};
  const nextSegments = sipSegments(sip);
  const prevSegments = sipSegments(prev);
  const history = (Array.isArray(fund && fund.navHistory) ? fund.navHistory : [])
    .filter((item) => item && item.date && num(item.nav) > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  const firstNavDate = history.length ? history[0].date : '';
  const lastDate = String(prev.lastDate || '');
  const planStart = nextSegments.length ? nextSegments[0].startDate : '';
  const fromDate = [planStart, firstNavDate].filter(Boolean).sort().pop() || '';
  const unchanged = { totalShares: num(prev.totalShares), totalAmount: num(prev.totalAmount) };
  if (!fromDate || !lastDate || fromDate > lastDate) return unchanged;

  const sumWindow = (segments) => {
    let amount = 0;
    let shares = 0;
    history.forEach((point) => {
      if (point.date < fromDate || point.date > lastDate) return;
      const seg = sipSegmentAt(segments, point.date);
      if (!seg || !isSipDay(seg, point.date)) return;
      amount += seg.amount;
      shares += seg.amount / num(point.nav);
    });
    return { amount, shares };
  };
  const before = sumWindow(prevSegments);
  const after = sumWindow(nextSegments);
  // 窗口之前的累计按差额保留；若旧累计小于窗口内理论值（历史被净值回填补齐/数据不一致），
  // 按 0 兜底而不是把差额倒扣，避免累计被清零
  return {
    totalAmount: Math.max(0, num(prev.totalAmount) - before.amount) + after.amount,
    totalShares: Math.max(0, num(prev.totalShares) - before.shares) + after.shares
  };
}

/**
 * 定投聚合 → 一条合成 BUY 交易（用于 computePosition 计算份额/摊薄成本）。
 * date 取计划起始日（最早分段），保证之后任何卖出的均价扣减都包含定投成本；
 * 无累计（totalAmount ≤ 0）返回 null。
 */
export function sipSyntheticTrade(sip) {
  if (!sip || !sip.enabled || !(sip.totalAmount > 0) || !(sip.totalShares > 0)) return null;
  const segments = sipSegments(sip);
  return {
    type: 'BUY',
    date: segments.length ? segments[0].startDate : (sip.startDate || sip.lastDate || ''),
    nav: sip.totalAmount / sip.totalShares,
    amount: sip.totalAmount,
    shares: sip.totalShares,
    fee: 0,
    source: 'SIP',
    createdAt: 0
  };
}

/** YYYY-MM-DD 的次日 */
export function nextDay(dateStr) {
  const date = new Date(`${dateStr}T12:00:00`);
  date.setDate(date.getDate() + 1);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}


/**
 * 解析交易日期对应的净值口径（当日净值未更新 → 记录暂存）。
 * - navHistory 当日有净值（或 fund.navDate 即当日）→ 按当日净值确认
 * - 日期早于净值历史最早日（回填老交易）→ 用此前最近净值兜底确认（老口径不变）
 * - 其余（当日/未来净值尚未公布）→ pending: true，nav 为 0，待净值更新后结算
 * 纯函数：非法输入返回 pending。
 */
export function resolveTradeNav(fund, dateStr) {
  if (!fund || !dateStr) return { nav: 0, date: dateStr || '', source: '', pending: true };
  const history = (Array.isArray(fund.navHistory) ? fund.navHistory : [])
    .filter((h) => h && h.date && num(h.nav) > 0);
  const hit = history.find((h) => h.date === dateStr);
  if (hit) return { nav: num(hit.nav), date: hit.date, source: 'history', pending: false };
  if (fund.navDate === dateStr && num(fund.nav) > 0) {
    return { nav: num(fund.nav), date: dateStr, source: 'latest', pending: false };
  }
  const earliest = history.length ? history[0].date : '';
  if (earliest && dateStr < earliest) {
    const before = history
      .filter((h) => h.date <= dateStr)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (before) return { nav: num(before.nav), date: before.date, source: 'history', pending: false };
    if (num(fund.nav) > 0) return { nav: num(fund.nav), date: fund.navDate || dateStr, source: 'latest', pending: false };
    return { nav: 0, date: dateStr, source: '', pending: true };
  }
  if (fund.navDate && dateStr < fund.navDate && num(fund.nav) > 0) {
    return { nav: num(fund.nav), date: fund.navDate, source: 'latest', pending: false };
  }
  // 当日（或更晚）净值未更新 → 暂存，待净值到达后以当日净值生成记录
  return { nav: 0, date: dateStr, source: 'pending', pending: true };
}

/**
 * 基金转换计划：按转出份额 × 源基金当日净值得到转出金额，
 * 再以目标基金当日净值折算转入份额（同日一卖一买，两条记录以 convertId 关联）。
 * - 源基金当日净值未公布 → 源基金转出记录暂存（份额已知、金额待定），净值公布后回填金额并结算转入记录
 * - 目标基金当日净值未公布 → 金额已确定、转入份额待结算
 * 纯函数：返回 { ok, reason?, amount, sourceNav, targetNav, targetShares, sourcePending, targetPending }
 */
export function computeConversion(sourceFund, targetFund, dateStr, shares) {
  const empty = {
    ok: false,
    amount: 0,
    sourceNav: 0,
    targetNav: 0,
    targetShares: 0,
    sourcePending: false,
    targetPending: false
  };
  if (!sourceFund || !targetFund) return { ...empty, reason: '请选择要转入的基金' };
  if (sourceFund.id && targetFund.id && sourceFund.id === targetFund.id) {
    return { ...empty, reason: '转入基金不能是当前基金' };
  }
  const qty = num(shares);
  if (!(qty > 0)) return { ...empty, reason: '请填写有效的转换份额' };
  const sourceNavInfo = resolveTradeNav(sourceFund, dateStr);
  const sourcePending = sourceNavInfo.pending || !(num(sourceNavInfo.nav) > 0);
  const targetNavInfo = resolveTradeNav(targetFund, dateStr);
  const targetPending = sourcePending || targetNavInfo.pending || !(num(targetNavInfo.nav) > 0);
  const amount = sourcePending ? 0 : qty * num(sourceNavInfo.nav);
  return {
    ok: true,
    amount,
    sourceNav: sourcePending ? 0 : num(sourceNavInfo.nav),
    targetNav: targetPending ? 0 : num(targetNavInfo.nav),
    targetShares: targetPending ? 0 : amount / num(targetNavInfo.nav),
    sourcePending,
    targetPending
  };
}

/**
 * 结算暂存交易（净值更新后调用）：
 * 对每笔 pending 交易，取 navHistory 中首个 date ≥ 交易日 的净值
 * （当日净值已出 → 当日净值；周末/节假日交易 → 下一交易日净值确认）。
 * BUY（按金额）：shares = amount ÷ 净值；BUY（按份额）：amount = shares × 净值；
 * SELL：amount = shares × 净值。无可用净值的 pending 交易保持暂存。
 * 纯函数：返回 { trades, settledCount }，不修改入参。
 */
export function settlePendingTrades(fund) {
  const trades = Array.isArray(fund && fund.trades) ? fund.trades : [];
  const history = (Array.isArray(fund && fund.navHistory) ? fund.navHistory : [])
    .filter((h) => h && h.date && num(h.nav) > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  let settledCount = 0;
  const next = trades.map((trade) => {
    if (!trade || !trade.pending) return trade;
    // 转换转入记录：金额取决于源基金当日净值，需等转出记录结算后回填，金额未知时继续暂存
    if (trade.type === 'BUY' && trade.source === 'CONVERT' && !(num(trade.amount) > 0)) return trade;
    const target = history.find((h) => h.date >= String(trade.date || ''));
    if (!target) return trade;
    const nav = num(target.nav);
    if (!(nav > 0)) return trade;
    settledCount += 1;
    const settled = { ...trade, nav, pending: false };
    if (trade.type === 'SELL') {
      settled.amount = num(trade.shares) * nav;
    } else if (trade.buyByShares || !(num(trade.amount) > 0)) {
      // 按份额买入：份额已知，金额 = 份额 × 当日净值
      settled.amount = num(trade.shares) * nav;
    } else {
      settled.shares = num(trade.amount) / nav;
    }
    return settled;
  });
  return { trades: next, settledCount };
}

/**
 * 按时间顺序回放交易，计算剩余份额、摊薄成本、已实现收益。
 * 摊薄成本 =（累计买入金额 + 买入手续费 − 卖出对应成本）/ 剩余份额
 * pending（净值未更新暂存）的交易不参与持仓计算。
 */
export function computePosition(trades = []) {
  const list = trades
    .filter((t) => !(t && t.pending))
    .sort((a, b) => {
    const dateDiff = String(a.date || '').localeCompare(String(b.date || ''));
    return dateDiff !== 0 ? dateDiff : num(a.createdAt) - num(b.createdAt);
  });

  let shares = 0;
  let cost = 0;
  let realized = 0;
  let invested = 0;
  let proceeds = 0;
  let fees = 0;
  let baseAmount = 0;
  let baseShares = 0;

  for (const trade of list) {
    const amount = num(trade.amount);
    const fee = num(trade.fee);
    let tradeShares = num(trade.shares);

    if (trade.type === 'SELL') {
      if (tradeShares <= 0 && num(trade.nav) > 0) tradeShares = amount / num(trade.nav);
      const sellShares = Math.min(Math.max(tradeShares, 0), shares);
      const avg = shares > EPS ? cost / shares : 0;
      realized += amount - fee - avg * sellShares;
      cost -= avg * sellShares;
      shares -= sellShares;
      if (shares < 1e-6) {
        shares = 0;
        cost = 0;
      }
      proceeds += amount;
    } else {
      if (tradeShares <= 0 && num(trade.nav) > 0) tradeShares = amount / num(trade.nav);
      shares += Math.max(tradeShares, 0);
      cost += amount + fee;
      invested += amount;
      if (trade.source !== 'ADD') {
        baseAmount += amount;
        baseShares += Math.max(tradeShares, 0);
      }
    }
    fees += fee;
  }

  const avgCost = shares > EPS ? cost / shares : 0;
  return {
    shares,
    cost,
    avgCost,
    baseCost: baseShares > EPS ? baseAmount / baseShares : avgCost,
    invested,
    proceeds,
    fees,
    realized
  };
}

/**
 * 移动止盈峰值统计开始时间（纯函数）。
 * - 用户覆盖 fund.peakStartDate（合法 YYYY-MM-DD）优先
 * - 默认 = max(建仓日, 本地净值历史最早日)（建仓日 = 最早一笔非 pending 买入成交日，含定投起始日）
 * - 两者皆缺 → ''（不限制窗口，统计全部历史）
 */
export function resolvePeakStartDate(fund) {
  if (fund && typeof fund.peakStartDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fund.peakStartDate)) {
    return fund.peakStartDate;
  }
  const buys = ((fund && fund.trades) || [])
    .filter((t) => t && t.type === 'BUY' && !t.pending)
    .map((t) => String(t.date || ''));
  const sipStart = fund && fund.sip && fund.sip.enabled ? String(fund.sip.startDate || '') : '';
  // 本地净值历史最早日（不假设 navHistory 已升序，reduce 取最小合法日期）
  const history = Array.isArray(fund && fund.navHistory) ? fund.navHistory : [];
  const earliestNav = history.reduce((min, item) => {
    const d = String((item && item.date) || '');
    return /^\d{4}-\d{2}-\d{2}$/.test(d) && (!min || d < min) ? d : min;
  }, '');
  const candidates = [...buys, sipStart, earliestNav]
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  return candidates.length ? candidates[candidates.length - 1] : '';
}

/**
 * 统计窗口内峰值净值（纯函数，不含持久化峰值合并）：
 * 当前净值 + 窗口内历史净值 + 窗口内买入成交净值（含定投合成单）。
 * navHistory 滚动截断（730 条）后窗口外的早期高点不可得，由持久化 fund.peakNav 兜底。
 */
export function computePeakNav(fund) {
  const start = resolvePeakStartDate(fund);
  const nav = num(fund && fund.nav);
  const history = Array.isArray(fund && fund.navHistory) ? fund.navHistory : [];
  const sipTrade = sipSyntheticTrade(fund && fund.sip);
  const buys = ((fund && fund.trades) || [])
    .filter((t) => t && t.type === 'BUY' && !t.pending)
    .concat(sipTrade ? [sipTrade] : []);
  const inWindow = (date) =>
    !start || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || String(date) >= start;
  return Math.max(
    nav,
    ...history.filter((item) => num(item && item.nav) > 0 && inWindow(item && item.date)).map((item) => num(item.nav)),
    ...buys.filter((t) => inWindow(t.date)).map((t) => num(t.nav))
  );
}

export function computeFundMetrics(fund) {
  const assetKind = fundAssetKind(fund);
  // v1.19 起债券/黄金/海外权益基金不适用分档策略，strategy 强制 null（status 恒 'none'）；
  // 其余按单基金视角解析（NONE 不启用 / strategyCustom 覆盖 / 全局默认）
  const strategy = assetKind === 'EQUITY' ? resolveFundStrategy(fund) : null;
  // v6 定投聚合：合成一条 BUY 参与份额/成本计算（定投累计不落 trades，体积恒定）
  const sipTrade = sipSyntheticTrade(fund.sip);
  const position = computePosition(sipTrade ? [...(fund.trades || []), sipTrade] : fund.trades);
  const nav = num(fund.nav);
  const avgCost = position.avgCost;
  const tierAnchor = position.baseCost > EPS ? position.baseCost : avgCost;

  // 当日买入的份额：成本与市值均按成交净值（trade.nav，即当日收盘净值）计算，
  // 不参与当日涨跌（今日买入份额无昨日基准）。当日买入成本口径不变（amount = shares × nav）。
  const todayIso = todayISO();
  const sharesOfTrade = (trade) => {
    const shares = num(trade.shares);
    if (shares > EPS) return shares;
    return num(trade.nav) > EPS ? num(trade.amount) / num(trade.nav) : 0;
  };
  const todayBuys = (fund.trades || []).filter(
    (trade) => trade.type === 'BUY' && trade.date === todayIso && !trade.pending
  );
  const todayShares = todayBuys.reduce((sum, trade) => sum + Math.max(sharesOfTrade(trade), 0), 0);
  const todayNavValue = todayBuys.reduce(
    (sum, trade) => sum + Math.max(sharesOfTrade(trade), 0) * num(trade.nav),
    0
  );
  const settledShares = Math.max(position.shares - todayShares, 0);

  const marketValue = settledShares * nav + todayNavValue;
  const holdingPnl = marketValue - position.cost;
  const holdingPnlPct = position.cost > EPS ? (holdingPnl / position.cost) * 100 : 0;
  const drawdownPct = avgCost > EPS && nav > 0 ? ((avgCost - nav) / avgCost) * 100 : 0;

  const stopLossNav = strategy && avgCost > EPS ? avgCost * (1 - strategy.stopLossPct / 100) : 0;
  const takeProfitNav = strategy && avgCost > EPS ? avgCost * (1 + strategy.takeProfitPct / 100) : 0;

  const history = Array.isArray(fund.navHistory) ? fund.navHistory : [];

  // 当日盈亏：当前净值相对上一交易日净值 × 已结算份额（当日买入份额不参与当日涨跌）。
  // 上一交易日净值取 navHistory 中 date < navDate 的最近一条；缺失（如首次使用）时不计算（返回 0）。
  const prevNavItem = history
    .filter((item) => num(item.nav) > 0 && String(item.date) < String(fund.navDate || ''))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
  const prevNav = prevNavItem ? num(prevNavItem.nav) : 0;
  const todayPnl = prevNav > EPS && nav > EPS ? (nav - prevNav) * settledShares : 0;
  const todayBase = prevNav > EPS ? prevNav * settledShares : 0;

  // 移动止盈峰值：统计开始时间（用户覆盖或默认 max(建仓日, 本地净值最早日)）之后的最高净值；
  // 持久化 fund.peakNav 兜底（navHistory 滚动截断后不丢真实峰值；统计窗口变更时由 app 层重算）。
  const peakNav = Math.max(computePeakNav(fund), num(fund.peakNav));

  const tiers = strategy
    ? strategy.addTiers.map((tier, index) => ({
        ...tier,
        index,
        executed: Boolean((fund.tierState || [])[index]),
        triggerNav: tierAnchor > EPS ? tierAnchor * (1 - tier.dropPct / 100) : 0
      }))
    : [];

  const triggeredTiers = tiers.filter(
    (tier) => !tier.executed && tierAnchor > EPS && nav > 0 && nav <= tier.triggerNav + EPS
  );
  const nextTier = tiers.find((tier) => !tier.executed && nav > tier.triggerNav) || null;

  const stopLossHit = Boolean(strategy) && avgCost > EPS && nav > 0 && nav <= stopLossNav + EPS;

  // 止盈周期判定：最近一次止盈线上方卖出（SELL 成交净值 ≥ 止盈线）后，若净值未回落到止盈线下方，
  // 本轮止盈视为已执行，抑制重复提示；净值回落至止盈线下方后重置，重新进入新周期
  // （与回测 takeProfitSold 的周期重置口径一致）。低于止盈线的卖出（如止损/手动减仓）不触发判定。
  let takeProfitDone = false;
  if (strategy && takeProfitNav > EPS) {
    const profitSells = (fund.trades || [])
      .filter((t) => t && t.type === 'SELL' && !t.pending && num(t.nav) > 0 && num(t.nav) >= takeProfitNav - EPS)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const lastProfitSell = profitSells.length ? profitSells[profitSells.length - 1] : null;
    if (lastProfitSell) {
      const currentBelow = nav > 0 && nav < takeProfitNav - EPS;
      const resetAfter = history.some(
        (item) => num(item.nav) > 0 && String(item.date) >= String(lastProfitSell.date) && num(item.nav) < takeProfitNav - EPS
      );
      takeProfitDone = !currentBelow && !resetAfter;
    }
  }

  const takeProfitHit =
    Boolean(strategy) && avgCost > EPS && nav > 0 && nav >= takeProfitNav - EPS && !takeProfitDone;
  const trailingArmed = Boolean(strategy) && takeProfitNav > EPS && peakNav >= takeProfitNav - EPS;
  const trailingStopNav = strategy ? peakNav * (1 - strategy.trailingStopPct / 100) : 0;
  const trailingHit =
    !takeProfitHit && trailingArmed && nav > 0 && nav <= trailingStopNav + EPS;
  const nearStop =
    Boolean(strategy) &&
    !stopLossHit &&
    avgCost > EPS &&
    nav > 0 &&
    nav <= stopLossNav * 1.02 + EPS;

  let status = 'normal';
  if (!strategy) status = 'none';
  else if (stopLossHit) status = 'stop';
  else if (trailingHit) status = 'trailing';
  else if (takeProfitHit) status = 'takeProfit';
  else if (triggeredTiers.length > 0) status = 'add';
  else if (nearStop) status = 'nearStop';

  const addBatches = (fund.trades || [])
    .filter((trade) => trade.type === 'BUY' && trade.source === 'ADD' && !trade.closed && !trade.pending)
    .map((trade) => {
      const buyNav = num(trade.nav);
      const returnPct = buyNav > EPS && nav > 0 ? (nav / buyNav - 1) * 100 : 0;
      return {
        ...trade,
        buyNav,
        returnPct,
        suggestClose: Boolean(strategy) && returnPct >= strategy.addPositionSellPct
      };
    });

  return {
    fund,
    strategy,
    position,
    nav,
    avgCost,
    baseCost: position.baseCost,
    tierAnchor,
    marketValue,
    holdingPnl,
    holdingPnlPct,
    drawdownPct,
    prevNav,
    todayPnl,
    todayBase,
    stopLossNav,
    takeProfitNav,
    peakNav,
    trailingStopNav,
    trailingArmed,
    tiers,
    nextTier,
    triggeredTiers,
    status,
    nearStop,
    stopLossHit,
    takeProfitHit,
    takeProfitDone,
    trailingHit,
    addBatches,
    assetKind,
    // 盘中估算用：已结算份额与当日买入市值（当日买入不参与盘中涨跌）
    settledShares,
    todayNavValue
  };
}

/**
 * 盘中预估持仓收益率：按对标标的涨跌推算基金当日估算净值，
 * 再算「若以该估值收盘」的持仓总收益率。
 * 估算市值 = 已结算份额 × 估算净值 + 当日买入市值（当日买入按成交净值计价，不随盘中波动）。
 * 纯函数：无持仓/净值缺失/涨跌非法 → null。
 */
export function estimateIntradayReturn(metrics, changePct) {
  if (!metrics) return null;
  const pct = Number(changePct);
  const nav = num(metrics.nav);
  const cost = num(metrics.position && metrics.position.cost);
  const shares = num(metrics.settledShares);
  if (!Number.isFinite(pct) || !(nav > 0) || !(cost > 0) || !(shares > 0)) return null;
  const estNav = nav * (1 + pct / 100);
  const estValue = shares * estNav + num(metrics.todayNavValue);
  return { estNav, estValue, pnlPct: ((estValue - cost) / cost) * 100 };
}

export function computePortfolio(state, metricsMap) {
  let cost = 0;
  let value = 0;
  let todayPnl = 0;
  let todayBase = 0;
  let updatedAt = 0;
  for (const fund of state.funds || []) {
    const metrics = metricsMap.get(fund.id);
    if (!metrics) continue;
    cost += metrics.position.cost;
    value += metrics.marketValue;
    todayPnl += num(metrics.todayPnl);
    todayBase += num(metrics.todayBase);
    updatedAt = Math.max(updatedAt, num(fund.navUpdatedAt));
  }
  const pnl = value - cost;
  return {
    cost,
    value,
    pnl,
    pnlPct: cost > EPS ? (pnl / cost) * 100 : 0,
    todayPnl,
    todayPnlPct: todayBase > EPS ? (todayPnl / todayBase) * 100 : 0,
    count: (state.funds || []).length,
    updatedAt
  };
}

/** 补仓后按新平均成本「换锚」 */
export function simulateAdd(position, amount, nav, strategy) {
  const addAmount = Math.max(num(amount), 0);
  const price = Math.max(num(nav), 0);
  const shares = Math.max(num(position.shares), 0);
  const cost = Math.max(num(position.cost), 0);
  const avgCost = shares > EPS ? cost / shares : 0;

  if (addAmount <= 0 || price <= 0) {
    return {
      valid: false,
      newShares: shares,
      newAvgCost: avgCost,
      newStopLossNav: strategy ? avgCost * (1 - strategy.stopLossPct / 100) : 0,
      newTakeProfitNav: strategy ? avgCost * (1 + strategy.takeProfitPct / 100) : 0,
      costDropPct: 0,
      costChangePct: 0,
      breakevenPct: 0,
      newMarketValue: shares * price
    };
  }

  const newShares = shares + addAmount / price;
  const newAvgCost = (cost + addAmount) / newShares;

  return {
    valid: true,
    newShares,
    newAvgCost,
    newStopLossNav: strategy ? newAvgCost * (1 - strategy.stopLossPct / 100) : 0,
    newTakeProfitNav: strategy ? newAvgCost * (1 + strategy.takeProfitPct / 100) : 0,
    costDropPct: avgCost > EPS ? ((avgCost - newAvgCost) / avgCost) * 100 : 0,
    costChangePct: avgCost > EPS ? ((newAvgCost / avgCost - 1) * 100) : 0,
    breakevenPct: newAvgCost > EPS ? (newAvgCost / price - 1) * 100 : 0,
    newMarketValue: newShares * price
  };
}

/** 表单策略参数校验，返回错误信息数组 */
export function validateStrategy(draft) {
  const errors = [];
  const pct = (value, label, max, min = 0) => {
    const n = Number(value);
    if (!Number.isFinite(n)) errors.push(`${label}必须是数字`);
    else if (n < min || n > max) errors.push(`${label}需在 ${min}–${max} 之间`);
  };
  pct(draft.stopLossPct, '止损比例', 100);
  pct(draft.takeProfitPct, '止盈比例', 500);
  pct(draft.takeProfitSellRatio, '第一层止盈卖出比例', 100);
  pct(draft.trailingStopPct, '移动止盈回撤', 100);
  pct(draft.reserveTriggerPct, '储备触发跌幅', 100);
  pct(draft.addPositionSellPct, '独立了结收益', 100);
  if (!Number.isFinite(Number(draft.reserveAmount)) || Number(draft.reserveAmount) < 0) {
    errors.push('储备金额不能为负');
  }
  if (!Array.isArray(draft.addTiers) || draft.addTiers.length === 0) {
    errors.push('至少保留一个补仓档位');
  } else {
    let last = 0;
    draft.addTiers.forEach((tier, index) => {
      const drop = Number(tier.dropPct);
      const amount = Number(tier.amount);
      if (!Number.isFinite(drop) || drop <= 0 || drop > 100) {
        errors.push(`第 ${index + 1} 档跌幅需在 0–100 之间`);
      } else if (drop <= last) {
        errors.push('补仓档位跌幅需严格递增');
      } else {
        last = drop;
      }
      if (!Number.isFinite(amount) || amount < 0) {
        errors.push(`第 ${index + 1} 档金额不能为负`);
      }
    });
  }
  return errors;
}

/** 今日关注条目的严重度排序（stop 最前；normal/none 不产条目） */
export const ATTENTION_ORDER = Object.freeze(['stop', 'trailing', 'takeProfit', 'add', 'nearStop']);

/**
 * 持仓页「今日关注」聚合：从 metrics 列表提取需要行动的基金。
 * 输入元素为 computeFundMetrics 结果（含 fund/status/triggeredTiers/strategy），
 * 仅 stop/trailing/takeProfit/add/nearStop 产生条目，normal/none 只计数。
 * 纯函数：非法/缺失输入按 normal 计数，不抛错。
 */
export function summarizeAttention(metricsList) {
  const counts = { stop: 0, trailing: 0, takeProfit: 0, add: 0, nearStop: 0, normal: 0, none: 0 };
  const items = [];
  for (const m of Array.isArray(metricsList) ? metricsList : []) {
    const status = counts.hasOwnProperty(m && m.status) ? m.status : 'normal';
    counts[status] += 1;
    if (!ATTENTION_ORDER.includes(status)) continue;
    const name = String((m.fund && (m.fund.name || m.fund.code)) || '').trim();
    let text = '';
    if (status === 'stop') {
      text = '触发止损 → 按策略评估卖出';
    } else if (status === 'trailing') {
      text = '移动止盈触发 → 峰值回撤达阈值，评估止盈';
    } else if (status === 'takeProfit') {
      const ratio = Math.round(num(m.strategy && m.strategy.takeProfitSellRatio));
      text = ratio > 0 ? `触发止盈 → 可按预设先卖 ${ratio}%` : '触发止盈 → 评估部分止盈';
    } else if (status === 'add') {
      const tiers = Array.isArray(m.triggeredTiers) ? m.triggeredTiers : [];
      const indexes = tiers.map((tier) => `第 ${num(tier.index) + 1} 档`).join('、');
      const total = tiers.reduce((sum, tier) => sum + num(tier.amount), 0);
      text = `${indexes}触发 → 可补仓 ${Math.round(total)} 元`;
    } else if (status === 'nearStop') {
      text = '接近止损 → 复核基金逻辑，评估是否减仓';
    }
    items.push({ fundId: (m.fund && m.fund.id) || '', name, status, text });
  }
  items.sort((a, b) => ATTENTION_ORDER.indexOf(a.status) - ATTENTION_ORDER.indexOf(b.status));
  return { counts, items };
}

/**
 * 基金类型（东财 F10 FTYPE 原值）→ 三资产类别（EQUITY/BOND/GOLD）。
 * - FTYPE 含「债券」→ BOND
 * - FTYPE 含「黄金」或「指数型-其他」且跟踪标的为 AU9999 → GOLD
 * - 其余（股票型/指数型/混合型/QDII/货币等）→ EQUITY
 * 纯函数：空值/非法输入一律归 EQUITY。
 */
export function classifyAssetClass(ftype, indexCode = '') {
  const type = String(ftype || '');
  const idx = String(indexCode || '').toUpperCase();
  if (type.includes('债券')) return 'BOND';
  if (type.includes('黄金') || (type.startsWith('指数型-其他') && idx === 'AU9999')) return 'GOLD';
  return 'EQUITY';
}

/**
 * FTYPE 是否为海外（QDII）权益基金：含「海外」或「QDII」（大小写不敏感）→ true。
 * QDII 债基（含「债券」）不算海外权益；空/非法 → false。
 */
export function isOverseasFtype(ftype) {
  const type = String(ftype || '');
  if (type.includes('债券')) return false;
  return type.includes('海外') || type.toUpperCase().includes('QDII');
}

/**
 * 基金策略口径分类：'BOND' | 'GOLD' | 'OVERSEAS' | 'EQUITY'。
 * assetClass BOND/GOLD 直接锁定；FTYPE 含「债券」兜底 BOND（F10 未回时防御）；
 * 海外（QDII）权益 → OVERSEAS；其余 → EQUITY。
 */
export function fundAssetKind(fund) {
  const f = fund && typeof fund === 'object' ? fund : {};
  if (f.assetClass === 'BOND') return 'BOND';
  if (f.assetClass === 'GOLD') return 'GOLD';
  const ftype = String(f.ftype || '');
  if (ftype.includes('债券')) return 'BOND';
  if (isOverseasFtype(ftype)) return 'OVERSEAS';
  return 'EQUITY';
}

// ===== 盘中对标标的（proxy）=====

/**
 * A 股连续竞价时段判定：统一按中国标准时间（UTC+8）计算，与设备时区无关。
 * 周一~周五 09:30–11:30 / 13:00–15:00；法定节假日无法离线判定，
 * 由收盘后行情不再更新自然兜底（收盘价涨跌显示到 15:00 后不刷新）。
 */
export function isTradingTime(date = new Date()) {
  const bj = new Date(date.getTime() + (date.getTimezoneOffset() + 480) * 60000);
  const day = bj.getDay();
  if (day === 0 || day === 6) return false;
  const mins = bj.getHours() * 60 + bj.getMinutes();
  return (mins >= 570 && mins < 690) || (mins >= 780 && mins < 900);
}

/** 对标标的代码合法性：6 位指数/ETF 代码，或以字母开头 2–8 位字母数字（如 AU9999、NDX100、HSI、SPX） */
export function isValidProxyCode(code) {
  const value = String(code || '').trim();
  return /^\d{6}$/.test(value) || /^[A-Za-z][A-Za-z0-9]{1,7}$/.test(value);
}

/**
 * 基金是否支持盘中对标：债券基金不显示（波动极小无参考意义），
 * 其余（权益/黄金/QDII 海外）支持——海外基金默认对标 F10 跟踪指数
 * （如纳指100 NDX100、恒生 HSI），行情走东财国际指数市场。
 */
export function proxyEligible(fund) {
  if (!fund || typeof fund !== 'object') return false;
  return fundAssetKind(fund) !== 'BOND';
}

/**
 * 解析基金的对标标的：
 * 1. 用户自定义 `fund.proxyIndex`（{ code, name }）优先（custom: true）；
 * 2. 黄金基金默认对标上金所 AU9999（黄金9999）；
 * 3. 权益/海外基金默认对标 F10 跟踪指数（fund.indexCode，6 位数字或字母代码如 NDX100）；
 * 4. 无自定义且无默认（主动/行业基金未设置）→ null（不显示盘中参考行）。
 * @returns {null | {code: string, name: string, custom: boolean}}
 */
export function resolveProxy(fund) {
  if (!fund || !proxyEligible(fund)) return null;
  const raw = fund.proxyIndex && typeof fund.proxyIndex === 'object' ? fund.proxyIndex : null;
  const customCode = raw ? String(raw.code || '').trim().toUpperCase() : '';
  if (isValidProxyCode(customCode)) {
    return { code: customCode, name: String(raw.name || '').trim(), custom: true };
  }
  if (fundAssetKind(fund) === 'GOLD') {
    return { code: 'AU9999', name: '黄金9999', custom: false };
  }
  const indexCode = String(fund.indexCode || '').trim();
  if (isValidProxyCode(indexCode)) {
    return { code: indexCode, name: String(fund.indexName || '').trim(), custom: false };
  }
  return null;
}


const MACRO_ADVICE_FLAT = '暂无宏观方向，维持现有配置';

/**
 * 三类基金的宏观方向建议（阈值与 views.computeQuickDirections 保持一致）：
 * - BOND：中债期限利差 ≤30 宜增配（ok）/ ≥60 控久期（warn）/ 中间中性（accent）
 * - GOLD：美债实际利率 ≤0 宜增配（ok）/ ≥2 宜减配（warn）/ 中间中性（accent）
 * - OVERSEAS：实际利率 ≤0 偏友好（ok）/ ≥2 估值承压（warn）；美债曲线倒挂追加警示且 tone 至少 warn
 * EQUITY → null；宏观数据缺失 → flat 降级文案。
 */
export function computeMacroAdvice(assetKind, macro) {
  if (assetKind !== 'BOND' && assetKind !== 'GOLD' && assetKind !== 'OVERSEAS') return null;
  const m = macro && typeof macro === 'object' ? macro : {};
  const cnSpread = Number(m.cnTermSpreadBp);
  const realRate = Number(m.usRealRate);
  const usSpread = Number(m.usTermSpreadBp);

  if (assetKind === 'BOND') {
    if (!Number.isFinite(cnSpread)) return { tone: 'flat', text: MACRO_ADVICE_FLAT };
    if (cnSpread <= 30) return { tone: 'ok', text: '中债期限利差收窄，债市友好，宜维持或增配债券' };
    if (cnSpread >= 60) return { tone: 'warn', text: '中债期限利差走阔，久期风险上升，宜控制债券仓位' };
    return { tone: 'accent', text: '中债期限利差中性，债券维持现有配置' };
  }

  if (!Number.isFinite(realRate)) return { tone: 'flat', text: MACRO_ADVICE_FLAT };

  if (assetKind === 'GOLD') {
    if (realRate <= 0) return { tone: 'ok', text: '美债实际利率低位，利于黄金，宜维持或增配黄金' };
    if (realRate >= 2) return { tone: 'warn', text: '美债实际利率高位，持金机会成本上升，宜减配黄金' };
    return { tone: 'accent', text: '美债实际利率中性，黄金维持现有配置' };
  }

  if (assetKind === 'OVERSEAS') {
    let advice;
    if (realRate <= 0) advice = { tone: 'ok', text: '美债实际利率低位，海外权益环境偏友好' };
    else if (realRate >= 2) advice = { tone: 'warn', text: '美债实际利率高位，海外权益估值承压，宜控制仓位' };
    else advice = { tone: 'accent', text: '美债实际利率中性，海外权益维持现有配置' };
    if (Number.isFinite(usSpread) && usSpread < 0) {
      advice = { tone: 'warn', text: `${advice.text}；美债曲线倒挂，警惕风险` };
    }
    return advice;
  }

  return null; // EQUITY 及未知类型无宏观方向卡
}

/**
 * 估值分位分级：percentile ≤ 30 → '低估'（down）；≥ 70 → '高估'（warn）；其余 → '正常'（flat）。
 * 非法分位返回 null。
 */
export function gradeValuationPercentile(percentile) {
  if (!Number.isFinite(percentile)) return null;
  if (percentile <= 30) return { label: '低估', tone: 'down' };
  if (percentile >= 70) return { label: '高估', tone: 'warn' };
  return { label: '正常', tone: 'flat' };
}

/**
 * 估值水平：当前值在历史序列中的分位 + 分级。
 * percentile = 序列中 ≤ 当前值的样本数 / 样本总数 × 100
 * @param {number[]} values 历史样本（非法值自动过滤）
 * @param {number} current 当前值（缺省取序列最后一项）
 * @param {{invert?: boolean}} opts invert=true：分位取反。用于债券收益率口径：
 *   收益率越低 = 债券越贵 = 估值分位越高（100 − 原分位）
 * - 分级阈值见 gradeValuationPercentile
 * - 有效样本 < 20 条或当前值非法 → null（界面不显示标签）
 */
export function computeValuationLevel(values, current = null, opts = {}) {
  const list = (Array.isArray(values) ? values : []).map(num).filter((v) => v > EPS);
  if (list.length < 20) return null;

  const currentVal = Number.isFinite(current) && current > EPS ? current : list[list.length - 1];
  if (!(currentVal > EPS)) return null;

  const belowOrEqual = list.filter((v) => v <= currentVal + EPS).length;
  let percentile = (belowOrEqual / list.length) * 100;
  if (opts && opts.invert) percentile = 100 - percentile;

  const grade = gradeValuationPercentile(percentile);
  return grade ? { percentile, ...grade } : null;
}

/**
 * 计算资产配置分析。
 * 口径：统一用 marketValue = shares * currentNav 做占比，无持仓（shares=0）不计入分母。
 * 返回各分类别的实际占比、目标占比、偏差，以及未分类基金。
 */
export function computeAllocation(state, metricsMap) {
  const categories = state.categories || [];
  const funds = state.funds || [];

  // 按类别聚合市值
  const byCategory = new Map();
  let totalMarketValue = 0;
  const uncategorizedFunds = [];

  for (const fund of funds) {
    const metrics = metricsMap.get(fund.id);
    if (!metrics) continue;
    const mv = metrics.marketValue;
    // 只有有持仓的才计入
    if (metrics.position.shares <= EPS || mv <= EPS) continue;
    totalMarketValue += mv;

    const cat = (fund.category || '').trim();
    if (!cat) {
      uncategorizedFunds.push({ fund, marketValue: mv });
    } else {
      const entry = byCategory.get(cat) || { name: cat, marketValue: 0, fundCount: 0, funds: [] };
      entry.marketValue += mv;
      entry.fundCount += 1;
      entry.funds.push({ fund, marketValue: mv });
      byCategory.set(cat, entry);
    }
  }

  // 合并用户配置的 categories 和实际出现的 category
  const result = categories.map((config) => {
    const actual = byCategory.get(config.name);
    const actualValue = actual ? actual.marketValue : 0;
    const actualPct = totalMarketValue > EPS ? (actualValue / totalMarketValue) * 100 : 0;
    const targetPct = num(config.targetPct);
    const deviation = actualPct - targetPct; // 正=超配，负=低配
    // 再平衡金额：达到目标占比需要的调仓额。正=需买入，负=需卖出
    const targetValue = (targetPct / 100) * totalMarketValue;
    const adjustAmount = targetValue - actualValue;
    return {
      name: config.name,
      targetPct,
      actualValue,
      actualPct,
      deviation,
      adjustAmount,
      fundCount: actual ? actual.fundCount : 0,
      funds: actual ? actual.funds : []
    };
  });

  // 未配置目标的类别排在用户配置的类别之后，其余保持用户自定义顺序（配置页可拖动调整）
  const configuredNames = new Set(categories.map((c) => c.name));
  for (const [name, actual] of byCategory) {
    if (!configuredNames.has(name)) {
      const actualPct = totalMarketValue > EPS ? (actual.marketValue / totalMarketValue) * 100 : 0;
      result.push({
        name,
        targetPct: 0,
        actualValue: actual.marketValue,
        actualPct,
        deviation: actualPct,
        fundCount: actual.fundCount,
        funds: actual.funds,
        unconfigured: true
      });
    }
  }

  // 排序保持用户自定义顺序：categories.map 的顺序在前，未配置目标的类别追加在后。
  // 占比行、饼图总览、图例均按此顺序展示（配置页「自定义分类」支持上下移动调整）。

  const uncategorizedValue = uncategorizedFunds.reduce((sum, item) => sum + item.marketValue, 0);
  const uncategorizedPct = totalMarketValue > EPS ? (uncategorizedValue / totalMarketValue) * 100 : 0;
  const configuredTargetTotal = categories.reduce((sum, c) => sum + num(c.targetPct), 0);

  return {
    totalMarketValue,
    configuredTargetTotal,
    categories: result,
    uncategorizedFunds,
    uncategorizedValue,
    uncategorizedPct
  };
}

/** 资产大类定义（权益 / 债券 / 黄金） */
export const ASSET_CLASSES = Object.freeze([
  { key: 'EQUITY', label: '权益' },
  { key: 'BOND', label: '债券' },
  { key: 'GOLD', label: '黄金' }
]);

export const DEFAULT_ASSET_TARGETS = Object.freeze({ equity: 60, bond: 30, gold: 10 });

/**
 * 三资产预置分配方案（宏观指标驱动自动切换）。
 * 目标比例完全由 recommendAssetScheme 决定，不支持手动自定义。
 */
export const ASSET_SCHEMES = Object.freeze([
  { key: 'aggressive', label: '进攻', targets: { equity: 70, bond: 20, gold: 10 } },
  { key: 'balanced', label: '平衡', targets: { equity: 60, bond: 30, gold: 10 } },
  { key: 'goldHedge', label: '偏金', targets: { equity: 55, bond: 25, gold: 20 } },
  { key: 'defensive', label: '防守', targets: { equity: 40, bond: 40, gold: 20 } }
]);

/**
 * 根据宏观指标推荐三资产方案（纯函数，规则与宏观页方向速览一致）。
 * 优先级：美债曲线倒挂 / 股债分位低位 → 防守；分位高位 → 进攻；
 * 实际利率 ≤0 → 偏金；其余 → 平衡。宏观数据缺失 → 平衡兜底。
 */
export function recommendAssetScheme(macro) {
  const eb = macro && macro.equityBond;
  const percentile = eb && Number.isFinite(eb.ratioPercentile) ? eb.ratioPercentile : null;
  const usBp = macro && Number.isFinite(macro.usTermSpreadBp) ? macro.usTermSpreadBp : null;
  const realRate = macro && Number.isFinite(macro.usRealRate) ? macro.usRealRate : null;
  const pick = (scheme, reason) => ({ ...scheme, reason });
  if (usBp !== null && usBp < 0) {
    return pick(ASSET_SCHEMES[3], '美债收益率曲线倒挂，衰退风险上升，建议防守配置');
  }
  if (percentile !== null && percentile <= 30) {
    return pick(ASSET_SCHEMES[3], `股债性价比分位低位（${Math.round(percentile)}%），债券相对更优，建议防守配置`);
  }
  if (percentile !== null && percentile >= 70) {
    return pick(ASSET_SCHEMES[0], `股债性价比分位高位（${Math.round(percentile)}%），权益吸引力强，建议进攻配置`);
  }
  if (realRate !== null && realRate <= 0) {
    return pick(ASSET_SCHEMES[2], '美国实际利率为负，黄金配置价值上升，建议偏金配置');
  }
  return pick(ASSET_SCHEMES[1], '宏观指标中性，维持均衡配置');
}

/**
 * 三资产再平衡：按 fund.assetClass（EQUITY/BOND/GOLD）聚合市值，
 * 与 settings.assetTargets 目标比例比较，输出实际占比、偏差与调仓金额。
 * 口径与 computeAllocation 一致：无持仓（shares=0 / 市值≤0）的基金不计入。
 * assetTargets 缺失/非法时回退默认值 { equity:60, bond:30, gold:10 }。
 */
export function computeThreeAssetAllocation(state, metricsMap) {
  const funds = state.funds || [];
  const rawTargets = (state.settings && state.settings.assetTargets) || {};
  const targets = {};
  for (const cls of ASSET_CLASSES) {
    const key = cls.key.toLowerCase();
    const value = Number(rawTargets[key]);
    targets[cls.key] = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : DEFAULT_ASSET_TARGETS[key];
  }

  const byClass = new Map(ASSET_CLASSES.map((cls) => [cls.key, []]));
  let totalMarketValue = 0;

  for (const fund of funds) {
    const metrics = metricsMap.get(fund.id);
    if (!metrics) continue;
    const mv = metrics.marketValue;
    if (metrics.position.shares <= EPS || mv <= EPS) continue;
    totalMarketValue += mv;
    const cls = ASSET_CLASSES.some((c) => c.key === fund.assetClass) ? fund.assetClass : 'EQUITY';
    byClass.get(cls).push({ fund, marketValue: mv });
  }

  const classes = ASSET_CLASSES.map((cls) => {
    const items = byClass.get(cls.key);
    const actualValue = items.reduce((sum, item) => sum + item.marketValue, 0);
    const actualPct = totalMarketValue > EPS ? (actualValue / totalMarketValue) * 100 : 0;
    const targetPct = targets[cls.key];
    const deviation = actualPct - targetPct; // 正=超配，负=低配
    const targetValue = (targetPct / 100) * totalMarketValue;
    return {
      key: cls.key,
      label: cls.label,
      targetPct,
      actualValue,
      actualPct,
      deviation,
      adjustAmount: targetValue - actualValue, // 正=需买入，负=需卖出
      fundCount: items.length,
      funds: items
    };
  });

  const targetTotal = Object.values(targets).reduce((sum, v) => sum + v, 0);

  return {
    totalMarketValue,
    classes,
    targetTotal,
    targetTotalOk: Math.abs(targetTotal - 100) < 0.01
  };
}

/**
 * 解析批量导入文本。极致精简格式：每行 3 列「代码,持仓金额,持仓收益率」。
 * - 分隔符支持半角逗号、中文逗号、制表符（可直接从 Excel 复制粘贴）
 * - 首行若是表头（首格不是 6 位数字）自动跳过
 * - 「#」或「//」开头的行视为注释
 * - 收益率可省略，省略时按 0 处理；支持负数（亏损）
 * 返回 { rows, errors }，rows 内同代码去重（保留最后一次出现）
 */
export function parseBatchText(text) {
  const rows = [];
  const errors = [];
  const lines = String(text || '').split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;

    const lineNo = idx + 1;
    const cells = line.split(/[,\t，、]/).map((c) => c.trim());
    const firstCell = cells[0] || '';

    // 表头行：仅在首格包含非数字字符（如「代码」「code」）时跳过
    if (rows.length === 0 && errors.length === 0 && firstCell !== '' && /[^\d\s]/.test(firstCell)) return;

    const code = firstCell;
    if (!/^\d{6}$/.test(code)) {
      errors.push({ lineNo, code, reason: '代码必须是 6 位数字' });
      return;
    }

    const amount = Number(cells[1]);
    if (!Number.isFinite(amount) || amount <= 0) {
      errors.push({ lineNo, code, reason: '持仓金额必须大于 0' });
      return;
    }

    let returnPct = 0;
    if (cells.length >= 3 && cells[2] !== '') {
      returnPct = Number(cells[2]);
      if (!Number.isFinite(returnPct)) {
        errors.push({ lineNo, code, reason: `收益率「${cells[2]}」不是数字` });
        return;
      }
    }

    rows.push({ code, amount, returnPct, lineNo });
  });

  // 同代码去重，保留最后一行
  const byCode = new Map();
  for (const row of rows) byCode.set(row.code, row);

  return { rows: [...byCode.values()], errors };
}

/**
 * 权益曲线 → 风险收益指标（纯函数，供回测与参数寻优排序用）：
 * - 年化收益：按 252 交易日折算（期末权益 ≤ 0 兜底 -100%）
 * - 夏普：日收益均值/标准差 × √252（波动为 0 → 0）
 * - Calmar：年化收益 / 最大回撤%（回撤为 0 → 0）
 */
function computeEquityPerformance(equityHistory, maxDrawdownPct) {
  const initial = equityHistory[0] || 0;
  const final = equityHistory[equityHistory.length - 1] || 0;
  const n = equityHistory.length - 1;
  const totalReturn = initial > 0 ? final / initial - 1 : 0;
  let annualizedReturnPct = 0;
  if (initial > 0 && final > 0 && n > 0 && totalReturn > -1) {
    annualizedReturnPct = (Math.pow(final / initial, 252 / n) - 1) * 100;
  } else if (totalReturn <= -1) {
    annualizedReturnPct = -100;
  }
  const rets = [];
  for (let i = 1; i < equityHistory.length; i++) {
    if (equityHistory[i - 1] > EPS) rets.push(equityHistory[i] / equityHistory[i - 1] - 1);
  }
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const variance = rets.length ? rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length : 0;
  const sd = Math.sqrt(variance);
  const sharpe = sd > 1e-12 ? (mean / sd) * Math.sqrt(252) : 0;
  const calmar = maxDrawdownPct > EPS ? annualizedReturnPct / maxDrawdownPct : 0;
  return { annualizedReturnPct, sharpe, calmar };
}

/**
 * 策略回测：用基金本地净值快照（[{date,nav}]，升序）回放预设策略自动执行效果。
 * 回放口径（与 computeFundMetrics 对齐）：
 * - 首日按收盘净值全仓买入 initialAmount（底仓语义，tierAnchor = 首日买入价）
 * - 逐日按 trailing > stop > takeProfit > add 链序处理：
 *   移动止盈（armed 且回撤达标 → 清余仓离场）；止损（清仓离场）；
 *   止盈（每周期按 takeProfitSellRatio% 卖份额，净值回落至止盈线下方重置）；
 *   补仓（未执行档位 nav ≤ anchor×(1−dropPct) → 买入 tier.amount，成本换锚）
 * - 分红再投（cumNav 口径）：相邻两点 cumNav 均有效时，div = ΔLJJZ − Δ单位净值，
 *   div > DIVIDEND_MIN_DIV 视为分红事件，按当日净值再投入（份额增加、平均成本摊薄、invested 不变）；
 *   任一点缺 cumNav（本地快照/旧数据）该段不建模
 * - buyHoldReturnPct 优先累计净值口径（首末两点 cumNav 均有效），否则回退单位净值
 * - maxDrawdown 基于「市值+现金」账户总权益曲线
 * - range 可选时间段过滤：{ startDate, endDate }（YYYY-MM-DD，可只传其一），截取后样本 < 20 → ok:false
 * 有效样本（nav>0）< 20 → { ok:false, reason }；纯函数，脏数据过滤不抛错。
 */
export function backtestStrategy(navHistory, strategy, initialAmount = 10000, range = null) {
  // 传入方案对象清洗到工厂默认之上（部分字段/脏数据兜底），null → 全局默认
  strategy = sanitizeStrategyCustom(strategy) || cloneDefaultStrategy();
  let series = (Array.isArray(navHistory) ? navHistory : [])
    .map((p) => ({
      date: String((p && p.date) || ''),
      nav: Number(p && p.nav),
      cumNav: Number(p && p.cumNav)
    }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.nav) && p.nav > 0)
    .map((p) => (Number.isFinite(p.cumNav) && p.cumNav > 0 ? p : { date: p.date, nav: p.nav }));
  // 时间段过滤（升序序列，按字符串日期比较即可）：startDate/endDate 任一合法即生效
  const startDate = range && /^\d{4}-\d{2}-\d{2}$/.test(String(range.startDate || '')) ? String(range.startDate) : '';
  const endDate = range && /^\d{4}-\d{2}-\d{2}$/.test(String(range.endDate || '')) ? String(range.endDate) : '';
  if (startDate) series = series.filter((p) => p.date >= startDate);
  if (endDate) series = series.filter((p) => p.date <= endDate);
  if (series.length < 20) {
    return { ok: false, reason: startDate || endDate ? '所选时间段内净值样本不足 20 天，暂无法回测' : '净值样本不足 20 天，暂无法回测' };
  }

  const firstNav = series[0].nav;
  let shares = initialAmount / firstNav;
  let cash = 0;
  let invested = initialAmount;
  let tierAnchor = firstNav;
  let avgCost = firstNav;
  let peak = firstNav;
  let peakEquity = initialAmount;
  let takeProfitSold = false;
  let closed = false; // 止损/移动止盈清仓后不再交易
  const tierState = (strategy.addTiers || []).map(() => false);
  const counts = { stopLoss: 0, takeProfit: 0, trailing: 0, addBuys: 0, dividends: 0 };
  let addTotalAmount = 0;
  let dividendTotal = 0;
  let maxDrawdownPct = 0;
  const equityHistory = [initialAmount]; // 权益曲线（bar0 = 初始资金），用于年化/夏普/Calmar

  const stopLossNav = () => avgCost * (1 - strategy.stopLossPct / 100);
  const takeProfitNav = () => avgCost * (1 + strategy.takeProfitPct / 100);

  for (let i = 1; i < series.length; i++) {
    const { nav } = series[i];

    // 分红再投：div = Δ累计净值 − Δ单位净值（> DIVIDEND_MIN_DIV 视为分红），
    // 分红金额按当日净值再投入（份额增加、平均成本摊薄、invested 不变，不计入 tradeCount）
    const prevPoint = series[i - 1];
    if (shares > EPS && Number.isFinite(prevPoint.cumNav) && Number.isFinite(series[i].cumNav)) {
      const div = series[i].cumNav - prevPoint.cumNav - (nav - prevPoint.nav);
      if (div > DIVIDEND_MIN_DIV) {
        const reinvestAmount = shares * div;
        const buyShares = reinvestAmount / nav;
        avgCost = (avgCost * shares) / (shares + buyShares);
        shares += buyShares;
        counts.dividends += 1;
        dividendTotal += reinvestAmount;
      }
    }

    if (!closed && shares > EPS) {
      // 移动止盈：峰值达到止盈线后，回撤达标清余仓
      const armed = peak >= takeProfitNav() - EPS;
      const trailingNav = peak * (1 - strategy.trailingStopPct / 100);
      if (armed && nav <= trailingNav + EPS) {
        cash += shares * nav;
        counts.trailing += 1;
        shares = 0;
        closed = true;
      } else if (nav <= stopLossNav() + EPS) {
        // 止损：一次性清仓
        cash += shares * nav;
        counts.stopLoss += 1;
        shares = 0;
        closed = true;
      } else if (nav >= takeProfitNav() - EPS && !takeProfitSold) {
        // 止盈：按预设比例卖出份额，成本按平均成本结转
        const sellShares = shares * (strategy.takeProfitSellRatio / 100);
        cash += sellShares * nav;
        shares -= sellShares;
        counts.takeProfit += 1;
        takeProfitSold = true;
      }
    }

    // 补仓：仅在持仓状态下执行（清仓后不再买回）
    if (!closed && shares > EPS) {
      (strategy.addTiers || []).forEach((tier, index) => {
        if (tierState[index]) return;
        const triggerNav = tierAnchor * (1 - tier.dropPct / 100);
        if (nav <= triggerNav + EPS) {
          tierState[index] = true;
          const buyShares = tier.amount / nav;
          avgCost = (avgCost * shares + tier.amount) / (shares + buyShares);
          shares += buyShares;
          invested += tier.amount;
          addTotalAmount += tier.amount;
          counts.addBuys += 1;
        }
      });
    }

    if (!closed && shares > EPS) peak = Math.max(peak, nav);
    // 止盈周期重置：净值回落至止盈线下方后才允许下一轮止盈（当日触发不算）
    if (nav < takeProfitNav() - EPS) takeProfitSold = false;

    // 账户总权益回撤
    const equity = shares * nav + cash;
    equityHistory.push(equity);
    peakEquity = Math.max(peakEquity, equity);
    if (peakEquity > EPS) {
      maxDrawdownPct = Math.max(maxDrawdownPct, ((peakEquity - equity) / peakEquity) * 100);
    }
  }

  const lastNav = series[series.length - 1].nav;
  const finalMarketValue = shares * lastNav;
  const perf = computeEquityPerformance(equityHistory, maxDrawdownPct);
  // 买入持有：首末两点 cumNav 均有效 → 累计净值口径（分红不丢），否则单位净值口径
  const firstCum = series[0].cumNav;
  const lastCum = series[series.length - 1].cumNav;
  const buyHoldReturnPct = Number.isFinite(firstCum) && Number.isFinite(lastCum)
    ? (lastCum / firstCum - 1) * 100
    : (lastNav / firstNav - 1) * 100;
  return {
    ok: true,
    sampleSize: series.length,
    startDate: series[0].date,
    endDate: series[series.length - 1].date,
    initialAmount,
    totalInvested: invested,
    finalMarketValue,
    finalCash: cash,
    finalAvgCost: shares > EPS ? avgCost : 0,
    totalReturnPct: ((finalMarketValue + cash - invested) / invested) * 100,
    buyHoldReturnPct,
    maxDrawdownPct,
    annualizedReturnPct: perf.annualizedReturnPct,
    sharpe: perf.sharpe,
    calmar: perf.calmar,
    counts,
    tradeCount: counts.stopLoss + counts.takeProfit + counts.trailing + counts.addBuys,
    addTotalAmount,
    dividendTotal
  };
}

/** 参数寻优粗搜网格：止损 / 止盈 / 止盈卖出比 / 移动止盈回撤 */
export const OPTIMIZER_GRID = Object.freeze({
  stopLossPct: [8, 10, 12, 15],
  takeProfitPct: [15, 20, 25, 30],
  takeProfitSellRatio: [30, 40, 50, 60],
  trailingStopPct: [6, 8, 10]
});

/**
 * 参数寻优补仓档位粗搜预设（仅跌幅，金额固定 FIXED_ADD_AMOUNTS，跌幅严格递增）：
 * 浅跌幅 / 默认三档 / 深跌幅 / 极深三档
 */
export const OPTIMIZER_TIER_DROPS = Object.freeze([
  Object.freeze([4, 8, 12]),
  Object.freeze([5, 10, 15]),
  Object.freeze([8, 14, 20]),
  Object.freeze([12, 18, 25])
]);

/** 固定金额档位构造（纯函数）：drops → [{dropPct, amount}]，金额按 FIXED_ADD_AMOUNTS 对位取值 */
export function buildFixedTiers(drops) {
  return (Array.isArray(drops) ? drops : [])
    .slice(0, FIXED_ADD_AMOUNTS.length)
    .map((dropPct, i) => ({ dropPct, amount: FIXED_ADD_AMOUNTS[i] }));
}

export const OPTIMIZER_TOP_N = 5;

/** walk-forward 分段数（净值样本不足 3×20 点时退化为单窗口评估） */
export const OPTIMIZER_WF_SEGMENTS = 3;

/** 粗搜进入细搜（邻域搜索）的候选数 */
export const OPTIMIZER_STAGE1_KEEP = 6;

/** 波动率归一基准：年化波动率 20%（典型权益基金水平）对应缩放系数 1 */
export const OPTIMIZER_VOL_BASELINE = 20;

/** 波动率缩放系数上下限（防极端序列把网格推到无意义区间） */
export const OPTIMIZER_VOL_SCALE_LIMITS = Object.freeze({ min: 0.5, max: 2 });

/**
 * 年化波动率%（纯函数）：日简单收益率标准差 × √252 × 100。
 * 有效收益样本 < 20 → null（寻优时不归一，缩放系数取 1）。
 */
export function computeAnnualVolPct(series) {
  const list = Array.isArray(series) ? series : [];
  const rets = [];
  for (let i = 1; i < list.length; i++) {
    const prev = num(list[i - 1] && list[i - 1].nav);
    const curr = num(list[i] && list[i].nav);
    if (prev > EPS && curr > EPS) rets.push(curr / prev - 1);
  }
  if (rets.length < 20) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  return Math.sqrt(Math.max(variance, 0)) * Math.sqrt(252) * 100;
}

/**
 * 评分权重（分段得分 = Calmar + 超额收益 − 换手惩罚 − 软回撤惩罚）：
 * - excessReturn：每 1% 超额收益（相对买入持有）加 0.01 分
 * - turnover：每 1 次/交易日 换手扣 20 分（实际量级 0.005~0.03 → 0.1~0.6 分）
 * - drawdown：回撤每超限 1% 扣 0.03 分（软惩罚，不硬剔除）
 */
export const OPTIMIZER_WEIGHTS = Object.freeze({
  excessReturn: 1,
  turnover: 20,
  drawdown: 3
});

/**
 * 单段评分（纯函数）：把一段回测结果折算为可比标量分。
 * - 超额收益：totalReturnPct − buyHoldReturnPct（剔除市场本身涨跌，只奖励策略带来的增量）
 * - 换手惩罚：tradeCount / sampleSize（次/日），高换手在零费率回测下被系统性偏爱，需抑制
 * - 软回撤惩罚：max(0, 最大回撤 − 阈值)，替代旧版硬过滤（避免 29.9% 与 30.1% 一刀切）
 * 回测结果非法 → null。
 */
export function computeOptimizerScore(result, drawdownLimit = 30, weights = OPTIMIZER_WEIGHTS) {
  if (!result || !result.ok) return null;
  const excess = (result.totalReturnPct - result.buyHoldReturnPct) / 100;
  const turnover = result.sampleSize > 0 ? result.tradeCount / result.sampleSize : 0;
  const ddExcess = Math.max(0, (result.maxDrawdownPct || 0) - drawdownLimit) / 100;
  const calmar = Number.isFinite(result.calmar) ? result.calmar : -Infinity;
  return (
    calmar +
    weights.excessReturn * excess -
    weights.turnover * turnover -
    weights.drawdown * ddExcess
  );
}

/**
 * walk-forward 分段（纯函数）：把升序净值序列均分为连续 segments 段，
 * 每段独立回测（各自首日建仓），用于稳健评分。样本不足 segments×20 点 → 单段（整段）。
 */
export function splitWalkForwardSeries(series, segments = OPTIMIZER_WF_SEGMENTS) {
  const list = Array.isArray(series) ? series : [];
  const total = list.length;
  if (!Number.isInteger(segments) || segments < 2 || total < segments * 20) return [list];
  const size = Math.floor(total / segments);
  const out = [];
  for (let i = 0; i < segments; i++) {
    const start = i * size;
    const end = i === segments - 1 ? total : start + size;
    out.push(list.slice(start, end));
  }
  return out;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 参数寻优（纯函数，目标函数 = backtestStrategy），三步：
 * 1. walk-forward 分段：净值序列均分为 OPTIMIZER_WF_SEGMENTS 段（不足则单窗口），
 *    每段独立回测得分（computeOptimizerScore），组合稳健分 = 分段得分中位数（抗过拟合：
 *    只赢一段行情的参数无法胜出），并列时按最差段得分降序。
 * 2. 两阶段搜索（阈值类参数按波动率归一缩放；补仓金额固定，仅搜索档位跌幅）：
 *    - 波动率归一：scale = clamp(年化波动率 / OPTIMIZER_VOL_BASELINE, 0.5, 2)，
 *      止损/止盈/移动止盈网格与补仓档位跌幅 ×scale（四舍五入到 0.5）；卖出比为份额比例不缩放；
 *      年化波动率无法计算（收益样本 <20）→ scale = 1（不归一）
 *    - 粗搜：归一后网格（192 组）× 补仓档位跌幅预设（OPTIMIZER_TIER_DROPS，金额固定）
 *    - 细搜：粗搜 top-K（OPTIMIZER_STAGE1_KEEP）的标量网格邻域（±1 档）+ 档位跌幅 ±1
 *      （保持严格递增），按参数 JSON 去重
 * 3. 稳健分降序取 top-N，候选展示指标 = 全窗口回测（score/segScores 为分段稳健口径）。
 * - 回撤约束为软惩罚（评分内扣分），不再硬剔除，relaxed 语义移除
 * - 不含交易费率建模（明确范围外）；分红按累计净值口径再投入（相邻点缺 cumNav 的段落不建模）
 * @returns {ok, reason?, drawdownLimit, volatility:{annualPct, scale}, walkForward:{segments}, candidates, totalCombos}
 */
export function optimizeStrategyParams(navHistory, range = null, options = {}) {
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : OPTIMIZER_TOP_N;
  const drawdownLimit = Number.isFinite(options.maxDrawdownLimit) ? options.maxDrawdownLimit : 30;
  const weights = OPTIMIZER_WEIGHTS;
  const base = cloneDefaultStrategy();

  // 净值序列清洗 + range 截取（与 backtestStrategy 同口径，cumNav 随点带入分段回测）
  let series = (Array.isArray(navHistory) ? navHistory : [])
    .map((p) => ({
      date: String((p && p.date) || ''),
      nav: Number(p && p.nav),
      cumNav: Number(p && p.cumNav)
    }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.nav) && p.nav > 0)
    .map((p) => (Number.isFinite(p.cumNav) && p.cumNav > 0 ? p : { date: p.date, nav: p.nav }));
  const startDate = range && /^\d{4}-\d{2}-\d{2}$/.test(String(range.startDate || '')) ? String(range.startDate) : '';
  const endDate = range && /^\d{4}-\d{2}-\d{2}$/.test(String(range.endDate || '')) ? String(range.endDate) : '';
  if (startDate) series = series.filter((p) => p.date >= startDate);
  if (endDate) series = series.filter((p) => p.date <= endDate);
  if (series.length < 20) {
    return {
      ok: false,
      reason: startDate || endDate ? '所选时间段内净值样本不足 20 天，暂无法寻优' : '净值样本不足 20 天，暂无法寻优'
    };
  }

  const segments = splitWalkForwardSeries(series, OPTIMIZER_WF_SEGMENTS);

  // 波动率归一：阈值类参数网格与档位跌幅按年化波动率相对基准缩放
  const volPct = computeAnnualVolPct(series);
  const volScale = volPct === null
    ? 1
    : Math.min(
        OPTIMIZER_VOL_SCALE_LIMITS.max,
        Math.max(OPTIMIZER_VOL_SCALE_LIMITS.min, volPct / OPTIMIZER_VOL_BASELINE)
      );
  const roundHalf = (v) => Math.round(v * volScale * 2) / 2;
  const grid = {
    stopLossPct: OPTIMIZER_GRID.stopLossPct.map(roundHalf),
    takeProfitPct: OPTIMIZER_GRID.takeProfitPct.map(roundHalf),
    takeProfitSellRatio: OPTIMIZER_GRID.takeProfitSellRatio, // 份额比例，不随波动率缩放
    trailingStopPct: OPTIMIZER_GRID.trailingStopPct.map(roundHalf)
  };
  const tierPresets = OPTIMIZER_TIER_DROPS.map((drops) =>
    buildFixedTiers(drops.map(roundHalf))
  );

  const pool = new Map(); // paramsKey → { params, robustScore, minScore, segScores }
  let evaluated = 0;
  const evaluate = (params) => {
    const key = JSON.stringify(params);
    if (pool.has(key)) return;
    const segScores = [];
    for (const seg of segments) {
      const r = backtestStrategy(seg, params, 10000);
      if (!r.ok) return;
      const s = computeOptimizerScore(r, drawdownLimit, weights);
      if (s === null || !Number.isFinite(s)) return;
      segScores.push(s);
    }
    evaluated += 1;
    pool.set(key, {
      params,
      robustScore: median(segScores),
      minScore: Math.min(...segScores),
      segScores
    });
  };
  const byScore = (a, b) => (b.robustScore - a.robustScore) || (b.minScore - a.minScore);

  // 阶段一：粗搜（归一后 4 参数网格 × 补仓档位预设）
  for (const preset of tierPresets) {
    for (const stopLossPct of grid.stopLossPct) {
      for (const takeProfitPct of grid.takeProfitPct) {
        for (const takeProfitSellRatio of grid.takeProfitSellRatio) {
          for (const trailingStopPct of grid.trailingStopPct) {
            evaluate({
              ...base,
              stopLossPct,
              takeProfitPct,
              takeProfitSellRatio,
              trailingStopPct,
              addTiers: preset.map((t) => ({ ...t }))
            });
          }
        }
      }
    }
  }

  // 阶段二：细搜（粗搜 top-K 的标量网格邻域 + 档位跌幅 ±1，保持严格递增；金额固定不变）
  const stage1Top = [...pool.values()].sort(byScore).slice(0, OPTIMIZER_STAGE1_KEEP);
  for (const cand of stage1Top) {
    for (const field of ['stopLossPct', 'takeProfitPct', 'takeProfitSellRatio', 'trailingStopPct']) {
      const values = grid[field];
      const idx = values.indexOf(cand.params[field]);
      if (idx === -1) continue;
      for (const j of [idx - 1, idx + 1]) {
        if (j < 0 || j >= values.length) continue;
        evaluate({ ...cand.params, [field]: values[j], addTiers: cand.params.addTiers.map((t) => ({ ...t })) });
      }
    }
    const drops = cand.params.addTiers.map((t) => t.dropPct);
    for (let i = 0; i < drops.length; i++) {
      for (const delta of [-1, 1]) {
        const nd = drops.slice();
        nd[i] = nd[i] + delta;
        if (nd[i] < 1) continue;
        if (i > 0 && nd[i] <= nd[i - 1]) continue;
        if (i < nd.length - 1 && nd[i] >= nd[i + 1]) continue;
        evaluate({ ...cand.params, addTiers: buildFixedTiers(nd) });
      }
    }
  }

  const ranked = [...pool.values()].sort(byScore);
  if (ranked.length === 0) {
    return { ok: false, reason: '净值样本不足 20 天，暂无法寻优' };
  }
  const candidates = ranked
    .slice(0, topN)
    .map((c) => {
      const full = backtestStrategy(series, c.params, 10000);
      if (!full.ok) return null;
      return {
        params: c.params,
        score: c.robustScore,
        segScores: c.segScores,
        totalReturnPct: full.totalReturnPct,
        buyHoldReturnPct: full.buyHoldReturnPct,
        excessReturnPct: full.totalReturnPct - full.buyHoldReturnPct,
        maxDrawdownPct: full.maxDrawdownPct,
        annualizedReturnPct: full.annualizedReturnPct,
        sharpe: full.sharpe,
        calmar: full.calmar,
        counts: full.counts,
        tradeCount: full.tradeCount,
        turnover: full.sampleSize > 0 ? full.tradeCount / full.sampleSize : 0,
        sampleSize: full.sampleSize,
        startDate: full.startDate,
        endDate: full.endDate
      };
    })
    .filter(Boolean);
  return {
    ok: true,
    drawdownLimit,
    volatility: { annualPct: volPct === null ? null : volPct, scale: volScale },
    walkForward: { segments: segments.length },
    candidates,
    totalCombos: evaluated
  };
}

/**
 * 目标净值与观察基准（详情页「目标与观察」卡，纯函数）：
 * - 目标净值来自 targetBase（所选日期解析出的 {date, nav}）；旧数据仅有手输 targetNav 时回退（无日期）
 * - targetGapPct：距离目标净值的百分比差距 = (targetNav / 当前净值 − 1) × 100，
 *   正 = 目标在上方（还需上涨），负 = 当前已超过目标
 * - watchChangePct：当前净值相对观察基准的涨跌 = (当前净值 / 基准净值 − 1) × 100
 * 未设置 / 数据无效 → null（界面显示「—」）。
 */
export function computeFundTargets(fund) {
  const nav = num(fund && fund.nav);
  // 目标：优先按日期解析的 targetBase，旧版手输 targetNav 回退（无日期）
  const tBase = fund && fund.targetBase && typeof fund.targetBase === 'object' ? fund.targetBase : null;
  const tBaseNav = num(tBase && tBase.nav);
  const tBaseDate = tBase && typeof tBase.date === 'string' ? tBase.date : '';
  const legacyNav = num(fund && fund.targetNav);
  const targetNav = tBaseNav > EPS ? tBaseNav : legacyNav > EPS ? legacyNav : 0;
  const targetDate =
    tBaseNav > EPS && /^\d{4}-\d{2}-\d{2}$/.test(tBaseDate) ? tBaseDate : '';
  const base = fund && fund.watchBase && typeof fund.watchBase === 'object' ? fund.watchBase : null;
  const baseNav = num(base && base.nav);
  const baseDate = base && typeof base.date === 'string' ? base.date : '';
  return {
    targetNav: targetNav > EPS ? targetNav : 0,
    targetDate,
    // 距离目标（相对当前净值）：正 = 目标在上方还需上涨，负 = 已超过
    targetGapPct: targetNav > EPS && nav > EPS ? (targetNav / nav - 1) * 100 : null,
    // 已超目标的幅度（相对目标净值）：仅 nav > targetNav 时有意义，否则 null
    targetOvershootPct:
      targetNav > EPS && nav > EPS && nav > targetNav ? (nav / targetNav - 1) * 100 : null,
    watchBase: baseNav > EPS && /^\d{4}-\d{2}-\d{2}$/.test(baseDate) ? { date: baseDate, nav: baseNav } : null,
    watchChangePct: baseNav > EPS && nav > EPS ? (nav / baseNav - 1) * 100 : null
  };
}

/**
 * 观察基准净值解析（纯函数）：取所选日期或其之前最近一个有净值记录的交易日。
 * 仅限本地已有净值记录（navHistory / fund.navDate 恰为所选日）的日期：
 * - 早于全部记录、或晚于最新净值日（尚无净值）→ null（由调用方提示）
 */
export function resolveWatchBaseNav(fund, dateStr) {
  if (!dateStr || !fund) return null;
  const date = String(dateStr);
  const history = (Array.isArray(fund.navHistory) ? fund.navHistory : [])
    .filter((h) => h && h.date && num(h.nav) > 0)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  // 上界：最新净值日（navDate 与历史末条取较大者，防御脏数据）；所选日期晚于上界 → 尚无净值，拒绝
  const lastHistory = history.length ? String(history[history.length - 1].date) : '';
  const latestDate =
    [String(fund.navDate || ''), lastHistory]
      .filter(Boolean)
      .sort()
      .pop() || '';
  if (latestDate && date > latestDate) return null;
  const hit = history.filter((h) => String(h.date) <= date).pop();
  if (hit) return { date: String(hit.date), nav: num(hit.nav) };
  if (fund.navDate === date && num(fund.nav) > EPS) return { date, nav: num(fund.nav) };
  return null;
}

/** 持仓区间收益预置：key → 往回天数（自选日期不走此表） */
export const PERIOD_PRESETS = Object.freeze({ W1: 7, M1: 30, M3: 90 });

/**
 * 板块当日涨跌各取前 N（纯函数，市场热力图用）：
 * 输入 = [{ code, name, changePct }]（东财二级行业板块），
 * 输出 = { up: 涨幅降序前 N（仅 >0）, down: 跌幅升序前 N（仅 <0） }。
 * 非有限涨跌幅（停牌等）跳过；空输入返回两个空数组（页面显示空态）。
 */
export function topSectorMovers(rows, limit = 10) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && Number.isFinite(row.changePct));
  if (!list.length) return { up: [], down: [] };
  const up = list
    .filter((row) => row.changePct > 0)
    .sort((a, b) => b.changePct - a.changePct)
    .slice(0, limit);
  const down = list
    .filter((row) => row.changePct < 0)
    .sort((a, b) => a.changePct - b.changePct)
    .slice(0, limit);
  return { up, down };
}

/**
 * 区间起始日解析（纯函数）：
 * - 预设 key（'W1'|'M1'|'M3'）→ N 天前的 ISO 日期
 * - 已是 YYYY-MM-DD（自选日期）→ 原样返回
 * - 非法 → ''（不启用区间）
 */
export function resolvePeriodStartDate(key) {
  if (typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key)) return key;
  const days = PERIOD_PRESETS[key];
  if (!days) return '';
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

/**
 * 区间收益率（持仓页，纯函数）：从起始日（或其之前最近有记录交易日）净值
 * 到当前净值的涨跌幅 = (nav / baseNav − 1) × 100（净值口径，与持仓份额无关）。
 * 复用 resolveWatchBaseNav：起始日早于本地记录 / 晚于最新净值日 / 净值无效 → null。
 */
export function computePeriodReturn(fund, startDate) {
  const start = resolvePeriodStartDate(startDate);
  if (!start) return null;
  const base = resolveWatchBaseNav(fund, start);
  const nav = num(fund && fund.nav);
  if (!base || !(nav > EPS)) return null;
  return { startDate: base.date, baseNav: base.nav, nav, pct: (nav / base.nav - 1) * 100 };
}

/**
 * 区间收益持仓加权汇总（纯函数）：entries = [{ shares, nav, baseNav }]
 * → { gain, base, pct }；gain = Σ shares×(nav−baseNav)，pct = gain / base × 100。
 * shares/nav/baseNav 非正的条目跳过；无有效条目返回 null（不渲染）。
 */
export function computePeriodWeightedReturn(entries) {
  let gain = 0;
  let base = 0;
  let valid = false;
  for (const e of Array.isArray(entries) ? entries : []) {
    const shares = num(e && e.shares);
    const nav = num(e && e.nav);
    const baseNav = num(e && e.baseNav);
    if (!(shares > EPS) || !(nav > EPS) || !(baseNav > EPS)) continue;
    valid = true;
    base += shares * baseNav;
    gain += shares * (nav - baseNav);
  }
  if (!valid || !(base > EPS)) return null;
  return { gain, base, pct: (gain / base) * 100 };
}

/**
 * 历史净值回填合并（纯函数）：把接口回填的净值点并入本地 navHistory。
 * - 按 date 去重（同日 incoming 优先——接口净值视为权威），升序排序
 * - cumNav（累计净值）逐点保留：同日 incoming 合法值优先，缺失沿用已有值（分红信息尽量不丢）
 * - keep 上限截断（默认 730 条，与刷新覆盖口径一致）
 * - 非法点（日期格式错误 / 净值 ≤ 0）直接丢弃
 */
export function mergeNavHistory(existing, incoming, { keep = 730 } = {}) {
  const map = new Map();
  const put = (item) => {
    const date = String((item && item.date) || '');
    const nav = num(item && item.nav);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(nav > 0)) return;
    const prev = map.get(date);
    // cumNav（累计净值）：优先取当前来源的合法值；缺失时沿用已有值（分红信息尽量不丢）
    const rawCum = Number(item && item.cumNav);
    const cum = Number.isFinite(rawCum) && rawCum > 0 ? rawCum : null;
    const cumNav = cum !== null ? cum : (prev && prev.cumNav) || null;
    map.set(date, { nav, cumNav });
  };
  for (const item of Array.isArray(existing) ? existing : []) put(item);
  for (const item of Array.isArray(incoming) ? incoming : []) put(item);
  const merged = Array.from(map.entries())
    .map(([date, v]) => (v.cumNav !== null ? { date, nav: v.nav, cumNav: v.cumNav } : { date, nav: v.nav }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return keep > 0 ? merged.slice(-keep) : merged;
}

/**
 * 净值走势图几何常量（详情页 navChartCard 与触摸命中共用，改动需两处同步）。
 */
export const NAV_CHART_GEO = Object.freeze({ W: 320, H: 110, PX: 6, PY: 12 });

/**
 * 详情页净值走势卡数据：近 30 天净值点（升序）。不足 2 点返回空数组。
 * navChartCard 渲染与触摸命中共用同一口径。
 */
export function navChartPoints(fund) {
  const history = Array.isArray(fund && fund.navHistory) ? fund.navHistory : [];
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const list = history
    .filter((p) => p && p.date && p.date >= cutoff && num(p.nav) > 0)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return list.length >= 2 ? list : [];
}

/**
 * 净值走势图触摸命中（纯函数）：ratio ∈ [0,1]（触点相对图表宽度的比例）
 * → 最近净值点（x 按日期线性映射，非等距）+ cursor 百分比坐标。
 * 返回 { index, date, nav, xPct, yPct }。点数 <2 或输入无效 → null。
 */
export function navChartHit(pts, ratio) {
  const list = (Array.isArray(pts) ? pts : [])
    .map((p) => ({ date: String((p && p.date) || ''), nav: num(p && p.nav) }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && p.nav > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (list.length < 2) return null;
  const r = Math.min(1, Math.max(0, num(ratio)));
  const rFinite = Number.isFinite(r) ? r : 0;

  const { W, H, PX, PY } = NAV_CHART_GEO;
  const t0n = Date.parse(list[0].date);
  const t1n = Date.parse(list[list.length - 1].date);
  if (!Number.isFinite(t0n) || !Number.isFinite(t1n)) return null;
  const span = Math.max(t1n - t0n, 86400000);

  // ratio → viewBox x → 对应时刻 → 最近日期点
  const x = PX + rFinite * (W - 2 * PX);
  const t = t0n + ((x - PX) / (W - 2 * PX)) * span;
  let index = 0;
  let best = Infinity;
  list.forEach((p, i) => {
    const diff = Math.abs(Date.parse(p.date) - t);
    if (diff < best) {
      best = diff;
      index = i;
    }
  });

  const navs = list.map((p) => p.nav);
  let min = Math.min(...navs);
  let max = Math.max(...navs);
  if (max - min < 1e-6) {
    max = min * 1.001 + 0.001;
    min = min * 0.999;
  }
  const hit = list[index];
  const vx = PX + ((Date.parse(hit.date) - t0n) / span) * (W - 2 * PX);
  const vy = PY + (1 - (hit.nav - min) / (max - min)) * (H - 2 * PY);
  return {
    index,
    date: hit.date,
    nav: hit.nav,
    xPct: (vx / W) * 100,
    yPct: (vy / H) * 100
  };
}

/**
 * sparkline 采样：navHistory 尾部 ≤samples 点归一化到 68×24 视口（内缩 1px）。
 * 有效样本（nav>0）< 5 → null；max===min 走水平中线；dir 按首尾涨跌（up/down/flat）。
 * 纯函数，脏数据过滤不抛错。
 */
export function sparklineData(history, samples = 60) {
  const series = (Array.isArray(history) ? history : [])
    .map((p) => (typeof p === 'number' ? p : Number(p && p.nav)))
    .filter((nav) => Number.isFinite(nav) && nav > 0)
    .slice(-samples);
  if (series.length < 5) return null;

  const W = 68;
  const H = 24;
  const PAD = 1;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min;
  const step = span > EPS ? (W - PAD * 2) / (series.length - 1) : 0;
  const points = series
    .map((nav, i) => {
      const x = PAD + step * i;
      const y = span > EPS ? PAD + (1 - (nav - min) / span) * (H - PAD * 2) : H / 2;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  const last = series[series.length - 1];
  const dir = last > series[0] + EPS ? 'up' : last < series[0] - EPS ? 'down' : 'flat';
  return { points, dir };
}
