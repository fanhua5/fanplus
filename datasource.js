/* 纯前端数据源：浏览器直连免费行情接口（无服务器）。
 *
 * - 交易日历：腾讯上证指数日 K 推导
 * - 日 K 线   ：腾讯（前复权）https://ifzq.gtimg.cn
 * - 实时行情  ：腾讯（批量、GBK）
 * - 涨停股池  ：东方财富 push2ex
 * - 代码/名称 ：内置 codes.json（离线兜底搜索）
 *
 * 说明：这些接口均返回 CORS 头（ACAO: * 或回显 Origin），可在手机浏览器直连；
 *       新浪相关接口无 CORS，故不使用。
 */
const DS = (() => {
  // 日 K 线基址：优先 proxy.finance.qq.com（浏览器可直连），若失败再回退 ifzq.gtimg.cn
  const KL_HOSTS = [
    "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get",
    "https://ifzq.gtimg.cn/appstock/app/fqkline/get",
  ];
  const RT = "https://qt.gtimg.cn/q=";
  const ZT = "https://push2ex.eastmoney.com/getTopicZTPool";
  const UT = "7eea3edcaed734bea9cbfc24409ed989"; // 东财公开 ut 常量

  const mem = { kline: new Map(), cal: null, codes: null, codesTask: null, poolMem: new Map() };

  const pad = (n) => String(n).padStart(2, "0");
  const num = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function nowStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function marketOf(code) {
    code = String(code).padStart(6, "0");
    if ("69".includes(code[0])) return "sh";
    if ("03".includes(code[0])) return "sz";
    return "bj";
  }
  function prefixed(code) {
    return marketOf(code) + String(code).padStart(6, "0");
  }
  const ymd = (s) => String(s).replace(/-/g, "");

  /* ------------------------------ 本地缓存 ------------------------------ */
  function lset(key, data, ttlDays) {
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), ttl: ttlDays, v: data })); } catch (e) {}
  }
  function lget(key, ttlDays) {
    try {
      const o = JSON.parse(localStorage.getItem(key) || "null");
      if (!o) return null;
      if (ttlDays > 0 && Date.now() - o.t > ttlDays * 86400000) return null;
      return o.v;
    } catch (e) { return null; }
  }

  function decodeGBK(buf) {
    for (const enc of ["gbk", "gb18030", "utf-8"]) {
      try { return new TextDecoder(enc).decode(buf); } catch (e) { /* 尝试下一个 */ }
    }
    return "";
  }

  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }

  // 依次尝试各 K 线基址，任一成功即返回（应对单一域名被风控拦截）
  async function klineJSON(param) {
    let lastErr;
    for (const host of KL_HOSTS) {
      try { return await getJSON(`${host}?param=${param}`); }
      catch (e) { lastErr = e; }
    }
    throw lastErr || new Error("kline unavailable");
  }

  /* ------------------------------ 交易日历 ------------------------------ */
  async function getTradeDates() {
    if (mem.cal) return mem.cal;
    const cached = lget("fp_cal", 1);
    if (cached && cached.length) { mem.cal = cached; return cached; }
    const obj = await klineJSON("sh000001,day,,,800,qfq");
    const d = (obj.data && obj.data["sh000001"]) || {};
    const arr = d.qfqday || d.day || [];
    const dates = arr.map((r) => r[0]);
    mem.cal = dates;
    if (dates.length) lset("fp_cal", dates, 1);
    return dates;
  }
  async function recentTradeDates(n) {
    const today = todayStr();
    const all = await getTradeDates();
    return all.filter((d) => d <= today).slice(-n);
  }
  async function latestTradeDate() {
    return (await recentTradeDates(1))[0];
  }
  function isTradingNow(dates) {
    const today = todayStr();
    if (dates && dates.length && !dates.includes(today)) return false;
    const now = new Date();
    const m = now.getHours() * 60 + now.getMinutes();
    return (m >= 9 * 60 + 30 && m <= 11 * 60 + 30) || (m >= 13 * 60 && m <= 15 * 60);
  }

  /* ------------------------------ 日 K 线 ------------------------------ */
  async function getKline(code, datalen = 220) {
    const key = String(code) + "_" + datalen;
    if (mem.kline.has(key)) return mem.kline.get(key);
    const px = prefixed(code);
    let bars = [];
    try {
      const obj = await klineJSON(`${px},day,,,${datalen},qfq`);
      const d = (obj.data && obj.data[px]) || {};
      const arr = d.qfqday || d.day || [];
      // 腾讯行格式：[日期, 开, 收, 高, 低, 成交量(手)]
      bars = arr.map((r) => ({
        date: String(r[0]),
        open: num(r[1]),
        close: num(r[2]),
        high: num(r[3]),
        low: num(r[4]),
        volume: num(r[5]),
      }));
    } catch (e) { bars = []; }
    mem.kline.set(key, bars);
    return bars;
  }

  /* ------------------------------ 实时行情 ------------------------------ */
  function parseHq(text) {
    const res = {};
    text.split("\n").forEach((line) => {
      const m = line.match(/v_(sh|sz|bj)(\d{6})="([^"]*)"/);
      if (!m) return;
      const code = m[2];
      const f = m[3].split("~");
      if (f.length < 35) return;
      const t = f[30] || "";
      const date = t.length >= 8 ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` : "";
      const price = num(f[3]);
      if (!(price > 0) && !(num(f[4]) > 0)) return;
      res[code] = {
        code,
        name: f[1],
        price,
        prev_close: num(f[4]),
        open: num(f[5]),
        volume: num(f[6]),
        high: num(f[33]),
        low: num(f[34]),
        date,
        time: t,
      };
    });
    return res;
  }

  async function getRealtime(codes) {
    const out = {};
    const list = [...new Set((codes || []).map((c) => String(c).padStart(6, "0")))];
    for (let i = 0; i < list.length; i += 60) {
      const qs = list.slice(i, i + 60).map(prefixed).join(",");
      try {
        const r = await fetch(RT + qs, { cache: "no-store" });
        const text = decodeGBK(await r.arrayBuffer());
        Object.assign(out, parseHq(text));
      } catch (e) { /* 单批失败不影响其他批 */ }
    }
    return out;
  }

  /* ------------------------------ 涨停股池 ------------------------------ */
  async function getLimitupPool(dateStr) {
    const d = ymd(dateStr);
    const isPast = dateStr < todayStr();
    if (mem.poolMem.has(d)) return mem.poolMem.get(d);
    const key = "fp_pool_" + d;
    if (isPast) {
      const cached = lget(key, 0);
      if (cached) { mem.poolMem.set(d, cached); return cached; }
    }
    const recs = [];
    for (let pi = 0; pi < 5; pi++) {
      let obj;
      try {
        obj = await getJSON(`${ZT}?ut=${UT}&dpt=wz.ztzt&Pageindex=${pi}&pagesize=100&sort=fbt%3Aasc&date=${d}`);
      } catch (e) { break; }
      const pool = (obj && obj.data && obj.data.pool) || [];
      for (const r of pool) {
        recs.push({
          code: String(r.c).padStart(6, "0"),
          name: r.n || "",
          lianban: parseInt(r.lbc, 10) || 1,
          industry: r.hybk || "",
          price: num(r.p) / 100,
          change_pct: num(r.zdp),
        });
      }
      if (pool.length < 100) break;
    }
    mem.poolMem.set(d, recs);
    if (isPast && recs.length) lset(key, recs, 0);
    return recs;
  }

  /* ------------------------------ 个股简况 ------------------------------ */
  async function getQuoteFull(code) {
    code = String(code).padStart(6, "0");
    try {
      const r = await fetch(RT + prefixed(code), { cache: "no-store" });
      const text = decodeGBK(await r.arrayBuffer());
      const m = text.match(/"([^"]*)"/);
      if (!m) return {};
      const f = m[1].split("~");
      if (f.length < 54) return {};
      const g = (i) => (i < f.length ? f[i] : "");
      return {
        code,
        name: g(1),
        price: num(g(3)),
        prev_close: num(g(4)),
        open: num(g(5)),
        volume_hand: num(g(6)),
        time: g(30),
        change: num(g(31)),
        change_pct: num(g(32)),
        high: num(g(33)),
        low: num(g(34)),
        amount_wan: num(g(37)),
        turnover: num(g(38)),
        pe_ttm: num(g(39)),
        amplitude: num(g(43)),
        float_mktcap: num(g(44)),
        total_mktcap: num(g(45)),
        pb: num(g(46)),
        limit_up: num(g(47)),
        limit_down: num(g(48)),
        volume_ratio: num(g(49)),
        avg_price: num(g(51)),
        pe_dyn: num(g(52)),
        pe_static: num(g(53)),
        total_shares: num(g(72)),
        float_shares: num(g(73)),
      };
    } catch (e) { return {}; }
  }

  /* ------------------------------ 代码表 / 搜索 ------------------------------ */
  function loadCodes() {
    if (mem.codes) return Promise.resolve(mem.codes);
    if (mem.codesTask) return mem.codesTask;
    mem.codesTask = (async () => {
      try {
        const r = await fetch("./codes.json", { cache: "force-cache" });
        const arr = await r.json();
        mem.codes = arr.map((x) => ({ code: x.c, name: x.n }));
      } catch (e) { mem.codes = []; }
      return mem.codes;
    })();
    return mem.codesTask;
  }
  async function searchStocks(q, limit = 20) {
    q = (q || "").trim();
    if (!q) return [];
    const ql = q.toLowerCase();
    const all = await loadCodes();
    const hits = [];
    for (const r of all) {
      if (r.code.includes(q) || r.name.toLowerCase().includes(ql)) {
        hits.push(r);
        if (hits.length >= limit) break;
      }
    }
    return hits;
  }

  /* ------------------------------ 缓存刷新 ------------------------------ */
  function clearCaches() {
    mem.kline.clear();
    mem.cal = null;
    mem.poolMem.clear();
    let n = 0;
    try {
      Object.keys(localStorage).forEach((k) => {
        if (k.startsWith("fp_pool_") || k === "fp_cal") { localStorage.removeItem(k); n++; }
      });
    } catch (e) {}
    return n;
  }

  return {
    todayStr, nowStr, marketOf, prefixed,
    getTradeDates, recentTradeDates, latestTradeDate, isTradingNow,
    getKline, getRealtime, getLimitupPool, getQuoteFull,
    loadCodes, searchStocks, clearCaches,
  };
})();
