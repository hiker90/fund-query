import { computePercentile, computeEquityBond, fetchKlineClose } from '../js/macro.js';

let passed = 0;
let failed = 0;

function assert(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`✓ ${name}`);
  } else {
    failed += 1;
    console.log(`✗ ${name}${detail ? `：${detail}` : ''}`);
  }
}

// computePercentile
{
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert('分位：最小值为 0', computePercentile(values, 1) === 0);
  assert('分位：最大值为 100', computePercentile(values, 10) === 100);
  assert('分位：中位数约 50', Math.abs(computePercentile(values, 5.5) - 50) < 6);
  assert('分位：样本不足返回 null', computePercentile([1], 1) === null);
  assert('分位：非法当前值返回 null', computePercentile(values, NaN) === null);
}

// computeEquityBond
{
  // 构造：价格从 100 涨到 200（盈利收益率减半），收益率恒定 2%
  const priceSeries = [];
  const yieldByDate = new Map();
  for (let i = 0; i < 300; i += 1) {
    const date = `2025-01-${String((i % 28) + 1).padStart(2, '0')}-${i}`; // 唯一日期
    priceSeries.push({ date, close: 100 + (i * 100) / 299 });
    yieldByDate.set(date, 2);
  }
  const peNow = 10; // 盈利收益率 10%（priceNow=200, eps=20, E=10%）
  const eb = computeEquityBond(priceSeries, yieldByDate, peNow, 200);

  assert('股债性价比：结果生成', eb !== null);
  assert('盈利收益率 = 1/PE', Math.abs(eb.earningsYield - 10) < 1e-9);
  assert('股债收益比 = E/y', Math.abs(eb.ratio - 5) < 1e-9);
  assert('ERP = E − y', Math.abs(eb.erp - 8) < 1e-9);
  assert('分位在 0-100 之间', eb.ratioPercentile >= 0 && eb.ratioPercentile <= 100);
  // 价格上涨中，当前盈利收益率处于历史低位 → 分位应低于 50
  assert('上涨行情中分位低于 50', eb.ratioPercentile < 50, `got ${eb.ratioPercentile}`);
  assert('样本数等于有效日期数', eb.sampleSize === 300);
}

// 边界
{
  assert('PE 无效返回 null', computeEquityBond([], new Map(), 0, 100) === null);
  assert('序列太短返回 null', computeEquityBond([{ date: 'a', close: 1 }], new Map([['a', 2]]), 10, 100) === null);
}

import { computeSpreadBp, computeOilYoy, computeRealRate, extractLatestEconomy, parseProxyQuotePayload, parseProxyKlineQuote } from '../js/macro.js';

// computeSpreadBp 期限利差
{
  assert('利差：10Y−5Y = 0.5% → 50bp', computeSpreadBp(2.0, 1.5) === 50);
  assert('利差：倒挂 → 负 bp', Math.abs(computeSpreadBp(1.2, 1.5) - -30) < 1e-9);
  assert('利差：短端缺失返回 null', computeSpreadBp(2.0, NaN) === null);
  assert('利差：长端缺失返回 null', computeSpreadBp(undefined, 1.5) === null);
}

// computeOilYoy WTI 同比
{
  // 构造 366 天日频序列：一年前 80 元，当前 100 元 → 同比 +25%
  const series = [];
  for (let i = 0; i < 400; i += 1) {
    const date = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    series.push({ date, close: i < 35 ? 80 : 100 });
  }
  const yoy = computeOilYoy(series);
  assert('WTI 同比：正收益约 +25%', yoy !== null && Math.abs(yoy - 25) < 1e-6, `got ${yoy}`);

  // 一年前 100 元，当前 80 元 → 同比 −20%
  const falling = series.map((p, i) => ({ date: p.date, close: i < 35 ? 100 : 80 }));
  const yoy2 = computeOilYoy(falling);
  assert('WTI 同比：负收益约 −20%', Math.abs(yoy2 - -20) < 1e-6, `got ${yoy2}`);

  // 边界：样本不足 / 非法收盘价
  assert('WTI 同比：样本不足返回 null', computeOilYoy(series.slice(0, 240)) === null);
  // 真实口径：一年自然日窗口约 250-290 条交易日样本，280 条应可计算
  assert('WTI 同比：280 条交易日样本可正常计算', computeOilYoy(series.slice(120)) !== null);
  assert('WTI 同比：空序列返回 null', computeOilYoy([]) === null);
  // 非法收盘价点被过滤：剩余有效样本仍足够时正常计算
  const withStray = series.map((p, i) => (i === 30 ? { ...p, close: 0 } : p));
  const yoy3 = computeOilYoy(withStray);
  assert('WTI 同比：非法点被过滤后正常计算', Math.abs(yoy3 - 25) < 1e-6, `got ${yoy3}`);
}

// computeRealRate 美国实际利率（近似）
{
  assert('实际利率：4.5 − 2.5 = 2%', computeRealRate(4.5, 2.5) === 2);
  assert('实际利率：通胀高于名义 → 负值', Math.abs(computeRealRate(3.0, 5.5) - -2.5) < 1e-9);
  assert('实际利率：油价数据缺失返回 null', computeRealRate(4.5, null) === null);
  assert('实际利率：收益率缺失返回 null', computeRealRate(NaN, 2.5) === null);
}

