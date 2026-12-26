/* 纯前端本地 API：拦截 app.js 的 /api/* 请求，用浏览器直连行情 + localStorage 实现，无需服务器。
 *
 * 原理：改写 window.fetch，只接管以 "/api/" 开头的请求，其余（行情接口、静态资源）原样放行。
 * 这样前端 UI 逻辑（app.js）可原封不动复用。
 */
(function () {
  const _fetch = window.fetch.bind(window);
  const JOBS = {};

  function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  function fail(status, msg) {
    return new Response(JSON.stringify({ detail: msg }), {
      status,
      statusText: msg,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  function parseBody(init) {
    try { return init && init.body ? JSON.parse(init.body) : {}; } catch (e) { return {}; }
  }
  const stripResults = (r) => {
    const o = Object.assign({}, r);
    delete o.results;
    return o;
  };

  async function route(path, init) {
    const method = ((init && init.method) || "GET").toUpperCase();
    const [p, qs] = path.split("?");
    const query = new URLSearchParams(qs || "");
    const rest = p.split("/").filter(Boolean).slice(1); // 去掉 "api"

    /* ---------------- /api/info ---------------- */
    if (rest[0] === "info") {
      let td = "";
      try { td = await DS.latestTradeDate(); } catch (e) { td = "（获取失败：" + e.message + "）"; }
      let trading = false;
      try { trading = DS.isTradingNow(await DS.getTradeDates()); } catch (e) {}
      return json({
        trade_date: td,
        is_trading_now: trading,
        now: DS.nowStr(),
        default_config: Screener.DEFAULT_CONFIG,
        default_prospect_config: Screener.PROSPECT_CONFIG,
      });
    }

    /* ---------------- /api/watchlist ---------------- */
    if (rest[0] === "watchlist") {
      if (method === "GET") {
        const items = Store.listWatch();
        if (!items.length) return json(items);
        let quotes = {};
        try { quotes = await DS.getRealtime(items.map((w) => w.code)); } catch (e) {}
        for (const w of items) {
          const q = quotes[w.code];
          if (q && q.price) {
            w.price = q.price;
            w.change_pct = q.prev_close ? Math.round((q.price / q.prev_close - 1) * 10000) / 100 : null;
            if (!w.name) w.name = q.name || "";
          } else {
            w.price = null;
            w.change_pct = null;
          }
        }
        return json(items);
      }
      if (method === "POST") {
        const b = parseBody(init);
        Store.addWatch(b.code, b.name || "");
        return json({ ok: true });
      }
      if (method === "DELETE") {
        if (rest[1]) Store.removeWatch(rest[1]);
        else Store.clearWatch();
        return json({ ok: true });
      }
    }

    /* ---------------- /api/search ---------------- */
    if (rest[0] === "search") {
      const q = query.get("q") || "";
      const limit = parseInt(query.get("limit") || "20", 10) || 20;
      return json(await DS.searchStocks(q, limit));
    }

    /* ---------------- /api/cache/refresh ---------------- */
    if (rest[0] === "cache" && rest[1] === "refresh") {
      return json({ ok: true, cleared: DS.clearCaches() });
    }

    /* ---------------- /api/records ---------------- */
    if (rest[0] === "records") {
      if (method === "GET" && !rest[1]) return json(Store.listRecords().map(stripResults));
      if (method === "GET" && rest[1]) {
        const r = Store.getRecord(rest[1]);
        return r ? json(r) : fail(404, "record not found");
      }
      if (method === "DELETE" && rest[1]) { Store.deleteRecord(rest[1]); return json({ ok: true }); }
      if (method === "DELETE") { Store.clearRecords(); return json({ ok: true }); }
      if (method === "POST" && rest[1] === "delete") {
        Store.deleteRecords(parseBody(init).ids || []);
        return json({ ok: true });
      }
    }

    /* ---------------- /api/backtest/{id} ---------------- */
    if (rest[0] === "backtest" && rest[1]) {
      const rec = Store.getRecord(rest[1]);
      if (!rec) return fail(404, "record not found");
      const cfg = Screener.normalizeConfig(rec.params || {});
      const k = Math.max(1, Math.min(parseInt(query.get("k") || "20", 10) || 20, 60));
      const psy = (query.get("periods") || "1,3,5")
        .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => n > 0);
      const bt = await Screener.runBacktest(cfg, k, psy.length ? psy : [1, 3, 5]);
      bt.record_id = rec.id;
      bt.trade_date = rec.trade_date || "";
      return json(bt);
    }

    /* ---------------- /api/stock/{code}  与  /api/stock/{code}/kline ---------------- */
    if (rest[0] === "stock" && rest[1]) {
      const code = String(rest[1]).padStart(6, "0");
      if (rest[2] === "kline") {
        const days = parseInt(query.get("days") || "120", 10) || 120;
        let bars = await DS.getKline(code, Math.max(days + 10, 60));
        const rt = (await DS.getRealtime([code]))[code];
        bars = Screener.mergeLatest(bars, rt);
        return json({ code, bars: bars.slice(-days) });
      }
      const quote = await DS.getQuoteFull(code);
      if (!quote || !quote.price) return fail(502, "行情获取失败，请稍后重试");
      quote.industry = "";
      quote.watched = Store.isWatched(code);
      try { quote.trade_date = await DS.latestTradeDate(); } catch (e) { quote.trade_date = ""; }
      // 压力位 / 支撑位：优先采用与筛选一致的"本轮调整压力位"，否则退回近期关键位
      try {
        let bars = await DS.getKline(code, 220);
        const rt = (await DS.getRealtime([code]))[code];
        bars = Screener.mergeLatest(bars, rt);
        const sr = Screener.supportResistance(bars);
        const res = Screener.roundPressure(code, quote.name, bars);
        if (res) {
          sr.resistance = Math.round(res * 100) / 100;
          sr.resistance_kind = "round";
        } else {
          sr.resistance_kind = "pivot";
        }
        Object.assign(quote, sr);
        quote.divergence = Screener.volumePriceDivergence(bars);
      } catch (e) {}
      return json(quote);
    }

    /* ---------------- /api/screen/start | progress | result ---------------- */
    if (rest[0] === "screen") {
      if (rest[1] === "start" && method === "POST") {
        const cfg = Screener.normalizeConfig(parseBody(init).config || {});
        const jobId = Math.random().toString(36).slice(2, 14);
        const st = { status: "running", phase: "排队", done: 0, total: 0, message: "", result: null, error: null, record_id: null };
        JOBS[jobId] = st;
        const started = Date.now();
        (async () => {
          try {
            const res = await Screener.runScreen(cfg, null, (phase, done, total, message) => {
              st.phase = phase; st.done = done; st.total = total; st.message = message || "";
            });
            st.record_id = Store.saveRecord(res, (Date.now() - started) / 1000);
            st.result = res;
            st.status = "done";
          } catch (e) {
            st.status = "error";
            st.error = (e && e.message) || String(e);
          }
        })();
        return json({ job_id: jobId });
      }
      if (rest[1] === "progress" && rest[2]) {
        const st = JOBS[rest[2]];
        if (!st) return fail(404, "job not found");
        return json({
          status: st.status, phase: st.phase, done: st.done, total: st.total,
          message: st.message, error: st.error, record_id: st.record_id,
        });
      }
      if (rest[1] === "result" && rest[2]) {
        const st = JOBS[rest[2]];
        if (!st) return fail(404, "job not found");
        if (st.status === "error") return fail(500, st.error);
        return json(st.result);
      }
    }

    /* ---------------- /api/prospect/start | progress | result ---------------- */
    if (rest[0] === "prospect") {
      if (rest[1] === "start" && method === "POST") {
        const cfg = Screener.normalizeConfig(parseBody(init).config || {}, Screener.PROSPECT_CONFIG);
        const jobId = Math.random().toString(36).slice(2, 14);
        const st = { status: "running", phase: "排队", done: 0, total: 0, message: "", result: null, error: null, record_id: null };
        JOBS[jobId] = st;
        (async () => {
          try {
            const res = await Screener.runProspectScreen(cfg, null, (phase, done, total, message) => {
              st.phase = phase; st.done = done; st.total = total; st.message = message || "";
            });
            st.result = res;
            st.status = "done";
          } catch (e) {
            st.status = "error";
            st.error = (e && e.message) || String(e);
          }
        })();
        return json({ job_id: jobId });
      }
      if (rest[1] === "progress" && rest[2]) {
        const st = JOBS[rest[2]];
        if (!st) return fail(404, "job not found");
        return json({
          status: st.status, phase: st.phase, done: st.done, total: st.total,
          message: st.message, error: st.error, record_id: st.record_id,
        });
      }
      if (rest[1] === "result" && rest[2]) {
        const st = JOBS[rest[2]];
        if (!st) return fail(404, "job not found");
        if (st.status === "error") return fail(500, st.error);
        return json(st.result);
      }
    }

    return fail(404, "not found: " + path);
  }

  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.startsWith("/api/")) {
      return route(url, init).catch((e) => fail(500, (e && e.message) || String(e)));
    }
    return _fetch(input, init);
  };
})();
