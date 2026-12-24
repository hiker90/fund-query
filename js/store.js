import {
  DEFAULT_ASSET_TARGETS,
  classifyAssetClass,
  isValidProxyCode,
  num,
  sanitizeStrategyCustom
} from './strategy.js';

const STORAGE_KEY = 'fundpilot.v1';

/** 北京时区（UTC+8）日期键 YYYY-MM-DD（口径同 ui.js::cnDayKey；store 保持零依赖，就地实现） */
function cnDayKeyLocal(ts = Date.now()) {
  const base = Number(ts);
  if (!Number.isFinite(base)) return '';
  const d = new Date(base + (new Date(base).getTimezoneOffset() + 480) * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export const VERSION = 7;

export function uid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 三资产大类合法值（与 strategy.js::ASSET_CLASSES 对齐） */
const ASSET_CLASS_KEYS = ['EQUITY', 'BOND', 'GOLD'];

/** 三资产目标比例清洗：缺失回退默认值，数值钳制 0–100 */
function sanitizeAssetTargets(raw) {
  const targets = { ...DEFAULT_ASSET_TARGETS };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(targets)) {
      const value = Number(raw[key]);
      if (Number.isFinite(value)) targets[key] = Math.min(100, Math.max(0, value));
    }
  }
  return targets;
}

/** 单段定投方案清洗：起始日合法且金额 > 0 才保留 */
function sanitizeSipSegment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const startDate = typeof raw.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.startDate)
    ? raw.startDate
    : '';
  const amount = Number(raw.amount);
  if (!startDate || !Number.isFinite(amount) || amount <= 0) return null;
  const freq = raw.freq === 'WEEKLY' ? 'WEEKLY' : 'DAILY';
  const weekdayRaw = Number(raw.weekday);
  return {
    startDate,
    freq,
    weekday: Number.isInteger(weekdayRaw) && weekdayRaw >= 1 && weekdayRaw <= 5 ? weekdayRaw : 1,
    amount
  };
}

/**
 * 定投计划清洗：非法/空 → null（未启用）。
 * v6 起定投不再逐笔落 trades，改为聚合累计：totalShares/totalAmount/lastDate。
 * v8 起支持分段方案 segments（回溯修改起始日后按新旧方案交叉区间重算）：
 * 旧数据无 segments 时用顶层 freq/weekday/amount/startDate 合成单段（迁移幂等）。
 */
function sanitizeSip(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return null;
  const legacy = sanitizeSipSegment({
    startDate: raw.startDate,
    freq: raw.freq,
    weekday: raw.weekday,
    amount: raw.amount
  });
  const byDate = new Map();
  (Array.isArray(raw.segments) ? raw.segments : []).forEach((item) => {
    const seg = sanitizeSipSegment(item);
    if (seg) byDate.set(seg.startDate, seg);
  });
  let segments = [...byDate.values()].sort((a, b) => a.startDate.localeCompare(b.startDate));
  if (segments.length === 0) {
    if (!legacy) return null;
    segments = [legacy];
  }
  const current = segments[segments.length - 1];
  const totalShares = Number(raw.totalShares);
  const totalAmount = Number(raw.totalAmount);
  const lastDate = typeof raw.lastDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastDate)
    ? raw.lastDate
    : '';
  return {
    enabled: true,
    // 顶层字段与「当前方案」（最后一段）保持一致，便于旧代码/UI 读取
    freq: current.freq,
    weekday: current.weekday,
    amount: current.amount,
    startDate: segments[0].startDate,
    segments,
    totalShares: Number.isFinite(totalShares) && totalShares > 0 ? totalShares : 0,
    totalAmount: Number.isFinite(totalAmount) && totalAmount > 0 ? totalAmount : 0,
    lastDate
  };
}

export function defaultState() {
  return {
    version: VERSION,
    settings: {
      assetTargets: { ...DEFAULT_ASSET_TARGETS }
    },
    categories: [],
    funds: []
  };
}

