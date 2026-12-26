/* 涅槃筛选 · 前端逻辑（无框架、无构建） */
const $ = (s) => document.querySelector(s);
const state = { config: null, watched: new Set(), lastResult: null, recSel: new Set(), recIds: [], detailQuote: null, detailRange: "1m" };
const CFG_KEY = "fanplus_config_v2";
const PROSPECT_CFG_KEY = "fanplus_prospect_v1";

// 配置项按类型分组：基础范围 / 涨停与调整 / 突破条件 / 涅槃评分权重 / 其他
const CFG_GROUPS = [
  {
    title: "基础范围",
    items: [
      { k: "lookback_days", label: "近 N 个交易日有涨停", type: "int" },
      { k: "no_consecutive_limit", label: "涨停后无连续涨停", type: "bool" },
      { k: "exclude_star", label: "剔除科创板(68开头)", type: "bool" },
      { k: "exclude_st", label: "剔除 ST 股", type: "bool" },
    ],
  },
  {
    title: "涨停与调整",
    items: [
      { k: "min_adjust_days", label: "最少调整天数", type: "int" },
      { k: "require_limit_volume", label: "涨停日需放量", type: "bool" },
      { k: "limit_volume_ratio", label: "涨停放量倍数(÷前5日均量)", type: "float" },
    ],
  },
  {
    title: "突破条件",
    items: [
      { k: "require_breakout_volume", label: "突破日需放量", type: "bool" },
      { k: "breakout_volume_ratio", label: "突破放量倍数(÷调整期均量)", type: "float" },
      { k: "breakout_min_pct", label: "突破幅度(0.01=1%)", type: "float" },
      { k: "breakout_max_shadow", label: "突破日上影线上限(实体倍数)", type: "float" },
      { k: "exclude_limitup", label: "突破日排除涨停/一字板", type: "bool" },
      { k: "require_yang", label: "突破日须为阳线", type: "bool" },
    ],
  },
  {
    title: "涅槃评分权重",
    items: [
      { k: "weight_volume", label: "权重·放量倍数", type: "float" },
      { k: "weight_breakout", label: "权重·突破幅度", type: "float" },
      { k: "weight_adjust", label: "权重·调整天数(越少越高)", type: "float" },
    ],
  },
  {
    title: "其他",
    items: [{ k: "max_results", label: "最多结果数(0为不限)", type: "int" }],
  },
];

// 蓄势筛选配置分组
const PROSPECT_GROUPS = [
  {
    title: "基础范围",
    items: [
      { k: "lookback_days", label: "近 N 个交易日有涨停", type: "int" },
      { k: "no_consecutive_limit", label: "涨停后无连续涨停", type: "bool" },
      { k: "exclude_star", label: "剔除科创板(68开头)", type: "bool" },
      { k: "exclude_st", label: "剔除 ST 股", type: "bool" },
    ],
  },
  {
    title: "涨停与调整",
    items: [
      { k: "min_adjust_days", label: "最少调整天数", type: "int" },
      { k: "require_limit_volume", label: "涨停日需放量", type: "bool" },
      { k: "limit_volume_ratio", label: "涨停放量倍数(÷前5日均量)", type: "float" },
    ],
  },
  {
    title: "蓄势定位",
    items: [
      { k: "max_gap_pct", label: "距压力位上限(0.03=3%)", type: "float" },
      { k: "max_results", label: "最多结果数(0为不限)", type: "int" },
    ],
  },
];

const CFG_META = CFG_GROUPS.flatMap((g) => g.items);
const PROSPECT_META = PROSPECT_GROUPS.flatMap((g) => g.items);

/* ------------------------------ 工具 ------------------------------ */
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch (e) {}
    throw new Error(msg);
  }
  return r.json();
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.add("hidden"), 1800);
}
const fmt = (v, n = 2) => (v === null || v === undefined || isNaN(v) ? "-" : Number(v).toFixed(n));
const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");
const sign = (v) => (v > 0 ? "+" : "");
const yi = (v) => (v ? (v / 100000000).toFixed(2) + "亿" : "-");
const wan = (v) => (v ? (v / 10000).toFixed(2) + "万" : "-");
const pctTag = (v) => `<span class="${cls(v)}">${sign(v)}${fmt(v)}%</span>`;