// parseProxyQuotePayload 盘中对标行情解析
{
  const payload = {
    data: {
      diff: [
        { f12: '000905', f13: 0, f14: '厦门港务', f2: 8.2, f3: 1.1 },
        { f12: '000905', f13: 1, f14: '中证500', f2: 6500, f3: -0.8 },
        { f12: '399006', f13: 0, f14: '创业板指', f2: 2200, f3: 0 },
        { f12: 'NDX100', f13: 100, f14: '纳斯达克100', f2: 21000, f3: 0.6 },
        { f12: 'AU9999', f13: 118, f14: '黄金9999', f2: '-', f3: '-' }
      ]
    }
  };
  const map = parseProxyQuotePayload(['000905', '399006', 'ndx100', 'AU9999', '999999'], payload);
  assert('对标行情：同码按市场优先级选中证500而非深市股票', map.get('000905')?.name === '中证500');
  assert('对标行情：真实 0% 涨跌保留', map.get('399006')?.changePct === 0);
  assert('对标行情：字母代码统一大写并解析', map.get('NDX100')?.changePct === 0.6);
  assert('对标行情：停牌/非法涨跌不生成伪 0% 数据', !map.has('AU9999'));
  assert('对标行情：响应缺漏标的保持缺漏供单只补拉', !map.has('999999'));
  assert('对标行情：空响应返回空 Map', parseProxyQuotePayload(['000300'], { data: null }).size === 0);
}

// parseProxyKlineQuote 独立日 K 兜底
{
  const payload = {
    data: {
      klines: [
        '2026-12-21,3900.00,-',
        '2026-12-22,3931.10,0.04'
      ]
    }
  };
  const quote = parseProxyKlineQuote('000300', payload);
  assert('日 K 兜底：最新点解析收盘与涨跌幅', quote?.price === 3931.1 && quote?.changePct === 0.04);
  const fallback = parseProxyKlineQuote('000300', {
    data: { klines: ['2026-12-22,-,-', '2026-12-21,3900.00,-0.20'] }
  });
  assert('日 K 兜底：最新点停牌时向前取有效点', fallback?.changePct === -0.2);
  assert('日 K 兜底：空数据返回 null', parseProxyKlineQuote('000300', { data: null }) === null);
}

// extractLatestEconomy 经济数据提取（GDP/CPI/PPI/PMI）
{
  const cpiRows = [
    { TIME: '2026年10月份', NATIONAL_SAME: 0.7, NATIONAL_SEQUENTIAL: 0 },
    { TIME: '2026年9月份', NATIONAL_SAME: 0.5 }
  ];
  const ppiRows = [{ TIME: '2026年10月份', BASE_SAME: 5.7, BASE: 105.7 }];
  const pmiRows = [{ TIME: '2026年10月份', MAKE_INDEX: 49.3, NMAKE_INDEX: 49.7 }];
  const gdpRows = [
    { TIME: '2026年第3季度', SUM_SAME: 4.9 },
    { TIME: '2026年第2季度', SUM_SAME: 5.2 }
  ];
  const eco = extractLatestEconomy(cpiRows, ppiRows, pmiRows, gdpRows);
  assert('经济数据：取各指标最新有效值（含 GDP 同比）', eco && eco.cpiYoy === 0.7 && eco.ppiYoy === 5.7 && eco.pmi === 49.3 && eco.pmiNonMfg === 49.7 && eco.gdpYoy === 4.9);
  assert('经济数据：time 去掉「份」字', eco.time === '2026年10月');

  // 首行字段非法时向下兼容取次行（含 GDP 季度行）
  const cpiWithBad = [{ TIME: '2026年10月份', NATIONAL_SAME: '-' }, ...cpiRows];
  const eco2 = extractLatestEconomy(cpiWithBad, [], [], [{ TIME: '2026年第3季度', SUM_SAME: '-' }, ...gdpRows]);
  assert('经济数据：首行非法时取次行有效值', eco2 && eco2.cpiYoy === 0.7 && eco2.gdpYoy === 4.9);

  // 部分指标缺失：其余仍正常返回
  const eco3 = extractLatestEconomy(cpiRows, [], []);
  assert('经济数据：PPI/PMI 缺失时返回 null 字段', eco3 && eco3.cpiYoy === 0.7 && eco3.ppiYoy === null && eco3.pmi === null && eco3.gdpYoy === null);

  // GDP 独立向下找最新有效季度行
  const eco4 = extractLatestEconomy([], [], [], gdpRows);
  assert('经济数据：仅 GDP 有效时正常返回', eco4 && eco4.gdpYoy === 4.9 && eco4.cpiYoy === null && eco4.time === '2026年第3季度');

  // 全部缺失 → null
  assert('经济数据：全空输入返回 null', extractLatestEconomy([], [], [], []) === null);
  assert('经济数据：null 输入返回 null', extractLatestEconomy(null, null, null, null) === null);
}

console.log(`\n${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
