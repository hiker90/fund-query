/**
 * 净值数据源：东方财富公开接口（支持 CORS，可静态页面直接请求）。
 * 接口不可用时由界面降级为手动录入。
 */
const ENDPOINT = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo';
const BASIC_INFO_ENDPOINT = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNBasicInformation';
const HIS_ENDPOINT = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList';
const GZ_HOST = 'https://fundgz.1234567.com.cn/js';
const TIMEOUT_MS = 10000;
const HIS_PAGE_SIZE = 49;
const HIS_MAX_PAGES = 12;

export function isFundCode(code) {
  return /^\d{6}$/.test(String(code || '').trim());
}

export async function fetchQuotes(codes, { timeout = TIMEOUT_MS } = {}) {
  const list = [...new Set((codes || []).map((code) => String(code || '').trim()))].filter(isFundCode);
  if (list.length === 0) throw new Error('没有可查询的基金代码');

  const query = new URLSearchParams({
    pageIndex: '1',
    pageSize: String(list.length),
    plat: 'Android',
    appType: 'ttjj',
    product: 'EFund',
    Version: '1',
    deviceid: '1',
    Fcodes: list.join(',')
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${ENDPOINT}?${query.toString()}`, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`接口返回 ${response.status}`);

    const payload = await response.json();
    if (!payload || payload.Success === false) {
      throw new Error((payload && (payload.ErrMsg || payload.ErrorMsg)) || '接口返回异常');
    }

    const map = new Map();
    for (const item of Array.isArray(payload.Datas) ? payload.Datas : []) {
      const code = String(item.FCODE || '').trim();
      if (!code) continue;
      const nav = Number(item.NAV);
      map.set(code, {
        code,
        name: String(item.SHORTNAME || '').trim(),
        nav: Number.isFinite(nav) && nav > 0 ? nav : 0,
        navDate: String(item.PDATE || ''),
        changePct: Number(item.NAVCHGRT) || 0
      });
    }
    return map;
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('请求超时，请检查网络');
    if (error instanceof TypeError) throw new Error('网络不可用或接口被拦截');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * F10 基本信息：基金类型（FTYPE）与跟踪指数（INDEXCODE / INDEXNAME / INDEXTEXCH）。
 * 用于估值标签分流：
 * - FTYPE 以「指数型-股票」开头且 INDEXCODE 为 6 位数字、INDEXTEXCH ∈ {0,1} → 跟踪指数 K 线分位
 * - FTYPE「指数型-其他」且 INDEXCODE=AU9999 → 黄金价格分位
 * - FTYPE 含「债券」→ 中债10Y收益率分位取反
 * - 主动/行业/QDII 基金 → 不展示估值标签
 * 失败返回 null（静默降级：不显示标签，缓存期内不重试）。
 */
export async function fetchFundBasicInfo(code, { timeout = TIMEOUT_MS } = {}) {
  if (!isFundCode(code)) return null;

  const query = new URLSearchParams({
    FCODE: String(code).trim(),
    deviceid: 'Wap',
    plat: 'Wap',
    product: 'EFund',
    version: '6.2.8'
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${BASIC_INFO_ENDPOINT}?${query.toString()}`, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) return null;

    const payload = await response.json();
    const data = payload && payload.Datas;
    if (!data) return null;
    return {
      ftype: String(data.FTYPE || ''),
      indexCode: String(data.INDEXCODE || ''),
      indexName: String(data.INDEXNAME || ''),
      indexExchange: String(data.INDEXTEXCH || '')
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 历史净值（东财移动端 FundMNHisNetList，与批量净值同一 API 家族，CORS 开放）。
 * 逐页拉取（每页 49 条，最多 HIS_MAX_PAGES 页），返回 [{date, nav}] 升序不保证、由
 * strategy.js::mergeNavHistory 负责去重排序。单页失败静默返回已收集部分（空数组可接受）。
 */
export async function fetchNavHistory(code, { days = 365, timeout = TIMEOUT_MS } = {}) {
  if (!isFundCode(code)) return [];
  const cutoff = new Date(Date.now() - Math.max(days, 30) * 86400000).toISOString().slice(0, 10);
  const collected = [];
  let pageIndex = 1;
  while (pageIndex <= HIS_MAX_PAGES) {
    const query = new URLSearchParams({
      FCODE: String(code).trim(),
      pageIndex: String(pageIndex),
      pageSize: String(HIS_PAGE_SIZE),
      plat: 'Android',
      appType: 'ttjj',
      product: 'EFund',
      Version: '1',
      deviceid: '1'
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let payload = null;
    try {
      const response = await fetch(`${HIS_ENDPOINT}?${query.toString()}`, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) return collected;
      payload = await response.json();
    } catch {
      return collected;
    } finally {
      clearTimeout(timer);
    }
    const rows = Array.isArray(payload && payload.Datas) ? payload.Datas : [];
    let oldestDate = '';
    for (const row of rows) {
      const nav = Number(row && row.DWJZ);
      const date = String((row && row.FSRQ) || '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && nav > 0) {
        collected.push({ date, nav });
        if (!oldestDate || date < oldestDate) oldestDate = date;
      }
    }
    // 返回按日期倒序：最旧点已早于目标窗口 → 提前结束
    if (rows.length < HIS_PAGE_SIZE) break;
    if (oldestDate && oldestDate < cutoff) break;
    pageIndex += 1;
  }
  return collected;
}

/** 单只基金盘中估值 JSONP（fundgz 返回固定回调 jsonpgz(...)，逐只串行避免回调冲突） */
function fetchGzOne(code, timeout) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('JSONP 需要浏览器环境'));
      return;
    }
    const prev = window.jsonpgz;
    let settled = false;
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('JSONP 请求超时'));
    }, timeout);
    function cleanup() {
      clearTimeout(timer);
      window.jsonpgz = prev;
      if (script.parentNode) script.parentNode.removeChild(script);
    }
    window.jsonpgz = (payload) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(payload);
      }
    };
    script.onerror = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('JSONP 加载失败'));
      }
    };
    script.src = `${GZ_HOST}/${code}.js?rt=${Date.now()}`;
    document.head.appendChild(script);
  });
}

/**
 * 盘中估值（fundgz JSONP，返回 {gsz 估值净值, gszzl 预估涨跌%, gztime 估值时间, dwjz/jzrq 昨日净值}）。
 * 逐只串行请求（fundgz 回调名固定），单只失败静默跳过不影响其他。
 * 调用方需校验 gztime 是否为当日（非当日数据视为过期不展示）。
 */
export async function fetchIntradayEstimates(codes, { timeout = 8000 } = {}) {
  const list = [...new Set((codes || []).map((code) => String(code || '').trim()))].filter(isFundCode);
  const map = new Map();
  for (const code of list) {
    try {
      const payload = await fetchGzOne(code, timeout);
      const gsz = Number(payload && payload.gsz);
      if (gsz > 0) {
        map.set(code, {
          gsz,
          gszzl: Number(payload && payload.gszzl) || 0,
          gztime: String((payload && payload.gztime) || ''),
          dwjz: Number(payload && payload.dwjz) || 0,
          jzrq: String((payload && payload.jzrq) || '')
        });
      }
    } catch {
      // 单只失败跳过
    }
  }
  return map;
}
