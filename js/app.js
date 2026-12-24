import * as store from './store.js';
import {
  backtestStrategy,
  classifyAssetClass,
  computeFundMetrics,
  computeConversion,
  computePeakNav,
  computeSipTrades,
  nextDay,
  recomputeSipAggregate,
  sipSegments,
  fundAssetKind,
  isTradingTime,
  resolveProxy,
  isValidProxyCode,
  computeValuationLevel,
  mergeNavHistory,
  navChartHit,
  navChartPoints,
  num,
  optimizeStrategyParams,
  parseBatchText,
  resolveFundStrategy,
  FIXED_ADD_AMOUNTS,
  FIXED_RESERVE_AMOUNT,
  resolvePeakStartDate,
  resolveTradeNav,
  resolveWatchBaseNav,
  settlePendingTrades,
  simulateAdd,
  todayISO as strategyTodayISO,
  topSectorMovers,
  validateStrategy
} from './strategy.js';
import { fetchQuotes, fetchFundBasicInfo, fetchNavHistory, isFundCode } from './quote.js';
import { fetchMacroData, fetchKlineClose, fetchProxyQuotes, fetchProxySuggestions, fetchSectorBoard } from './macro.js';
import * as views from './views.js';
import {
  cnDayKey,
  confirmDialog,
  downloadText,
  hideSheet,
  showSheet,
  toast,
  todayISO
} from './ui.js';

let state = store.load();
let refreshing = false;
let currentFundId = null;
let lastRouteKey = '';
// 宏观数据：启动即恢复当日快照（配置页/详情页方向徽章也依赖），非当日则后台自动刷新一次
const macroSnapshot = store.loadMacroSnapshot();
let macroData = macroSnapshot && macroSnapshot.data ? macroSnapshot.data : null;
let macroLoading = false;
// 市场板块热力图：{ rows, total } + 拉取时间（内存缓存 60 秒，不落库）
let marketBoard = null;
let marketUpdatedAt = 0;
let marketLoading = false;
let marketError = '';
const MARKET_TTL = 60 * 1000;
const expandedAllocCats = new Set();
const expandedAssetClasses = new Set();
/** 持仓页复合筛选：空 Set 表示该维度不过滤（v7 起移除策略维度） */
const holdingsFilterState = {
  statuses: new Set(),      // Set<'active'|'add'|'take'|'stop'|'other'>  5 类分组 key
  ftypes: new Set(),        // Set<string>  基金 ftype 原值
  assetClasses: new Set(),  // 'EQUITY' | 'BOND' | 'GOLD'
  categories: new Set()     // category name 字符串；空字符串=未分类
};
/** 持仓页排序：维度 key + 升降序 */
let holdingsSortBy = 'status'; // 'status' | 'marketValue' | 'holdingPnlPct' | 'periodReturn' | 'assetClass' | 'category'
let holdingsSortDir = 'asc';   // 'asc' | 'desc'

// 持仓页区间收益：null = 未启用；key ∈ 'W1'|'M1'|'M3'|'CUSTOM'（UI 临时状态，不持久化）
let holdingsPeriodKey = null;
let holdingsPeriodDate = '';

// 区间激活前的排序快照：激活区间时自动切「区间涨跌降序」，取消区间时还原
let periodPrevSort = null;

/** 区间激活 → 自动切换到区间涨跌降序（沿用默认排序时先记下原排序） */
function activatePeriodSort() {
  if (holdingsSortBy !== 'periodReturn') {
    periodPrevSort = { by: holdingsSortBy, dir: holdingsSortDir };
  }
  holdingsSortBy = 'periodReturn';
  holdingsSortDir = 'desc';
}

/** 区间取消 → 若仍停留在区间维度则还原原排序（用户手动改过排序则尊重其选择） */
function restorePeriodSort() {
  if (holdingsSortBy !== 'periodReturn') return;
  const prev = periodPrevSort || { by: 'status', dir: 'asc' };
  holdingsSortBy = prev.by;
  holdingsSortDir = prev.dir;
  periodPrevSort = null;
}

// 持仓页按需拉取：进入路由时自动拉一次，5 分钟内不重复（无定时器轮询）
let lastAutoFetchAt = 0;
const AUTO_FETCH_GAP_MS = 5 * 60 * 1000;

// 估值水平缓存：基金代码 → { level, fetchedAt }，内存 30 分钟（禁止写入 localStorage）
const valuationCache = new Map();
const VALUATION_TTL_MS = 30 * 60 * 1000;
let valuationLoading = false;

// 估值序列窗口：约 2 年自然日（≈500 个交易日），满足各类型分位样本要求
const VALUATION_KLINE_DAYS = 750;
const VALUATION_BEG = (() => {
  const d = new Date(Date.now() - VALUATION_KLINE_DAYS * 24 * 3600 * 1000);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
})();

// 债券/黄金估值序列标的：中债10Y收益率（分位取反）、COMEX 黄金
const BOND_YIELD_SECID = '171.CN10Y';
const GOLD_PRICE_SECID = '101.GC00Y';

/**
 * F10 基金类型自动归类三资产（v1.17 起完全自动，无手动指定）：
 * fund.ftype 始终更新为 FTYPE 原值，assetClass 恒按 classifyAssetClass 归类。
 * 返回是否有字段变化（需要持久化）。
 */
function applyFundClassification(fund, info) {
  if (!info || !info.ftype) return false;
  let changed = fund.ftype !== info.ftype;
  fund.ftype = info.ftype;
  // 跟踪指数随 F10 一并落库：盘中对标标的的默认来源（resolveProxy 读取）
  const indexCode = String(info.indexCode || '').trim();
  const indexName = String(info.indexName || '').trim();
  if (indexCode && fund.indexCode !== indexCode) {
    fund.indexCode = indexCode;
    changed = true;
  }
  if (indexName && fund.indexName !== indexName) {
    fund.indexName = indexName;
    changed = true;
  }
  const derived = classifyAssetClass(info.ftype, info.indexCode);
  if (derived !== fund.assetClass) {
    fund.assetClass = derived;
    changed = true;
  }
  return changed;
}

/**
 * 按基金类型确定估值口径（F10 基本信息优先，assetClass 兜底）：
 * - 债券（assetClass=BOND 或 FTYPE 含「债券」）→ 中债10Y收益率分位取反
 * - 黄金（assetClass=GOLD 或 FTYPE「指数型-其他」且 INDEXCODE=AU9999）→ 金价分位
 * - 指数股票（FTYPE「指数型-股票」+ 6 位 INDEXCODE + 交易所 0/1）→ 跟踪指数价格分位
 * - 主动/行业/QDII 基金 → null（不展示估值标签）
 */
function resolveValuationKind(fund, info) {
  const ftype = info ? String(info.ftype || '') : '';
  const indexCode = info ? String(info.indexCode || '') : '';
  const indexExchange = info ? String(info.indexExchange || '') : '';

  if (fund.assetClass === 'BOND' || ftype.includes('债券')) {
    return { kind: 'bond', key: 'bond' };
  }
  if (fund.assetClass === 'GOLD' || (ftype.startsWith('指数型-其他') && indexCode === 'AU9999')) {
    return { kind: 'gold', key: 'gold' };
  }
  if (
    ftype.startsWith('指数型-股票') &&
    /^\d{6}$/.test(indexCode) &&
    (indexExchange === '0' || indexExchange === '1')
  ) {
    return { kind: 'index', key: `index:${indexExchange}.${indexCode}`, secid: `${indexExchange}.${indexCode}` };
  }
  return null;
}

function valuationSecid(kind) {
  if (kind.kind === 'bond') return BOND_YIELD_SECID;
  if (kind.kind === 'gold') return GOLD_PRICE_SECID;
  return kind.secid;
}

/** 拉取某估值口径的分位结果；失败/样本不足返回 null（缓存期内不重试） */
async function fetchValuationLevelForKind(kind) {
  try {
    const series = await fetchKlineClose(valuationSecid(kind), VALUATION_BEG);
    if (!series || series.length < 20) return null;
    const closes = series.map((point) => point.close);
    return computeValuationLevel(closes, closes[closes.length - 1], { invert: kind.kind === 'bond' });
  } catch {
    return null;
  }
}

function maybeAutoFetchHoldings() {
  if (refreshing) return;
  const now = Date.now();
  if (lastAutoFetchAt !== 0 && now - lastAutoFetchAt < AUTO_FETCH_GAP_MS) return;
  if (state.funds.length === 0) return; // 无基金时不触发，避免空提示
  lastAutoFetchAt = now;
  refreshFunds().catch(() => {});
}

async function loadValuations() {
  if (valuationLoading) return;
  const now = Date.now();
  const targets = state.funds.filter((fund) => {
    const cached = valuationCache.get(fund.code);
    return !cached || now - cached.fetchedAt >= VALUATION_TTL_MS;
  });
  if (targets.length === 0) return;

  valuationLoading = true;
  let classificationChanged = false;
  try {
    // 1. F10 基本信息分流：确定每只基金的估值口径 + 自动归类三资产（主动/行业基金直接 null，不发后续请求）
    const kinds = await Promise.all(
      targets.map(async (fund) => {
        const info = await fetchFundBasicInfo(fund.code);
        if (applyFundClassification(fund, info)) classificationChanged = true;
        return [fund.code, resolveValuationKind(fund, info)];
      })
    );

    // 2. 同口径共享一条序列（债券/黄金全市场共用，指数按 secid 共用），去重后并发拉取
    const levelByKey = new Map(); // key → level（占位 null，拉取成功后覆盖）
    const jobs = [];
    for (const [, kind] of kinds) {
      if (!kind || levelByKey.has(kind.key)) continue;
      levelByKey.set(kind.key, null);
      jobs.push(
        fetchValuationLevelForKind(kind).then((level) => {
          levelByKey.set(kind.key, level);
        })
      );
    }
    await Promise.all(jobs);

    // 3. 写回基金级缓存（null 也写入，TTL 内不重试）
    for (const [code, kind] of kinds) {
      valuationCache.set(code, {
        level: kind ? levelByKey.get(kind.key) : null,
        fetchedAt: Date.now()
      });
    }
    if (classificationChanged) persist(); // 自动归类有变化时持久化（渲染统一走末尾）
  } finally {
    valuationLoading = false;
  }
  if (parseRoute().name === 'holdings') render(); // fetch 完成后更新估值标签
}

/** 基金代码 → 估值水平（仅返回已成功获取且未过期的） */
function buildValuationMap() {
  const map = new Map();
  const now = Date.now();
  for (const fund of state.funds) {
    const cached = valuationCache.get(fund.code);
    if (cached && cached.level && now - cached.fetchedAt < VALUATION_TTL_MS) {
      map.set(fund.code, cached.level);
    }
  }
  return map;
}

// ===== 历史净值回填 =====
// 目标：约 2 年交易日（≈500 点）；本次会话每只基金只尝试一次（失败也记，避免反复请求）。
// 回填解除移动止盈峰值 / 区间收益 / 走势触摸 / 观察基准对本地净值快照积累的依赖。
const NAV_HISTORY_TARGET = 500;
const backfillTried = new Set();