function sanitizeTrade(trade) {
  if (!trade || typeof trade !== 'object') return null;
  const type = trade.type === 'SELL' ? 'SELL' : 'BUY';
  return {
    id: typeof trade.id === 'string' ? trade.id : uid(),
    type,
    date: typeof trade.date === 'string' && trade.date ? trade.date : '',
    nav: num(trade.nav),
    amount: num(trade.amount),
    shares: num(trade.shares),
    fee: num(trade.fee),
    source: ['ADD', 'SIP', 'MANUAL', 'AUTO', 'CONVERT'].includes(trade.source) ? trade.source : 'BASE',
    tierIndex: Number.isInteger(trade.tierIndex) ? trade.tierIndex : null,
    note: typeof trade.note === 'string' ? trade.note : '',
    closed: Boolean(trade.closed),
    // 净值未更新前的暂存交易：true 时不参与持仓/收益计算，净值到达后结算转正
    pending: Boolean(trade.pending),
    // 份额买入标记：true 时结算按「金额 = 份额 × 净值」（旧数据无此字段 = 按金额买入）
    ...(type === 'BUY' && trade.buyByShares ? { buyByShares: true } : {}),
    // 基金转换：同一 convertId 关联转出/转入两条记录，冗余对手方基金信息便于展示
    ...(trade.source === 'CONVERT' && typeof trade.convertId === 'string' && trade.convertId
      ? {
          convertId: trade.convertId,
          convertFundId: typeof trade.convertFundId === 'string' ? trade.convertFundId : '',
          convertFundCode: typeof trade.convertFundCode === 'string' ? trade.convertFundCode : '',
          convertFundName: typeof trade.convertFundName === 'string' ? trade.convertFundName.slice(0, 40) : ''
        }
      : {}),
    createdAt: num(trade.createdAt) || Date.now()
  };
}