/* ------------------------------ 初始化 ------------------------------ */
async function init() {
  bindTabs();
  bindToggle("#toggleCfg", "#cfgPanel");
  bindToggle("#toggleProspectCfg", "#prospectPanel");
  $("#btnScreen").addEventListener("click", startScreen);
  $("#btnProspect").addEventListener("click", startProspect);
  $("#cfgPanel").addEventListener("input", () => { updateCfgSummary(); saveCfg(); });
  $("#prospectPanel").addEventListener("input", () => { updateProspectSummary(); saveProspectCfg(); });
  $("#modal").addEventListener("click", (e) => {
    if (e.target.dataset.close) closeModal();
  });
  $("#recAll").addEventListener("change", toggleAllRecords);
  $("#recDelSel").addEventListener("click", deleteSelectedRecords);
  $("#recClear").addEventListener("click", clearRecords);
  $("#watchClear").addEventListener("click", clearWatch);
  $("#btnRefresh").addEventListener("click", refreshData);
  $("#btnSearch").addEventListener("click", doSearch);
  $("#watchSearch").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });

  try {
    const info = await api("/api/info");
    $("#tradeDate").textContent = "数据基准日 " + info.trade_date;
    renderTradeNotice(info);
    // 合并默认值 + 本地已保存的配置（重启/刷新后仍保留）
    state.config = { ...info.default_config, ...(loadSavedCfg() || {}) };
    buildPanel("#cfgPanel", "cfg", CFG_GROUPS, state.config);
    updateCfgSummary();
    const pcfg = { ...(info.default_prospect_config || {}), ...(loadSavedProspectCfg() || {}) };
    buildPanel("#prospectPanel", "pc", PROSPECT_GROUPS, pcfg);
    updateProspectSummary();
  } catch (e) {
    $("#tradeDate").textContent = "服务未就绪：" + e.message;
  }
  await loadWatch();
  loadRecords();
}

function bindToggle(btnSel, panelSel) {
  $(btnSel).addEventListener("click", () => {
    const p = $(panelSel);
    p.classList.toggle("hidden");
    $(btnSel).textContent = p.classList.contains("hidden") ? "高级设置 ▾" : "收起 ▴";
  });
}

function bindTabs() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
      $("#view-" + btn.dataset.view).classList.add("active");
      if (btn.dataset.view === "records") loadRecords();
      if (btn.dataset.view === "watch") loadWatch();
    });
  });
}

function renderTradeNotice(info) {
  const el = $("#tradeNotice");
  if (info && info.is_trading_now) {
    el.classList.remove("hidden");
    el.textContent =
      `⚠ 当前为交易时段（${info.now}），实时价与成交量尚未收盘，量比/突破可能盘中成立、收盘不成立，建议收盘后再筛选。`;
  } else {
    el.classList.add("hidden");
  }
}

async function refreshData() {
  if (!confirm("将清空本地行情缓存并重新拉取（下次筛选会变慢），确定刷新？")) return;
  const btn = $("#btnRefresh");
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "刷新中…";
  try {
    const r = await api("/api/cache/refresh", { method: "POST" });
    toast(`已清除 ${r.cleared} 项缓存，请重新筛选`);
  } catch (e) {
    toast("刷新失败：" + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ------------------------------ 条件面板 ------------------------------ */
function cfgItemHtml(prefix, m, cfg) {
  const id = `${prefix}-${m.k}`;
  if (m.type === "bool") {
    return `<div class="cfg-item check wide">
      <input type="checkbox" id="${id}" ${cfg[m.k] ? "checked" : ""}>
      <label for="${id}">${m.label}</label></div>`;
  }
  const step = m.type === "float" ? 0.01 : 1;
  return `<div class="cfg-item">
    <label for="${id}">${m.label}</label>
    <input type="number" step="${step}" id="${id}" value="${cfg[m.k]}"></div>`;
}

// 按分组渲染配置面板（基础范围 / 涨停与调整 / 突破条件 / ... 分组标题）
function buildPanel(sel, prefix, groups, cfg) {
  $(sel).innerHTML = groups.map((g) => `<div class="cfg-group">
    <div class="cfg-group-t">${g.title}</div>
    <div class="cfg-grid">${g.items.map((m) => cfgItemHtml(prefix, m, cfg)).join("")}</div>
  </div>`).join("");
}

function readPanel(prefix, meta) {
  const out = {};
  meta.forEach((m) => {
    const el = $("#" + prefix + "-" + m.k);
    if (!el) return;
    out[m.k] = m.type === "bool" ? el.checked : Number(el.value);
  });
  return out;
}

function readCfg() { return readPanel("cfg", CFG_META); }
function saveCfg() {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(readCfg())); } catch (e) {}
}
function loadSavedCfg() {
  try {
    const s = localStorage.getItem(CFG_KEY);
    return s ? JSON.parse(s) : null;
  } catch (e) {
    return null;
  }
}

function readProspectCfg() { return readPanel("pc", PROSPECT_META); }
function saveProspectCfg() {
  try { localStorage.setItem(PROSPECT_CFG_KEY, JSON.stringify(readProspectCfg())); } catch (e) {}
}
function loadSavedProspectCfg() {
  try {
    const s = localStorage.getItem(PROSPECT_CFG_KEY);
    return s ? JSON.parse(s) : null;
  } catch (e) {
    return null;
  }
}

function updateCfgSummary() {
  const c = readCfg();
  const bo = c.require_breakout_volume ? `突破放量 ≥ ${c.breakout_volume_ratio} 倍` : "突破不限放量";
  const lv = c.require_limit_volume ? ` · 涨停放量 ≥ ${c.limit_volume_ratio} 倍` : "";
  $("#cfgSummary").textContent =
    `近 ${c.lookback_days} 日涨停 · ${c.no_consecutive_limit ? "无连板" : "不限连板"} · ${bo}${lv}`;
}

function updateProspectSummary() {
  const c = readProspectCfg();
  const lv = c.require_limit_volume ? ` · 涨停放量 ≥ ${c.limit_volume_ratio} 倍` : "";
  $("#prospectSummary").textContent =
    `近 ${c.lookback_days} 日涨停 · 调整 ≥ ${c.min_adjust_days} 天 · 距压力位 ≤ ${fmt(c.max_gap_pct * 100, 1)}%${lv}`;
}

/* ------------------------------ 筛选 ------------------------------ */
async function startScreen() {
  const btn = $("#btnScreen");
  btn.disabled = true;
  btn.textContent = "筛选中…";
  $("#results").innerHTML = "";
  $("#resultHead").classList.add("hidden");
  $("#progress").classList.remove("hidden");

  try {
    const { job_id } = await api("/api/screen/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: readCfg() }),
    });
    await pollJob(job_id, { apiBase: "screen", bar: "#barFill", text: "#progressText" });
    const res = await api("/api/screen/result/" + job_id);
    state.lastResult = res;
    renderResults(res);
    loadRecords();
  } catch (e) {
    $("#progressText").textContent = "失败：" + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "开始筛选";
  }
}

