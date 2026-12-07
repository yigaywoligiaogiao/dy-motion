// D1 小工具
import seed from "./seed.json";

export const STATUSES = ["composed", "image_running", "image_done", "video_queued", "video_running", "video_done",
  "approved", "rejected", "published", "failed"];

export const now = () => new Date().toISOString();

export async function all(db, sql, ...args) {
  return (await db.prepare(sql).bind(...args).all()).results || [];
}
export async function first(db, sql, ...args) {
  return db.prepare(sql).bind(...args).first();
}
export async function run(db, sql, ...args) {
  return db.prepare(sql).bind(...args).run();
}

export async function updateItem(db, id, fields) {
  if ("status" in fields && !STATUSES.includes(fields.status)) throw new Error(`未知状态 ${fields.status}`);
  fields = { ...fields, updated_at: now() };
  const cols = Object.keys(fields);
  await run(db, `UPDATE items SET ${cols.map((c) => `${c}=?`).join(", ")} WHERE id=?`, ...cols.map((c) => fields[c]), id);
}

export async function failItem(db, id, stage, error) {
  await updateItem(db, id, { status: "failed", failed_stage: stage, error: String(error).slice(0, 2000) });
}

export async function log(db, itemId, msg, level = "info") {
  await run(db, "INSERT INTO logs(at,item_id,level,msg) VALUES(?,?,?,?)", now(), itemId ?? null, level, String(msg).slice(0, 2000));
}

export async function getKv(db, k) {
  const r = await first(db, "SELECT v FROM kv WHERE k=?", k);
  return r ? r.v : null;
}
export async function setKv(db, k, v) {
  if (v === null || v === undefined) await run(db, "DELETE FROM kv WHERE k=?", k);
  else await run(db, "INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, String(v));
}

/** 表为空时，把仓库里的 recipes/*.yaml 和 prompts/motion.yaml（构建时打包进 seed.json）写进去。 */
export async function ensureSeed(db) {
  if ((await getKv(db, "seeded")) === "1") return false;
  await importSeed(db, false);
  await setKv(db, "seeded", "1");
  return true;
}

/** overwrite=false 只补缺少的；true 用仓库版本覆盖同名项。 */
export async function importSeed(db, overwrite) {
  const t = now();
  const stmts = [];
  const verb = overwrite ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
  for (const r of seed.recipes) stmts.push(db.prepare(`${verb} INTO recipes(name,yaml,updated_at) VALUES(?,?,?)`).bind(r.name, r.yaml, t));
  for (const m of seed.motions) {
    stmts.push(db.prepare(`${verb} INTO motions(id,text,tags_json,weight,source,updated_at) VALUES(?,?,?,?,?,?)`)
      .bind(m.id, m.text, JSON.stringify(m.tags || ["any"]), m.weight ?? 1, m.source || "", t));
  }
  if (stmts.length) await db.batch(stmts);
  return { recipes: seed.recipes.length, motions: seed.motions.length };
}

export async function loadMotions(db) {
  return (await all(db, "SELECT * FROM motions ORDER BY id")).map((m) => ({
    id: m.id, text: m.text, tags: JSON.parse(m.tags_json || '["any"]'), weight: m.weight, source: m.source,
  }));
}
