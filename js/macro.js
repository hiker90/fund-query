/**
 * 宏观数据源：东方财富公开接口（与 quote.js 一致，支持 CORS，静态页面直连）。
 * 行情批量走 ulist 接口；历史序列走 K 线接口；股债性价比基于沪深300 PE-TTM
 * 与中国10年期国债收益率，分位窗口为近5年。
 *
 * 指标口径（界面均已标注）：
 * - 期限利差：中/美均采用 10Y−2Y 口径（东财全球债有 2Y 品种：171.CN2Y / 171.US2Y）
 * - 美国实际利率：美国通胀预期无 CORS 接口，用 US10Y − WTI 同比 近似
 *
 * 数据源兜底链路（任一层失败自动降级到下一层）：
 * 1. 东财 push2 主域 → 镜像域名轮询（push2delay / 90.push2 等）
 * 2. 同接口 JSONP 桥接（push2 支持 cb 参数，绕过 fetch/CORS 拦截）
 * 3. 天天基金接口代理基金补日涨跌：fundmobapi 批量净值（CORS）→ fundgz 估值 JSONP 逐只补漏
 *    —— 仅黄金/原油/沪深300 有场外代理基金；收益率与 PE 无代理，降级显示「—」
 */

const TIMEOUT_MS = 10000;
const PROXY_QUOTE_TIMEOUT_MS = 4000; // 盘中行情时效性优先，单个通道 4 秒超时，避免整轮兜底长时间无数据
const CACHE_TTL = 5 * 60 * 1000; // 5 分钟内存缓存
const HISTORY_YEARS = 5;
const OIL_HISTORY_DAYS = 450; // 取 450 个自然日 WTI 日K：一年约 250 个交易日，留足余量保证 365 天锚点在窗口内

const MACO_SECIDS = '171.US10Y,171.US2Y,100.UDI,171.CN10Y,171.CN2Y,101.GC00Y,102.CL00Y,1.000300';
const CSI300_SECID = '1.000300';

// 东财行情镜像域名（主域不可用时轮询）
const QUOTE_HOSTS = [
  'https://push2.eastmoney.com',
  'https://push2delay.eastmoney.com',
  'https://90.push2.eastmoney.com'
];
const KLINE_HOSTS = [
  'https://push2his.eastmoney.com',
  'https://90.push2his.eastmoney.com',
  'https://25.push2his.eastmoney.com'
];

// 天天基金代理基金：宏观标的 → 可观测该标的的场外基金
const PROXY_FUNDS = {
  GC00Y: '000217',  // 华安黄金ETF联接C → COMEX 黄金
  CL00Y: '501018',  // 南方原油A → NYMEX 原油
  '000300': '000961' // 天弘沪深300ETF联接A → 沪深300
};

let cache = null; // { data, ts }

function beginAbort(timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return { controller, done: () => clearTimeout(timer) };
}

async function fetchJson(url, timeout = TIMEOUT_MS) {
  const { controller, done } = beginAbort(timeout);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`接口返回 ${response.status}`);
    return await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('请求超时，请检查网络');
    if (error instanceof TypeError) throw new Error('网络不可用或接口被拦截');
    throw error;
  } finally {
    done();
  }
}

let jsonpSeq = 0;

/** JSONP 桥接：注入 <script> 读取 cb 回调数据，绕过 fetch/CORS 拦截 */
function fetchJsonp(url, timeout = TIMEOUT_MS) {
  const cbName = `cbMacro${Date.now().toString(36)}${jsonpSeq++}`;
  const src = `${url}${url.includes('?') ? '&' : '?'}cb=${cbName}`;
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('JSONP 请求超时'));
    }, timeout);
    function cleanup() {
      clearTimeout(timer);
      delete window[cbName];
      if (script.parentNode) script.parentNode.removeChild(script);
    }
    window[cbName] = (data) => {
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('JSONP 加载失败'));
    };
    script.src = src;
    document.head.appendChild(script);
  });
}

function buildUrl(host, path, params, extra = {}) {
  const query = new URLSearchParams({ ...params, ...extra });
  return `${host}${path}?${query.toString()}`;
}