function sanitizeFund(fund, legacyOptimal = null) {
  if (!fund || typeof fund !== 'object') return null;
  let trades = (Array.isArray(fund.trades) ? fund.trades : [])
    .map(sanitizeTrade)
    .filter(Boolean);
  const navHistory = (Array.isArray(fund.navHistory) ? fund.navHistory : [])
    .map((item) => {
      // cumNav（累计净值）可选保留，供回测分红再投口径；缺失/非法不携带
      const cumNav = num(item && item.cumNav);
      const base = { date: String(item && item.date), nav: num(item && item.nav) };
      return Number.isFinite(cumNav) && cumNav > 0 ? { ...base, cumNav } : base;
    })
    .filter((item) => item.date && item.nav > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  // 策略迁移（v7，幂等）：
  // - 覆盖只保留 'NONE'（不启用）；'NORMAL'/'AGGRESSIVE'/'OPTIMAL'/非法字符串 → null（跟随全局默认）
  // - 旧对象型覆盖（最早版本直接存参数对象）→ 转为 strategyCustom（单基金方案），原值清洗到工厂默认之上
  // - 旧 'OPTIMAL' 覆盖 → strategyCustom = 旧 settings.strategies.OPTIMAL（寻优参数不丢失）
  // - fund.strategyCustom 已存在时以它为权威（迁移幂等）
  const rawOverride = fund.strategyOverride;
  const customFromLegacy =
    rawOverride && typeof rawOverride === 'object' && Object.keys(rawOverride).length > 0
      ? sanitizeStrategyCustom(rawOverride)
      : rawOverride === 'OPTIMAL'
        ? sanitizeStrategyCustom(legacyOptimal)
        : null;
  const strategyOverride = rawOverride === 'NONE' ? 'NONE' : null;
  const strategyCustom = sanitizeStrategyCustom(fund.strategyCustom) || customFromLegacy;

  // 资产大类完全由 FTYPE 自动归类（v4 起取消手动指定）：
  // 1. ftype 含「债券」→ BOND；2. ftype 含「黄金」→ GOLD；
  // 3. 原大类为 GOLD 保留（防「指数型-其他」靠 INDEXCODE=AU9999 归类的黄金基金迁移时被打回）；
  // 4. 其余按 classifyAssetClass(ftype)（缺省 EQUITY；手动错标 BOND 的基金会被回正为 EQUITY）
  let assetClass;
  const rawClass = ASSET_CLASS_KEYS.includes(fund.assetClass) ? fund.assetClass : 'EQUITY';
  const ftype = typeof fund.ftype === 'string' ? fund.ftype.trim() : '';
  if (ftype.includes('债券')) assetClass = 'BOND';
  else if (ftype.includes('黄金')) assetClass = 'GOLD';
  else if (rawClass === 'GOLD') assetClass = 'GOLD';
  else assetClass = classifyAssetClass(ftype);

  // 底仓迁移（幂等）：基金没有任何 BASE 买入记录时，尝试从旧版 holdingBase 结构
  // （{ source: 'TRADE'|'PNL', amount, pct, nav, date }）反推生成一条底仓交易，
  // 保证交易明细 / 持仓成本对老数据可见。无法反推（字段缺失/非法）则保持空仓。
  const hasBaseTrade = trades.some((t) => t.type === 'BUY' && t.source === 'BASE');
  if (!hasBaseTrade) {
    const hb = fund.holdingBase && typeof fund.holdingBase === 'object' ? fund.holdingBase : null;
    const hbAmount = num(hb && hb.amount);
    const hbPct = num(hb && hb.pct);
    const hbNav = num(hb && hb.nav);
    if (hb && hbAmount > 0) {
      let baseShares = 0;
      let baseCost = 0;
      let baseNav = 0;
      if ((hb.source || '') === 'PNL') {
        // PNL：amount=当前市值，pct=收益率；成本 = 市值 / (1 + pct%)，份额用 holdingBase.nav 或最新 navHistory
        const navForShares = hbNav > 0 ? hbNav : (navHistory.length ? navHistory[navHistory.length - 1].nav : 0);
        if (navForShares > 0) {
          baseCost = hbAmount / (1 + hbPct / 100);
          baseShares = hbAmount / navForShares;
          baseNav = baseCost / baseShares;
        }
      } else {
        // TRADE：amount=投入本金，nav=成交净值
        if (hbNav > 0) {
          baseCost = hbAmount;
          baseShares = hbAmount / hbNav;
          baseNav = hbNav;
        }
      }
      if (baseShares > 0 && baseNav > 0) {
        trades.push({
          id: uid(),
          type: 'BUY',
          date: typeof hb.date === 'string' && hb.date ? hb.date : (navHistory.length ? navHistory[0].date : ''),
          nav: baseNav,
          amount: baseCost,
          shares: baseShares,
          fee: num(hb.fee),
          source: 'BASE',
          tierIndex: null,
          note: '底仓迁移（holdingBase 反推）',
          closed: false,
          createdAt: Date.now()
        });
      }
    }
  }

  // 定投迁移（幂等）：v5 及以前定投逐笔落 trades（source='SIP'），v6 起聚合到 fund.sip
  // 的 totalShares/totalAmount/lastDate 并从 trades 移除逐笔记录。
  // 停用后转换的聚合 BUY 记录（source='SIP' 且无对应启用计划）保留在 trades 不动。
  if (fund.sip && fund.sip.enabled === true) {
    const sipTrades = trades.filter((t) => t.source === 'SIP');
    if (sipTrades.length > 0) {
      const aggAmount = sipTrades.reduce((sum, t) => sum + num(t.amount), 0);
      const aggShares = sipTrades.reduce((sum, t) => sum + num(t.shares), 0);
      const aggLastDate = sipTrades.reduce((latest, t) => (String(t.date) > latest ? String(t.date) : latest), '');
      const sip = sanitizeSip(fund.sip);
      // trades 为权威（逐笔已发生），聚合字段取两者较大者防重复迁移叠加
      fund.sip = {
        ...sip,
        totalShares: Math.max(sip.totalShares, aggShares),
        totalAmount: Math.max(sip.totalAmount, aggAmount),
        lastDate: aggLastDate > sip.lastDate ? aggLastDate : sip.lastDate
      };
      trades = trades.filter((t) => t.source !== 'SIP');
    } else {
      fund.sip = sanitizeSip(fund.sip);
    }
  } else {
    fund.sip = sanitizeSip(fund.sip);
  }

  return {
    id: typeof fund.id === 'string' && fund.id ? fund.id : uid(),
    code: String(fund.code || '').trim(),
    name: String(fund.name || '').trim(),
    nav: num(fund.nav),
    navDate: typeof fund.navDate === 'string' ? fund.navDate : '',
    navUpdatedAt: num(fund.navUpdatedAt),
    navHistory,
    category: typeof fund.category === 'string' ? fund.category.trim() : '',
    assetClass,
    ftype,
    strategyOverride,
    strategyCustom,
    trades,
    sip: fund.sip,
    tierState: Array.isArray(fund.tierState) ? fund.tierState.map(Boolean) : [],
    logicIntact: fund.logicIntact !== false,
    // 移动止盈峰值（0 = 未初始化）：统计窗口内最高净值，持久化防 navHistory 滚动截断
    peakNav: num(fund.peakNav),
    // 峰值统计开始时间（'' = 默认 max(首次使用应用, 建仓日)）：用户覆盖值
    peakStartDate:
      typeof fund.peakStartDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fund.peakStartDate)
        ? fund.peakStartDate
        : '',
    // 目标净值（0 = 未设置）：旧版手输字段，targetBase 存在时以 targetBase 为权威
    targetNav: num(fund.targetNav),
    // 目标净值来源日期（null = 未设置）：存解析后的目标日期与净值，不依赖 navHistory 存活
    targetBase: sanitizeWatchBase(fund.targetBase),
    // 观察基准（null = 未设置）：存解析后的基准日期与净值，不依赖 navHistory 存活
    watchBase: sanitizeWatchBase(fund.watchBase),
    // F10 跟踪指数（'' = 未获取）：盘中对标标的默认来源（指数基金）
    indexCode: typeof fund.indexCode === 'string' ? fund.indexCode.trim().slice(0, 12) : '',
    indexName: typeof fund.indexName === 'string' ? fund.indexName.trim().slice(0, 30) : '',
    // 盘中对标标的（null = 跟随默认）：用户自定义 { code, name }，覆盖 F10 指数/AU9999 默认
    ...sanitizeProxyIndex(fund.proxyIndex)
  };
}