/** 回填单只基金历史净值：接口成功且合并后有新增 → 返回 true（不落库，由调用方统一保存） */
async function backfillFundHistory(fund) {
  if (backfillTried.has(fund.code)) return false;
  backfillTried.add(fund.code);
  const history = Array.isArray(fund.navHistory) ? fund.navHistory : [];
  if (history.length >= NAV_HISTORY_TARGET) return false;
  try {
    const fetched = await fetchNavHistory(fund.code, { days: 730 });
    if (!fetched.length) return false;
    const before = history.length;
    fund.navHistory = mergeNavHistory(fund.navHistory, fetched);
    if (fund.navHistory.length > before) {
      // 回填补齐早期净值后重算峰值（只抬不降：截断丢失的真实高点可被找回）
      const recomputedPeak = computePeakNav(fund);
      if (recomputedPeak > num(fund.peakNav)) fund.peakNav = recomputedPeak;
      settleFundPending(fund); // 回填可能覆盖暂存交易对应日期 → 顺带结算
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 批量回填：全部并行，任一有新增则保存一次并重渲染 + 提示 */
async function backfillAllHistories(funds) {
  const targets = (funds || []).filter(
    (fund) => (Array.isArray(fund.navHistory) ? fund.navHistory.length : 0) < NAV_HISTORY_TARGET
  );
  if (targets.length === 0) return;
  const results = await Promise.all(targets.map(backfillFundHistory));
  const filled = results.filter(Boolean).length;
  if (filled > 0) {
    persist();
    render();
    toast(`已回填 ${filled} 只基金的历史净值（约 2 年）`, 'success');
  }
}

// ===== 盘中对标行情（push2 实时涨跌，替代已下线的场外基金官方估值）=====
// 仅交易时段（isTradingTime）拉取与展示；内存缓存 60 秒（盘中 1 分钟自动刷新），禁止写 localStorage。
const proxyQuoteCache = new Map(); // 对标代码 → { quote: 上次成功行情|null, lastGoodAt, lastTryAt }；失败降级保留 quote 不置空
const PROXY_QUOTE_TTL_MS = 60 * 1000; // 有当日成功行情：1 分钟刷新
const PROXY_QUOTE_RETRY_MS = 15 * 1000; // 尚无当日行情：15 秒快速重试，避免一次失败后空白整分钟
let proxyLoading = false;
let proxyQuotesMap = new Map(); // 渲染快照：fundId → { code, name, custom, price, changePct, updatedAt }

/** 北京时间当日序号（UTC+8），用于丢弃跨日的陈旧行情（昨日涨跌对今日无参考意义） */
const bjDaySeq = (ts) => Math.floor((ts + 8 * 3600 * 1000) / 86400000);

function buildProxyQuotesMap() {
  const map = new Map();
  if (!isTradingTime()) return map; // 非交易时段不显示盘中参考行
  const now = Date.now();
  for (const fund of state.funds) {
    const proxy = resolveProxy(fund);
    if (!proxy) continue;
    const cached = proxyQuoteCache.get(proxy.code);
    // 交易时段内始终渲染该行：有当日成功数据展示涨跌，否则占位「—」（拉取失败降级不置空，跨日数据丢弃）
    if (cached && cached.quote && bjDaySeq(cached.lastGoodAt) === bjDaySeq(now)) {
      map.set(fund.id, { ...proxy, price: cached.quote.price, changePct: cached.quote.changePct, updatedAt: cached.lastGoodAt });
    } else {
      map.set(fund.id, { ...proxy, price: 0, changePct: null, updatedAt: 0 });
    }
  }
  return map;
}

let lastProxyMapKey = '';

/** 对标行情快照签名：fundId + 涨跌幅 + 更新时间拼接，内容无变化时不触发重渲染（防 render↔loadProxyQuotes 互调循环） */
function proxyMapKey(map) {
  let key = '';
  for (const [id, quote] of map) key += `${id}:${quote.changePct}:${quote.updatedAt};`;
  return key;
}

function commitProxyQuotesMap() {
  const map = buildProxyQuotesMap();
  const key = proxyMapKey(map);
  if (key === lastProxyMapKey) return;
  lastProxyMapKey = key;
  proxyQuotesMap = map;
  if (parseRoute().name === 'holdings') render();
}

async function loadProxyQuotes({ force = false } = {}) {
  if (proxyLoading || state.funds.length === 0) return;
  if (!isTradingTime()) {
    if (proxyQuotesMap.size > 0) {
      proxyQuotesMap = new Map();
      lastProxyMapKey = '';
      if (parseRoute().name === 'holdings') render();
    }
    return;
  }
  const now = Date.now();
  const staleCodes = new Set();
  for (const fund of state.funds) {
    const proxy = resolveProxy(fund);
    if (!proxy) continue;
    const cached = proxyQuoteCache.get(proxy.code);
    const hasTodayQuote = cached && cached.quote && bjDaySeq(cached.lastGoodAt) === bjDaySeq(now);
    const waitMs = hasTodayQuote ? PROXY_QUOTE_TTL_MS : PROXY_QUOTE_RETRY_MS;
    if (force || !cached || now - cached.lastTryAt >= waitMs) staleCodes.add(proxy.code);
  }
  if (staleCodes.size > 0) {
    proxyLoading = true;
    try {
      const fetched = await fetchProxyQuotes([...staleCodes]);
      for (const code of staleCodes) {
        const quote = fetched.get(code);
        const prev = proxyQuoteCache.get(code);
        proxyQuoteCache.set(code, quote
          ? { quote, lastGoodAt: now, lastTryAt: now }
          : { quote: (prev && prev.quote) || null, lastGoodAt: (prev && prev.lastGoodAt) || 0, lastTryAt: now });
      }
    } catch {
      // 拉取失败：仅刷新尝试时间（下轮再试），保留上次成功数据降级展示，不置空
      for (const code of staleCodes) {
        const prev = proxyQuoteCache.get(code);
        proxyQuoteCache.set(code, {
          quote: (prev && prev.quote) || null,
          lastGoodAt: (prev && prev.lastGoodAt) || 0,
          lastTryAt: now
        });
      }
    } finally {
      proxyLoading = false;
    }
  }
  commitProxyQuotesMap();
}

// 每 15 秒检查一次：有当日数据时按 60 秒 TTL 刷新；无数据时快速重试。
// 仅持仓页交易时段发起请求，手动刷新仍走 refresh-all 强制拉取。
setInterval(() => {
  if (parseRoute().name === 'holdings' && isTradingTime()) loadProxyQuotes().catch(() => {});
}, PROXY_QUOTE_RETRY_MS);

async function loadMacro({ force = false } = {}) {
  if (macroLoading) return;
  // 非强制：当日快照直接复用，不发起请求（宏观页每日仅自动刷新一次，其余靠手动）
  if (!force && macroData && cnDayKey(macroData.updatedAt) === cnDayKey()) return;
  macroLoading = true;
  const name = parseRoute().name;
  try {
    if (name === 'macro') render();
    const data = await fetchMacroData({ force });
    macroData = data;
    store.saveMacroSnapshot(data); // 落库次日复用，失败静默（下次启动重取）
    // macro/holdings/detail 三路由都消费宏观数据（持仓/详情页用于宏观方向徽章）
    const after = parseRoute().name;
    if (name === after && ['macro', 'holdings', 'detail'].includes(after)) render();
  } finally {
    macroLoading = false;
  }
}

const app = document.getElementById('app');

/** 市场板块行情：60 秒内存缓存；force 强制刷新（右上角按钮） */
async function loadMarket({ force = false } = {}) {
  if (marketLoading) return;
  if (!force && marketBoard && Date.now() - marketUpdatedAt < MARKET_TTL) return;
  marketLoading = true;
  if (parseRoute().name === 'market') render();
  try {
    marketBoard = await fetchSectorBoard();
    marketUpdatedAt = Date.now();
    marketError = marketBoard.rows.length ? '' : '板块行情暂无数据';
  } catch (error) {
    marketError = error && error.message ? error.message : '板块行情加载失败';
  } finally {
    marketLoading = false;
    if (parseRoute().name === 'market') render();
  }
}

function parseRoute() {
  const hash = String(location.hash || '').replace(/^#/, '');
  if (hash.startsWith('/fund/')) return { name: 'detail', id: hash.slice('/fund/'.length) };
  if (hash === '/holdings') return { name: 'holdings' };
  if (hash === '/trades') return { name: 'trades' };
  if (hash === '/strategy') return { name: 'strategy' };
  if (hash === '/allocation') return { name: 'allocation' };
  if (hash === '/data') return { name: 'data' };
  if (hash === '/market') return { name: 'market' };
  if (hash === '/macro') return { name: 'macro' };
  return { name: 'macro' };
}

function getFund(id) {
  return state.funds.find((fund) => fund.id === id) || null;
}

function metricsFor(fund) {
  return computeFundMetrics(fund);
}

function buildMetricsMap() {
  return new Map(state.funds.map((fund) => [fund.id, metricsFor(fund)]));
}

function updateTabs(route) {
  document.querySelectorAll('.tabbar a').forEach((link) => {
    const tab = link.dataset.tab;
    const active =
      tab === route.name ||
      (tab === 'holdings' && (route.name === 'detail' || route.name === 'trades' || route.name === 'market'));
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

/** 存在锁定类基金（债券/黄金/海外）时静默拉取宏观数据（供宏观方向徽章用，失败不提示） */
function ensureMacroForAdvice() {
  if (!macroData && !macroLoading && state.funds.some((fund) => fundAssetKind(fund) !== 'EQUITY')) {
    loadMacro().catch(() => {});
  }
}

function render() {
  const route = parseRoute();

  if (route.name === 'detail') {
    const fund = getFund(route.id);
    if (!fund) {
      location.hash = '#/holdings';
      return;
    }
    currentFundId = fund.id;
    app.innerHTML = views.detailPage(metricsFor(fund), macroData, {
      proxyQuote: proxyQuotesMap.get(fund.id) || null
    });
    ensureMacroForAdvice();
  } else if (route.name === 'trades') {
    currentFundId = null;
    app.innerHTML = views.tradesPage(state, buildMetricsMap());
  } else if (route.name === 'strategy') {
    currentFundId = null;
    app.innerHTML = views.strategyPage(state);
  } else if (route.name === 'allocation') {
    currentFundId = null;
    app.innerHTML = views.allocationPage(state, buildMetricsMap(), expandedAllocCats, macroData, expandedAssetClasses);
  } else if (route.name === 'data') {
    currentFundId = null;
    app.innerHTML = views.dataPage(state, store.storageUsage(state));
  } else if (route.name === 'market') {
    currentFundId = null;
    const movers = topSectorMovers(marketBoard ? marketBoard.rows : []);
    app.innerHTML = views.marketPage(
      { ...movers, total: marketBoard ? marketBoard.total : 0 },
      { loading: marketLoading, updatedAt: marketUpdatedAt, error: marketError }
    );
    if (!marketBoard && !marketLoading) loadMarket().catch(() => {});
  } else if (route.name === 'macro') {
    currentFundId = null;
    app.innerHTML = views.macroPage(macroData, { refreshing: macroLoading });
    // 无数据或快照非当日（如启动自动刷新失败）时进入宏观页补拉一次
    if ((!macroData || cnDayKey(macroData.updatedAt) !== cnDayKey()) && !macroLoading) {
      loadMacro().catch((error) => {
        toast(`宏观数据加载失败：${error.message}`, 'error');
      });
    }
  } else {
    currentFundId = null;
    app.innerHTML = views.holdingsPage(state, buildMetricsMap(), {
      refreshing,
      filterState: holdingsFilterState,
      sortBy: holdingsSortBy,
      sortDir: holdingsSortDir,
      valuations: buildValuationMap(),
      macro: macroData,
      period: holdingsPeriodKey ? { key: holdingsPeriodKey, date: holdingsPeriodDate } : null,
      proxies: proxyQuotesMap
    });
    maybeAutoFetchHoldings();
    loadValuations().catch(() => {});
    loadProxyQuotes().catch(() => {});
    ensureMacroForAdvice();
  }

  updateTabs(route);

  const routeKey = route.name === 'detail' ? `detail:${route.id}` : route.name;
  if (routeKey !== lastRouteKey) {
    lastRouteKey = routeKey;
    window.scrollTo(0, 0);
  }
}

function commit() {
  persist();
  render();
}

/** 统一持久化入口：写入失败（如配额超限）时提示用户导出备份 */
function persist() {
  const ok = store.save(state);
  if (!ok) toast('本地存储空间不足，保存失败！请到「数据」页导出备份并清理数据', 'error');
  return ok;
}

function normalizeTierState(fund) {
  const strategy = resolveFundStrategy(fund);
  const tiers = (strategy && strategy.addTiers ? strategy.addTiers : []).length;
  const current = Array.isArray(fund.tierState) ? fund.tierState : [];
  fund.tierState = Array.from({ length: tiers }, (_, index) => Boolean(current[index]));
}

/** 单调抬升持久化峰值：仅统计开始时间（用户覆盖或默认 max(建仓日, 本地净值最早日)）之后的净值计入 */
function raisePeak(fund, navValue, dateStr) {
  const value = num(navValue);
  if (!(value > 0)) return;
  const start = resolvePeakStartDate(fund);
  if (start && dateStr && String(dateStr) < start) return;
  if (value > num(fund.peakNav)) fund.peakNav = value;
}

/**
 * 转换暂存联动结算：源基金转出记录结算出金额后，把金额回填到目标基金的转入记录，
 * 再按目标基金当日净值结算份额（目标净值未出则继续暂存）。幂等。
 * @returns {number} 因此结算完成的转入记录笔数
 */
function propagateConversionAmounts() {
  const settledSells = new Map(); // convertId → 已结算的转出记录
  state.funds.forEach((item) => {
    (item.trades || []).forEach((trade) => {
      if (trade && trade.source === 'CONVERT' && trade.type === 'SELL' && !trade.pending && trade.convertId) {
        settledSells.set(trade.convertId, trade);
      }
    });
  });
  let settledTotal = 0;
  state.funds.forEach((item) => {
    let touched = false;
    (item.trades || []).forEach((trade) => {
      if (!trade || trade.source !== 'CONVERT' || trade.type !== 'BUY' || !trade.convertId) return;
      if (num(trade.amount) > 0) return; // 金额已回填
      const sell = settledSells.get(trade.convertId);
      if (!sell || !(num(sell.amount) > 0)) return;
      trade.amount = num(sell.amount);
      touched = true;
    });
    if (!touched) return;
    const { trades, settledCount } = settlePendingTrades(item);
    if (settledCount > 0) item.trades = trades;
    settledTotal += settledCount;
  });
  return settledTotal;
}

/** 结算某基金的暂存交易（净值到达后按当日净值确认）；返回结算笔数 */
function settleFundPending(fund) {
  const { trades, settledCount } = settlePendingTrades(fund);
  if (settledCount > 0) fund.trades = trades;
  // 转出金额确定后联动结算转入记录（可能落在另一只基金）
  return settledCount + propagateConversionAmounts();
}

function applyQuote(fund, quote) {
  if (quote.name) fund.name = quote.name;
  if (!(quote.nav > 0)) return 0;
  fund.nav = quote.nav;
  fund.navDate = quote.navDate || fund.navDate;
  fund.navUpdatedAt = Date.now();
  raisePeak(fund, quote.nav, fund.navDate); // 持久化峰值单调抬升

  const history = Array.isArray(fund.navHistory) ? fund.navHistory : [];
  const existing = history.findIndex((item) => item.date === fund.navDate);
  if (existing >= 0) history[existing] = { date: fund.navDate, nav: quote.nav };
  else history.push({ date: fund.navDate, nav: quote.nav });
  history.sort((a, b) => a.date.localeCompare(b.date));
  fund.navHistory = history.slice(-730);
  // 净值到达后自动确认暂存交易（以当日净值生成记录）
  return settleFundPending(fund);
}

async function refreshFunds(ids = null) {
  if (refreshing) return;
  const funds = state.funds.filter((fund) => !ids || ids.includes(fund.id));
  if (funds.length === 0) {
    toast('请先添加需要监控的基金', 'warn');
    return;
  }

  refreshing = true;
  render();

  try {
    const quotes = await fetchQuotes(funds.map((fund) => fund.code));
    const missing = [];
    let updated = 0;
    let settled = 0;

    funds.forEach((fund) => {
      const quote = quotes.get(fund.code);
      if (!quote || !(quote.nav > 0)) {
        missing.push(fund.code);
        return;
      }
      settled += applyQuote(fund, quote);
      updated += 1;
    });

    persist();
    applySip();
    // 异步回填历史净值（每只基金本次会话只尝试一次，静默降级）
    backfillAllHistories(funds).catch(() => {});
    if (updated > 0) toast(`已更新 ${updated} 只基金的净值`, 'success');
    if (settled > 0) toast(`已按当日净值确认 ${settled} 笔暂存交易`, 'success');
    if (missing.length > 0) toast(`未取到 ${missing.join('、')} 的净值，可手动录入`, 'warn');
  } catch (error) {
    toast(`刷新失败：${error.message}`, 'error');
  } finally {
    refreshing = false;
    render();
  }
}

function openAddFund() {
  showSheet({
    title: '添加监控基金',
    subtitle: '输入 6 位代码，可自动查询名称与净值',
    body: views.addFundSheetBody(state.categories || []),
    tall: true
  });
}

/* ============================ 定投（SIP） ============================ */

let sipWeekdayDraft = 1; // sheet 内临时选中的周几（1–5），确认时写入计划

/** 执行定投：聚合模式 —— 待执行列表累加进 sip.totalShares/totalAmount/lastDate（不落逐笔 trades） */
function applySip() {
  const today = strategyTodayISO();
  const sipFunds = state.funds.filter((fund) => fund.sip && fund.sip.enabled);
  if (sipFunds.length === 0) return false;
  let executedCount = 0;
  let executedAmount = 0;

  sipFunds.forEach((fund) => {
    const sip = fund.sip;
    const pending = computeSipTrades(fund, sip);
    if (pending.length === 0) return;
    pending.forEach((item) => {
      sip.totalShares += item.shares;
      sip.totalAmount += item.amount;
      sip.lastDate = item.date;
      executedCount += 1;
      executedAmount += item.amount;
    });
  });

  if (executedCount > 0) {
    persist();
    const todayFunds = sipFunds.filter((fund) => fund.sip && fund.sip.lastDate === today);
    if (todayFunds.length > 0) {
      toast(`定投已执行：${todayFunds.map((f) => f.name || f.code).slice(0, 3).join('、')}${todayFunds.length > 3 ? ' 等' : ''}，共 ${executedCount} 期 ¥${Math.round(executedAmount)}`, 'success');
    } else {
      toast(`定投补记 ${executedCount} 期（累计 ¥${Math.round(executedAmount)}）`, 'success');
    }
    render();
  }
  return executedCount > 0;
}

function openSip(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  sipWeekdayDraft = fund.sip && fund.sip.enabled ? Number(fund.sip.weekday) || 1 : 1;
  showSheet(views.sipSheet(fund, strategyTodayISO()));
}

function handleSip(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const freq = form.elements.freq.value === 'WEEKLY' ? 'WEEKLY' : 'DAILY';
  const amount = num(form.elements.amount.value);
  if (amount <= 0) {
    toast('请填写有效的定投金额', 'error');
    return;
  }
  const startDate = form.elements.startDate.value || strategyTodayISO();
  const prev = fund.sip && fund.sip.enabled ? fund.sip : null;
  const weekday = freq === 'WEEKLY' ? sipWeekdayDraft : 1;
  const nextSegment = { startDate, freq, weekday, amount };
  const prevSegments = sipSegments(prev);
  const prevCurrent = prevSegments.length ? prevSegments[prevSegments.length - 1] : null;

  // 计划未变化（起始日、频率、周几、金额都相同）→ 直接返回，避免无意义分段累积
  if (
    prev &&
    startDate === prevSegments[0].startDate &&
    prevCurrent &&
    prevCurrent.freq === freq &&
    prevCurrent.weekday === weekday &&
    Math.abs(prevCurrent.amount - amount) < 1e-9
  ) {
    hideSheet();
    toast('定投计划未变化', 'warn');
    return;
  }

  // 分段方案：
  // - 起始日未改 → 视为「自下一执行期起生效」，保留全部历史分段（不重写已发生记录）
  // - 起始日改早/改晚 → 以新起始日为准覆盖其后的旧方案，并回算交叉区间的定投记录
  let segments;
  if (!prevSegments.length) {
    segments = [nextSegment];
  } else if (startDate === prevSegments[0].startDate) {
    const from = prev.lastDate ? nextDay(prev.lastDate) : startDate;
    segments = prevSegments.filter((seg) => seg.startDate < from);
    segments.push({ ...nextSegment, startDate: from });
  } else {
    segments = prevSegments.filter((seg) => seg.startDate < startDate);
    segments.push(nextSegment);
  }

  const nextSip = {
    enabled: true,
    freq: segments[segments.length - 1].freq,
    weekday: segments[segments.length - 1].weekday,
    amount: segments[segments.length - 1].amount,
    startDate: segments[0].startDate,
    segments,
    totalShares: prev ? prev.totalShares : 0,
    totalAmount: prev ? prev.totalAmount : 0,
    lastDate: prev ? prev.lastDate : ''
  };
  // 有历史累计时按新分段回算交叉区间（净值可覆盖部分按新方案重算，窗口外历史按差额保留）
  if (prev) {
    const recomputed = recomputeSipAggregate(fund, nextSip, prev);
    nextSip.totalShares = recomputed.totalShares;
    nextSip.totalAmount = recomputed.totalAmount;
  }
  fund.sip = nextSip;
  persist();
  hideSheet();
  applySip();
  render();
  const backdated = prev && startDate !== prevSegments[0].startDate && prev.lastDate && startDate <= prev.lastDate;
  toast(
    backdated
      ? `定投计划已更新，已按新方案重算 ${startDate} 起的定投记录`
      : prev
        ? '定投计划已更新，自下一执行期生效'
        : '定投计划已保存',
    'success'
  );
}

/** 目标净值：打开设置 sheet / 保存 / 清除 */
function openTarget(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  showSheet(views.targetSheet(fund));
}

function handleTarget(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const dateStr = String(form.elements.targetDate.value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    toast('请选择有效的目标日期', 'error');
    return;
  }
  // 与观察基准同口径：取所选日期或其之前最近有记录交易日的净值；解析失败不落库
  const resolved = resolveWatchBaseNav(fund, dateStr);
  if (!resolved) {
    toast('所选日期早于全部净值记录，无法作为目标', 'error');
    return;
  }
  fund.targetBase = resolved;
  fund.targetNav = resolved.nav; // 冗余同步，兼容旧字段读取
  persist();
  hideSheet();
  render();
  toast(`目标净值已设为 ${resolved.date} 的净值`, 'success');
}

function clearTarget(fundId) {
  const fund = getFund(fundId);
  if (!fund || (!(num(fund.targetNav) > 0) && !fund.targetBase)) return;
  fund.targetNav = 0;
  fund.targetBase = null;
  persist();
  render();
  toast('已清除目标净值', 'success');
}

/** 峰值统计起点：打开设置 sheet / 保存（限本地最早净值日之后）/ 恢复默认 */
function openPeak(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  const earliest = Array.isArray(fund.navHistory) && fund.navHistory.length ? fund.navHistory[0].date : '';
  showSheet(
    views.peakSheet(fund, {
      effectiveStart: resolvePeakStartDate(fund),
      minDate: earliest
    })
  );
}

function handlePeak(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const dateStr = String(form.elements.peakStartDate.value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    toast('请选择有效的开始日期', 'error');
    return;
  }
  // 可选时间仅限本地净值存储最早的时间之后（含当日），与 date input 的 min 一致
  const earliest = Array.isArray(fund.navHistory) && fund.navHistory.length ? String(fund.navHistory[0].date) : '';
  if (earliest && dateStr < earliest) {
    toast(`开始日期不能早于本地最早净值日 ${earliest}`, 'error');
    return;
  }
  fund.peakStartDate = dateStr;
  // 统计窗口变更：按新窗口重算持久化峰值（旧窗口积累的峰值不再沿用）
  fund.peakNav = computePeakNav(fund);
  persist();
  hideSheet();
  render();
  toast(`峰值统计起点已设为 ${dateStr}`, 'success');
}

function clearPeak(fundId) {
  const fund = getFund(fundId);
  if (!fund || !fund.peakStartDate) return;
  fund.peakStartDate = '';
  fund.peakNav = computePeakNav(fund);
  persist();
  render();
  toast('已恢复默认峰值统计起点', 'success');
}

/** 本地日期 N 天前（YYYY-MM-DD） */
function daysAgoISO(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** 时间段解析公共逻辑：ALL → null（不过滤）；预设 → N 天前起点；自选 → 读日期输入并校验（失败 → undefined） */
function resolveRangeByKey(key, startInputName, endInputName) {
  if (key === 'ALL') return null;
  if (key === 'CUSTOM') {
    const startInput = document.querySelector(`input[name="${startInputName}"]`);
    const endInput = document.querySelector(`input[name="${endInputName}"]`);
    const startDate = startInput ? String(startInput.value || '').trim() : '';
    const endDate = endInput ? String(endInput.value || '').trim() : '';
    if ((startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) || (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate))) {
      toast('自选日期无效，请检查后重试', 'error');
      return undefined;
    }
    if (startDate && endDate && startDate > endDate) {
      toast('开始日期不能晚于结束日期', 'error');
      return undefined;
    }
    return { startDate, endDate };
  }
  const days = { M3: 90, M6: 180, Y1: 365 }[key] || 0;
  return days ? { startDate: daysAgoISO(days), endDate: '' } : null;
}

/** 回测时间段解析 */
function resolveBacktestRange() {
  return resolveRangeByKey(views.getBacktestRange().key, 'btStartDate', 'btEndDate');
}

/** 参数寻优时间段解析 */
function resolveOptimizeRange() {
  return resolveRangeByKey(views.getOptimizeRange().key, 'optStartDate', 'optEndDate');
}

/** 观察基准：打开设置 sheet / 保存（解析所选日期净值）/ 清除 */
function openWatch(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  showSheet(views.watchSheet(fund));
}

function handleWatch(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const date = String(form.elements.baseDate.value || '');
  if (!date) {
    toast('请选择基准日期', 'error');
    return;
  }
  const base = resolveWatchBaseNav(fund, date);
  if (!base) {
    toast('所选日期暂无本地净值记录，请选择已有记录的日期', 'error');
    return;
  }
  fund.watchBase = { date: base.date, nav: base.nav };
  persist();
  hideSheet();
  render();
  toast(`观察基准已保存：${base.date} 净值 ${base.nav.toFixed(4)}`, 'success');
}

function clearWatch(fundId) {
  const fund = getFund(fundId);
  if (!fund || !fund.watchBase) return;
  fund.watchBase = null;
  persist();
  render();
  toast('已清除观察基准', 'success');
}

/** 盘中对标标的：打开设置 sheet / 保存（自定义覆盖默认）/ 恢复默认 */
function openProxy(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  showSheet(views.proxySheet(fund));
}

function handleProxy(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const code = String(form.elements.proxyCode.value || '').trim().toUpperCase();
  const name = String(form.elements.proxyName.value || '').trim();
  if (!isValidProxyCode(code)) {
    toast('请输入有效的对标代码：6 位指数/ETF 代码，或国际指数代码（如 NDX100、HSI）', 'error');
    return;
  }
  fund.proxyIndex = { code, name };
  persist();
  hideSheet();
  render();
  loadProxyQuotes({ force: true }).catch(() => {});
  toast(`对标标的已设为 ${name || code}`, 'success');
}

function clearProxy(fundId) {
  const fund = getFund(fundId);
  if (!fund || !fund.proxyIndex) return;
  fund.proxyIndex = null;
  persist();
  render();
  loadProxyQuotes({ force: true }).catch(() => {});
  const proxy = resolveProxy(fund);
  toast(proxy ? `已恢复默认对标 ${proxy.name || proxy.code}` : '已清除自定义对标标的', 'success');
}

// 对标标的搜索联想：输入 ≥2 字符防抖 300ms 后拉取候选列表，点选回填（pick-proxy）
let proxySuggestTimer = null;
let proxySuggestSeq = 0; // 请求序号：连续输入/点选后丢弃过期联想响应

function handleProxyCodeInput(form) {
  clearTimeout(proxySuggestTimer);
  const seq = ++proxySuggestSeq;
  proxySuggestTimer = setTimeout(async () => {
    const box = form.querySelector('[data-role="proxy-suggest"]');
    const input = form.elements.proxyCode;
    if (!box || !input) return;
    const q = String(input.value || '').trim();
    if (q.length < 2) {
      box.innerHTML = '';
      box.hidden = true;
      return;
    }
    try {
      const list = await fetchProxySuggestions(q);
      if (seq !== proxySuggestSeq) return; // 期间有新输入或已点选，丢弃过期响应
      box.innerHTML = views.proxySuggestHtml(list);
      box.hidden = list.length === 0;
    } catch {
      // 联想失败静默：不阻塞手动输入保存
      if (seq !== proxySuggestSeq) return;
      box.innerHTML = '';
      box.hidden = true;
    }
  }, 300);
}

function pickProxySuggestion(target) {
  proxySuggestSeq++; // 使在途联想响应失效
  const form = target.closest('[data-form="save-proxy"]');
  if (!form) return;
  form.elements.proxyCode.value = String(target.dataset.code || '');
  form.elements.proxyName.value = String(target.dataset.name || '');
  const box = form.querySelector('[data-role="proxy-suggest"]');
  if (box) {
    box.innerHTML = '';
    box.hidden = true;
  }
}

// ===== 净值走势触摸查看 =====
// 说明：cursor 为纯视觉瞬时态（不持久、不进 state），触摸/拖动为高频手势，
// 直接更新预置 cursor DOM 而不经 render() 整页重建（性能与手势连续性），属于渲染规则的特例。

/** 触点 clientX → 相对 chart-stage 宽度的比例（0–1） */
function pointerRatio(stage, clientX) {
  const rect = stage.getBoundingClientRect();
  if (!(rect.width > 0)) return 0;
  return (clientX - rect.left) / rect.width;
}

/** 更新走势图 cursor：命中最近净值点，更新竖线/圆点位置与图上方固定读数条内容 */
function updateChartCursor(stage, ratio) {
  const fund = getFund(stage.dataset.chart);
  const cursor = stage.querySelector('[data-chart-cursor]');
  if (!fund || !cursor) return;
  const hit = navChartHit(navChartPoints(fund), ratio);
  if (!hit) return;
  cursor.hidden = false;
  const line = cursor.querySelector('.chart-cursor-line');
  const dot = cursor.querySelector('.chart-cursor-dot');
  if (line) line.style.left = `${hit.xPct.toFixed(2)}%`;
  if (dot) {
    dot.style.left = `${hit.xPct.toFixed(2)}%`;
    dot.style.top = `${hit.yPct.toFixed(2)}%`;
  }
  // 读数条固定在图上方（不随触点漂移）：更新日期与净值
  const card = stage.closest('.nav-chart');
  const readout = card && card.querySelector('[data-chart-readout]');
  if (readout) {
    const dateEl = readout.querySelector('[data-chart-readout-date]');
    const navEl = readout.querySelector('[data-chart-readout-nav]');
    if (dateEl) dateEl.textContent = hit.date.slice(5, 7) + '-' + hit.date.slice(8, 10);
    if (navEl) navEl.textContent = hit.nav.toFixed(4);
  }
}

/** 隐藏走势图 cursor */
function hideChartCursor(stage) {
  const cursor = stage.querySelector('[data-chart-cursor]');
  if (cursor) cursor.hidden = true;
}

let chartPointerActive = false;

document.addEventListener('pointerdown', (event) => {
  const stage = event.target.closest('.chart-stage[data-chart]');
  if (!stage) return;
  chartPointerActive = true;
  updateChartCursor(stage, pointerRatio(stage, event.clientX));
});

document.addEventListener('pointermove', (event) => {
  if (!chartPointerActive) return;
  const stage = event.target.closest('.chart-stage[data-chart]');
  if (stage) updateChartCursor(stage, pointerRatio(stage, event.clientX));
});

document.addEventListener('pointerup', () => {
  chartPointerActive = false; // 松手后保留显示，便于查看；再次触摸其他位置更新，重新渲染自动复位
});

document.addEventListener('pointercancel', () => {
  chartPointerActive = false;
});

/** 持仓区间收益：保存自选起始日并激活 */
function handlePeriod(form) {
  const date = String(form.elements.periodDate.value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    toast('请选择有效的起始日期', 'error');
    return;
  }
  holdingsPeriodKey = 'CUSTOM';
  holdingsPeriodDate = date;
  activatePeriodSort();
  hideSheet();
  render();
  toast(`已按 ${date} 起计算区间收益`, 'success');
}

function stopSip(fundId) {
  const fund = getFund(fundId);
  if (!fund || !fund.sip) return;
  const sip = fund.sip;
  // 停止时把聚合累计转换为一条合成买入记录留在 trades（定投历史可追溯、持仓计算不变）
  if (sip.totalAmount > 0 && sip.totalShares > 0) {
    fund.trades.push({
      id: store.uid(),
      type: 'BUY',
      date: sip.lastDate || sip.startDate || strategyTodayISO(),
      nav: sip.totalAmount / sip.totalShares,
      amount: sip.totalAmount,
      shares: sip.totalShares,
      fee: 0,
      source: 'SIP',
      tierIndex: null,
      note: `定投累计（${sip.startDate || '—'} 至 ${sip.lastDate || '—'}）`,
      closed: false,
      createdAt: Date.now()
    });
  }
  fund.sip = null;
  persist();
  render();
  toast('定投已停止，累计记录已并入交易记录', 'success');
}

let batchParsed = null;

function openBatchImport() {
  batchParsed = null;
  showSheet({
    title: '批量导入底仓',
    subtitle: '每行：代码, 持仓金额, 持仓收益率',
    body: views.batchImportSheetBody(),
    tall: true
  });
}

function handleBatchParse() {
  const form = document.querySelector('form[data-form="batch-import"]');
  if (!form) return;
  const text = String(form.elements.payload.value || '');
  const status = form.querySelector('#batch-parse-status');
  const previewBox = form.querySelector('#batch-preview');
  const confirmBtn = form.querySelector('#batch-import-btn');

  if (!text.trim()) {
    if (status) {
      status.textContent = '请先粘贴持仓数据';
      status.dataset.tone = 'error';
    }
    return;
  }

  batchParsed = parseBatchText(text);
  if (previewBox) previewBox.innerHTML = views.batchPreviewHtml(batchParsed, state);
  if (confirmBtn) confirmBtn.hidden = batchParsed.rows.length === 0;

  if (status) {
    if (batchParsed.rows.length === 0) {
      status.textContent = '未解析到有效数据行';
      status.dataset.tone = 'error';
    } else {
      status.textContent = `解析到 ${batchParsed.rows.length} 只基金`;
      status.dataset.tone = 'ok';
    }
  }
}

async function confirmBatchImport() {
  if (!batchParsed || !batchParsed.rows.length) return;
  const form = document.querySelector('form[data-form="batch-import"]');
  const confirmBtn = form?.querySelector('#batch-import-btn');
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = '查询净值并导入…';
  }

  try {
    const rows = batchParsed.rows;
    const quotes = await fetchQuotes(rows.map((r) => r.code));
    const today = todayISO();
    const newFunds = [];
    const noNavCodes = [];
    let patchedBaseCount = 0; // 已有基金补登记底仓的数量

    for (const row of rows) {
      const existing = state.funds.find((f) => f.code === row.code);
      if (existing) {
        // 已有基金：若无底仓记录则补登记底仓（净值优先用查询结果，回退基金当前净值）
        const quote = quotes.get(row.code);
        const nav = quote && quote.nav > 0 ? quote.nav : num(existing.nav);
        const hasBase = (existing.trades || []).some((t) => t.type === 'BUY' && t.source === 'BASE');
        if (!hasBase && nav > 0) {
          const shares = row.amount / nav;
          const cost = row.amount / (1 + row.returnPct / 100);
          existing.trades.push({
            id: store.uid(),
            type: 'BUY',
            date: today,
            nav: cost / shares,
            amount: cost,
            shares,
            fee: 0,
            source: 'BASE',
            tierIndex: null,
            note: '批量导入底仓（补登记）',
            closed: false,
            createdAt: Date.now()
          });
          patchedBaseCount += 1;
        }
        continue;
      }
      const quote = quotes.get(row.code);
      const nav = quote && quote.nav > 0 ? quote.nav : 0;
      const navDate = nav > 0 && quote.navDate ? quote.navDate : today;

      const fund = {
        id: store.uid(),
        code: row.code,
        name: (quote && quote.name) || `基金 ${row.code}`,
        category: '',
        assetClass: 'EQUITY',
        nav,
        navDate: nav > 0 ? navDate : '',
        navUpdatedAt: nav > 0 ? Date.now() : 0,
        navHistory: nav > 0 ? [{ date: navDate, nav }] : [],
        strategyOverride: null,
        strategyCustom: null,
        trades: [],
        tierState: ((resolveFundStrategy({}) || {}).addTiers || []).map(() => false),
        logicIntact: true
      };

      if (nav > 0) {
        // 市值 + 收益率 反推底仓：成本 = 市值 / (1 + r)；份额 = 市值 / 净值
        const shares = row.amount / nav;
        const cost = row.amount / (1 + row.returnPct / 100);
        const buyNav = cost / shares;
        fund.trades.push({
          id: store.uid(),
          type: 'BUY',
          date: today,
          nav: buyNav,
          amount: cost,
          shares,
          fee: 0,
          source: 'BASE',
          tierIndex: null,
          note: '批量导入底仓',
          closed: false,
          createdAt: Date.now()
        });
      } else {
        noNavCodes.push(row.code);
      }
      raisePeak(fund, nav, navDate); // 导入时即初始化持久化峰值
      newFunds.push(fund);
    }

    if (newFunds.length) {
      state.funds.push(...newFunds);
      persist();
      // 异步拉取 F10 基金类型：FTYPE 原值 + 自动归类三资产
      Promise.all(
        newFunds.map(async (fund) => {
          try {
            return applyFundClassification(fund, await fetchFundBasicInfo(fund.code));
          } catch {
            return false;
          }
        })
      ).then((results) => {
        if (results.some(Boolean)) {
          persist();
          render();
        }
      });
    }
    batchParsed = null;
    hideSheet();
    render();

    const okCount = newFunds.length - noNavCodes.length;
    const parts = [];
    if (okCount) parts.push(`${okCount} 只新基金已登记底仓`);
    if (patchedBaseCount) parts.push(`${patchedBaseCount} 只已有基金补登记底仓`);
    let msg = parts.length ? `导入完成：${parts.join('，')}` : '导入完成：无新增（基金均已存在且有底仓）';
    if (noNavCodes.length) msg += `，${noNavCodes.length} 只（${noNavCodes.join('、')}）未查到净值`;
    toast(msg, okCount || patchedBaseCount ? 'success' : 'warn');
  } catch (error) {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = '确认导入';
    }
    toast(`导入失败：${error.message}`, 'error');
  }
}

function openTrade(fundId, preset = {}) {
  const fund = getFund(fundId);
  if (!fund) return;
  const metrics = metricsFor(fund);
  const isEmpty = !(metrics.position.shares > 0) && !(fund.trades || []).length;
  showSheet({
    title: isEmpty ? '登记底仓' : preset.type === 'SELL' ? '登记卖出' : preset.type === 'CONVERT' ? '登记转换' : '登记买入',
    subtitle: `${fund.name || fund.code} · 补仓后规则线会自动重算`,
    body: views.tradeSheetBody(fund, metrics, {
      ...preset,
      // 转换需要选择转入基金：传入除当前基金外的持仓基金
      funds: state.funds
        .filter((item) => item.id !== fund.id)
        .map((item) => ({ id: item.id, code: item.code, name: item.name }))
    }),
    tall: true
  });
}

/** 编辑已有交易记录：预填原值，保存时更新该笔 */
function openEditTrade(fundId, tradeId) {
  const fund = getFund(fundId);
  if (!fund) return;
  const trade = (fund.trades || []).find((item) => item.id === tradeId);
  if (!trade) return;
  // 转换记录成对存在（转出 + 转入），单边修改会破坏对手方金额，需删除后重新登记
  if (trade.source === 'CONVERT') {
    toast('转换记录不支持编辑，可删除后重新登记', 'warn');
    return;
  }
  showSheet({
    title: '编辑交易',
    subtitle: `${fund.name || fund.code} · 修改日期后净值将按当日重新匹配`,
    body: views.tradeSheetBody(fund, metricsFor(fund), {
      type: trade.type,
      source: trade.source,
      date: trade.date,
      fee: trade.fee,
      amount: trade.type === 'BUY' ? trade.amount : '',
      shares: trade.shares,
      buyByShares: trade.type === 'BUY' ? !!trade.buyByShares : false,
      note: trade.note,
      tierIndex: Number.isInteger(trade.tierIndex) ? trade.tierIndex : undefined,
      nav: trade.nav,
      editTradeId: trade.id
    }),
    tall: true
  });
}

function handleAddFund(form) {
  const code = String(form.elements.code.value || '').trim();
  if (!isFundCode(code)) {
    toast('请输入 6 位基金代码', 'error');
    return;
  }
  if (state.funds.some((fund) => fund.code === code)) {
    toast('该基金已在监控列表中', 'warn');
    return;
  }

  const name = String(form.elements.name.value || '').trim() || `基金 ${code}`;
  const category = String(form.elements.category?.value || '').trim();
  const enteredNav = num(form.elements.nav.value);
  const navDateInput = form.elements.navDate.value || todayISO();
  const buyDate = form.elements.buyDate.value || navDateInput;
  const fee = num(form.elements.fee.value);

  // 底仓：只用「市值 + 收益率」反推（不再支持成交金额+净值模式）
  let amount = 0;     // 历史投入本金（成本）
  let buyNav = 0;     // 反推的成本净值
  let shares = 0;     // 份额
  let nav = enteredNav;
  let navDate = enteredNav > 0 ? navDateInput : '';

  const holdingAmount = num(form.elements.holdingAmount.value);
  const returnPct = num(form.elements.returnPct.value);
  const currentNav = enteredNav;

  if (holdingAmount > 0 && currentNav > 0) {
    // 成本 = 市值 / (1 + 收益率)
    const cost = holdingAmount / (1 + returnPct / 100);
    shares = holdingAmount / currentNav;
    amount = cost;
    buyNav = cost / shares;
  } else if (holdingAmount > 0 && currentNav <= 0) {
    toast('请先查询或填写最新净值', 'error');
    return;
  }

  // 如果没填净值但有底仓，用反推的成本净值兜底最新净值
  if (nav <= 0 && amount > 0 && buyNav > 0) {
    nav = buyNav;
    navDate = buyDate;
  }

  const fund = {
    id: store.uid(),
    code,
    name,
    category,
    assetClass: 'EQUITY', // 添加后由 F10 FTYPE 自动归类（异步）
    nav,
    navDate: nav > 0 ? navDate : '',
    navUpdatedAt: nav > 0 ? Date.now() : 0,
    navHistory: nav > 0 ? [{ date: navDate || buyDate, nav }] : [],
    strategyOverride: null,
    strategyCustom: null,
    trades: [],
    tierState: ((resolveFundStrategy({}) || {}).addTiers || []).map(() => false),
    logicIntact: true
  };

  if (amount > 0 && buyNav > 0 && shares > 0) {
    fund.trades.push({
      id: store.uid(),
      type: 'BUY',
      date: buyDate,
      nav: buyNav,
      amount,
      shares,
      fee,
      source: 'BASE',
      tierIndex: null,
      note: '初始底仓（市值+收益率反推）',
      closed: false,
      createdAt: Date.now()
    });
  }

  raisePeak(fund, nav, navDate || buyDate); // 添加时即初始化持久化峰值
  state.funds.push(fund);
  persist();
  hideSheet();
  render();
  toast('已加入监控', 'success');
  if (parseRoute().name !== 'holdings') location.hash = '#/holdings';

  // 异步拉取 F10 基金类型：FTYPE 原值 + 自动归类三资产
  fetchFundBasicInfo(fund.code)
    .then((info) => {
      if (!applyFundClassification(fund, info)) return;
      persist();
      render();
    })
    .catch(() => {});
  // 异步回填历史净值（约 2 年）：解锁区间收益 / 观察基准 / 走势触摸 / 移动止盈峰值
  backfillAllHistories([fund]).catch(() => {});
}

/** 方案详情卡：启用/停用该基金的分档策略（停用 = strategyOverride 'NONE'，仅记录成本） */
function toggleFundStrategy(fundId, enabled) {
  const fund = getFund(fundId);
  if (!fund) return;
  if (fundAssetKind(fund) !== 'EQUITY') {
    toast('债券/黄金/海外基金不适用策略方案', 'warn');
    render();
    return;
  }
  fund.strategyOverride = enabled ? null : 'NONE';
  normalizeTierState(fund);
  commit();
  toast(enabled ? '已启用分档策略' : '已停用分档策略，仅记录成本与收益', 'success');
}

/** 方案详情卡：保存该基金完整方案（全参数 + 档位 → fund.strategyCustom，仅该基金生效） */
function handleFundScheme(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  if (fundAssetKind(fund) !== 'EQUITY') {
    toast('债券/黄金/海外基金不适用策略方案', 'warn');
    return;
  }
  const numField = (name, fallback) => {
    const n = parseFloat(form.elements[name]?.value);
    return Number.isFinite(n) ? n : fallback;
  };
  const tiers = [];
  for (let i = 0; i < FIXED_ADD_AMOUNTS.length; i++) {
    const dropRaw = form.elements[`tier${i}_drop`]?.value;
    const amountRaw = form.elements[`tier${i}_amount`]?.value;
    if (dropRaw === undefined && amountRaw === undefined) break;
    const drop = parseFloat(dropRaw);
    if (!Number.isFinite(drop) || drop <= 0) {
      toast(`第 ${i + 1} 档跌幅无效：需大于 0`, 'error');
      return;
    }
    // 金额维度固定（表单只读），按档位对位取 FIXED_ADD_AMOUNTS
    tiers.push({ dropPct: drop, amount: FIXED_ADD_AMOUNTS[i] });
  }
  // 全参数写入单基金方案：缺省字段沿用当前生效方案（首次保存即基于全局默认）；
  // 金额维度固定——储备强制 FIXED_RESERVE_AMOUNT
  const current = resolveFundStrategy(fund) || resolveFundStrategy({});
  const scheme = {
    stopLossPct: numField('stopLossPct', current.stopLossPct),
    takeProfitPct: numField('takeProfitPct', current.takeProfitPct),
    takeProfitSellRatio: numField('takeProfitSellRatio', current.takeProfitSellRatio),
    trailingStopPct: numField('trailingStopPct', current.trailingStopPct),
    reserveAmount: FIXED_RESERVE_AMOUNT,
    reserveTriggerPct: numField('reserveTriggerPct', current.reserveTriggerPct),
    addPositionSellPct: numField('addPositionSellPct', current.addPositionSellPct),
    addTiers: tiers
  };
  const errors = validateStrategy(scheme);
  if (errors.length > 0) {
    toast(errors[0], 'error');
    return;
  }
  fund.strategyCustom = scheme;
  normalizeTierState(fund);
  commit();
  toast('方案已保存为该基金的单基金方案', 'success');
}

/** 参数寻优卡：保存候选参数为当前基金的单基金方案（覆盖旧方案） */
function saveFundStrategy(fundId, candidate) {
  const fund = getFund(fundId);
  if (!fund) return;
  if (fundAssetKind(fund) !== 'EQUITY') {
    toast('债券/黄金/海外基金不适用策略方案', 'warn');
    return;
  }
  // 候选 = 默认方案基础字段 + 寻优参数（addTiers 随候选保存，结构完整可直接落库）
  fund.strategyCustom = {
    ...resolveFundStrategy({}),
    ...candidate.params,
    addTiers: (candidate.params.addTiers || []).map((t) => ({ ...t }))
  };
  normalizeTierState(fund);
  persist();
  render();
  toast('已保存为该基金的单基金方案', 'success');
}

/**
 * 批量寻优：对全部启用策略的权益基金逐一运行 optimizeStrategyParams（各基金全量本地净值），
 * 把第 1 名候选写入 fund.strategyCustom（覆盖已有方案）。债券/黄金/海外与 override 'NONE' 跳过。
 * 逐只在 macro task 间让出主线程，进度写入 views 模块态并重渲染；结束时统一 persist。
 */
async function runBatchOptimize(fundIds) {
  const total = fundIds.length;
  views.setBatchOptimizeState({ running: true, total, current: 0, currentName: '', applied: 0, failed: 0, skipped: [] });
  render();
  const skipped = [];
  let applied = 0;
  let failed = 0;
  for (let i = 0; i < total; i++) {
    const fund = getFund(fundIds[i]);
    if (!fund) continue;
    const label = `${fund.code} ${fund.name}`;
    views.setBatchOptimizeState({ ...views.getBatchOptimizeState(), current: i + 1, currentName: label });
    render();
    await new Promise((resolve) => setTimeout(resolve, 16)); // 让出主线程渲染进度
    try {
      const result = optimizeStrategyParams(fund.navHistory);
      if (!result.ok || !result.candidates.length) {
        skipped.push({ name: label, reason: result.reason || '样本不足，无法寻优' });
      } else {
        const target = getFund(fund.id);
        const candidate = result.candidates[0];
        target.strategyCustom = {
          ...resolveFundStrategy({}),
          ...candidate.params,
          addTiers: (candidate.params.addTiers || []).map((t) => ({ ...t }))
        };
        normalizeTierState(target);
        applied += 1;
      }
    } catch (err) {
      failed += 1;
      skipped.push({ name: label, reason: '寻优异常' });
    }
  }
  views.setBatchOptimizeState({ running: false, total, current: total, currentName: '', applied, failed, skipped });
  persist();
  render();
  toast(applied > 0 ? `批量寻优完成：应用 ${applied} 只、跳过 ${skipped.length} 只` : '批量寻优完成：无可应用的基金', applied > 0 ? 'success' : 'warn');
}

function handleTrade(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;

  const fee = num(form.elements.fee.value);

  // 空基金底仓登记：市值 + 收益率 反推（nav 用最新净值）
  if (form.dataset.mode === 'base') {
    const date = form.elements.date.value || todayISO();
    const holdingAmount = num(form.elements.holdingAmount.value);
    const returnPct = num(form.elements.returnPct.value);
    if (holdingAmount <= 0) {
      toast('请填写有效的持仓市值', 'error');
      return;
    }
    if (fund.nav <= 0) {
      toast('暂无可用净值数据，请先刷新或查询基金净值', 'error');
      return;
    }
    const cost = holdingAmount / (1 + returnPct / 100);
    const shares = holdingAmount / fund.nav;
    const buyNav = cost / shares;

    fund.trades.push({
      id: store.uid(),
      type: 'BUY',
      date,
      nav: buyNav,
      amount: cost,
      shares,
      fee,
      source: 'BASE',
      tierIndex: null,
      note: '初始底仓（市值+收益率反推）',
      closed: false,
      createdAt: Date.now()
    });

    persist();
    hideSheet();
    render();
    toast('底仓已登记', 'success');
    return;
  }

  const typeRaw = String(form.elements.type?.value || 'BUY');
  const type = typeRaw === 'SELL' ? 'SELL' : typeRaw === 'CONVERT' ? 'CONVERT' : 'BUY';
  const date = form.elements.date.value || todayISO();
  const source = form.elements.source?.value === 'ADD' ? 'ADD' : 'BASE';
  const editId = String(form.elements.editId?.value || '');
  const origDate = String(form.dataset.origDate || '');
  const origNav = num(form.dataset.origNav);

  // 基金转换：转出份额 × 源基金当日净值 = 转出金额，再按目标基金当日净值折算转入份额
  // 生成成对记录（转出 SELL + 转入 BUY，convertId 关联），目标基金净值未出时转入记录暂存
  if (type === 'CONVERT') {
    const targetFund = getFund(String(form.elements.convertFund?.value || ''));
    const convertShares = num(form.elements.convertShares?.value);
    const plan = computeConversion(fund, targetFund, date, convertShares);
    if (!plan.ok) {
      toast(plan.reason, 'error');
      return;
    }
    if (convertShares > metricsFor(fund).position.shares + 1e-6) {
      toast('转出份额超过当前持仓', 'error');
      return;
    }
    const note = String(form.elements.note.value || '').trim();
    const convertId = store.uid();
    const createdAt = Date.now();
    // 源基金当日净值未公布 → 转出记录暂存（份额已知、金额待定），
    // 净值到达后结算金额，并回填目标基金转入记录（propagateConversionAmounts）
    fund.trades.push({
      id: store.uid(),
      type: 'SELL',
      date,
      nav: plan.sourceNav,
      amount: plan.amount,
      shares: convertShares,
      fee,
      source: 'CONVERT',
      tierIndex: null,
      note,
      closed: false,
      pending: plan.sourcePending,
      convertId,
      convertFundId: targetFund.id,
      convertFundCode: targetFund.code,
      convertFundName: targetFund.name,
      createdAt
    });
    targetFund.trades.push({
      id: store.uid(),
      type: 'BUY',
      date,
      nav: plan.targetNav,
      amount: plan.amount,
      shares: plan.targetShares,
      fee: 0,
      source: 'CONVERT',
      tierIndex: null,
      note,
      closed: false,
      pending: plan.targetPending,
      convertId,
      convertFundId: fund.id,
      convertFundCode: fund.code,
      convertFundName: fund.name,
      createdAt
    });
    persist();
    hideSheet();
    render();
    toast(
      plan.sourcePending
        ? '转换已登记（当日净值未公布，净值更新后自动确认）'
        : plan.targetPending
          ? '转换已登记（转入基金净值未公布，转入份额待确认）'
          : '转换已登记：转出与转入已分别计入两只基金',
      'success'
    );
    return;
  }

  // nav 解析：编辑且日期未改 → 沿用原记录净值；否则按 resolveTradeNav 统一口径。
  // 当日净值尚未公布 → 记录暂存（pending），净值更新后以当日净值自动确认
  let nav = 0;
  let pending = false;
  if (editId && date === origDate && origNav > 0) {
    nav = origNav;
  } else {
    const navInfo = resolveTradeNav(fund, date);
    if (navInfo.pending) {
      pending = true;
    } else {
      nav = navInfo.nav;
    }
  }

  let amount = 0;
  let shares = 0;
  let buyByShares = false;

  if (type === 'BUY') {
    // 买入计价方式：按金额（份额 = 金额 ÷ 净值）或按份额（金额 = 份额 × 净值）
    buyByShares = form.elements.buyMode?.value === 'SHARES';
    if (buyByShares) {
      shares = num(form.elements.buyShares.value);
      if (shares <= 0) {
        toast('请填写有效的买入份额', 'error');
        return;
      }
      // 暂存：金额待净值更新后按当日净值计算（份额买入份额已知，逻辑同卖出）
      amount = pending ? 0 : shares * nav;
    } else {
      amount = num(form.elements.amount.value);
      if (amount <= 0) {
        toast('请填写有效的买入金额', 'error');
        return;
      }
      // 暂存：份额待净值更新后按当日净值计算
      shares = pending ? 0 : amount / nav;
    }
  } else {
    shares = num(form.elements.shares.value);
    if (shares <= 0) {
      toast('请填写有效的卖出份额', 'error');
      return;
    }
    // 暂存：卖出金额待净值更新后按当日净值计算
    amount = pending ? 0 : shares * nav;
    // 卖出前校验份额（编辑时放宽：该笔本身已计入持仓，扣除自身后校验）
    if (!editId) {
      const metrics = metricsFor(fund);
      if (shares > metrics.position.shares + 1e-6) {
        toast('卖出份额超过当前持仓', 'error');
        return;
      }
    }
  }

  const tierIndexRaw = String(form.elements.tierIndex.value || '');
  const note = String(form.elements.note.value || '').trim();
  const tierIndex = tierIndexRaw === '' ? null : Number(tierIndexRaw);

  if (editId) {
    const trade = fund.trades.find((item) => item.id === editId);
    if (!trade) {
      toast('原交易记录不存在，可能已被删除', 'error');
      return;
    }
    trade.type = type;
    trade.date = date;
    trade.nav = nav;
    trade.amount = amount;
    trade.shares = shares;
    trade.fee = fee;
    trade.note = note;
    trade.pending = pending;
    if (type === 'BUY') trade.buyByShares = buyByShares; // 份额买入标记（编辑可还原计价方式）
    else delete trade.buyByShares;
    if (!Number.isInteger(trade.tierIndex) && form.elements.source) trade.source = source;

    persist();
    hideSheet();
    render();
    toast(pending ? '净值未更新，记录已暂存' : '交易已更新', 'success');
    return;
  }

  const trade = {
    id: store.uid(),
    type,
    date,
    nav,
    amount,
    shares,
    fee,
    source,
    tierIndex,
    note,
    closed: false,
    pending,
    createdAt: Date.now()
  };
  // 仅份额买入记录该标记，按金额买入保持原结构（旧数据无此字段，语义等价于 false）
  if (type === 'BUY' && buyByShares) trade.buyByShares = true;

  fund.trades.push(trade);

  if (type === 'BUY' && trade.source === 'ADD' && Number.isInteger(trade.tierIndex)) {
    while (fund.tierState.length <= trade.tierIndex) fund.tierState.push(false);
    fund.tierState[trade.tierIndex] = true;
  }

  const batchId = String(form.elements.batchId.value || '');
  if (batchId) {
    const batch = fund.trades.find((item) => item.id === batchId);
    if (batch) batch.closed = true;
  }

  persist();
  hideSheet();
  render();
  toast(
    pending
      ? '当日净值未更新，记录已暂存（净值更新后自动确认）'
      : type === 'SELL' ? '卖出已登记' : '买入已登记',
    'success'
  );
}

function handleManualNav(form) {
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const nav = num(form.elements.nav.value);
  const navDate = form.elements.navDate.value || todayISO();
  if (nav <= 0) {
    toast('请输入有效净值', 'error');
    return;
  }

  fund.nav = nav;
  fund.navDate = navDate;
  fund.navUpdatedAt = Date.now();
  raisePeak(fund, nav, navDate); // 持久化峰值单调抬升
  const history = Array.isArray(fund.navHistory) ? fund.navHistory : [];
  const index = history.findIndex((item) => item.date === navDate);
  if (index >= 0) history[index] = { date: navDate, nav };
  else history.push({ date: navDate, nav });
  history.sort((a, b) => a.date.localeCompare(b.date));
  fund.navHistory = history.slice(-730);
  // 手动补录净值同样会确认对应日期的暂存交易
  const settled = settleFundPending(fund);

  persist();
  hideSheet();
  render();
  toast(settled > 0 ? `净值已更新，已确认 ${settled} 笔暂存交易` : '净值已更新', 'success');
}

async function lookupFund(button) {
  const form = button.closest('form');
  if (!form) return;
  const code = String(form.elements.code.value || '').trim();
  const status = form.querySelector('#lookup-status');
  if (!isFundCode(code)) {
    if (status) {
      status.textContent = '请输入 6 位基金代码';
      status.dataset.tone = 'error';
    }
    return;
  }

  button.disabled = true;
  if (status) {
    status.textContent = '查询中…';
    status.dataset.tone = '';
  }

  try {
    const quotes = await fetchQuotes([code]);
    const quote = quotes.get(code);
    if (!quote || !(quote.nav > 0)) throw new Error('未查到该基金');
    form.elements.name.value = quote.name || form.elements.name.value;
    form.elements.nav.value = quote.nav.toFixed(4);
    if (quote.navDate) form.elements.navDate.value = quote.navDate;
    if (status) {
      status.textContent = `${quote.name} · ${quote.navDate} · ${quote.nav.toFixed(4)}`;
      status.dataset.tone = 'ok';
    }
  } catch (error) {
    if (status) {
      status.textContent = `查询失败：${error.message}`;
      status.dataset.tone = 'error';
    }
  } finally {
    button.disabled = false;
  }
}

async function deleteFund(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  const ok = await confirmDialog({
    title: '删除基金',
    message: `确定删除「${fund.name || fund.code}」及其全部交易记录吗？此操作不可恢复。`,
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;
  state.funds = state.funds.filter((item) => item.id !== fundId);
  persist();
  if (parseRoute().name === 'detail') location.hash = '#/holdings';
  else render();
  toast('已删除', 'success');
}

async function deleteTrade(fundId, tradeId) {
  const fund = getFund(fundId);
  const trade = fund && fund.trades.find((item) => item.id === tradeId);
  if (!fund || !trade) return;
  const isConvert = trade.source === 'CONVERT' && !!trade.convertId;
  const ok = await confirmDialog({
    title: isConvert ? '删除转换记录' : '删除交易记录',
    message: isConvert
      ? '该记录属于基金转换，删除时会同时删除另一侧的转换记录，确定继续吗？'
      : '删除后持仓成本与规则线会重新计算，确定继续吗？',
    confirmText: '删除',
    danger: true
  });
  if (!ok) return;
  fund.trades = fund.trades.filter((item) => item.id !== tradeId);
  // 转换成对存在：另一侧记录一并删除，避免单边残留导致金额对不上
  if (isConvert) {
    state.funds.forEach((item) => {
      if (item.id === fund.id) return;
      item.trades = (item.trades || []).filter((row) => row.convertId !== trade.convertId);
    });
  }
  persist();
  render();
  toast(isConvert ? '转换记录已删除' : '记录已删除', 'success');
}

async function resetTiers(fundId) {
  const fund = getFund(fundId);
  if (!fund) return;
  const ok = await confirmDialog({
    title: '重置补仓档位',
    message: '所有档位将恢复为「未执行」，用于新一轮计划。',
    confirmText: '重置'
  });
  if (!ok) return;
  fund.tierState = ((metricsFor(fund).strategy || {}).addTiers || []).map(() => false);
  commit();
  toast('档位已重置', 'success');
}

function handleExport() {
  downloadText(`fundpilot-${todayISO()}.json`, store.exportPayload(state));
  toast('备份已导出', 'success');
}

async function handleImportFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const imported = store.importPayload(text);
    const ok = await confirmDialog({
      title: '导入备份',
      message: `将用备份中的 ${imported.funds.length} 只基金覆盖当前本地数据，确定继续吗？`,
      confirmText: '覆盖导入',
      danger: true
    });
    if (!ok) return;
    state = imported;
    persist();
    render();
    toast('备份已导入', 'success');
  } catch (error) {
    toast(`导入失败：${error.message}`, 'error');
  } finally {
    input.value = '';
  }
}

async function removeCategory(name) {
  const catName = String(name || '').trim();
  if (!catName) return;
  const ok = await confirmDialog({
    title: '删除类别',
    message: `删除「${catName}」类别后，该类基金将变为未分类状态。`,
    confirmText: '删除'
  });
  if (!ok) return;
  state.categories = state.categories.filter((c) => c.name !== catName);
  state.funds.forEach((fund) => {
    if (fund.category === catName) fund.category = '';
  });
  commit();
  toast('类别已删除', 'success');
}

async function clearAllData() {
  const ok = await confirmDialog({
    title: '清空全部数据',
    message: '所有基金、交易与策略设置都会被删除，且无法恢复。建议先导出备份。',
    confirmText: '清空',
    danger: true
  });
  if (!ok) return;
  store.clear();
  state = store.defaultState();
  persist();
  location.hash = '#/holdings';
  render();
  toast('数据已清空', 'success');
}

/** 处理 sheet 内 chip-option 点击：hf-=筛选(多选) / hs-=排序(单选) */
function handleSheetChip(group, value) {
  if (!group) return;

  if (group.startsWith('hf-')) {
    const setMap = {
      'hf-status': holdingsFilterState.statuses,
      'hf-ft': holdingsFilterState.ftypes,
      'hf-ac': holdingsFilterState.assetClasses,
      'hf-cat': holdingsFilterState.categories
    };
    const set = setMap[group];
    if (!set) return;
    if (set.has(value)) set.delete(value);
    else set.add(value);
    showSheet({ title: '筛选基金', body: views.holdingsFilterSheetBody(state, holdingsFilterState), tall: true });
    render();
  } else if (group.startsWith('hs-')) {
    if (group === 'hs-by') holdingsSortBy = value;
    else if (group === 'hs-dir') holdingsSortDir = value;
    render();
    showSheet({ title: '排序基金', body: views.holdingsSortSheetBody(holdingsSortBy, holdingsSortDir, holdingsPeriodKey != null) });
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const el = event.target.closest('[data-action="toggle-alloc"]');
  if (!el) return;
  event.preventDefault();
  el.click();
});

document.addEventListener('click', (event) => {
  // sheet 里的筛选/排序 chip 点击处理（chip-option label）。
  // 注意：定投周几等自带 data-action 的 chip-option 走下方统一委托，此处只拦纯筛选 chip。
  const chip = event.target.closest('.chip-option');
  if (chip && !chip.dataset.action) {
    const group = chip.dataset.group;
    const value = chip.dataset.value;
    event.preventDefault();
    event.stopPropagation();
    handleSheetChip(group, value);
    return;
  }

  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  switch (action) {
    case 'close-sheet':
      hideSheet();
      break;
    case 'back': {
      // hash 路由不依赖浏览器历史（iOS Safari history.length 恒 ≥ 2，back 可能跳出应用）：
      // 二级页（详情/交易明细）固定回持仓页，其余回宏观首页
      const from = parseRoute().name;
      location.hash = from === 'detail' || from === 'trades' || from === 'market' ? '#/holdings' : '#/macro';
      break;
    }
    case 'add-fund':
      openAddFund();
      break;
    case 'open-batch-import':
      openBatchImport(); // showSheet 会替换当前弹层（从添加基金弹层跳转亦可）
      break;
    case 'batch-parse':
      handleBatchParse();
      break;
    case 'batch-import-file': {
      // 文件选择框自身的 click 冒泡到此委托时不再触发，避免递归
      if (event.target.tagName === 'INPUT') break;
      const fileInput = document.querySelector('input[data-action="batch-import-file"]');
      if (fileInput) fileInput.click();
      break;
    }
    case 'batch-import-confirm':
      confirmBatchImport();
      break;
    case 'macro-refresh':
      loadMacro({ force: true })
        .catch((error) => toast(`宏观数据加载失败：${error.message}`, 'error'))
        .finally(() => {
          if (parseRoute().name === 'macro') render();
        });
      break;
    case 'alloc-tab':
      // 配置页标签切换（三资产 / 自定义分类），UI 临时状态不持久化
      views.setAllocTab(target.dataset.tab);
      render();
      break;
    case 'toggle-alloc': {
      const catName = target.closest('[data-category]')?.dataset.category;
      if (catName) {
        if (expandedAllocCats.has(catName)) expandedAllocCats.delete(catName);
        else expandedAllocCats.add(catName);
        render();
      }
      break;
    }
    case 'toggle-asset': {
      // 三资产行展开/折叠（基金明细 + 目标修改）
      const clsKey = target.dataset.class;
      if (clsKey) {
        if (expandedAssetClasses.has(clsKey)) expandedAssetClasses.delete(clsKey);
        else expandedAssetClasses.add(clsKey);
        render();
      }
      break;
    }
    case 'open-holdings-filter': {
      showSheet({
        title: '筛选基金',
        body: views.holdingsFilterSheetBody(state, holdingsFilterState),
        tall: true
      });
      break;
    }
    case 'open-holdings-sort': {
      showSheet({
        title: '排序基金',
        body: views.holdingsSortSheetBody(holdingsSortBy, holdingsSortDir, holdingsPeriodKey != null)
      });
      break;
    }
    case 'set-period': {
      const key = target.dataset.key;
      if (!['W1', 'M1', 'M3', 'CUSTOM'].includes(key)) break;
      if (key === 'CUSTOM') {
        // 自选：打开日期 sheet（保存后激活）；已激活自选时再次点击重新打开以便修改
        showSheet(views.periodSheet(holdingsPeriodKey === 'CUSTOM' ? holdingsPeriodDate : ''));
        break;
      }
      // 同一预置再点一次 → 取消（排序还原）
      const cancel = holdingsPeriodKey === key;
      holdingsPeriodKey = cancel ? null : key;
      if (cancel) restorePeriodSort();
      else activatePeriodSort();
      render();
      break;
    }
    case 'reset-holdings-filter': {
      holdingsFilterState.statuses.clear();
      holdingsFilterState.ftypes.clear();
      holdingsFilterState.assetClasses.clear();
      holdingsFilterState.categories.clear();
      // 如果筛选 sheet 还开着，刷新 body
      const sheet = document.getElementById('sheet-root');
      if (sheet && !sheet.hidden) {
        showSheet({ title: '筛选基金', body: views.holdingsFilterSheetBody(state, holdingsFilterState), tall: true });
      }
      render();
      break;
    }
    case 'toggle-attention':
      views.toggleAttentionExpanded();
      render();
      break;
    case 'run-backtest': {
      const fundSelect = document.querySelector('select[name="strategyFund"]');
      const fund = getFund(fundSelect ? fundSelect.value : '');
      const range = resolveBacktestRange();
      if (range === undefined) break; // 自选时间段校验失败，已 toast
      // 回测当前基金生效方案（NONE/锁定类按全局默认参数回测，仅作参考）
      const strategy = resolveFundStrategy(fund || {}) || resolveFundStrategy({});
      views.setBacktestResult(
        fund
          ? backtestStrategy(fund.navHistory, strategy, 10000, range) // range=null = 全部时间不过滤
          : { ok: false, reason: '未找到基金，请重新选择' }
      );
      render();
      break;
    }
    case 'pick-backtest-range': {
      const rangeKey = target.dataset.range;
      const startInput = document.querySelector('input[name="btStartDate"]');
      const endInput = document.querySelector('input[name="btEndDate"]');
      views.setBacktestRange(rangeKey, startInput ? startInput.value : '', endInput ? endInput.value : '');
      // 纯视觉切换（不经 render，避免丢失未运行的选项与输入）
      const group = target.closest('[data-action-group="bt-range"]');
      if (group) {
        group.querySelectorAll('.chip-option').forEach((el) => {
          el.classList.toggle('is-on', el === target);
        });
      }
      const panel = document.querySelector('[data-bt-panel="dates"]');
      if (panel) panel.hidden = rangeKey !== 'CUSTOM';
      break;
    }
    case 'batch-optimize': {
      const batchState = views.getBatchOptimizeState();
      if (batchState && batchState.running) break;
      const eligible = state.funds.filter((f) => fundAssetKind(f) === 'EQUITY' && f.strategyOverride !== 'NONE');
      if (!eligible.length) {
        toast('没有可寻优的权益基金（锁定类与停用策略的基金不参与）', 'warn');
        break;
      }
      if (!confirm(`将对 ${eligible.length} 只权益基金逐一寻优，并把各自第 1 名候选保存为单基金方案（覆盖已有方案）。继续？`)) break;
      runBatchOptimize(eligible.map((f) => f.id));
      break;
    }
    case 'run-optimize': {
      const fundSelect = document.querySelector('select[name="strategyFund"]');
      const fund = getFund(fundSelect ? fundSelect.value : '');
      const range = resolveOptimizeRange();
      if (range === undefined) break; // 自选时间段校验失败，已 toast
      // 持久化选择：运行后重渲染不重置时间段
      views.setOptimizeRange(views.getOptimizeRange().key,
        (document.querySelector('input[name="optStartDate"]') || {}).value || '',
        (document.querySelector('input[name="optEndDate"]') || {}).value || '');
      views.setOptimizeResult(
        fund
          ? optimizeStrategyParams(fund.navHistory, range)
          : { ok: false, reason: '未找到基金，请重新选择' }
      );
      render();
      break;
    }
    case 'save-fund-strategy': {
      const checked = document.querySelector('input[name="optPick"]:checked');
      const index = checked ? Number(checked.value) : -1;
      const result = views.getOptimizeResult();
      const candidate = result && result.ok && result.candidates[index];
      if (!candidate) {
        toast('请先运行寻优并选择一组参数', 'error');
        break;
      }
      const fundSelect = document.querySelector('select[name="strategyFund"]');
      saveFundStrategy(fundSelect ? fundSelect.value : '', candidate);
      break;
    }
    case 'pick-opt-range': {
      const rangeKey = target.dataset.range;
      const startInput = document.querySelector('input[name="optStartDate"]');
      const endInput = document.querySelector('input[name="optEndDate"]');
      views.setOptimizeRange(rangeKey, startInput ? startInput.value : '', endInput ? endInput.value : '');
      // 纯视觉切换（不经 render，避免丢失未运行的选项与输入）
      const group = target.closest('[data-action-group="opt-range"]');
      if (group) {
        group.querySelectorAll('.chip-option').forEach((el) => {
          el.classList.toggle('is-on', el === target);
        });
      }
      const panel = document.querySelector('[data-opt-panel="dates"]');
      if (panel) panel.hidden = rangeKey !== 'CUSTOM';
      break;
    }
    case 'lookup-fund':
      lookupFund(target);
      break;
    case 'refresh-all':
      refreshFunds();
      loadProxyQuotes({ force: true }).catch(() => {});
      break;
    case 'refresh-fund':
      refreshFunds([target.dataset.fund]);
      loadProxyQuotes({ force: true }).catch(() => {});
      break;
    case 'open-fund':
      location.hash = `#/fund/${target.dataset.id}`;
      break;
    case 'tier-trade': {
      openTrade(target.dataset.fund, {
        source: 'ADD',
        tierIndex: Number(target.dataset.tier),
        amount: Number(target.dataset.amount) || 0,
        note: `第 ${Number(target.dataset.tier) + 1} 档补仓`
      });
      break;
    }
    case 'add-trade':
      openTrade(target.dataset.fund, { source: 'BASE' });
      break;
    case 'close-batch': {
      const fundId = target.dataset.fund;
      const fund = getFund(fundId);
      if (!fund) break;
      const shares = num(target.dataset.shares);
      openTrade(fundId, {
        type: 'SELL',
        shares,
        amount: shares * (num(fund.nav) || 1),
        batchId: target.dataset.trade,
        note: '补仓批次独立了结'
      });
      break;
    }
    case 'manual-nav': {
      const fund = getFund(target.dataset.fund);
      if (fund) {
        showSheet({
          title: '手动录入净值',
          subtitle: fund.name || fund.code,
          body: views.manualNavSheetBody(fund)
        });
      }
      break;
    }
    case 'reset-tiers':
      resetTiers(target.dataset.fund);
      break;
    case 'delete-fund':
      deleteFund(target.dataset.fund);
      break;
    case 'delete-trade':
      deleteTrade(target.dataset.fund, target.dataset.trade);
      break;
    case 'edit-trade':
      openEditTrade(target.dataset.fund, target.dataset.trade);
      break;
    case 'open-market':
      location.hash = '#/market';
      break;
    case 'market-refresh':
      loadMarket({ force: true }).catch(() => {});
      break;
    case 'open-trades':
      location.hash = '#/trades';
      break;
    case 'open-sip':
      openSip(target.dataset.fund);
      break;
    case 'stop-sip':
      stopSip(target.dataset.fund);
      break;
    case 'open-target':
      openTarget(target.dataset.fund);
      break;
    case 'clear-target':
      clearTarget(target.dataset.fund);
      break;
    case 'open-watch':
      openWatch(target.dataset.fund);
      break;
    case 'clear-watch':
      clearWatch(target.dataset.fund);
      break;
    case 'open-peak':
      openPeak(target.dataset.fund);
      break;
    case 'clear-peak':
      clearPeak(target.dataset.fund);
      break;
    case 'open-proxy':
      openProxy(target.dataset.fund);
      break;
    case 'pick-proxy':
      pickProxySuggestion(target);
      break;
    case 'clear-proxy':
      clearProxy(target.dataset.fund);
      break;
    case 'pick-sip-weekday': {
      sipWeekdayDraft = Number(target.dataset.day) || 1;
      const group = target.closest('[data-action-group="sip-weekday"]');
      if (group) {
        group.querySelectorAll('.chip-option').forEach((el) => {
          el.classList.toggle('is-on', el === target);
        });
      }
      break;
    }
    case 'trades-filter':
      views.setTradesFilterType(target.dataset.type);
      render();
      break;
    case 'open-fund': {
      const fundId = target.dataset.id || target.closest('[data-id]')?.dataset.id;
      if (fundId) location.hash = `#/fund/${fundId}`;
      break;
    }
    case 'export':
      handleExport();
      break;
    case 'import': {
      const input = document.getElementById('import-file');
      if (input) input.click();
      break;
    }
    case 'remove-category':
      removeCategory(target.dataset.name);
      break;
    case 'move-category': {
      const idx = Number(target.dataset.index);
      const dir = Number(target.dataset.dir);
      const next = idx + dir;
      if (!Number.isInteger(idx) || !Number.isInteger(dir)) break;
      if (next < 0 || next >= state.categories.length) break;
      const cats = state.categories;
      [cats[idx], cats[next]] = [cats[next], cats[idx]];
      commit();
      break;
    }
    case 'unassign-category': {
      const fund = getFund(target.dataset.fund);
      if (!fund) break;
      fund.category = '';
      commit();
      break;
    }
    case 'clear-data':
      clearAllData();
      break;
    default:
      break;
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();

  switch (form.dataset.form) {
    case 'add-fund':
      handleAddFund(form);
      break;
    case 'fund-strategy':
      handleFundScheme(form);
      break;
    case 'add-trade':
      handleTrade(form);
      break;
    case 'manual-nav':
      handleManualNav(form);
      break;
    case 'categories':
      handleCategories(form);
      break;
    case 'save-sip':
      handleSip(form);
      break;
    case 'save-target':
      handleTarget(form);
      break;
    case 'save-peak':
      handlePeak(form);
      break;
    case 'save-watch':
      handleWatch(form);
      break;
    case 'save-period':
      handlePeriod(form);
      break;
    case 'save-proxy':
      handleProxy(form);
      break;
    default:
      break;
  }
});

function handleCategories(form) {
  const rows = form.querySelectorAll('.cat-edit-row');
  const seen = new Set();
  const newCategories = [];
  let renameMap = {}; // oldName -> newName

  for (const row of rows) {
    const name = String(row.querySelector('[name="cat-name"]').value || '').trim();
    const targetPct = num(row.querySelector('[name="cat-target"]').value);
    const oldName = String(row.dataset.oldName || '').trim();
    if (!name) continue;
    if (seen.has(name)) {
      toast(`类别名「${name}」重复`, 'error');
      return;
    }
    seen.add(name);
    newCategories.push({ name, targetPct });
    if (oldName && oldName !== name) {
      renameMap[oldName] = name;
    }
  }

  // 新增行
  const newName = String(form.elements.newCatName?.value || '').trim();
  const newTarget = num(form.elements.newCatTarget?.value);
  if (newName) {
    if (seen.has(newName)) {
      toast(`类别名「${newName}」已存在`, 'error');
      return;
    }
    newCategories.push({ name: newName, targetPct: newTarget });
  }

  // 应用重命名
  Object.entries(renameMap).forEach(([oldName, newName]) => {
    state.funds.forEach((fund) => {
      if (fund.category === oldName) fund.category = newName;
    });
  });

  state.categories = newCategories;
  commit();
  toast('类别设置已保存', 'success');
}

document.addEventListener('input', (event) => {
  // 补仓模拟器预览
  if (event.target.matches('[data-sim]')) {
    if (!currentFundId) return;
    const fund = getFund(currentFundId);
    if (!fund) return;

    const metrics = metricsFor(fund);
    const amountInput = document.querySelector('[data-sim="amount"]');
    const priceInput = document.querySelector('[data-sim="price"]');
    if (!amountInput || !priceInput) return;

    const result = simulateAdd(
      metrics.position,
      num(amountInput.value),
      num(priceInput.value),
      metrics.strategy
    );
    const box = document.getElementById('sim-result');
    if (box) box.innerHTML = views.simResultHtml(result, metrics.strategy);
    return;
  }

  // 底仓市值+收益率 实时反推预览
  if (
    event.target.matches('[name="holdingAmount"], [name="returnPct"], [name="nav"]') &&
    document.querySelector('form[data-form="add-fund"]')
  ) {
    updateBaseDerivePreview();
  }

  // 交易 sheet 日期变化 → 实时更新 nav hint
  if (event.target.matches('[name="date"]') && document.querySelector('form[data-form="add-trade"]')) {
    updateTradeNavHint();
  }

  // 对标标的代码输入 → 搜索联想候选列表（防抖在 handleProxyCodeInput 内）
  if (event.target.matches('[name="proxyCode"]') && event.target.closest('[data-form="save-proxy"]')) {
    handleProxyCodeInput(event.target.closest('[data-form="save-proxy"]'));
  }
});

document.addEventListener('change', (event) => {
  // 策略页顶部基金选择器：切换视角（清空回测/寻优结果并重渲染）
  if (event.target.matches('select[name="strategyFund"]')) {
    views.setStrategyFund(event.target.value);
    render();
    return;
  }
  // 方案详情卡：启用/停用分档策略
  if (event.target.matches('[data-action="toggle-strategy"]')) {
    toggleFundStrategy(event.target.dataset.fund, event.target.checked);
    return;
  }
  // 交易 sheet BUY/SELL segmented 切换 → 显示/隐藏对应 panel + 买入性质 + 按钮文案
  const toggle = event.target.closest('[data-toggle="trade-panel"]');
  if (toggle) {
    const form = document.querySelector('form[data-form="add-trade"]');
    if (!form) return;
    const type = form.elements.type.value;
    form.querySelectorAll('[data-trade-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.tradePanel !== type;
    });
    const sourceField = form.querySelector('[data-source-field]');
    if (sourceField) sourceField.hidden = type !== 'BUY';
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      submitBtn.textContent = form.elements.editId?.value
        ? '保存修改'
        : type === 'SELL'
          ? '登记卖出'
          : type === 'CONVERT'
            ? '登记转换'
            : '登记买入';
    }
    updateTradeNavHint();
    return;
  }
  // 定投 sheet 每日/每周 segmented 切换
  const sipToggle = event.target.closest('[data-toggle="sip-panel"]');
  if (sipToggle) {
    const form = document.querySelector('form[data-form="save-sip"]');
    if (!form) return;
    const freq = form.elements.freq.value;
    form.querySelectorAll('[data-sip-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.sipPanel !== freq;
    });
  }

  // 交易 sheet 买入计价方式切换（按金额 / 按份额）→ 显示对应输入框
  const buyModeToggle = event.target.closest('[data-toggle="buy-mode"]');
  if (buyModeToggle) {
    const form = document.querySelector('form[data-form="add-trade"]');
    if (!form) return;
    const mode = form.elements.buyMode.value === 'SHARES' ? 'SHARES' : 'AMOUNT';
    form.querySelectorAll('[data-buy-input]').forEach((panel) => {
      panel.hidden = panel.dataset.buyInput !== mode;
    });
  }
});

function updateTradeNavHint() {
  const form = document.querySelector('form[data-form="add-trade"]');
  if (!form) return;
  const hint = document.getElementById('trade-nav-hint');
  if (!hint) return;
  const fund = getFund(form.dataset.fund);
  if (!fund) return;
  const date = form.elements.date.value || todayISO();

  let navInfo = null;
  // 编辑模式：日期未改时提示沿用原记录净值
  if (form.dataset.origDate && date === form.dataset.origDate && num(form.dataset.origNav) > 0) {
    navInfo = { nav: num(form.dataset.origNav), date, source: 'record' };
  }
  if (!navInfo) navInfo = resolveTradeNav(fund, date);

  if (navInfo.pending) {
    hint.innerHTML = '<b class="warn">⏳ 该日净值尚未公布：记录将暂存，净值更新后按当日净值自动确认</b>';
    return;
  }
  const sourceLabel = navInfo.source === 'record' ? '（原记录）' : navInfo.source === 'latest' ? '（最新）' : '';
  hint.innerHTML = `将使用 ${navInfo.date} 净值 <b>${navInfo.nav.toFixed(4)}</b>${sourceLabel}`;
}

function updateBaseDerivePreview() {
  const form = document.querySelector('form[data-form="add-fund"]');
  if (!form) return;
  const hint = document.getElementById('base-derive-hint');
  if (!hint) return;

  const holdingAmount = num(form.elements.holdingAmount?.value);
  const returnPct = num(form.elements.returnPct?.value);
  const currentNav = num(form.elements.nav?.value);

  if (holdingAmount <= 0 || currentNav <= 0) {
    hint.hidden = true;
    return;
  }

  const cost = holdingAmount / (1 + returnPct / 100);
  const shares = holdingAmount / currentNav;
  const costNav = cost / shares;

  document.getElementById('derived-cost').textContent = cost.toFixed(2);
  document.getElementById('derived-shares').textContent = shares.toFixed(2);
  document.getElementById('derived-nav').textContent = costNav.toFixed(4);
  hint.hidden = false;
}

document.addEventListener('change', (event) => {
  const toggle = event.target.closest('[data-action="toggle-logic"]');
  if (toggle) {
    const fund = getFund(toggle.dataset.fund);
    if (fund) {
      fund.logicIntact = Boolean(toggle.checked);
      persist();
      render();
    }
    return;
  }

  // 未分类基金 → 分配类别
  const assignSelect = event.target.closest('[data-action="assign-category"]');
  if (assignSelect) {
    const fund = getFund(assignSelect.dataset.fund);
    if (fund) {
      fund.category = String(assignSelect.value || '').trim();
      commit();
    }
    return;
  }

  if (event.target.id === 'import-file') {
    handleImportFile(event.target);
    return;
  }

  // 批量导入底仓：加载本地 CSV/TXT 文件到文本框并自动解析
  if (event.target.dataset && event.target.dataset.action === 'batch-import-file') {
    handleBatchImportFile(event.target);
  }
});

function handleBatchImportFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  input.value = ''; // 清空以便重复选择同一文件
  if (file.size > 1024 * 1024) {
    toast('文件过大（超过 1MB），请拆分后导入', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const form = document.querySelector('form[data-form="batch-import"]');
    if (!form) return;
    // 去除 Excel 导出 CSV 常见的 UTF-8 BOM
    form.elements.payload.value = String(reader.result || '').replace(/^\uFEFF/, '').trim();
    handleBatchParse();
  };
  reader.onerror = () => toast('文件读取失败', 'error');
  reader.readAsText(file);
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('.fund-card[data-action="open-fund"]');
  if (!card) return;
  event.preventDefault();
  location.hash = `#/fund/${card.dataset.id}`;
});

window.addEventListener('hashchange', render);

// 启动时结算暂存交易（净值早已更新但未确认的记录补确认），再执行定投补记
let settledAtBoot = 0;
state.funds.forEach((fund) => {
  settledAtBoot += settleFundPending(fund);
});
if (settledAtBoot > 0) {
  persist();
  toast(`已按当日净值确认 ${settledAtBoot} 笔暂存交易`, 'success');
}

// 启动时执行定投补记（净值已出的交易日自动补投；缺净值待刷新后自动补）
applySip();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    // updateViaCache:'none'：sw.js 更新检查绕过 HTTP 缓存（GitHub Pages max-age=600 会卡发版）
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        // 新 SW 激活接管后自动刷新一次，确保新版本代码立即生效（旧页面仍运行旧模块）
        let reloaded = false;
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'activated' && !reloaded && navigator.serviceWorker.controller) {
              reloaded = true;
              location.reload();
            }
          });
        });
      })
      .catch(() => {});
  });
}

render();

// 每日首次启动后台自动刷新宏观快照（旧快照仍先展示，不阻塞首屏）
// 必须放在初始 render 之后：loadMacro 内部会调用 render，依赖 app 容器已初始化
if (!macroData || cnDayKey(macroData.updatedAt) !== cnDayKey()) {
  loadMacro().catch(() => {});
}
