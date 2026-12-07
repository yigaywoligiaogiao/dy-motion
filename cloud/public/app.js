// dy-motion 控制台前端（无框架）。组合在浏览器里完成（直接读取素材站公开 JSON），只把组合结果交给服务端排队。
import yaml from "/vendor/js-yaml.mjs";
import { SETS, normalizeRecipe, compose, poolSizes, libraryUrl, RecipeError } from "/lib/compose.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const STATUS_ZH = {
  composed: "排队出图", image_running: "出图中", image_done: "图片待审核", video_queued: "排队生视频",
  video_running: "生视频中", video_done: "视频待审核", approved: "待发布", rejected: "已拒绝", published: "已发布", failed: "失败",
};
const pad = (id) => String(id).padStart(5, "0");
const fmt = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "");

async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: {} };
  if (opts.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const resp = await fetch("/api" + path, init);
  const text = await resp.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  if (!resp.ok) throw new Error((data && data.error) || `HTTP ${resp.status}`);
  return data;
}

function msg(el, text, err = false) {
  el.textContent = text;
  el.classList.toggle("err", err);
}

// ---- 标签页 ----------------------------------------------------------------
const loaders = {};
let current = "generate";
function show(tab) {
  current = tab;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("on", s.id === "tab-" + tab));
  loaders[tab] && loaders[tab]().catch((e) => alert(e.message));
  location.hash = tab;
}
document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));

// ---- 状态横幅与角标 --------------------------------------------------------
let stats = null;
async function refreshStats() {
  stats = await api("/stats");
  const c = stats.counts;
  $("#b-review").textContent = (c.video_done + c.image_done) || "";
  $("#b-publish").textContent = c.approved || "";
  const parts = [];
  if (!stats.useapi_configured) {
    parts.push(`<div class="err">还没有设置 useapi.net Token，生成任务会一直排队。设置方法：在项目的 cloud 目录运行 <code>npx wrangler secret put USEAPI_TOKEN</code>（或在 Cloudflare 后台 Workers → dy-motion → 设置 → 变量和机密 里添加机密 USEAPI_TOKEN）。</div>`);
  }
  if (stats.paused) {
    parts.push(`<div>已暂停发起新任务：${esc(stats.paused.reason)}${stats.paused.until ? `，${esc(fmt(stats.paused.until))} 之后自动恢复` : ""}。 <button id="resume">恢复生成</button></div>`);
  }
  $("#banner").innerHTML = parts.join("");
  const r = $("#resume");
  if (r) r.onclick = async () => { await api("/resume", { method: "POST" }); refreshStats(); };
}

// ---- 配方与素材 -------------------------------------------------------------
let recipes = [];
const libCache = {};
async function loadLib(set) {
  if (!libCache[set]) {
    libCache[set] = fetch(libraryUrl(set)).then((r) => {
      if (!r.ok) throw new Error(`读取素材库 ${set} 失败 HTTP ${r.status}`);
      return r.json();
    }).then((d) => {
      if (!Array.isArray(d)) throw new Error(`${set}.json 返回的不是列表，素材站数据结构可能变了`);
      return d;
    }).catch((e) => { delete libCache[set]; throw e; });
  }
  return libCache[set];
}
async function loadLibs(recipe) {
  const out = {};
  await Promise.all(Object.keys(recipe.slots).map(async (s) => { out[s] = await loadLib(s); }));
  return out;
}
function parseRecipe(text) {
  let raw;
  try { raw = yaml.load(text); } catch (e) { throw new RecipeError("YAML 格式错误：" + e.message); }
  return normalizeRecipe(raw);
}
async function loadRecipes() {
  recipes = await api("/recipes");
  const sel = $("#g-recipe");
  const keep = sel.value;
  sel.innerHTML = recipes.map((r) => `<option>${esc(r.name)}</option>`).join("");
  if (keep && recipes.some((r) => r.name === keep)) sel.value = keep;
}

function comboCard(c, i) {
  return `<div class="card"><h4>#${i + 1}<small>${esc(c.key)}</small></h4>
    <div class="thumbs">${Object.values(c.picks).map((p) => `<figure class="${p.ref ? "ref" : ""}">${p.thumb ? `<img loading="lazy" src="${esc(p.thumb)}">` : ""}<figcaption>${esc(SETS[p.set][1])}·${esc(p.title)}${p.angle_name ? "·" + esc(p.angle_name) : ""}</figcaption></figure>`).join("")}</div>
    <details open><summary>生图提示词（参考图 ${c.refs.length} 张，蓝框为参考图）</summary><pre>${esc(c.prompt)}</pre></details>
    <p class="sum">文案：${esc(c.caption)}</p></div>`;
}