async function startProspect() {
  const btn = $("#btnProspect");
  btn.disabled = true;
  btn.textContent = "筛选中…";
  $("#prospectResults").innerHTML = "";
  $("#prospectHead").classList.add("hidden");
  $("#prospectProgress").classList.remove("hidden");

  try {
    const { job_id } = await api("/api/prospect/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: readProspectCfg() }),
    });
    await pollJob(job_id, { apiBase: "prospect", bar: "#prospectBarFill", text: "#prospectProgressText" });
    const res = await api("/api/prospect/result/" + job_id);
    renderProspectResults(res);
  } catch (e) {
    $("#prospectProgressText").textContent = "失败：" + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "开始蓄势筛选";
  }
}

function pollJob(jobId, ui) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      try {
        const p = await api(`/api/${ui.apiBase}/progress/` + jobId);
        const total = p.total || 0;
        const pct = total ? Math.min(100, (p.done / total) * 100) : 5;
        $(ui.bar).style.width = pct + "%";
        $(ui.text).textContent =
          `${p.phase} ${total ? p.done + "/" + total : ""} ${p.message || ""}`;
        if (p.status === "done") { clearInterval(timer); $(ui.text).textContent = "完成"; resolve(); }
        if (p.status === "error") { clearInterval(timer); reject(new Error(p.error)); }
      } catch (e) { clearInterval(timer); reject(e); }
    }, 600);
  });
}

function renderResults(res) {
  const list = $("#results");
  $("#resultHead").classList.remove("hidden");
  $("#resultSummary").textContent =
    `命中 ${res.results.length} 只 · 候选股 ${res.scanned} 只 · 涨停股 ${res.universe} 只 · 基准日 ${res.trade_date}`;
  if (!res.results.length) {
    list.innerHTML = `<div class="empty">当前条件下没有符合条件的股票，可放宽"高级设置"后重试。</div>`;
    return;
  }
  list.innerHTML = res.results.map(resultCard).join("");
  bindCardEvents(list);
}

function resultCard(r) {
  const watched = state.watched.has(r.code);
  return `<div class="item">
    <div class="item-top">
      <div><span class="item-name">${r.name}</span><span class="item-code">${r.code}${r.industry ? " · " + r.industry : ""}</span></div>
      <div class="item-price"><div class="p ${cls(r.change_pct)}">${fmt(r.last_close)}</div>
        <div class="c">${pctTag(r.change_pct)}</div></div>
    </div>
    <div class="nirvana"><span class="nv-label">涅槃值</span><span class="nv-val">${fmt(r.nirvana, 1)}</span></div>
    <div class="tags">
      <span class="tag">涨停日 <b>${(r.limit_date || "").slice(5)}</b></span>
      <span class="tag">压力位 <b>${fmt(r.resistance)}</b></span>
      <span class="tag hl">突破 <b>+${fmt(r.breakout_pct)}%</b></span>
      <span class="tag hl">量比 <b>${fmt(r.vol_ratio)}</b></span>
      <span class="tag">调整 <b>${r.adjust_days}天</b></span>
      ${r.limit_vol_ratio != null ? `<span class="tag">涨停量 <b>${fmt(r.limit_vol_ratio)}×</b></span>` : ""}
    </div>
    <div class="item-acts">
      <button class="ghost" data-open="${r.code}" data-name="${r.name}" data-res="${r.resistance}" data-sup="${r.support ?? ""}">查看简况</button>
      <button data-watch="${r.code}" data-name="${r.name}" class="${watched ? "on" : ""}">
        ${watched ? "★ 已自选" : "☆ 加自选"}</button>
    </div>
  </div>`;
}

