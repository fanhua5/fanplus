/* 纯前端本地存储：自选股 / 筛选记录（localStorage，替代 SQLite）。 */
const Store = (() => {
  const W_KEY = "fp_watch";
  const R_KEY = "fp_records";
  const SEQ_KEY = "fp_rec_seq";
  const R_MAX = 50;

  const pad = (n) => String(n).padStart(2, "0");
  function now() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function load(key, def) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || "null");
      return v === null || v === undefined ? def : v;
    } catch (e) { return def; }
  }
  function save(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {}
  }
  function nextId() {
    let n = parseInt(localStorage.getItem(SEQ_KEY) || "0", 10) + 1;
    try { localStorage.setItem(SEQ_KEY, String(n)); } catch (e) {}
    return n;
  }
  const z6 = (c) => String(c).padStart(6, "0");

  /* ------------------------------ 自选 ------------------------------ */
  function listWatch() { return load(W_KEY, []); }
  function addWatch(code, name) {
    code = z6(code);
    const list = listWatch().filter((w) => w.code !== code);
    list.unshift({ code, name: name || "", added_at: now() });
    save(W_KEY, list);
  }
  function removeWatch(code) {
    code = z6(code);
    save(W_KEY, listWatch().filter((w) => w.code !== code));
  }
  function isWatched(code) {
    code = z6(code);
    return listWatch().some((w) => w.code === code);
  }
  function clearWatch() { save(W_KEY, []); }

  /* ------------------------------ 筛选记录 ------------------------------ */
  function listRecords() { return load(R_KEY, []); }
  function saveRecord(result, duration) {
    const list = listRecords();
    const id = nextId();
    const rec = {
      id,
      created_at: now(),
      trade_date: result.trade_date || "",
      params: result.config || {},
      universe: result.universe || 0,
      scanned: result.scanned || 0,
      result_count: (result.results || []).length,
      duration: Math.round(duration * 100) / 100,
      results: result.results || [],
    };
    list.unshift(rec);
    save(R_KEY, list.slice(0, R_MAX));
    return id;
  }
  function getRecord(id) { return listRecords().find((r) => r.id === Number(id)) || null; }
  function deleteRecord(id) { save(R_KEY, listRecords().filter((r) => r.id !== Number(id))); }
  function deleteRecords(ids) {
    const s = new Set((ids || []).map(Number));
    save(R_KEY, listRecords().filter((r) => !s.has(r.id)));
  }
  function clearRecords() { save(R_KEY, []); }

  return {
    listWatch, addWatch, removeWatch, isWatched, clearWatch,
    listRecords, saveRecord, getRecord, deleteRecord, deleteRecords, clearRecords,
  };
})();