loaders.generate = async () => { await loadRecipes(); };
$("#g-preview").onclick = async () => {
  const m = $("#g-msg");
  try {
    const rec = recipes.find((r) => r.name === $("#g-recipe").value);
    if (!rec) throw new Error("先选择配方");
    const recipe = parseRecipe(rec.yaml);
    msg(m, "读取素材库…");
    const libs = await loadLibs(recipe);
    const sizes = poolSizes(recipe, libs);
    const combos = await compose(recipe, libs, { count: 2, rng: Math.random });
    $("#g-out").innerHTML = `<div class="panel">每类可选素材：${Object.entries(sizes).map(([s, n]) => `${esc(SETS[s][1])} <b>${n}</b>`).join("，")}</div><div class="grid">${combos.map(comboCard).join("")}</div>`;
    msg(m, "以下是随机示例，正式生成时会重新抽取");
  } catch (e) { msg(m, e.message, true); }
};
$("#g-start").onclick = async () => {
  const m = $("#g-msg");
  const btn = $("#g-start");
  btn.disabled = true;
  try {
    const rec = recipes.find((r) => r.name === $("#g-recipe").value);
    if (!rec) throw new Error("先选择配方");
    const recipe = parseRecipe(rec.yaml);
    const count = Math.max(1, Math.min(50, Number($("#g-count").value) || recipe.count));
    msg(m, "读取素材库并组合…");
    const [libs, keys] = await Promise.all([loadLibs(recipe), api("/keys")]);
    const combos = await compose(recipe, libs, { count, seen: new Set(keys) });
    if (!combos.length) throw new Error("没有组合出新的内容：符合条件的组合都生成过了，放宽配方筛选条件或换配方");
    const res = await api("/batches", { method: "POST", body: { recipe: recipe.name, requested: count, auto_video: $("#g-auto").checked, combos } });
    $("#g-out").innerHTML = `<div class="grid">${combos.map(comboCard).join("")}</div>`;
    msg(m, `已加入批次 #${res.batch_id}：${res.created} 条${combos.length < count ? `（只组合出 ${combos.length}/${count} 组，新组合不够了）` : ""}。后台每分钟自动推进，可在“进度”里查看。`);
    refreshStats();
  } catch (e) { msg(m, e.message, true); } finally { btn.disabled = false; }
};

// ---- 进度 -------------------------------------------------------------------
function rowLi(it, extra = "") {
  return `<div class="li"><span class="st ${it.status}">${STATUS_ZH[it.status] || it.status}</span><b>#${it.id}</b>
    <span class="grow">${esc(it.summary)}${it.error ? `<br><span class="msg err">${esc(it.error)}</span>` : ""}</span>
    <small>${fmt(it.updated_at)}</small>${extra}</div>`;
}
loaders.progress = async () => {
  await refreshStats();
  $("#p-counts").innerHTML = Object.entries(stats.counts).map(([s, n]) => `<span>${STATUS_ZH[s]} <b>${n}</b></span>`).join("")
    + (stats.last_tick ? `<span>上次推进 ${esc(fmt(stats.last_tick))}</span>` : "");
  const [active, failed, logs] = await Promise.all([
    api("/items?status=composed,image_running,video_queued,video_running&limit=200"),
    api("/items?status=failed&limit=100"), api("/logs?limit=150")]);
  $("#p-active").innerHTML = active.map((it) => rowLi(it)).join("") || '<p class="hint">没有进行中的任务</p>';
  $("#p-failed").innerHTML = failed.map((it) => rowLi(it, `<button data-act="retry" data-id="${it.id}">重试</button><button data-act="reject" data-id="${it.id}">放弃</button>`)).join("") || '<p class="hint">没有失败</p>';
  $("#p-logs").innerHTML = logs.map((l) => `<div class="${l.level}">${esc(fmt(l.at))} ${l.item_id ? "#" + l.item_id + " " : ""}${esc(l.msg)}</div>`).join("");
};
$("#p-tick").onclick = async () => {
  try {
    msg($("#p-msg"), "推进中…");
    const r = await api("/tick", { method: "POST" });
    msg($("#p-msg"), `轮询 ${r.polled} 个，发起 ${r.started} 个${r.skipped ? "，" + r.skipped : ""}`);
    loaders.progress();
  } catch (e) { msg($("#p-msg"), e.message, true); }
};

