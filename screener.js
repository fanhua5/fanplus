/* 涅槃筛选算法（screener.py 的 JS 移植，纯前端运行）。
 *
 * 条件（均可配置，以下为默认值）：
 * 1. 近 N 个交易日（默认 20）内出现过涨停；
 * 2. 涨停后没有连续涨停（相邻两日不同时涨停）；
 * 3. 涨停后调整期（涨停次日至昨日）的最高价构成压力位；
 * 4. 最新交易日（非涨停/一字板、为阳线）突破该压力位；
 *    放量条件可分别配置：
 *      - 涨停日放量：涨停日量 ÷ 前 5 日均量（可选，默认关闭）；
 *      - 突破日放量：突破日量 ÷ 调整期均量（可选，默认开启）。
 *
 * 另含"蓄势筛选"：涨停后次日被压力位压制、经若干交易日后回到
 * 压力位下方一点点（距压力位不超过 max_gap_pct）的状态。
 */
const Screener = (() => {
  const VOL_REF = 3.0;   // 涅槃值归一化：放量倍数
  const BO_REF = 8.0;    // 涅槃值归一化：突破幅度(%)
  const ADJ_REF = 8;     // 涅槃值归一化：调整天数
  const LIMIT_VOL_BASE = 5; // 涨停放量基准：涨停前 5 个交易日均量

  const DVG_WIN = 20;      // "新高 / 高位" 回看窗口（交易日）
  const DVG_SHRINK = 0.8;  // 价涨量缩：当日量 / 前 5 日均量 上限
  const DVG_EXPAND = 1.8;  // 放量：当日量 / 前 5 日均量 下限
  const DVG_DOWN = 0.5;    // 价跌量增：当日跌幅下限(%)
  const DVG_FLAT = 1.0;    // 高位滞涨：当日涨跌幅绝对值上限(%)
  const DVG_RECENT = 3;    // 只检测最近几个交易日

  const DEFAULT_CONFIG = {
    lookback_days: 20,
    no_consecutive_limit: true,
    exclude_star: true,
    exclude_st: true,
    min_adjust_days: 2,
    require_limit_volume: false,      // 涨停日是否要求放量
    limit_volume_ratio: 2.0,          // 涨停日量 / 前 5 日均量 的下限
    require_breakout_volume: true,    // 突破日是否要求放量
    breakout_volume_ratio: 1.5,       // 突破日量 / 调整期均量 的下限
    breakout_min_pct: 0.0,
    breakout_max_shadow: 1.2,
    exclude_limitup: true,
    require_yang: true,
    weight_volume: 3.0,
    weight_breakout: 2.0,
    weight_adjust: 2.0,
    max_results: 0,
  };

  // 蓄势筛选配置
  const PROSPECT_CONFIG = {
    lookback_days: 20,
    no_consecutive_limit: true,
    exclude_star: true,
    exclude_st: true,
    min_adjust_days: 3,
    require_limit_volume: false,      // 涨停日是否要求放量
    limit_volume_ratio: 2.0,
    max_gap_pct: 0.03,                // 最新收盘价距压力位不超过该比例（压力位下方 0~X%）
    max_results: 0,
  };

  /* ------------------------------ 工具 ------------------------------ */
  function toBool(v) {
    if (typeof v === "boolean") return v;
    if (typeof v === "string") return !["", "0", "false", "no", "off"].includes(v.trim().toLowerCase());
    return !!v;
  }
  function normalizeConfig(d, defaults = DEFAULT_CONFIG) {
    const c = Object.assign({}, defaults);
    if (!d) return c;
    for (const k of Object.keys(defaults)) {
      const raw = d[k];
      if (raw === undefined || raw === null || raw === "") continue;
      const cur = defaults[k];
      if (typeof cur === "boolean") c[k] = toBool(raw);
      else {
        const n = Number(raw);
        if (!isNaN(n)) c[k] = Number.isInteger(cur) ? Math.trunc(n) : n;
      }
    }
    return c;
  }
  function mean(arr) {
    if (!arr || !arr.length) return 0;
    let s = 0;
    for (const x of arr) s += x;
    return s / arr.length;
  }
  const round2 = (v) => Math.round(v * 100) / 100;
  const round1 = (v) => Math.round(v * 10) / 10;

  async function mapLimit(items, limit, fn) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        await fn(items[i], i);
      }
    });
    await Promise.all(workers);
  }

  /* ------------------------------ 基础判断 ------------------------------ */
  function mergeLatest(bars, rt) {
    if (!bars || !bars.length) return bars || [];
    if (!rt || !rt.date || !(rt.price > 0)) return bars;
    const last = bars[bars.length - 1];
    const bar = {
      date: rt.date,
      open: rt.open || last.open,
      high: rt.high || last.close,
      low: rt.low || last.close,
      close: rt.price,
      volume: rt.volume || 0,
    };
    if (rt.date === last.date) return bars.slice(0, -1).concat([bar]);
    if (rt.date > last.date) return bars.concat([bar]);
    return bars;
  }

  function limitRatio(code, name) {
    const c = String(code);
    if ((name || "").toUpperCase().includes("ST")) return 0.05;
    if (c.startsWith("688") || c.startsWith("30")) return 0.20;
    if (c.startsWith("8") || c.startsWith("4")) return 0.30;
    return 0.10;
  }

  function isLimitUp(code, name, bar, prevClose) {
    if (prevClose <= 0) return false;
    return bar.close / prevClose - 1 >= limitRatio(code, name) - 0.005;
  }

  function findResistance(adjust) {
    if (!adjust || !adjust.length) return null;
    return Math.max(...adjust.map((b) => b.high));
  }

  // 涨停日放量倍数：涨停日成交量 ÷ 涨停前 5 个交易日均量
  function limitVolRatio(bars, li) {
    const base = mean(bars.slice(Math.max(0, li - LIMIT_VOL_BASE), li).map((b) => b.volume));
    if (base <= 0) return null;
    return bars[li].volume / base;
  }

  function roundPressure(code, name, bars, lookback = 20, minAdjust = 2) {
    if (bars.length < minAdjust + 3) return null;
    const start = Math.max(1, bars.length - 1 - lookback);
    for (let i = bars.length - 2; i >= start; i--) {
      if (!isLimitUp(code, name, bars[i], bars[i - 1].close)) continue;
      const adjust = bars.slice(i + 1, -1);
      if (adjust.length < minAdjust) continue;
      return Math.max(...adjust.map((b) => b.high));
    }
    return null;
  }

  function supportResistance(bars, lookback = 60, tol = 0.015) {
    if (!bars || !bars.length) return {};
    const seg = bars.slice(-lookback);
    if (seg.length < 5) return {};
    const close = seg[seg.length - 1].close;
    const highs = [], lows = [];
    for (let i = 2; i < seg.length - 2; i++) {
      const h = seg[i].high;
      if (h >= seg[i - 1].high && h >= seg[i - 2].high && h >= seg[i + 1].high && h >= seg[i + 2].high) highs.push(h);
      const l = seg[i].low;
      if (l <= seg[i - 1].low && l <= seg[i - 2].low && l <= seg[i + 1].low && l <= seg[i + 2].low) lows.push(l);
    }
    highs.push(Math.max(...seg.map((b) => b.high)));
    lows.push(Math.min(...seg.map((b) => b.low)));

    const cluster = (vals) => {
      const sorted = vals.slice().sort((a, b) => a - b);
      const groups = [];
      for (const x of sorted) {
        if (groups.length && x <= groups[groups.length - 1][groups[groups.length - 1].length - 1] * (1 + tol)) {
          groups[groups.length - 1].push(x);
        } else {
          groups.push([x]);
        }
      }
      return groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
    };

    const rc = cluster(highs);
    const sc = cluster(lows);
    const above = rc.filter((x) => x > close);
    const below = sc.filter((x) => x < close);
    const resistance = above.length ? Math.min(...above)
      : (rc.length ? Math.max(...rc) : Math.max(...seg.map((b) => b.high)));
    const support = below.length ? Math.max(...below)
      : (sc.length ? Math.min(...sc) : Math.min(...seg.map((b) => b.low)));
    return { resistance: round2(resistance), support: round2(support) };
  }

  /* ------------------------------ 量价背离 ------------------------------ */
  function volumePriceDivergence(bars, recent = DVG_RECENT) {
    const n = bars.length;
    if (n < DVG_WIN + 6) return { signals: [] };
    const signals = [];
    const start = Math.max(DVG_WIN, n - Math.max(1, recent));
    for (let i = start; i < n; i++) {
      const cur = bars[i], prev = bars[i - 1];
      const ma5 = mean(bars.slice(i - 5, i).map((b) => b.volume));
      if (ma5 <= 0 || prev.close <= 0) continue;
      const volRatio = cur.volume / ma5;
      const chg = (cur.close / prev.close - 1) * 100;
      const win = bars.slice(i - DVG_WIN, i).map((b) => b.close);
      const hi = Math.max(...win);
      const lo = Math.min(...win);
      const span = hi - lo;
      const tags = [];
      if (chg > 0 && cur.close >= hi && volRatio < DVG_SHRINK) tags.push(["shrink_up", "价涨量缩"]);
      if (chg <= -DVG_DOWN && volRatio > DVG_EXPAND) tags.push(["expand_down", "价跌量增"]);
      if (span > 0 && (cur.close - lo) / span >= 0.9 && Math.abs(chg) < DVG_FLAT && volRatio > DVG_EXPAND) {
        tags.push(["high_flat", "高位放量滞涨"]);
      }
      for (const [kind, label] of tags) {
        signals.push({
          kind, label, date: cur.date,
          change_pct: round2(chg),
          vol_ratio: round2(volRatio),
        });
      }
    }
    return { signals };
  }

  /* ------------------------------ 涅槃值 ------------------------------ */
  function nirvana(r, config) {
    const volN = Math.min(1, Math.max(0, r.vol_ratio / VOL_REF));
    const boN = Math.min(1, Math.max(0, r.breakout_pct / BO_REF));
    const adjN = Math.min(1, Math.max(0, (ADJ_REF - r.adjust_days) / ADJ_REF));
    const ws = config.weight_volume + config.weight_breakout + config.weight_adjust;
    if (ws <= 0) return 0.0;
    const score = (config.weight_volume * volN + config.weight_breakout * boN + config.weight_adjust * adjN) / ws * 100;
    return round1(score);
  }

  /* ------------------------------ 单只形态判断 ------------------------------ */
  function analyze(code, name, bars, limitDates, config) {
    if (bars.length < config.min_adjust_days + 3) return null;
    const dateIndex = new Map(bars.map((b, i) => [b.date, i]));
    const latest = bars[bars.length - 1];
    const prevClose = bars[bars.length - 2].close;

    // 条件1 命中日期需落在 K 线范围内，从近到远依次尝试
    const anchors = [...limitDates].filter((d) => dateIndex.has(d)).sort().reverse();
    for (const L of anchors) {
      const li = dateIndex.get(L);
      const adjust = bars.slice(li + 1, -1); // 涨停次日至昨日
      if (adjust.length < config.min_adjust_days) continue;
      // 条件2：涨停前后都不能是连续涨停
      if (config.no_consecutive_limit) {
        if (li + 1 <= bars.length - 1 && limitDates.has(bars[li + 1].date)) continue;
        if (li - 1 >= 0 && limitDates.has(bars[li - 1].date)) continue;
      }
      // 条件3：压力位 = 调整期最高价
      const resistance = findResistance(adjust);
      if (!resistance) continue;
      // 涨停日放量（可选）
      const limitVr = limitVolRatio(bars, li);
      if (config.require_limit_volume && (limitVr == null || limitVr < config.limit_volume_ratio)) continue;
      // 条件4：最新一日突破压力位（且非涨停/一字板、须为阳线）
      if (config.exclude_limitup && isLimitUp(code, name, latest, prevClose)) continue;
      if (config.require_yang && latest.close <= latest.open) continue;
      const body = Math.abs(latest.close - latest.open);
      const upperShadow = latest.high - Math.max(latest.open, latest.close);
      if (body > 0 && upperShadow > body * config.breakout_max_shadow) continue;
      if (latest.close < resistance * (1 + config.breakout_min_pct)) continue;
      if (latest.high < resistance) continue;
      const avgVol = mean(adjust.map((b) => b.volume));
      const volRatio = avgVol > 0 ? latest.volume / avgVol : 0;
      // 突破日放量（可选）
      if (config.require_breakout_volume && (avgVol <= 0 || volRatio < config.breakout_volume_ratio)) continue;

      const changePct = prevClose ? (latest.close / prevClose - 1) * 100 : 0;
      const ret = {
        limit_date: L,
        resistance: round2(resistance),
        adjust_days: adjust.length,
        breakout_pct: round2((latest.close / resistance - 1) * 100),
        vol_ratio: round2(volRatio),
        limit_vol_ratio: limitVr == null ? null : round2(limitVr),
        last_close: round2(latest.close),
        prev_close: round2(prevClose),
        change_pct: round2(changePct),
        last_date: latest.date,
      };
      ret.nirvana = nirvana(ret, config);
      return ret;
    }
    return null;
  }

  /* ------------------------------ 蓄势形态判断 ------------------------------ */
  function analyzeProspect(code, name, bars, limitDates, config) {
    if (bars.length < config.min_adjust_days + 3) return null;
    const dateIndex = new Map(bars.map((b, i) => [b.date, i]));
    const latest = bars[bars.length - 1];
    const prevClose = bars[bars.length - 2].close;

    const anchors = [...limitDates].filter((d) => dateIndex.has(d)).sort().reverse();
    for (const L of anchors) {
      const li = dateIndex.get(L);
      const adjust = bars.slice(li + 1, -1); // 涨停次日至昨日
      if (adjust.length < config.min_adjust_days) continue;
      // 条件2：涨停前后都不能是连续涨停
      if (config.no_consecutive_limit) {
        if (li + 1 <= bars.length - 1 && limitDates.has(bars[li + 1].date)) continue;
        if (li - 1 >= 0 && limitDates.has(bars[li - 1].date)) continue;
      }
      // 涨停日放量（可选）
      const limitVr = limitVolRatio(bars, li);
      if (config.require_limit_volume && (limitVr == null || limitVr < config.limit_volume_ratio)) continue;
      // 压力位 = 调整期最高价
      const resistance = findResistance(adjust);
      if (!(resistance > 0)) continue;
      const close = latest.close;
      // 最新收盘价须被压力位压制：收在压力位下方，且距压力位不超过 max_gap_pct
      if (!(close > 0) || close >= resistance) continue;
      const gapPct = (resistance - close) / resistance;
      if (gapPct > config.max_gap_pct) continue;
      // 最新日不能是涨停（否则属于突破日而非蓄势）
      if (isLimitUp(code, name, latest, prevClose)) continue;

      const changePct = prevClose ? (close / prevClose - 1) * 100 : 0;
      return {
        limit_date: L,
        resistance: round2(resistance),
        adjust_days: adjust.length,
        gap_pct: round2(gapPct * 100),
        last_close: round2(close),
        prev_close: round2(prevClose),
        change_pct: round2(changePct),
        last_date: latest.date,
        limit_vol_ratio: limitVr == null ? null : round2(limitVr),
      };
    }
    return null;
  }

  /* ------------------------------ 候选集准备（涅槃/蓄势共用） ------------------------------ */
  async function prepare(config, asOf, report) {
    let tradeDate, dates;
    if (asOf) {
      tradeDate = asOf;
      const all = await DS.getTradeDates();
      dates = all.filter((d) => d <= asOf).slice(-config.lookback_days);
    } else {
      tradeDate = await DS.latestTradeDate();
      dates = await DS.recentTradeDates(config.lookback_days);
    }
    report("准备", 0, 1, "数据基准日 " + tradeDate);

    // 1) 汇总近期涨停股池
    const info = new Map();
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i];
      report("获取涨停股池", i, dates.length, d);
      let pool = [];
      try { pool = await DS.getLimitupPool(d); } catch (e) { pool = []; }
      for (const r of pool) {
        let ci = info.get(r.code);
        if (!ci) {
          ci = { code: r.code, name: r.name, industry: r.industry || "", dates: new Set(), lianban: 1 };
          info.set(r.code, ci);
        }
        ci.dates.add(d);
        ci.lianban = Math.max(ci.lianban, parseInt(r.lianban, 10) || 1);
      }
    }
    report("获取涨停股池", dates.length, dates.length, `共 ${info.size} 只`);

    // 2) 预筛：剔除科创板/ST，以及窗口内相邻交易日连板
    const calendar = await DS.getTradeDates();
    const cidx = new Map(calendar.map((d, i) => [d, i]));
    const isolated = (ci) => {
      const dl = [...ci.dates].sort();
      for (let i = 0; i < dl.length - 1; i++) if (cidx.get(dl[i + 1]) - cidx.get(dl[i]) === 1) return false;
      return true;
    };
    const excluded = (ci) => {
      if (config.exclude_star && ci.code.startsWith("68")) return true;
      if (config.exclude_st && (ci.name || "").toUpperCase().includes("ST")) return true;
      return false;
    };
    const candidates = [...info.values()].filter((ci) => !excluded(ci) && (isolated(ci) || !config.no_consecutive_limit));
    const codes = candidates.map((ci) => ci.code);
    report("预筛", 0, codes.length, `剔除科创板/ST与连板后剩余 ${codes.length} 只`);

    // 3) 拉取日线（受限并发）
    const barsMap = new Map();
    let done = 0;
    await mapLimit(codes, 6, async (code) => {
      let bars = [];
      try { bars = await DS.getKline(code, 220); } catch (e) { bars = []; }
      barsMap.set(code, bars);
      done++;
      if (done % 10 === 0 || done === codes.length) report("拉取日线", done, codes.length, code);
    });

    // 4) 实时行情（历史回测不取）
    report("获取实时行情", 0, 1, "");
    let realtime = {};
    if (!asOf) {
      try { realtime = await DS.getRealtime(codes); } catch (e) { realtime = {}; }
    }

    return { tradeDate, info, candidates, codes, barsMap, realtime };
  }

  /* ------------------------------ 执行筛选（涅槃 / 蓄势） ------------------------------ */
  async function runScreen(config, asOf, onProgress) {
    const report = (phase, done, total, message) => { if (onProgress) onProgress(phase, done, total, message || ""); };
    const { tradeDate, info, candidates, codes, barsMap, realtime } = await prepare(config, asOf, report);

    const results = [];
    for (let i = 0; i < candidates.length; i++) {
      const ci = candidates[i];
      let bars = barsMap.get(ci.code) || [];
      if (asOf) bars = bars.filter((b) => b.date <= asOf);
      bars = mergeLatest(bars, realtime[ci.code]);
      if (!bars.length) continue;
      const hit = analyze(ci.code, ci.name || "", bars, ci.dates, config);
      if (hit) {
        results.push({
          code: ci.code, name: ci.name, industry: ci.industry || "",
          limit_lianban: ci.lianban || 1, ...hit,
        });
      }
      if ((i + 1) % 20 === 0 || i + 1 === candidates.length) report("形态判断", i + 1, candidates.length, ci.code);
    }

    results.sort((a, b) => b.nirvana - a.nirvana || b.vol_ratio - a.vol_ratio);
    if (config.max_results) results.splice(config.max_results);
    report("完成", 1, 1, `命中 ${results.length} 只`);

    return {
      trade_date: tradeDate,
      config: Object.assign({}, config),
      scanned: codes.length,
      universe: info.size,
      results,
    };
  }

  async function runProspectScreen(config, asOf, onProgress) {
    const report = (phase, done, total, message) => { if (onProgress) onProgress(phase, done, total, message || ""); };
    const { tradeDate, info, candidates, codes, barsMap, realtime } = await prepare(config, asOf, report);

    const results = [];
    for (let i = 0; i < candidates.length; i++) {
      const ci = candidates[i];
      let bars = barsMap.get(ci.code) || [];
      if (asOf) bars = bars.filter((b) => b.date <= asOf);
      bars = mergeLatest(bars, realtime[ci.code]);
      if (!bars.length) continue;
      const hit = analyzeProspect(ci.code, ci.name || "", bars, ci.dates, config);
      if (hit) {
        results.push({
          code: ci.code, name: ci.name, industry: ci.industry || "",
          limit_lianban: ci.lianban || 1, ...hit,
        });
      }
      if ((i + 1) % 20 === 0 || i + 1 === candidates.length) report("形态判断", i + 1, candidates.length, ci.code);
    }

    // 越贴近压力位（gap 越小）、调整越久，越"蓄势"
    results.sort((a, b) => a.gap_pct - b.gap_pct || b.adjust_days - a.adjust_days);
    if (config.max_results) results.splice(config.max_results);
    report("完成", 1, 1, `命中 ${results.length} 只`);

    return {
      trade_date: tradeDate,
      config: Object.assign({}, config),
      scanned: codes.length,
      universe: info.size,
      results,
    };
  }

  /* ------------------------------ 简易回测 ------------------------------ */
  async function runBacktest(config, k = 20, periods = [1, 3, 5]) {
    const ps = [...new Set(periods.map((p) => parseInt(p, 10)).filter((p) => p > 0))].sort((a, b) => a - b);
    if (!ps.length) ps.push(1, 3, 5);
    const maxp = ps[ps.length - 1];
    const cal = (await DS.getTradeDates()).filter((d) => d <= DS.todayStr());
    const rows = [];
    const agg = {};
    ps.forEach((p) => { agg[p] = { n: 0, win: 0, sum: 0 }; });
    let asOfs = [];
    if (cal.length >= config.lookback_days + maxp + 2) {
      asOfs = cal.slice(0, cal.length - maxp).slice(-k);
    }

    for (const a of asOfs) {
      const res = await runScreen(config, a);
      for (const r of res.results) {
        const bars = await DS.getKline(r.code, 220);
        const idx = bars.findIndex((b) => b.date === r.last_date);
        if (idx < 0 || bars[idx].close <= 0) continue;
        const row = { as_of: a, code: r.code, name: r.name || "", base: r.last_close, nirvana: r.nirvana };
        for (const p of ps) {
          const j = idx + p;
          if (j < bars.length) {
            const ret = (bars[j].close / bars[idx].close - 1) * 100;
            row["t" + p] = round2(ret);
            agg[p].n++;
            agg[p].sum += ret;
            if (ret > 0) agg[p].win++;
          } else {
            row["t" + p] = null;
          }
        }
        rows.push(row);
      }
    }

    const stats = {};
    for (const p of ps) {
      const a = agg[p];
      stats[p] = {
        n: a.n,
        win_rate: a.n ? round1((a.win / a.n) * 100) : null,
        avg: a.n ? round2(a.sum / a.n) : null,
      };
    }
    return { k, periods: ps, as_ofs: asOfs, rows, stats };
  }

  return {
    DEFAULT_CONFIG, PROSPECT_CONFIG, normalizeConfig, mean, mergeLatest,
    limitRatio, isLimitUp, findResistance, roundPressure, supportResistance,
    volumePriceDivergence, nirvana, analyze, analyzeProspect, runScreen, runProspectScreen, runBacktest,
  };
})();