/** 对标标的清洗：代码 4–8 位字母数字才保留，否则置 null（跟随默认对标） */
function sanitizeProxyIndex(raw) {
  const proxy = raw && typeof raw === 'object' ? raw : null;
  const code = proxy ? String(proxy.code || '').trim().toUpperCase() : '';
  if (!isValidProxyCode(code)) return { proxyIndex: null };
  return { proxyIndex: { code, name: String((proxy && proxy.name) || '').trim().slice(0, 30) } };
}

/** 观察基准清洗：日期格式合法且净值 > 0 才保留，否则置 null */
function sanitizeWatchBase(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : '';
  const nav = num(raw.nav);
  return date && nav > 0 ? { date, nav } : null;
}

export function normalizeState(raw) {
  const state = defaultState();
  if (!raw || typeof raw !== 'object') return state;

  // 策略迁移（v7）：移除 defaultStrategy / strategies（普通/激进预置与 OPTIMAL 全局最优）。
  // 旧 OPTIMAL 参数在基金覆盖转换时逐只保留为 strategyCustom，全局默认 = 工厂只读方案。
  const rawStrategies = raw.settings && typeof raw.settings === 'object' ? raw.settings.strategies : null;
  const legacyOptimal =
    rawStrategies && rawStrategies.OPTIMAL && typeof rawStrategies.OPTIMAL === 'object'
      ? rawStrategies.OPTIMAL
      : null;

  state.settings.assetTargets = sanitizeAssetTargets(
    raw.settings && typeof raw.settings === 'object' ? raw.settings.assetTargets : null
  );

  state.categories = (Array.isArray(raw.categories) ? raw.categories : [])
    .map((cat) => ({
      name: typeof cat.name === 'string' ? cat.name.trim() : '',
      targetPct: num(cat.targetPct)
    }))
    .filter((cat) => cat.name);

  state.funds = (Array.isArray(raw.funds) ? raw.funds : [])
    .map((fund) => sanitizeFund(fund, legacyOptimal))
    .filter(Boolean);
  return state;
}

export function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    console.warn('读取本地数据失败，使用默认配置', error);
    return defaultState();
  }
}

export function save(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch (error) {
    console.error('保存本地数据失败', error);
    return false;
  }
}

const MACRO_SNAPSHOT_KEY = 'fundpilot.macro.v1';

/**
 * 宏观快照：每日一份的「处理后展示数据」（指标现值/分位/降级标志等，
 * 非原始网络响应，体积仅数 KB），用于宏观页每日刷新一次策略与降级兜底。
 * 结构：{ day: 'YYYY-MM-DD'（北京时区）, savedAt: ms, data }
 */
export function loadMacroSnapshot() {
  try {
    const raw = localStorage.getItem(MACRO_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.day !== 'string' || !parsed.data || typeof parsed.data !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveMacroSnapshot(data) {
  if (!data || typeof data !== 'object') return false;
  try {
    localStorage.setItem(MACRO_SNAPSHOT_KEY, JSON.stringify({ day: cnDayKeyLocal(), savedAt: Date.now(), data }));
    return true;
  } catch {
    return false; // 配额不足时静默放弃，不影响主状态存储
  }
}

export function clearMacroSnapshot() {
  try {
    localStorage.removeItem(MACRO_SNAPSHOT_KEY);
  } catch {
    // 忽略
  }
}

/** localStorage 体积统计（纯函数）：UTF-8 字节数；warn = 超过 5MB 配额的 80% */
export function storageUsage(state) {
  let bytes = 0;
  try {
    const raw = JSON.stringify(state);
    bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(raw).length : raw.length * 2;
  } catch {
    bytes = 0;
  }
  const quotaBytes = 5 * 1024 * 1024;
  return { bytes, quotaBytes, warn: bytes > quotaBytes * 0.8 };
}

export function clear() {
  localStorage.removeItem(STORAGE_KEY);
}

export function exportPayload(state) {
  return JSON.stringify(
    { app: 'FundPilot', version: VERSION, exportedAt: new Date().toISOString(), data: state },
    null,
    2
  );
}

export function importPayload(text) {
  const parsed = JSON.parse(text);
  const raw = parsed && parsed.data ? parsed.data : parsed;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.funds)) {
    throw new Error('文件格式不正确：缺少 funds 列表');
  }
  return normalizeState(raw);
}