// ---- 审核 -------------------------------------------------------------------
function thumbs(it) {
  return `<div class="thumbs">${it.picks.map((p) => `<figure class="${p.ref ? "ref" : ""}">${p.thumb ? `<img loading="lazy" src="${esc(p.thumb)}">` : ""}<figcaption>${esc(SETS[p.set] ? SETS[p.set][1] : p.set)}·${esc(p.title)}</figcaption></figure>`).join("")}</div>`;
}
loaders.review = async () => {
  await refreshStats();
  const [vids, imgs] = await Promise.all([api("/items?status=video_done&limit=100"), api("/items?status=image_done&limit=100")]);
  $("#r-video").innerHTML = vids.map((it) => `<div class="card" data-id="${it.id}"><h4>#${it.id}<small>${esc(it.recipe)} · 动作 ${esc(it.motion_id || "-")}</small></h4>
    <div class="media"><video src="${it.video_url}" controls loop playsinline preload="metadata"></video><img src="${it.image_url}" loading="lazy"></div>
    <p class="sum">${esc(it.summary)}</p>
    <textarea class="cap" data-cap="${it.id}">${esc(it.caption)}</textarea>
    <details><summary>提示词</summary><pre>【图】${esc(it.image_prompt)}\n\n【视频】${esc(it.video_prompt)}</pre></details>
    <div class="row"><button class="ok" data-act="approve" data-id="${it.id}">通过</button><button class="bad" data-act="reject" data-id="${it.id}">拒绝</button><button data-act="redo_video" data-id="${it.id}">换个动作重新生成视频</button></div></div>`).join("")
    || '<p class="hint">没有待审核的视频</p>';
  $("#r-image").innerHTML = imgs.map((it) => `<div class="card"><h4>#${it.id}<small>${esc(it.recipe)}</small></h4>
    <div class="media single"><img src="${it.image_url}" loading="lazy"></div>${thumbs(it)}
    <p class="sum">${esc(it.summary)}</p>
    <details><summary>生图提示词</summary><pre>${esc(it.image_prompt)}</pre></details>
    <div class="row"><button class="ok" data-act="make_video" data-id="${it.id}">满意，生成视频</button><button class="bad" data-act="reject" data-id="${it.id}">拒绝</button></div></div>`).join("")
    || '<p class="hint">没有待审核的图片</p>';
};

// ---- 待发布 -----------------------------------------------------------------
loaders.publish = async () => {
  await refreshStats();
  const [ready, done] = await Promise.all([api("/items?status=approved&limit=200"), api("/items?status=published&limit=100")]);
  $("#u-list").innerHTML = ready.map((it) => `<div class="card"><h4>#${it.id}<small>${esc(it.recipe)}</small></h4>
    <div class="media single"><video src="${it.video_url}" controls loop playsinline preload="metadata"></video></div>
    <textarea class="cap" data-cap="${it.id}">${esc(it.caption)}</textarea>
    <div class="row">
      <a href="${it.video_url}?download=dy-motion-${pad(it.id)}.mp4"><button>下载视频</button></a>
      <a href="/api/items/${it.id}/caption.txt"><button>下载文案</button></a>
      <button data-copy="${it.id}">复制文案</button>
      <button data-act="caption" data-id="${it.id}">保存文案</button>
      <button class="ok" data-act="published" data-id="${it.id}">标记已发布</button>
    </div></div>`).join("") || '<p class="hint">没有待发布的视频（先在“审核”里通过）</p>';
  $("#u-done").innerHTML = done.map((it) => rowLi(it, `<small>发布于 ${fmt(it.published_at)}</small><button data-act="unpublish" data-id="${it.id}">撤销标记</button>`)).join("") || '<p class="hint">还没有</p>';
};

// 审核类按钮统一处理
document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-act]");
  const cp = ev.target.closest("button[data-copy]");
  if (cp) {
    const t = document.querySelector(`textarea[data-cap="${cp.dataset.copy}"]`);
    await navigator.clipboard.writeText(t ? t.value : "");
    cp.textContent = "已复制";
    return;
  }
  if (!b) return;
  const id = b.dataset.id;
  const act = b.dataset.act;
  const cap = document.querySelector(`textarea[data-cap="${id}"]`);
  b.disabled = true;
  try {
    await api(`/items/${id}/${act}`, { method: "POST", body: cap && ["approve", "caption"].includes(act) ? { caption: cap.value } : {} });
    if (act === "caption") { b.textContent = "已保存"; b.disabled = false; return; }
    await loaders[current]();
  } catch (e) { alert(e.message); b.disabled = false; }
});

