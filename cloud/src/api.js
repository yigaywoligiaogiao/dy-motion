// 网页控制台用的 JSON 接口
import { all, first, run, now, updateItem, log, getKv, setKv, ensureSeed, importSeed, loadMotions, STATUSES } from "./db.js";
import { settings, pauseState, tick } from "./pipeline.js";
import { SETS } from "../public/lib/compose.js";

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

async function body(req) {
  try { return await req.json(); } catch { throw new HttpError(400, "请求体不是合法 JSON"); }
}

const pad = (id) => String(id).padStart(5, "0");

function itemOut(r) {
  const combo = JSON.parse(r.combo_json || "{}");
  return {
    id: r.id, batch_id: r.batch_id, recipe: r.recipe, status: r.status, summary: r.summary, caption: r.caption,
    image_prompt: r.image_prompt, video_prompt: r.video_prompt, motion_id: r.motion_id, refs: JSON.parse(r.refs_json || "[]"),
    picks: Object.values(combo.picks || {}).map((p) => ({ set: p.set, title: p.title, angle_name: p.angle_name, thumb: p.thumb || null, ref: p.ref })),
    image_url: r.image_key ? `/api/media/${r.image_key}` : null,
    video_url: r.video_key ? `/api/media/${r.video_key}` : null,
    error: r.error, failed_stage: r.failed_stage, auto_video: !!r.auto_video,
    created_at: r.created_at, updated_at: r.updated_at, published_at: r.published_at,
  };
}

function validCombo(c) {
  const ok = c && typeof c === "object" && typeof c.key === "string" && /^[0-9a-f]{16}$/.test(c.key)
    && typeof c.prompt === "string" && c.prompt.length > 10 && c.prompt.length < 8000
    && Array.isArray(c.refs) && c.refs.length <= 9 && c.refs.every((u) => typeof u === "string" && /^https:\/\//.test(u))
    && c.picks && typeof c.picks === "object" && Object.keys(c.picks).every((s) => s in SETS);
  if (!ok) throw new HttpError(400, "组合数据格式不对");
}

async function stats(env) {
  const db = env.DB;
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of await all(db, "SELECT status, COUNT(*) AS n FROM items GROUP BY status")) counts[r.status] = r.n;
  const cfg = settings(env);
  return {
    counts,
    paused: await pauseState(db),
    useapi_configured: !!cfg.token,
    muse_email: cfg.email || (await getKv(db, "last_muse_email")) || null,
    max_running: cfg.maxRunning,
    last_tick: await getKv(db, "last_tick"),
    last_tick_result: await getKv(db, "last_tick_result"),
  };
}

/** 单条内容的审核/操作。 */
async function itemAction(env, id, action, payload) {
  const db = env.DB;
  const row = await first(db, "SELECT * FROM items WHERE id=?", id);
  if (!row) throw new HttpError(404, `没有编号 ${id} 的内容`);
  const need = (...ss) => {
    if (!ss.includes(row.status)) throw new HttpError(409, `#${id} 当前状态是 ${row.status}，不能执行这个操作`);
  };
  switch (action) {
    case "make_video": // 图片审核通过 → 排队生成视频
      need("image_done");
      await updateItem(db, id, { status: "video_queued", error: null });
      await log(db, id, "图片审核通过，已排队生成视频");
      break;
    case "approve": // 视频审核通过（可同时改文案）
      need("video_done", "approved", "rejected");
      await updateItem(db, id, { status: "approved", ...(typeof payload.caption === "string" ? { caption: payload.caption } : {}) });
      await log(db, id, "视频审核通过");
      break;
    case "reject":
      need("image_done", "video_done", "approved", "composed", "video_queued", "failed");
      await updateItem(db, id, { status: "rejected" });
      await log(db, id, "已拒绝");
      break;
    case "caption":
      if (typeof payload.caption !== "string") throw new HttpError(400, "缺少 caption");
      await updateItem(db, id, { caption: payload.caption });
      break;
    case "published": // 用户在抖音手动发布后标记
      need("approved");
      await updateItem(db, id, { status: "published", published_at: now() });
      await log(db, id, "已标记为已发布");
      break;
    case "unpublish":
      need("published");
      await updateItem(db, id, { status: "approved", published_at: null });
      break;
    case "retry": { // 失败的退回上一步重新生成
      need("failed");
      const back = row.failed_stage === "video" && row.image_asset ? "video_queued" : "composed";
      await updateItem(db, id, { status: back, error: null, failed_stage: null });
      await log(db, id, `重试：退回 ${back}`);
      break;
    }
    case "redo_video": // 不满意视频，换个动作重新生成
      need("video_done", "rejected");
      if (!row.image_asset) throw new HttpError(409, "没有图片，无法重新生成视频");
      await updateItem(db, id, { status: "video_queued", video_key: null, video_asset: null, video_job: null, error: null });
      await log(db, id, "重新生成视频");
      break;
    default:
      throw new HttpError(400, `未知操作 ${action}`);
  }
  return itemOut(await first(db, "SELECT * FROM items WHERE id=?", id));
}