function renderProspectResults(res) {
  const list = $("#prospectResults");
  $("#prospectHead").classList.remove("hidden");
  $("#prospectResultSummary").textContent =
    `命中 ${res.results.length} 只 · 候选股 ${res.scanned} 只 · 涨停股 ${res.universe} 只 · 基准日 ${res.trade_date}`;
  if (!res.results.length) {
    list.innerHTML = `<div class="empty">当前条件下没有处于蓄势状态的股票，可放宽"高级设置"后重试。</div>`;
    return;
  }
  list.innerHTML = res.results.map(prospectCard).join("");
  bindCardEvents(list);
}

function prospectCard(r) {
  const watched = state.watched.has(r.code);
  return `<div class="item">
    <div class="item-top">
      <div><span class="item-name">${r.name}</span><span class="item-code">${r.code}${r.industry ? " · " + r.industry : ""}</span></div>
      <div class="item-price"><div class="p ${cls(r.change_pct)}">${fmt(r.last_close)}</div>
        <div class="c">${pctTag(r.change_pct)}</div></div>
    </div>
    <div class="tags">
      <span class="tag">涨停日 <b>${(r.limit_date || "").slice(5)}</b></span>
      <span class="tag">压力位 <b>${fmt(r.resistance)}</b></span>
      <span class="tag hl">距压力 <b>-${fmt(r.gap_pct)}%</b></span>
      <span class="tag">调整 <b>${r.adjust_days}天</b></span>
      ${r.limit_vol_ratio != null ? `<span class="tag">涨停量 <b>${fmt(r.limit_vol_ratio)}×</b></span>` : ""}
    </div>
    <div class="item-acts">
      <button class="ghost" data-open="${r.code}" data-name="${r.name}" data-res="${r.resistance}">查看简况</button>
      <button data-watch="${r.code}" data-name="${r.name}" class="${watched ? "on" : ""}">
        ${watched ? "★ 已自选" : "☆ 加自选"}</button>
    </div>
  </div>`;
}

function bindCardEvents(root) {
  root.querySelectorAll("[data-open]").forEach((b) => {
    b.addEventListener("click", () =>
      openStock(b.dataset.open, b.dataset.name, {
        resistance: b.dataset.res ? Number(b.dataset.res) : null,
        support: b.dataset.sup ? Number(b.dataset.sup) : null,
      }));
  });
  root.querySelectorAll("[data-watch]").forEach((b) => {
    b.addEventListener("click", () => toggleWatch(b.dataset.watch, b.dataset.name));
  });
}

/* ------------------------------ 自选 ------------------------------ */
async function loadWatch() {
  const list = await api("/api/watchlist");
  state.watched = new Set(list.map((w) => w.code));
  $("#watchCount").textContent = `我的自选（${list.length}）`;
  $("#watchClear").disabled = list.length === 0;
  const box = $("#watch");
  if (!list.length) {
    box.innerHTML = `<div class="empty">还没有自选股。<br>在筛选结果里点"☆ 加自选"即可收藏。</div>`;
    return;
  }
  box.innerHTML = list.map((w) => `
    <div class="item">
      <div class="item-top">
        <div><span class="item-name">${w.name || "—"}</span><span class="item-code">${w.code}</span></div>
        <div class="item-price">${
          w.price != null
            ? `<div class="p ${cls(w.change_pct)}">${fmt(w.price)}</div><div class="c">${pctTag(w.change_pct)}</div>`
            : `<div class="c" style="color:var(--muted)">${(w.added_at || "").slice(5, 16)}</div>`
        }</div>
      </div>
      <div class="item-acts">
        <button class="ghost" data-open="${w.code}" data-name="${w.name}">查看简况</button>
        <button data-watch="${w.code}" data-name="${w.name}" class="on">★ 已自选</button>
      </div>
    </div>`).join("");
  bindCardEvents(box);
}

async function clearWatch() {
  const list = await api("/api/watchlist");
  if (!list.length) { toast("自选已为空"); return; }
  if (!confirm(`确认清空全部 ${list.length} 只自选股？`)) return;
  await api("/api/watchlist", { method: "DELETE" });
  state.watched.clear();
  refreshWatchButtons();
  toast("已清空自选");
  loadWatch();
}