// ---- 配方编辑 -----------------------------------------------------------------
let editing = null;
const TEMPLATE = `name: new_recipe
count: 5
character: "a young East Asian woman in her early twenties"
style: "photorealistic fashion photo, high detail, natural skin texture"
slots:
  portraits: {where: {len: [长发]}, ref: true}
  poses: {cat: [站姿], angle: 正面, ref: true}
  costumes: {cat: [夏季], ref: true}
  scenes: {cat: [自然]}
  lights: {cat: [时段]}
caption: "夏日穿搭｜{costumes} #穿搭 #AI写真"
`;
function renderRecipeList() {
  $("#c-list").innerHTML = recipes.map((r) => `<div class="li ${r.name === editing ? "sel" : ""}" data-recipe="${esc(r.name)}" style="cursor:pointer"><span class="grow">${esc(r.name)}</span><small>${fmt(r.updated_at)}</small></div>`).join("");
}
loaders.recipes = async () => {
  await loadRecipes();
  if (!editing && recipes[0]) { editing = recipes[0].name; $("#c-yaml").value = recipes[0].yaml; }
  renderRecipeList();
};
$("#c-list").onclick = (ev) => {
  const li = ev.target.closest("[data-recipe]");
  if (!li) return;
  editing = li.dataset.recipe;
  $("#c-yaml").value = recipes.find((r) => r.name === editing).yaml;
  renderRecipeList();
  msg($("#c-msg"), "");
};
$("#c-new").onclick = () => { editing = null; $("#c-yaml").value = TEMPLATE; renderRecipeList(); };
$("#c-save").onclick = async () => {
  const m = $("#c-msg");
  try {
    const text = $("#c-yaml").value;
    const recipe = parseRecipe(text);
    msg(m, "检查素材是否够用…");
    const sizes = poolSizes(recipe, await loadLibs(recipe));
    const empty = Object.entries(sizes).filter(([, n]) => !n).map(([s]) => SETS[s][1]);
    if (empty.length) throw new Error(`这些槽位没有符合条件的素材：${empty.join("、")}`);
    await api(`/recipes/${encodeURIComponent(recipe.name)}`, { method: "PUT", body: { name: recipe.name, yaml: text } });
    editing = recipe.name;
    await loadRecipes();
    renderRecipeList();
    msg(m, `已保存。可选素材：${Object.entries(sizes).map(([s, n]) => `${SETS[s][1]} ${n}`).join("，")}`);
  } catch (e) { msg(m, e.message, true); }
};
$("#c-del").onclick = async () => {
  if (!editing || !confirm(`删除配方 ${editing}？`)) return;
  await api(`/recipes/${encodeURIComponent(editing)}`, { method: "DELETE" });
  editing = null;
  $("#c-yaml").value = "";
  loaders.recipes();
};

// ---- 视频提示词 ---------------------------------------------------------------
loaders.motions = async () => {
  const list = await api("/motions");
  $("#m-list").innerHTML = list.map((mo) => `<div class="li"><b>${esc(mo.id)}</b><span class="st">${esc(mo.tags.join(","))}</span><small>权重 ${mo.weight}</small>
    <span class="grow"><pre>${esc(mo.text)}</pre>${mo.source ? `<small>${esc(mo.source)}</small>` : ""}</span>
    <button data-medit="${esc(mo.id)}">编辑</button><button data-mdel="${esc(mo.id)}">删除</button></div>`).join("");
  $("#m-list").onclick = async (ev) => {
    const d = ev.target.closest("[data-mdel]");
    const e = ev.target.closest("[data-medit]");
    if (d && confirm(`删除 ${d.dataset.mdel}？`)) { await api(`/motions/${encodeURIComponent(d.dataset.mdel)}`, { method: "DELETE" }); loaders.motions(); }
    if (e) {
      const mo = list.find((x) => x.id === e.dataset.medit);
      $("#m-id").value = mo.id; $("#m-tags").value = mo.tags.join(","); $("#m-weight").value = mo.weight;
      $("#m-source").value = mo.source || ""; $("#m-text").value = mo.text;
      window.scrollTo(0, 0);
    }
  };
};
$("#m-save").onclick = async () => {
  try {
    await api("/motions", { method: "POST", body: {
      id: $("#m-id").value.trim(), text: $("#m-text").value.trim(),
      tags: $("#m-tags").value.split(/[,，\s]+/).filter(Boolean), weight: Number($("#m-weight").value) || 1, source: $("#m-source").value.trim() } });
    msg($("#m-msg"), "已保存");
    loaders.motions();
  } catch (e) { msg($("#m-msg"), e.message, true); }
};
$("#m-import").onclick = async () => {
  const r = await api("/import-repo", { method: "POST", body: { overwrite: false } });
  msg($("#m-msg"), `已从仓库补充（仓库共 ${r.recipes} 个配方、${r.motions} 条提示词；同名的保留网页上的版本）`);
  loaders.motions();
};

// ---- 启动 ---------------------------------------------------------------------
(async () => {
  try {
    const me = await api("/me");
    $("#me").textContent = me.email;
    await refreshStats();
    show((location.hash || "#generate").slice(1) in loaders ? location.hash.slice(1) : "generate");
  } catch (e) {
    document.querySelector("main").innerHTML = `<p class="msg err">${esc(e.message)}</p>`;
  }
  setInterval(() => {
    if (document.hidden) return;
    refreshStats().catch(() => {});
    if (current === "progress") loaders.progress().catch(() => {});
  }, 20000);
})();