async function media(env, req, key) {
  if (!/^(images|videos)\/[\w.-]+$/.test(key)) throw new HttpError(404, "文件不存在");
  const range = req.headers.get("Range");
  let obj;
  let status = 200;
  const headers = new Headers({ "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600" });
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    const head = await env.MEDIA.head(key);
    if (!head) throw new HttpError(404, "文件不存在");
    if (m) {
      const size = head.size;
      let start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
      let end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      obj = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      headers.set("Content-Length", String(end - start + 1));
      status = 206;
    }
  }
  if (!obj) obj = await env.MEDIA.get(key);
  if (!obj) throw new HttpError(404, "文件不存在");
  obj.writeHttpMetadata(headers);
  if (status === 200) headers.set("Content-Length", String(obj.size));
  const url = new URL(req.url);
  if (url.searchParams.get("download")) headers.set("Content-Disposition", `attachment; filename="${url.searchParams.get("download").replace(/[^\w.-]/g, "_")}"`);
  return new Response(obj.body, { status, headers });
}

export async function handleApi(req, env, ctx, user) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, "");
  const m = req.method;
  const db = env.DB;
  try {
    await ensureSeed(db);
    if (m === "GET" && path === "/me") return json({ email: user.email });
    if (m === "GET" && path === "/stats") return json(await stats(env));

    // 配方
    if (m === "GET" && path === "/recipes") return json(await all(db, "SELECT name, yaml, updated_at FROM recipes ORDER BY name"));
    let r = /^\/recipes\/([^/]+)$/.exec(path);
    if (r && m === "PUT") {
      const b = await body(req);
      const name = decodeURIComponent(r[1]);
      if (typeof b.yaml !== "string" || !b.yaml.trim()) throw new HttpError(400, "缺少 yaml");
      if (b.name && b.name !== name) throw new HttpError(400, "配方 name 与地址不一致");
      await run(db, "INSERT INTO recipes(name,yaml,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET yaml=excluded.yaml, updated_at=excluded.updated_at", name, b.yaml, now());
      return json({ ok: true });
    }
    if (r && m === "DELETE") {
      await run(db, "DELETE FROM recipes WHERE name=?", decodeURIComponent(r[1]));
      return json({ ok: true });
    }

    // 视频提示词库
    if (m === "GET" && path === "/motions") return json(await loadMotions(db));
    if (m === "POST" && path === "/motions") {
      const b = await body(req);
      if (!b.id || !/^[\w-]+$/.test(b.id)) throw new HttpError(400, "id 只能包含字母、数字、下划线、横线");
      if (!b.text || typeof b.text !== "string") throw new HttpError(400, "缺少提示词 text");
      const tags = Array.isArray(b.tags) && b.tags.length ? b.tags.map(String) : ["any"];
      await run(db, "INSERT INTO motions(id,text,tags_json,weight,source,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text, tags_json=excluded.tags_json, weight=excluded.weight, source=excluded.source, updated_at=excluded.updated_at",
        b.id, b.text, JSON.stringify(tags), Number(b.weight) > 0 ? Number(b.weight) : 1, String(b.source || ""), now());
      return json({ ok: true });
    }
    r = /^\/motions\/([^/]+)$/.exec(path);
    if (r && m === "DELETE") {
      await run(db, "DELETE FROM motions WHERE id=?", decodeURIComponent(r[1]));
      return json({ ok: true });
    }
    if (m === "POST" && path === "/import-repo") {
      const b = await body(req);
      return json(await importSeed(db, !!b.overwrite));
    }

    // 组合与生成
    if (m === "GET" && path === "/keys") return json((await all(db, "SELECT combo_key FROM items")).map((x) => x.combo_key));
    if (m === "POST" && path === "/batches") {
      const b = await body(req);
      if (!b.recipe || !Array.isArray(b.combos) || !b.combos.length) throw new HttpError(400, "缺少 recipe 或 combos");
      if (b.combos.length > 50) throw new HttpError(400, "一次最多 50 组");
      b.combos.forEach(validCombo);
      const t = now();
      const batch = await run(db, "INSERT INTO batches(recipe,requested,created,auto_video,created_at) VALUES(?,?,?,?,?)",
        b.recipe, Number(b.requested) || b.combos.length, 0, b.auto_video ? 1 : 0, t);
      const batchId = batch.meta.last_row_id;
      const stmts = b.combos.map((c) => db.prepare(`INSERT OR IGNORE INTO items(batch_id,combo_key,recipe,status,summary,combo_json,image_prompt,refs_json,auto_video,caption,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(batchId, c.key, b.recipe, "composed", String(c.summary || "").slice(0, 1000),
        JSON.stringify({ recipe: b.recipe, picks: c.picks, key: c.key }), c.prompt, JSON.stringify(c.refs), b.auto_video ? 1 : 0,
        String(c.caption || ""), t, t));
      const res = await db.batch(stmts);
      const created = res.reduce((n, x) => n + (x.meta.changes || 0), 0);
      await run(db, "UPDATE batches SET created=? WHERE id=?", created, batchId);
      await log(db, null, `新批次 #${batchId}：配方 ${b.recipe}，加入 ${created} 条${created < b.combos.length ? `（${b.combos.length - created} 条重复已跳过）` : ""}`);
      return json({ batch_id: batchId, created, skipped: b.combos.length - created });
    }
    if (m === "GET" && path === "/items") {
      const st = (url.searchParams.get("status") || "").split(",").filter((s) => STATUSES.includes(s));
      const limit = Math.min(200, Number(url.searchParams.get("limit")) || 100);
      const rows = st.length
        ? await all(db, `SELECT * FROM items WHERE status IN (${st.map(() => "?").join(",")}) ORDER BY id DESC LIMIT ?`, ...st, limit)
        : await all(db, "SELECT * FROM items ORDER BY id DESC LIMIT ?", limit);
      return json(rows.map(itemOut));
    }
    r = /^\/items\/(\d+)$/.exec(path);
    if (r && m === "GET") {
      const row = await first(db, "SELECT * FROM items WHERE id=?", Number(r[1]));
      if (!row) throw new HttpError(404, "不存在");
      const logs = await all(db, "SELECT at, level, msg FROM logs WHERE item_id=? ORDER BY id", row.id);
      return json({ ...itemOut(row), logs });
    }
    r = /^\/items\/(\d+)\/(\w+)$/.exec(path);
    if (r && m === "POST") return json(await itemAction(env, Number(r[1]), r[2], await body(req).catch(() => ({}))));
    r = /^\/items\/(\d+)\/caption\.txt$/.exec(path);
    if (r && m === "GET") {
      const row = await first(db, "SELECT caption FROM items WHERE id=?", Number(r[1]));
      if (!row) throw new HttpError(404, "不存在");
      return new Response(row.caption || "", { headers: { "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="dy-motion-${pad(r[1])}.txt"` } });
    }
    if (m === "GET" && path === "/logs") {
      return json(await all(db, "SELECT id, at, item_id, level, msg FROM logs ORDER BY id DESC LIMIT ?", Math.min(500, Number(url.searchParams.get("limit")) || 100)));
    }
    if (m === "GET" && path.startsWith("/media/")) return await media(env, req, path.slice(7));

    // 控制
    if (m === "POST" && path === "/resume") {
      await setKv(db, "pause_reason", null);
      await setKv(db, "pause_until", null);
      await log(db, null, "已手动恢复生成");
      return json({ ok: true });
    }
    if (m === "POST" && path === "/tick") { // 立即推进一轮（不用等下一分钟）
      const res = await tick(env);
      await setKv(db, "last_tick", now());
      await setKv(db, "last_tick_result", JSON.stringify(res));
      return json(res);
    }
    throw new HttpError(404, "接口不存在");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: `服务器错误：${e.message || e}` }, 500);
  }
}