async function toggleWatch(code, name) {
  if (state.watched.has(code)) {
    await api("/api/watchlist/" + code, { method: "DELETE" });
    state.watched.delete(code);
    toast("已移出自选");
  } else {
    await api("/api/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name }),
    });
    state.watched.add(code);
    toast("已加入自选");
  }
  refreshWatchButtons();
  if ($("#view-watch").classList.contains("active")) loadWatch();
}

function refreshWatchButtons() {
  document.querySelectorAll("[data-watch]").forEach((b) => {
    if (!b.dataset.watch) return;
    const on = state.watched.has(b.dataset.watch);
    b.classList.toggle("on", on);
    b.textContent = on ? "★ 已自选" : "☆ 加自选";
  });
}

async function doSearch() {
  const q = $("#watchSearch").value.trim();
  const box = $("#searchResults");
  if (!q) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="empty">搜索中…</div>`;
  try {
    const list = await api("/api/search?q=" + encodeURIComponent(q));
    if (!list.length) { box.innerHTML = `<div class="empty">没有找到「${q}」</div>`; return; }
    box.innerHTML = list.map((s) => {
      const on = state.watched.has(s.code);
      return `<div class="item">
        <div class="item-top">
          <div><span class="item-name" style="font-size:15px">${s.name}</span><span class="item-code">${s.code}</span></div>
        </div>
        <div class="item-acts">
          <button class="ghost" data-open="${s.code}" data-name="${s.name}">查看简况</button>
          <button data-watch="${s.code}" data-name="${s.name}" class="${on ? "on" : ""}">${on ? "★ 已自选" : "☆ 加自选"}</button>
        </div>
      </div>`;
    }).join("");
    bindCardEvents(box);
  } catch (e) {
    box.innerHTML = `<div class="empty">搜索失败：${e.message}</div>`;
  }
}

/* ------------------------------ 记录 ------------------------------ */
async function loadRecords() {
  const list = await api("/api/records");
  const box = $("#records");
  state.recIds = list.map((r) => r.id);
  // 清理已不存在的选中项
  [...state.recSel].forEach((id) => { if (!state.recIds.includes(id)) state.recSel.delete(id); });
  if (!list.length) {
    box.innerHTML = `<div class="empty">暂无筛选记录。</div>`;
    syncRecToolbar();
    return;
  }
  box.innerHTML = list.map((r) => `
    <div class="item">
      <div class="item-top">
        <div class="rec-left">
          <input type="checkbox" class="rec-chk" data-id="${r.id}" ${state.recSel.has(r.id) ? "checked" : ""}/>
          <div><span class="item-name" style="font-size:15px">${(r.created_at || "").slice(5, 16)}</span>
            <span class="item-code">基准日 ${r.trade_date}</span></div>
        </div>
        <div class="item-price"><div class="p" style="font-size:16px;color:var(--accent)">命中 ${r.result_count}</div>
          <div class="c" style="color:var(--muted)">${r.duration}s</div></div>
      </div>
      <div class="tags">
        <span class="tag">近${r.params.lookback_days}日涨停</span>
        <span class="tag">放量 ${r.params.breakout_volume_ratio}倍</span>
        <span class="tag">候选 ${r.scanned}</span>
      </div>
      <div class="item-acts">
        <button class="ghost" data-rec="${r.id}">查看结果</button>
        <button data-bt="${r.id}">回测</button>
        <button data-del="${r.id}">删除</button>
      </div>
    </div>`).join("");
  box.querySelectorAll(".rec-chk").forEach((c) =>
    c.addEventListener("change", () => {
      const id = Number(c.dataset.id);
      if (c.checked) state.recSel.add(id); else state.recSel.delete(id);
      syncRecToolbar();
    }));
  box.querySelectorAll("[data-rec]").forEach((b) =>
    b.addEventListener("click", () => showRecord(Number(b.dataset.rec))));
  box.querySelectorAll("[data-bt]").forEach((b) =>
    b.addEventListener("click", () => openBacktest(Number(b.dataset.bt))));
  box.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      await api("/api/records/" + b.dataset.del, { method: "DELETE" });
      state.recSel.delete(Number(b.dataset.del));
      toast("已删除"); loadRecords();
    }));
  syncRecToolbar();
}

function syncRecToolbar() {
  const all = $("#recAll");
  const ids = state.recIds;
  all.checked = ids.length > 0 && ids.every((id) => state.recSel.has(id));
  all.indeterminate = state.recSel.size > 0 && !all.checked;
  all.disabled = ids.length === 0;
  const del = $("#recDelSel");
  del.disabled = state.recSel.size === 0;
  del.textContent = state.recSel.size ? `删除选中(${state.recSel.size})` : "删除选中";
  $("#recClear").disabled = ids.length === 0;
}

function toggleAllRecords(e) {
  if (e.target.checked) state.recIds.forEach((id) => state.recSel.add(id));
  else state.recSel.clear();
  document.querySelectorAll("#records .rec-chk").forEach((c) => {
    c.checked = state.recSel.has(Number(c.dataset.id));
  });
  syncRecToolbar();
}

async function deleteSelectedRecords() {
  if (!state.recSel.size) return;
  if (!confirm(`确认删除选中的 ${state.recSel.size} 条记录？`)) return;
  await api("/api/records/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [...state.recSel] }),
  });
  state.recSel.clear();
  toast("已删除"); loadRecords();
}

async function clearRecords() {
  if (!state.recIds.length) return;
  if (!confirm("确认清空全部筛选记录？此操作不可恢复。")) return;
  await api("/api/records", { method: "DELETE" });
  state.recSel.clear();
  toast("已清空"); loadRecords();
}

async function showRecord(id) {
  const rec = await api("/api/records/" + id);
  renderResults({ results: rec.results, scanned: rec.scanned, universe: rec.universe, trade_date: rec.trade_date });
  document.querySelector('.tab[data-view="screen"]').click();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ------------------------------ 回测 ------------------------------ */
async function openBacktest(id) {
  const modal = $("#modal");
  modal.classList.remove("hidden");
  $("#modalContent").innerHTML = `<div class="empty">回测中…（首次需回补历史涨停池，可能稍慢）</div>`;
  try {
    const bt = await api("/api/backtest/" + id);
    $("#modalContent").innerHTML = backtestHtml(bt);
  } catch (e) {
    $("#modalContent").innerHTML = `<div class="empty">回测失败：${e.message}</div>`;
  }
}

function backtestHtml(bt) {
  const ps = bt.periods || [];
  const cards = ps.map((p) => {
    const s = bt.stats[p] || {};
    const c = s.avg > 0 ? "up" : s.avg < 0 ? "down" : "";
    return `<div class="bt-card">
      <div class="bt-p">T+${p}</div>
      <div class="bt-win">胜率 <b>${s.win_rate == null ? "-" : fmt(s.win_rate, 1) + "%"}</b></div>
      <div class="bt-avg ${c}">均收益 ${s.avg == null ? "-" : sign(s.avg) + fmt(s.avg) + "%"}</div>
      <div class="bt-n">样本 ${s.n || 0}</div>
    </div>`;
  }).join("");
  const head = ps.map((p) => `<th>T+${p}</th>`).join("");
  const rows = (bt.rows || []).map((r) => {
    const tds = ps.map((p) => {
      const v = r["t" + p];
      return `<td class="${v > 0 ? "up" : v < 0 ? "down" : ""}">${v == null ? "-" : sign(v) + fmt(v) + "%"}</td>`;
    }).join("");
    return `<tr><td class="bt-c">${r.name}<span>${r.code}</span></td><td>${(r.as_of || "").slice(5)}</td>${tds}</tr>`;
  }).join("");
  const n = bt.as_ofs ? bt.as_ofs.length : 0;
  return `
    <div class="det-head"><div><span class="det-name">简易回测</span>
      <span class="det-code">记录 #${bt.record_id} · 近 ${n} 个信号日</span></div></div>
    <div class="det-sub">按该记录的条件回溯过去 ${bt.k} 个交易日产生的信号，以信号日收盘价为基准，统计其后 T+1 / T+3 / T+5 个交易日的收益。</div>
    <div class="bt-cards">${cards}</div>
    ${rows
      ? `<table class="bt-table"><thead><tr><th>股票</th><th>信号日</th>${head}</tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">近 ${bt.k} 个交易日内没有产生可回测的信号。</div>`}`;
}

/* ------------------------------ 个股简况 ------------------------------ */
const KLINE_RANGES = [
  { k: "1m", label: "1月", days: 30 },
  { k: "3m", label: "3月", days: 60 },
  { k: "6m", label: "6月", days: 120 },
  { k: "1y", label: "1年", days: 250 },
];

async function openStock(code, name, sr) {
  const modal = $("#modal");
  modal.classList.remove("hidden");
  $("#modalContent").innerHTML = `<div class="empty">加载 ${name || code} …</div>`;
  state.detailRange = "1m";
  state.detailSR = sr && sr.resistance ? sr : null;
  try {
    state.detailQuote = await api("/api/stock/" + code);
    await renderDetail();
  } catch (e) {
    $("#modalContent").innerHTML = `<div class="empty">加载失败：${e.message}</div>`;
  }
}

async function renderDetail() {
  const q = state.detailQuote;
  // 来自筛选结果时，压力/支撑位以筛选算法（涨停次日起算）为准，避免与结果卡口径不一致
  if (state.detailSR) {
    q.resistance = state.detailSR.resistance;
    if (state.detailSR.support) q.support = state.detailSR.support;
  }
  const range = KLINE_RANGES.some((r) => r.k === state.detailRange) ? state.detailRange : "1m";
  const days = KLINE_RANGES.find((r) => r.k === range).days;
  let bars = [];
  try {
    const k = await api(`/api/stock/${q.code}/kline?days=${days}`);
    bars = k.bars || [];
  } catch (e) {
    /* 忽略 K 线失败，仍展示行情 */
  }
  $("#modalContent").innerHTML = detailHtml(q, bars, range);
  const canvas = $("#kchart");
  if (canvas) drawChart(canvas, bars, q);
  const wb = $("#detWatch");
  if (wb) wb.addEventListener("click", async () => {
    await toggleWatch(q.code, q.name);
    wb.classList.toggle("on");
    wb.textContent = state.watched.has(q.code) ? "★ 已自选" : "☆ 加自选";
  });
  document.querySelectorAll("#modalContent .range-btns button").forEach((b) => {
    b.addEventListener("click", () => {
      state.detailRange = b.dataset.range;
      renderDetail();
    });
  });
}

function closeModal() { $("#modal").classList.add("hidden"); }

const DVG_TIP = {
  shrink_up: "创近期新高但量能萎缩，上涨动能不足",
  expand_down: "下跌伴随明显放量，警惕资金出逃",
  high_flat: "高位放量却涨不动，有换手/出货嫌疑",
};

function divergenceHtml(d) {
  const sigs = (d && d.signals) || [];
  if (!sigs.length) return "";
  const map = new Map();
  sigs.forEach((s) => map.set(s.label, s)); // 同类只保留最近一次
  const items = [...map.values()]
    .map(
      (s) =>
        `<li><b>${s.label}</b> <span class="warn-meta">${(s.date || "").slice(5)} · ${
          sign(s.change_pct) + fmt(s.change_pct)
        }% · 量能 ${fmt(s.vol_ratio)}×</span><span class="warn-tip">${DVG_TIP[s.kind] || ""}</span></li>`
    )
    .join("");
  return `<div class="warn-box">
    <div class="warn-t">⚠ 近期出现量价背离，注意风险</div>
    <ul class="warn-list">${items}</ul>
  </div>`;
}

function detailHtml(q, bars, range) {
  const watched = state.watched.has(q.code);
  const cell = (k, v, c) => `<div class="cell"><span class="k">${k}</span><span class="v ${c || ""}">${v}</span></div>`;
  const rangeBtns = KLINE_RANGES.map((r) =>
    `<button data-range="${r.k}" class="${r.k === range ? "active" : ""}">${r.label}</button>`).join("");
  return `
    <div class="det-head">
      <div><span class="det-name">${q.name}</span><span class="det-code">${q.code}${q.industry ? " · " + q.industry : ""}</span></div>
      <div class="det-price ${cls(q.change_pct)}">${fmt(q.price)}</div>
    </div>
    <div class="det-sub">${pctTag(q.change_pct)}　${sign(q.change)}${fmt(q.change)}　
      成交额 ${wan(q.amount_wan * 10000)}　换手 ${fmt(q.turnover)}%</div>

    ${divergenceHtml(q.divergence)}

    <div class="sr-row">
      <div class="sr sr-res"><span class="sr-l">压力位</span><span class="sr-v">${fmt(q.resistance)}</span></div>
      <div class="sr sr-sup"><span class="sr-l">支撑位</span><span class="sr-v">${fmt(q.support)}</span></div>
    </div>

    <div class="grid2">
      ${cell("今开", fmt(q.open), cls(q.open - q.prev_close))}
      ${cell("昨收", fmt(q.prev_close))}
      ${cell("最高", fmt(q.high), cls(q.high - q.prev_close))}
      ${cell("最低", fmt(q.low), cls(q.low - q.prev_close))}
      ${cell("振幅", fmt(q.amplitude) + "%")}
      ${cell("量比", fmt(q.volume_ratio))}
      ${cell("涨停价", fmt(q.limit_up))}
      ${cell("跌停价", fmt(q.limit_down))}
      ${cell("成交量", wan(q.volume_hand * 100))}
      ${cell("成交额", wan(q.amount_wan * 10000))}
      ${cell("市盈率(TTM)", fmt(q.pe_ttm))}
      ${cell("市净率", fmt(q.pb))}
      ${cell("总市值", yi(q.total_mktcap * 100000000))}
      ${cell("流通市值", yi(q.float_mktcap * 100000000))}
      ${cell("总股本", yi(q.total_shares))}
      ${cell("流通股", yi(q.float_shares))}
    </div>

    <div class="section-t"><span>走势（${bars.length} 个交易日）</span>
      <div class="range-btns">${rangeBtns}</div></div>
    <canvas id="kchart" class="chart"></canvas>

    <div class="det-acts">
      <button id="detWatch" class="${watched ? "on" : ""}">${watched ? "★ 已自选" : "☆ 加自选"}</button>
    </div>`;
}

/* ------------------------------ K线绘制 ------------------------------ */
function drawChart(canvas, bars, sr) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (!bars || bars.length < 2) return;

  const pad = { t: 12, r: 8, b: 18, l: 8 };
  const cw = W - pad.l - pad.r;
  const innerH = H - pad.t - pad.b;
  const volH = Math.round(innerH * 0.22);      // 成交量区高度
  const gap = 8;
  const ch = innerH - volH - gap;              // 价格区高度
  const volTop = pad.t + ch + gap;
  const volBottom = H - pad.b;

  let hi = -Infinity, lo = Infinity;
  bars.forEach((b) => { hi = Math.max(hi, b.high); lo = Math.min(lo, b.low); });
  // 让压力/支撑线也纳入可视范围
  if (sr) {
    if (sr.resistance) hi = Math.max(hi, sr.resistance);
    if (sr.support) lo = Math.min(lo, sr.support);
  }
  const range = hi - lo || 1;
  const y = (v) => pad.t + (1 - (v - lo) / range) * ch;
  const n = bars.length;
  const step = cw / n;
  const bw = Math.max(1.2, step * 0.62);

  const maxVol = Math.max(...bars.map((b) => b.volume || 0)) || 1;
  const vy = (v) => volBottom - (v / maxVol) * volH;

  // 价格网格
  ctx.strokeStyle = "rgba(255,255,255,.06)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const yy = pad.t + (ch / 4) * i;
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
  }
  // 价格轴
  ctx.fillStyle = "#8b9ab8"; ctx.font = "10px sans-serif";
  ctx.fillText(fmt(hi), pad.l + 2, pad.t + 9);
  ctx.fillText(fmt(lo), pad.l + 2, pad.t + ch - 2);

  // 成交量柱
  bars.forEach((b, i) => {
    const cx = pad.l + step * i + step / 2;
    const up = b.close >= b.open;
    ctx.fillStyle = up ? "rgba(255,77,79,.7)" : "rgba(18,184,134,.7)";
    const vtop = vy(b.volume || 0);
    ctx.fillRect(cx - bw / 2, vtop, bw, Math.max(1, volBottom - vtop));
  });

  // K 线
  bars.forEach((b, i) => {
    const cx = pad.l + step * i + step / 2;
    const up = b.close >= b.open;
    const color = up ? "#ff4d4f" : "#12b886";
    ctx.strokeStyle = color; ctx.fillStyle = color;
    ctx.beginPath(); ctx.moveTo(cx, y(b.high)); ctx.lineTo(cx, y(b.low)); ctx.stroke();
    const yo = y(b.open), yc = y(b.close);
    const top = Math.min(yo, yc), hh = Math.max(1.2, Math.abs(yc - yo));
    ctx.fillRect(cx - bw / 2, top, bw, hh);
  });

  // 量区分隔线 + 量轴
  ctx.strokeStyle = "rgba(255,255,255,.12)";
  ctx.beginPath(); ctx.moveTo(pad.l, volTop - gap / 2); ctx.lineTo(W - pad.r, volTop - gap / 2); ctx.stroke();
  ctx.fillStyle = "#8b9ab8"; ctx.font = "10px sans-serif";
  ctx.fillText("量 " + wan(maxVol), pad.l + 2, volTop + 9);

  // MA5 / MA20
  const ma = (p, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.beginPath();
    bars.forEach((b, i) => {
      if (i < p - 1) return;
      let s = 0; for (let j = 0; j < p; j++) s += bars[i - j].close;
      const v = s / p, cx = pad.l + step * i + step / 2;
      i === p - 1 ? ctx.moveTo(cx, y(v)) : ctx.lineTo(cx, y(v));
    });
    ctx.stroke();
  };
  if (n >= 5) ma(5, "#f0b90b");
  if (n >= 20) ma(20, "#5b8def");

  // 压力位 / 支撑位 虚线
  const level = (val, color, label) => {
    if (!val || val < lo || val > hi) return;
    const yy = y(val);
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke();
    ctx.restore();
    const txt = label + " " + fmt(val);
    ctx.fillStyle = color; ctx.font = "10px sans-serif";
    ctx.fillText(txt, W - pad.r - ctx.measureText(txt).width - 2, yy - 3);
  };
  if (sr) {
    level(sr.resistance, "#ff9f0a", "压力");
    level(sr.support, "#12b886", "支撑");
  }

  // 日期
  ctx.fillStyle = "#8b9ab8";
  ctx.fillText(bars[0].date.slice(5), pad.l, H - 4);
  const lastLbl = bars[n - 1].date.slice(5);
  ctx.fillText(lastLbl, W - pad.r - ctx.measureText(lastLbl).width, H - 4);
}

init();
