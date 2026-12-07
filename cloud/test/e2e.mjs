// 端到端测试：本地 wrangler dev（本地 D1 + R2 模拟）+ 模拟的 useapi.net，走完
// 组合 → 排队 → Cron 发起生图 → 轮询 → 下载到 R2 → 审核图片 → 生视频 → 审核视频 → 下载 → 标记已发布，
// 以及失败重试、去重、额度用完暂停。运行：npm run test:e2e（不联网调用 useapi，不花额度）
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { normalizeRecipe, compose } from "../public/lib/compose.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const LIB = JSON.parse(readFileSync(join(here, "fixtures", "library.json"), "utf8"));
const WPORT = 8799;
const MPORT = 8798;
const persist = "/tmp/dy-motion-e2e-state";

// ---- 模拟 useapi.net -----------------------------------------------------------
const mock = { uploads: [], jobs: {}, posts: [], failNextImage: true, quotaNextImage: false, seq: 0 };
const fileBytes = (assetId) => Buffer.from(`FAKE-FILE:${assetId}:` + "x".repeat(2000));
const server = createServer(async (req, res) => {
  let body = "";
  for await (const ch of req) body += ch;
  const url = new URL(req.url, "http://x");
  const send = (status, obj, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
  };
  if (req.headers.authorization !== "Bearer test-token") return send(401, { error: "bad token" });
  const p = url.pathname.replace(/^\/v1\/muse/, "");
  if (req.method === "POST" && p === "/assets") {
    const { url: u } = JSON.parse(body);
    assert.match(u, /^https:\/\//);
    mock.uploads.push({ url: u, email: url.searchParams.get("email") });
    return send(200, { assetId: `up-${mock.uploads.length}`, email: "muse@test.com", type: "image" });
  }
  if (req.method === "POST" && (p === "/jobs/image" || p === "/jobs/video")) {
    const kind = p.split("/")[2];
    const payload = JSON.parse(body);
    if (kind === "image" && mock.quotaNextImage) {
      mock.quotaNextImage = false;
      return send(412, { error: { message: "weekly allowance used up" } });
    }
    mock.posts.push({ kind, payload });
    const jobid = `j${++mock.seq}-email:muse@test.com-${kind}`;
    const fail = kind === "image" && mock.failNextImage;
    if (fail) mock.failNextImage = false;
    mock.jobs[jobid] = { kind, polls: 0, fail };
    return send(201, { jobid, status: "started" });
  }
  if (req.method === "GET" && p.startsWith("/jobs/")) {
    const id = decodeURIComponent(p.slice(6));
    const j = mock.jobs[id];
    if (!j) return send(404, { error: "no job" });
    j.polls += 1;
    if (j.polls < 2) return send(200, { jobid: id, status: "started" });
    if (j.fail) return send(200, { jobid: id, status: "failed", error: { code: 403, message: "Muse refused this prompt" } });
    const asset = `${j.kind}-out-${id.split("-")[0]}`;
    return send(200, { jobid: id, status: "completed", email: "muse@test.com",
      result: { text: "done", assets: [{ type: j.kind, assetId: asset }] } });
  }
  if (req.method === "GET" && p.startsWith("/assets/")) {
    const id = decodeURIComponent(p.slice(8));
    return send(200, fileBytes(id), id.startsWith("video") ? "video/mp4" : "image/webp");
  }
  send(404, { error: "no route " + p });
});

// ---- 工具 ---------------------------------------------------------------------
const base = `http://127.0.0.1:${WPORT}`;
async function api(path, opts = {}) {
  const r = await fetch(base + "/api" + path, { method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json();
  if (!r.ok && !opts.allowError) throw new Error(`${path} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
const item = (id) => api(`/items/${id}`);
async function ticks(n) { for (let i = 0; i < n; i++) await api("/tick", { method: "POST" }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function step(name) { console.log("✔", name); }

// ---- 启动 ---------------------------------------------------------------------
const devVars = join(root, ".dev.vars");
const hadDevVars = existsSync(devVars);
const oldDevVars = hadDevVars ? readFileSync(devVars, "utf8") : null;
let wr;
async function main() {
  await new Promise((r) => server.listen(MPORT, "127.0.0.1", r));
  rmSync(persist, { recursive: true, force: true });
  writeFileSync(devVars, `USEAPI_TOKEN=test-token\nDEV_NO_AUTH=1\nUSEAPI_BASE=http://127.0.0.1:${MPORT}/v1/muse\n`);
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "dy-motion", "--local", "--persist-to", persist], { cwd: root, stdio: "pipe" });
  wr = spawn("npx", ["wrangler", "dev", "--local", "--port", String(WPORT), "--test-scheduled", "--persist-to", persist, "--show-interactive-dev-session=false"],
    { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLOUDFLARE_API_TOKEN: "", WRANGLER_SEND_METRICS: "false" } });
  let out = "";
  wr.stdout.on("data", (d) => { out += d; });
  wr.stderr.on("data", (d) => { out += d; });
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + "/api/me")).ok) break; } catch {}
    if (i > 120) throw new Error("wrangler dev 没有启动：\n" + out);
    await sleep(500);
  }
  step("wrangler dev 已启动（本地 D1/R2）");

  // 页面与静态文件
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /dy-motion/);
  assert.equal((await fetch(base + "/lib/compose.js")).status, 200);
  step("控制台页面和前端脚本可以访问");

  // 种子数据
  const recipes = await api("/recipes");
  assert.ok(recipes.some((r) => r.name === "spring_street"));
  assert.equal((await api("/motions")).length, 5);
  step("首次访问自动导入仓库里的配方和视频提示词");

  // 保存测试配方，按网页同样的方式在客户端组合
  const yamlText = `name: e2e\ncount: 3\ncharacter: "a young woman"\nslots:\n  portraits: {where: {len: [长发]}, ref: true}\n  poses: {cat: [站姿], angle: 正面, ref: true}\n  costumes: {cat: [春季], ref: true}\n  scenes: {cat: [城市]}\n  lights: {}\ncaption: "春日｜{costumes} #穿搭"\n`;
  await api("/recipes/e2e", { method: "PUT", body: { name: "e2e", yaml: yamlText } });
  const recipe = normalizeRecipe({ name: "e2e", count: 3, character: "a young woman", caption: "春日｜{costumes} #穿搭",
    slots: { portraits: { where: { len: ["长发"] }, ref: true }, poses: { cat: ["站姿"], angle: "正面", ref: true }, costumes: { cat: ["春季"], ref: true }, scenes: { cat: ["城市"] }, lights: {} } });
  const combos = await compose(recipe, LIB, { count: 3, seen: new Set(await api("/keys")) });
  assert.equal(combos.length, 3);
  const b1 = await api("/batches", { method: "POST", body: { recipe: "e2e", requested: 2, auto_video: false, combos: combos.slice(0, 2) } });
  const b2 = await api("/batches", { method: "POST", body: { recipe: "e2e", requested: 1, auto_video: true, combos: [combos[2]] } });
  const dup = await api("/batches", { method: "POST", body: { recipe: "e2e", requested: 1, auto_video: false, combos: [combos[0]] } });
  assert.equal(b1.created, 2); assert.equal(b2.created, 1); assert.equal(dup.created, 0); assert.equal(dup.skipped, 1);
  const keys = await api("/keys");
  assert.equal(keys.length, 3);
  step("批次入库，重复组合被跳过");

  const all = (await api("/items")).sort((a, b) => a.id - b.id);
  const [i1, i2, i3] = all.map((x) => x.id);
  assert.equal(all[2].auto_video, true);

  // 第一轮通过真正的 Cron 入口（scheduled）触发
  const sch = await fetch(base + "/__scheduled?cron=*+*+*+*+*");
  assert.equal(sch.status, 200);
  await sleep(300);
  let s = await api("/stats");
  assert.equal(s.counts.image_running, 2, JSON.stringify(s.counts) + JSON.stringify(await api("/items?status=failed"), null, 1)); // 并发上限 2
  assert.equal(s.counts.composed, 1);
  step("Cron 触发后在并发上限（2）内发起生图");
  assert.equal(mock.posts[0].kind, "image");
  assert.deepEqual(Object.keys(mock.posts[0].payload).filter((k) => k.startsWith("image_")), ["image_1", "image_2", "image_3"]);
  assert.match(mock.posts[0].payload.prompt, /Person: keep the face and identity of the person in image_1\./);
  assert.equal(mock.posts[0].payload.async, true);
  assert.equal(mock.posts[0].payload.email, "muse@test.com");
  assert.equal(mock.uploads[0].email, null);       // 第一次上传不指定账号
  assert.equal(mock.uploads[1].email, "muse@test.com"); // 之后锁定同一账号
  step("参考图上传到同一 Muse 账号，生图请求带 image_1..3 和人物只取脸的提示词");

  await ticks(4);
  let a = await item(i1), b = await item(i2), c = await item(i3);
  assert.equal(a.status, "failed"); assert.equal(a.failed_stage, "image"); assert.match(a.error, /refused/);
  assert.equal(b.status, "image_done");
  assert.ok(["video_queued", "video_running", "video_done"].includes(c.status), c.status);
  step("轮询完成：失败的记录原因；不自动生视频的停在“图片待审核”；自动的进入生视频");

  // 图片已存到 R2，可以读取
  const img = await fetch(base + b.image_url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/webp");
  assert.match(Buffer.from(await img.arrayBuffer()).toString(), /^FAKE-FILE:image-out-/);
  step("生成的图片已下载到 R2 并能在网页上显示");

  // 失败重试
  await api(`/items/${i1}/retry`, { method: "POST" });
  assert.equal((await item(i1)).status, "composed");
  await ticks(4);
  assert.equal((await item(i1)).status, "image_done");
  step("失败的内容点“重试”后重新生成成功");

  // 图片审核通过 → 生成视频
  await api(`/items/${i2}/make_video`, { method: "POST" });
  await ticks(5);
  b = await item(i2); c = await item(i3);
  assert.equal(b.status, "video_done"); assert.equal(c.status, "video_done");
  const vpost = mock.posts.find((x) => x.kind === "video");
  assert.match(vpost.payload.image_1, /^image-out-/); // 用生图结果做首帧，不重新上传
  assert.equal(vpost.payload.email, "muse@test.com");
  assert.match(vpost.payload.prompt, /image_1/);
  assert.match(vpost.payload.prompt, /9:16 aspect ratio/);
  assert.ok(b.motion_id && b.video_prompt);
  step("审核通过的图片生成视频：首帧用生图结果、同一账号、提示词来自视频提示词库");

  // 视频生成完不会自动发布
  s = await api("/stats");
  assert.equal(s.counts.approved, 0); assert.equal(s.counts.published, 0);
  step("视频生成后停在“视频待审核”，没有任何自动通过或发布");

  // 视频可以播放（Range）和下载
  const full = await fetch(base + b.video_url + "?download=dy-motion-00002.mp4");
  assert.equal(full.status, 200);
  assert.match(full.headers.get("content-disposition"), /attachment; filename="dy-motion-00002.mp4"/);
  const fullBytes = Buffer.from(await full.arrayBuffer());
  const part = await fetch(base + b.video_url, { headers: { Range: "bytes=0-9" } });
  assert.equal(part.status, 206);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), fullBytes.subarray(0, 10).toString());
  step("视频支持拖动播放（Range 206）和下载");

  // 审核
  await assert.rejects(api(`/items/${i2}/published`, { method: "POST" }), /409/); // 未通过不能标记发布
  await api(`/items/${i2}/approve`, { method: "POST", body: { caption: "改过的文案 #穿搭" } });
  await api(`/items/${i3}/reject`, { method: "POST" });
  const cap = await fetch(base + `/api/items/${i2}/caption.txt`);
  assert.equal(await cap.text(), "改过的文案 #穿搭");
  await api(`/items/${i2}/published`, { method: "POST" });
  b = await item(i2);
  assert.equal(b.status, "published"); assert.ok(b.published_at);
  assert.equal((await item(i3)).status, "rejected");
  step("审核通过（改文案）→ 下载文案 → 标记已发布；未通过的不能标记发布");

  // 额度用完：暂停，不再继续发起；恢复后继续
  const more = await compose(recipe, LIB, { count: 1, seen: new Set(await api("/keys")) });
  await api("/batches", { method: "POST", body: { recipe: "e2e", auto_video: false, combos: more } });
  mock.quotaNextImage = true;
  await ticks(1);
  s = await api("/stats");
  assert.ok(s.paused && /额度/.test(s.paused.reason), JSON.stringify(s.paused));
  assert.equal(s.counts.composed, 1); // 退回队列，不算失败
  const postsBefore = mock.posts.length;
  await ticks(2);
  assert.equal(mock.posts.length, postsBefore);
  await api("/resume", { method: "POST" });
  await ticks(4);
  assert.equal((await api("/stats")).counts.image_done, 2);
  step("Muse 额度用完（412）时暂停并退回队列，恢复后继续");

  const logs = await api("/logs?limit=200");
  assert.ok(logs.length > 10);
  console.log(`\n全部通过。模拟 useapi 共收到 ${mock.posts.length} 个生成任务、${mock.uploads.length} 次上传。`);
}

main().then(() => cleanup(0)).catch((e) => { console.error("✘", e); cleanup(1); });

function cleanup(code) {
  if (wr) { try { process.kill(-wr.pid, "SIGTERM"); } catch { wr.kill("SIGTERM"); } }
  server.close();
  if (hadDevVars) writeFileSync(devVars, oldDevVars); else rmSync(devVars, { force: true });
  setTimeout(() => process.exit(code), 500);
}