/**
 * 兜底请求：依次尝试镜像域名 fetch，全部失败后用 JSONP 桥接重试一轮。
 * cb 只能由 fetchJsonp 拼接一次（重复 cb 会让服务端回调名与本地等待函数不一致）。
 * validate 可同时拦截 HTTP 成功但 data=null / diff=[] 的业务失败，继续尝试下一通道。
 */
async function fetchJsonFallback(hosts, path, params, { timeout = TIMEOUT_MS, validate = null } = {}) {
  let lastError = null;
  for (const host of hosts) {
    try {
      const payload = await fetchJson(buildUrl(host, path, params), timeout);
      if (validate && !validate(payload)) throw new Error('接口返回空数据');
      return payload;
    } catch (error) {
      lastError = error;
    }
  }
  for (const host of hosts) {
    try {
      const payload = await fetchJsonp(buildUrl(host, path, params), timeout);
      if (validate && !validate(payload)) throw new Error('接口返回空数据');
      return payload;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('全部数据源不可用');
}

// 东财行业板块（细分行业）：fs=m:90 t:2（+ 为东财分隔符，须原样发送，不能被
// URLSearchParams 编码成 %2B），故此类请求不走 buildUrl，直接拼固定 path。
// pz 服务端上限 100（total 远超 100），单页只能覆盖涨或跌一端，故两端各取一页。
const SECTOR_PATH_TPL =
  '/api/qt/clist/get?pn=1&pz=100&po=%PO%&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2&fields=f2,f3,f12,f14';

function parseSectorRows(payload) {
  const diff = (payload && payload.data && payload.data.diff) || [];
  const rows = [];
  for (const row of diff) {
    if (!row || !row.f12) continue;
    const name = String(row.f14 || '').trim();
    const changePct = Number(row.f3);
    // 停牌/异常板块的 f3 为 '-' → Number 后 NaN，直接跳过
    if (!name || !Number.isFinite(changePct)) continue;
    rows.push({ code: String(row.f12), name, changePct });
  }
  return rows;
}

/** 取板块一页（po=1 涨幅降序 / po=0 跌幅升序），镜像域名 → JSONP 兜底 */
async function fetchSectorPage(po) {
  const path = SECTOR_PATH_TPL.replace('%PO%', String(po));
  let lastError = null;
  for (const host of QUOTE_HOSTS) {
    try {
      return await fetchJson(`${host}${path}`);
    } catch (error) {
      lastError = error;
    }
  }
  for (const host of QUOTE_HOSTS) {
    try {
      return await fetchJsonp(`${host}${path}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('板块行情全部数据源不可用');
}

/**
 * 当日行业板块涨跌：涨/跌两端各取一页（各 100 条）合并去重，
 * 保证领涨与领跌 TOP10 都准确，供「市场热力图」使用。
 * @returns {Promise<{rows: Array<{code,name,changePct}>, total: number}>}
 */
export async function fetchSectorBoard() {
  const [top, bottom] = await Promise.allSettled([fetchSectorPage(1), fetchSectorPage(0)]);
  const ok = [top, bottom].filter((item) => item.status === 'fulfilled');
  if (!ok.length) {
    throw (top.status === 'rejected' && top.reason) || new Error('板块行情全部数据源不可用');
  }
  const seen = new Set();
  const rows = [];
  for (const item of ok) {
    for (const row of parseSectorRows(item.value)) {
      if (seen.has(row.code)) continue; // 两端页在板块总数较小时会重叠
      seen.add(row.code);
      rows.push(row);
    }
  }
  const total = Number(top.status === 'fulfilled' && top.value && top.value.data && top.value.data.total) || rows.length;
  return { rows, total };
}

/** 批量行情：一次请求取全部宏观标的（价格 + 日涨跌幅） */
export async function fetchMacroQuotes() {
  const payload = await fetchJsonFallback(QUOTE_HOSTS, '/api/qt/ulist.np/get', {
    secids: MACO_SECIDS,
    fltt: '2',
    fields: 'f2,f3,f12,f14'
  });
  const diff = (payload && payload.data && payload.data.diff) || [];
  const map = new Map();
  for (const row of diff) {
    if (!row || !row.f12) continue;
    const price = Number(row.f2);
    map.set(String(row.f12), {
      code: String(row.f12),
      name: String(row.f14 || '').trim(),
      price: Number.isFinite(price) ? price : 0,
      changePct: Number(row.f3) || 0
    });
  }
  return map;
}

/**
 * 对标标的代码 → 候选市场优先级（0=深、1=沪、100=国际指数、118=上金所、124=港股）。
 * 沪深两市存在同码证券（如 000905 沪市=中证500 指数、深市=厦门港务股票），
 * 按代码板块前缀确定优先市场：000xxx 中证/上证指数优先沪市，399xxx 深市指数，
 * 5xxxxx 沪市 ETF/LOF，15/16xxxx 深市 ETF/LOF；字母代码走国际指数市场
 * （美股/欧股/恒生=100，恒生科技等=124），AU9999 走上金所 118。
 */
function proxyMarkets(code) {
  if (/^\d{6}$/.test(code)) {
    if (/^39/.test(code)) return [0];
    if (/^000|^88/.test(code)) return [1, 0];
    if (/^5/.test(code)) return [1];
    if (/^1[56]/.test(code)) return [0];
    return [1, 0];
  }
  if (/^AU9999$/.test(code)) return [118];
  return [100, 124];
}

function proxySecids(code) {
  return proxyMarkets(code).map((m) => `${m}.${code}`);
}

const SUGGEST_HOSTS = [
  'https://searchadapter.eastmoney.com',
  'https://searchcodetable.eastmoney.com'
];

/**
 * 对标标的搜索联想：输入代码/名称/拼音 → 候选列表（仅指数与基金类，剔除个股）。
 * searchadapter 无 CORS 头，直接走 JSONP（已验证 cb 参数支持）。
 * @returns {Promise<Array<{code: string, name: string, typeName: string, quoteId: string}>>}
 */
export async function fetchProxySuggestions(input) {
  const q = String(input || '').trim();
  if (q.length < 2) return [];
  const payload = await fetchJsonp(buildUrl(SUGGEST_HOSTS[0], '/api/suggest/get', { input: q, type: '14', count: '12' }));
  const rows = (payload && payload.QuotationCodeTable && payload.QuotationCodeTable.Data) || [];
  const out = [];
  const seen = new Set();
  for (const row of rows || []) {
    const code = String(row && row.Code || '');
    const quoteId = String(row && row.QuoteID || '');
    const typeName = String(row && row.SecurityTypeName || '').trim();
    const classify = String(row && row.Classify || '').trim();
    const market = quoteId.split('.')[0];
    const isIndex = typeName === '指数' || classify.includes('Index');
    const isFund = classify === 'Fund' || typeName.includes('ETF') || typeName === '基金' || typeName.includes('LOF');
    // 仅保留指数与 ETF/LOF 类候选（对标用途），且限定我们支持行情的市场
    if (!isIndex && !isFund) continue;
    if (!['0', '1', '100', '124', '118'].includes(market)) continue;
    const key = quoteId || `${market}.${code}`;
    if (!code || seen.has(key)) continue;
    seen.add(key);
    out.push({ code, name: String(row.Name || '').trim() || code, typeName, quoteId: key });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeProxyCodes(codes) {
  return [...new Set((codes || []).map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))];
}

/** 解析 ulist 响应并按市场优先级匹配；无效涨跌（停牌/异常 '-'）不生成伪 0% 数据 */
export function parseProxyQuotePayload(codes, payload) {
  const list = normalizeProxyCodes(codes);
  const map = new Map();
  const diff = (payload && payload.data && payload.data.diff) || [];
  const byKey = new Map(); // `${f13}.${code}` → row
  const firstByCode = new Map(); // 同码兜底：保留首个返回行
  for (const row of diff) {
    if (!row || !row.f12) continue;
    const code = String(row.f12).toUpperCase();
    byKey.set(`${row.f13}.${code}`, row);
    if (!firstByCode.has(code)) firstByCode.set(code, row);
  }
  for (const code of list) {
    let row = null;
    for (const market of proxyMarkets(code)) {
      const hit = byKey.get(`${market}.${code}`);
      if (hit) {
        row = hit;
        break;
      }
    }
    if (!row) row = firstByCode.get(code);
    if (!row) continue;
    const price = Number(row.f2);
    const changePct = Number(row.f3);
    if (!Number.isFinite(changePct)) continue;
    map.set(code, {
      name: String(row.f14 || '').trim() || code,
      price: Number.isFinite(price) ? price : 0,
      changePct
    });
  }
  return map;
}

function hasQuoteRows(payload) {
  const diff = payload && payload.data && payload.data.diff;
  return Array.isArray(diff) && diff.length > 0;
}

function fetchProxyQuoteBatch(codes) {
  return fetchJsonFallback(QUOTE_HOSTS, '/api/qt/ulist.np/get', {
    secids: codes.flatMap(proxySecids).join(','),
    fltt: '2',
    fields: 'f2,f3,f12,f13,f14'
  }, { timeout: PROXY_QUOTE_TIMEOUT_MS, validate: hasQuoteRows });
}

/** 日 K 最新点 → 盘中参考（f51 日期 / f53 收盘 / f59 涨跌幅），无效点向前跳过 */
export function parseProxyKlineQuote(code, payload) {
  const klines = (payload && payload.data && payload.data.klines) || [];
  for (let i = klines.length - 1; i >= 0; i -= 1) {
    const parts = String(klines[i] || '').split(',');
    if (parts.length < 3 || parts[2] === '' || parts[2] === '-') continue;
    const price = Number(parts[1]);
    const changePct = Number(parts[2]);
    if (!Number.isFinite(changePct)) continue;
    return {
      name: String(code || '').toUpperCase(),
      price: Number.isFinite(price) ? price : 0,
      changePct
    };
  }
  return null;
}

/** 独立域名日 K 兜底：ulist 不可用时仍能取到标的当日涨跌幅 */
async function fetchProxyQuoteKline(code) {
  let lastError = null;
  for (const secid of proxySecids(code)) {
    try {
      const payload = await fetchJsonFallback(KLINE_HOSTS, '/api/qt/stock/kline/get', {
        secid,
        klt: '101',
        fqt: '0',
        fields1: 'f1,f2',
        fields2: 'f51,f53,f59',
        lmt: '2',
        end: '20500101'
      }, {
        timeout: PROXY_QUOTE_TIMEOUT_MS,
        validate: (value) => {
          const rows = value && value.data && value.data.klines;
          return Array.isArray(rows) && rows.length > 0;
        }
      });
      const quote = parseProxyKlineQuote(code, payload);
      if (quote) return quote;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('日 K 行情不可用');
}

/**
 * 批量拉取盘中对标标的行情（push2 ulist，价格 + 日涨跌幅）。
 * 先合并全部候选 secid 一次请求；空数据会触发镜像/JSONP 重试，批量缺漏或失败后再按单只补拉，
 * 防止某个无效 secid 拖累全部基金。全部通道失败才向上抛，由调用方保留上次成功数据。
 * @returns {Promise<Map<string, {name: string, price: number, changePct: number}>>}
 */
export async function fetchProxyQuotes(codes) {
  const list = normalizeProxyCodes(codes);
  const map = new Map();
  if (list.length === 0) return map;
  let batchError = null;
  try {
    const payload = await fetchProxyQuoteBatch(list);
    for (const [code, quote] of parseProxyQuotePayload(list, payload)) map.set(code, quote);
  } catch (error) {
    batchError = error;
  }

  const missing = list.filter((code) => !map.has(code));
  if (missing.length > 0) {
    const results = await Promise.allSettled(missing.map(async (code) => {
      try {
        const payload = await fetchProxyQuoteBatch([code]);
        const quote = parseProxyQuotePayload([code], payload).get(code);
        if (quote) return quote;
      } catch {
        // 单只 ulist 仍失败时继续走独立日 K 域名
      }
      return fetchProxyQuoteKline(code);
    }));
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value) map.set(missing[index], result.value);
    });
    if (map.size === 0 && batchError) {
      const failed = results.find((result) => result.status === 'rejected');
      throw (failed && failed.reason) || batchError;
    }
  }
  return map;
}

/** 沪深300 当前 PE-TTM（近似口径）。
 * 指数行情 f115/f162 均非可靠 PE（多请求取值跳变），f114/10 数值接近真实 PE-TTM，
 * 采用 f114 ÷ 10 近似，合理性 guard：5 ≤ PE ≤ 200 才采纳，否则返回 0（界面降级显示）。 */
async function fetchCsi300Pe() {
  const payload = await fetchJsonFallback(QUOTE_HOSTS, '/api/qt/stock/get', {
    secid: CSI300_SECID,
    fltt: '2',
    fields: 'f43,f58,f114'
  });
  const data = (payload && payload.data) || {};
  const pe = Number(data.f114) / 10;
  return Number.isFinite(pe) && pe >= 5 && pe <= 200 ? pe : 0;
}

/** 日K收盘序列：[{date:'YYYY-MM-DD', close:Number}] */
export async function fetchKlineClose(secid, begDate) {
  const payload = await fetchJsonFallback(KLINE_HOSTS, '/api/qt/stock/kline/get', {
    secid,
    klt: '101',
    fqt: '0',
    fields1: 'f1,f2',
    fields2: 'f51,f53',
    beg: begDate,
    end: '20500101'
  });
  const klines = (payload && payload.data && payload.data.klines) || [];
  const series = [];
  for (const line of klines) {
    const parts = String(line).split(',');
    if (parts.length < 2) continue;
    const close = Number(parts[1]);
    if (!Number.isFinite(close) || close <= 0) continue;
    series.push({ date: parts[0], close });
  }
  return series;
}

/** 天天基金估值 JSONP：回调名固定为 jsonpgz，需串行调用 */
function fetchFundGz(code, timeout = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('天天基金估值请求超时'));
    }, timeout);
    function cleanup() {
      clearTimeout(timer);
      delete window.jsonpgz;
      if (script.parentNode) script.parentNode.removeChild(script);
    }
    window.jsonpgz = (data) => {
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('天天基金估值加载失败'));
    };
    script.src = `https://fundgz.1234567.com.cn/js/${code}.js`;
    document.head.appendChild(script);
  });
}

/** 兜底层：天天基金代理行情，返回 目标标的代码 → { name, changePct, proxyFund } */
export async function fetchTiantianProxies() {
  const result = new Map();
  const targets = Object.entries(PROXY_FUNDS);

  // 层 3a：fundmobapi 批量净值/涨跌（CORS 可用，一次请求，与 quote.js 同源）
  try {
    const codes = targets.map(([, code]) => code).join(',');
    const payload = await fetchJson(
      `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo?Fcodes=${codes}&deviceid=Wap&plat=Wap&product=EFund&version=6.2.8`
    );
    const byCode = new Map(((payload && payload.Datas) || []).map((row) => [String(row.FCODE), row]));
    for (const [target, fundCode] of targets) {
      const row = byCode.get(fundCode);
      const changePct = Number(row && (row.NAVCHGRT ?? row.GSZZL));
      if (Number.isFinite(changePct)) {
        result.set(target, {
          name: String((row && row.SHORTNAME) || '').trim() || target,
          changePct,
          proxyFund: fundCode
        });
      }
    }
  } catch {
    // 批量失败走层 3b 逐只补漏
  }

  // 层 3b：fundgz 估值 JSONP 逐只补漏（回调名固定 jsonpgz，需串行）
  for (const [target, fundCode] of targets) {
    if (result.has(target)) continue;
    try {
      const data = await fetchFundGz(fundCode);
      const changePct = Number(data && data.gszzl);
      if (Number.isFinite(changePct)) {
        result.set(target, {
          name: String((data && data.name) || '').trim() || target,
          changePct,
          proxyFund: fundCode
        });
      }
    } catch {
      // 单只代理失败不阻断其余代理
    }
  }
  return result;
}

/**
 * 历史分位：当前值在序列中的分位（0-100）。
 * percent = 严格小于当前值的样本数 / (N-1) × 100
 */
export function computePercentile(values, current) {
  const list = (values || []).filter((v) => Number.isFinite(v));
  if (!Number.isFinite(current) || list.length < 2) return null;
  const below = list.filter((v) => v < current).length;
  return (below / (list.length - 1)) * 100;
}

/**
 * 股债性价比（股债收益比 + 风险溢价 ERP + 5年分位）。
 * 盈利收益率_t ≈ EPS_now / price_t（常数盈利近似，界面上已标注）；
 * 股债收益比 = 盈利收益率 / 国债收益率；ERP = 盈利收益率 − 国债收益率。
 *
 * @param {Array<{date:string, close:number}>} priceSeries 沪深300收盘序列
 * @param {Map<string, number>} yieldByDate 中国10Y收益率（%）按日期
 * @param {number} peNow 沪深300当前 PE-TTM
 * @param {number} priceNow 沪深300当前收盘
 */
export function computeEquityBond(priceSeries, yieldByDate, peNow, priceNow) {
  if (!(peNow > 0) || !(priceNow > 0) || !Array.isArray(priceSeries) || !(yieldByDate instanceof Map)) {
    return null;
  }
  const epsNow = priceNow / peNow;
  const history = [];
  for (const point of priceSeries) {
    const yieldPct = yieldByDate.get(point.date);
    if (!Number.isFinite(yieldPct) || yieldPct <= 0) continue;
    const earningsYield = epsNow / point.close;
    history.push({
      date: point.date,
      ratio: earningsYield / (yieldPct / 100),
      erp: earningsYield - yieldPct / 100
    });
  }
  if (history.length < 50) return null;

  const latest = history[history.length - 1];
  const ratioValues = history.map((h) => h.ratio);
  const erpValues = history.map((h) => h.erp);

  return {
    spanStart: history[0].date,
    spanEnd: latest.date,
    spanYears: HISTORY_YEARS,
    earningsYield: (epsNow / priceNow) * 100,
    ratio: latest.ratio,
    erp: latest.erp * 100,
    ratioPercentile: computePercentile(ratioValues, latest.ratio),
    erpPercentile: computePercentile(erpValues, latest.erp),
    sampleSize: history.length
  };
}

/**
 * 期限利差（bp）：长端收益率% − 短端收益率%，转 bp。
 * 任一输入非有限数返回 null。
 */
export function computeSpreadBp(longPct, shortPct) {
  if (!Number.isFinite(longPct) || !Number.isFinite(shortPct)) return null;
  return (longPct - shortPct) * 100;
}

/**
 * WTI 同比（%）：以「最后交易日 − 365 天」为锚点，取日期最接近的收盘价计算。
 * 一年交易日约 250 条（自然日窗口含周末/假期会稀释样本），样本不足 250 条或序列非法时返回 null。
 */
export function computeOilYoy(series) {
  const list = (series || []).filter((p) => p && Number.isFinite(p.close) && p.close > 0);
  if (list.length < 250) return null;
  const last = list[list.length - 1];
  const lastMs = Date.parse(last.date);
  if (!Number.isFinite(lastMs)) return null;
  const target = lastMs - 365 * 24 * 60 * 60 * 1000;

  let anchor = null;
  let bestDiff = Infinity;
  for (const point of list) {
    const diff = Math.abs(Date.parse(point.date) - target);
    if (Number.isFinite(diff) && diff < bestDiff) {
      bestDiff = diff;
      anchor = point;
    }
  }
  if (!anchor || anchor.close <= 0) return null;
  return (last.close / anchor.close - 1) * 100;
}

/**
 * 美国实际利率（%）：US10Y − 通胀代理（WTI 同比）。
 * 任一输入非有限数返回 null。口径为近似值，界面已标注。
 */
export function computeRealRate(us10yPct, inflationProxyPct) {
  if (!Number.isFinite(us10yPct) || !Number.isFinite(inflationProxyPct)) return null;
  return us10yPct - inflationProxyPct;
}

/** 本地日期 YYYY-MM-DD（经济数据当日缓存用） */
function todayLocal() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * 经济数据提取（纯函数）：从东财数据中心返回行中取各指标最新有效值。
 * 行按 REPORT_DATE 倒序；每个指标独立向下找第一条有效行。
 * 全部缺失返回 null。
 * @returns {{cpiYoy:number|null, ppiYoy:number|null, pmi:number|null, pmiNonMfg:number|null, gdpYoy:number|null, time:string}|null}
 */
export function extractLatestEconomy(cpiRows, ppiRows, pmiRows, gdpRows) {
  const firstValid = (rows, keys) => {
    for (const row of rows || []) {
      if (!row || typeof row !== 'object') continue;
      const values = keys.map((k) => Number(row[k]));
      if (values.every((v) => Number.isFinite(v))) {
        return { values, time: String(row.TIME || row.REPORT_DATE || '') };
      }
    }
    return null;
  };
  const cpi = firstValid(cpiRows, ['NATIONAL_SAME']);
  const ppi = firstValid(ppiRows, ['BASE_SAME']);
  const pmi = firstValid(pmiRows, ['MAKE_INDEX', 'NMAKE_INDEX']);
  // GDP 同比（SUM_SAME），季度数据（TIME 如 '2026年第1季度'）
  const gdp = firstValid(gdpRows, ['SUM_SAME']);
  if (!cpi && !ppi && !pmi && !gdp) return null;
  return {
    cpiYoy: cpi ? cpi.values[0] : null,
    ppiYoy: ppi ? ppi.values[0] : null,
    pmi: pmi ? pmi.values[0] : null,
    pmiNonMfg: pmi ? pmi.values[1] : null,
    gdpYoy: gdp ? gdp.values[0] : null,
    // '2026年10月份' → '2026年10月'
    time: (pmi || ppi || cpi || gdp).time.replace(/份$/, '')
  };
}

// —— 经济数据（GDP 季度 / CPI、PPI、PMI 月度）——
// 月度数据更新慢（每月 9 日前后公布），GDP 为季度更新；缓存「当日有效」，与行情 5 分钟缓存分开
const ECONOMY_REPORTS = ['RPT_ECONOMY_CPI', 'RPT_ECONOMY_PPI', 'RPT_ECONOMY_PMI', 'RPT_ECONOMY_GDP'];
const ECONOMY_HOST = 'https://datacenter-web.eastmoney.com';
let economyCache = null; // { data, day: 'YYYY-MM-DD' }

async function fetchEconomyReport(reportName) {
  const payload = await fetchJson(
    `${ECONOMY_HOST}/api/data/v1/get?reportName=${reportName}&columns=ALL&pageSize=6&sortColumns=REPORT_DATE&sortTypes=-1`
  );
  return (payload && payload.result && payload.result.data) || [];
}

/**
 * 拉取 GDP/CPI/PPI/PMI 最新值（当日内存缓存）。
 * 失败返回 null 且不写缓存（下次调用可重试）。
 */
export async function fetchEconomyData({ force = false } = {}) {
  const today = todayLocal();
  if (!force && economyCache && economyCache.day === today) return economyCache.data;
  try {
    const [cpiRows, ppiRows, pmiRows, gdpRows] = await Promise.all(ECONOMY_REPORTS.map(fetchEconomyReport));
    const data = extractLatestEconomy(cpiRows, ppiRows, pmiRows, gdpRows);
    if (data) economyCache = { data, day: today };
    return data;
  } catch {
    return null;
  }
}

function dateOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}${m}${day}`;
}

/**
 * 拉取全部宏观观察数据（带 5 分钟内存缓存）。
 * @param {{force?: boolean, history?: boolean}} opts history=false 时跳过历史序列（仅刷新现价）
 */
export async function fetchMacroData({ force = false, history = true } = {}) {
  if (!force && cache && Date.now() - cache.ts < CACHE_TTL) return cache.data;

  // 兜底链路逐层降级，任何一层失败不阻断页面展示
  let quotes = new Map();
  let quotesFailed = false;
  try {
    quotes = await fetchMacroQuotes();
    quotesFailed = quotes.size === 0;
  } catch {
    quotesFailed = true;
  }

  let peNow = 0;
  try {
    peNow = await fetchCsi300Pe();
  } catch {
    peNow = 0; // PE 失败 → 股债性价比卡降级
  }

  // 兜底层：天天基金估值代理，仅对缺失的 黄金/原油/沪深300 补日涨跌（价格为 0，界面显示涨跌）
  let proxyUsed = false;
  const proxyTargets = Object.keys(PROXY_FUNDS).filter((code) => !quotes.has(code) || !(quotes.get(code).price > 0));
  if (quotesFailed || proxyTargets.length > 0) {
    const proxies = await fetchTiantianProxies();
    for (const target of proxyTargets) {
      const proxy = proxies.get(target);
      if (proxy && !quotes.has(target)) {
        quotes.set(target, {
          code: target,
          name: `${proxy.name}（代理）`,
          price: 0,
          changePct: proxy.changePct
        });
        proxyUsed = true;
      }
    }
  }

  const pick = (code) => quotes.get(code) || { code, name: '', price: 0, changePct: 0 };
  const us10y = pick('US10Y');
  const us2y = pick('US2Y');
  const dxy = pick('UDI');
  const cn10y = pick('CN10Y');
  const cn2y = pick('CN2Y');
  const gold = pick('GC00Y');
  const oil = pick('CL00Y');
  const csi300 = pick('000300');

  const data = {
    us10y: { ...us10y, unit: '%' },
    us2y: { ...us2y, unit: '%' },
    dxy,
    cn10y: { ...cn10y, unit: '%' },
    cn2y: { ...cn2y, unit: '%' },
    // 美债期限利差（bp）：US10Y − US2Y
    usTermSpreadBp: computeSpreadBp(us10y.price, us2y.price),
    // 中国期限利差（bp）：CN10Y − CN2Y
    cnTermSpreadBp: computeSpreadBp(cn10y.price, cn2y.price),
    gold,
    oil,
    csi300: { ...csi300, pe: peNow },
    // WTI 同比（%）与美国实际利率（%）：history=false 时为 null
    oilYoyPct: null,
    usRealRate: null,
    equityBond: null,
    // 经济数据（GDP/CPI/PPI/PMI）：当日缓存，失败为 null
    economy: null,
    economyMissing: true,
    // 降级标志（界面据此显示降级提示）
    quotesFailed,
    peMissing: !(peNow > 0),
    proxyUsed,
    historyMissing: false,
    updatedAt: Date.now()
  };

  if (history) {
    try {
      const beg = dateOffset(HISTORY_YEARS * 365);
      const oilBeg = dateOffset(OIL_HISTORY_DAYS);
      const [priceSeries, yieldSeries, oilSeries] = await Promise.all([
        fetchKlineClose(CSI300_SECID, beg),
        fetchKlineClose('171.CN10Y', beg),
        fetchKlineClose('102.CL00Y', oilBeg)
      ]);
      const yieldByDate = new Map(yieldSeries.map((p) => [p.date, p.close]));
      data.equityBond = computeEquityBond(priceSeries, yieldByDate, peNow, csi300.price || 0);
      // WTI 同比 + 美国实际利率（近似口径：US10Y − WTI同比）
      const oilYoy = computeOilYoy(oilSeries);
      data.oilYoyPct = oilYoy;
      data.usRealRate = oilYoy != null && us10y.price > 0 ? computeRealRate(us10y.price, oilYoy) : null;
    } catch {
      data.historyMissing = true; // 历史序列失败不阻断现价展示
    }
  }

  // 经济数据（GDP 季度 / CPI、PPI、PMI 月度）：当日缓存；失败不阻断页面
  const economy = await fetchEconomyData({ force });
  data.economy = economy;
  data.economyMissing = !economy;

  cache = { data, ts: Date.now() };
  return data;
}

export function clearMacroCache() {
  cache = null;
  economyCache = null;
}
