// 生成任务的推进：Cron 每分钟调用一次 tick()。
// 1) 轮询进行中的 Muse 任务，完成的下载到 R2；2) 在并发上限内发起新的生图/生视频任务。
// 视频生成完只会进入 video_done（待审核），绝不会自动发布。
import { pickMotion, renderMotion } from "../public/lib/motion.js";
import { Useapi, ProviderError, jobAsset, jobError, DEFAULT_BASE } from "./useapi.js";
import { all, first, updateItem, failItem, log, getKv, setKv, loadMotions, now, ensureSeed } from "./db.js";

const pad = (id) => String(id).padStart(5, "0");

export function settings(env) {
  return {
    base: env.USEAPI_BASE || DEFAULT_BASE,
    token: env.USEAPI_TOKEN || "",
    email: env.MUSE_EMAIL || "",
    maxRunning: Math.max(1, parseInt(env.MAX_RUNNING || "2", 10)),
    maxPolls: Math.max(1, parseInt(env.MAX_POLLS || "8", 10)),
    timeoutMin: Math.max(5, parseInt(env.JOB_TIMEOUT_MIN || "20", 10)),
    aspect: env.VIDEO_ASPECT || "9:16",
  };
}

export async function pauseState(db) {
  const until = await getKv(db, "pause_until");
  const reason = await getKv(db, "pause_reason");
  if (!reason) return null;
  if (until && Date.parse(until) <= Date.now()) {
    await setKv(db, "pause_until", null);
    await setKv(db, "pause_reason", null);
    await log(db, null, "暂停时间已到，自动恢复生成");
    return null;
  }
  return { reason, until };
}

async function pause(db, reason, until = null) {
  await setKv(db, "pause_reason", reason);
  await setKv(db, "pause_until", until);
  await log(db, null, `已暂停发起新任务：${reason}${until ? `（${until} 之后自动恢复）` : "（在网页上点“恢复生成”继续）"}`, "warn");
}

/** 处理 Muse 报错：额度/上限 → 暂停并退回队列；忙 → 退回队列；其他 → 标记失败。 */
async function handleStartError(db, row, stage, e) {
  const queued = stage === "image" ? "composed" : "video_queued";
  if (e instanceof ProviderError && (e.busy || e.quotaExhausted || e.retryAt)) {
    await updateItem(db, row.id, { status: queued, job_started_at: null, error: e.message });
    if (e.quotaExhausted) await pause(db, "Muse 每周额度已用完（412）");
    else if (e.retryAt) await pause(db, "Muse 24 小时视频上限已到", e.retryAt);
    else await log(db, row.id, `useapi 忙（429），稍后自动重试：${e.message}`, "warn");
    return true; // 应停止本轮继续发起
  }
  await failItem(db, row.id, stage, e.message || String(e));
  await log(db, row.id, `${stage === "image" ? "生图" : "生视频"}失败：${e.message || e}`, "error");
  return false;
}

/** 原子地把一条从 from 状态领走，防止两轮 Cron 重叠时重复发起。 */
async function claim(db, id, from, to) {
  const r = await db.prepare("UPDATE items SET status=?, job_started_at=?, updated_at=? WHERE id=? AND status=?")
    .bind(to, now(), now(), id, from).run();
  return (r.meta && r.meta.changes) === 1;
}

async function startImage(env, db, api, row) {
  if (!(await claim(db, row.id, "composed", "image_running"))) return false;
  await updateItem(db, row.id, { error: null, image_job: null });
  const refs = JSON.parse(row.refs_json || "[]");
  const assets = [];
  for (const u of refs) assets.push(await api.uploadUrl(u));
  const job = await api.startJob("image", row.image_prompt, assets);
  await updateItem(db, row.id, { image_job: job.jobid, muse_email: api.email || row.muse_email || null });
  await log(db, row.id, `已发起生图（参考图 ${assets.length} 张）`);
  return true;
}

async function startVideo(env, db, api, row, motions, aspect) {
  const combo = JSON.parse(row.combo_json);
  const motion = pickMotion(motions, combo);
  const prompt = renderMotion(motion, combo, aspect);
  if (!(await claim(db, row.id, "video_queued", "video_running"))) return false;
  await updateItem(db, row.id, { error: null, video_job: null, motion_id: motion.id, video_prompt: prompt });
  // 视频直接用生图结果的 assetId 作首帧，必须在生图的同一个 Muse 账号上
  api.email = row.muse_email || api.email;
  const job = await api.startJob("video", prompt, [row.image_asset]);
  await updateItem(db, row.id, { video_job: job.jobid });
  await log(db, row.id, `已发起生视频（动作：${motion.id}）`);
  return true;
}

async function finishJob(env, db, api, row, stage, job) {
  const want = stage === "image" ? "image" : "video";
  const asset = jobAsset(job, want);
  if (!asset) throw new ProviderError(`${stage} 任务完成但没有${want}文件：${JSON.stringify(job.result || {}).slice(0, 300)}`);
  const file = await api.download(asset.assetId);
  const key = stage === "image" ? `images/${pad(row.id)}.webp` : `videos/${pad(row.id)}.mp4`;
  await env.MEDIA.put(key, file.bytes, { httpMetadata: { contentType: file.contentType } });
  if (stage === "image") {
    const next = row.auto_video ? "video_queued" : "image_done";
    await updateItem(db, row.id, { status: next, image_asset: asset.assetId, image_key: key, job_started_at: null,
      muse_email: row.muse_email || job.email || null });
    await log(db, row.id, `图片已生成${row.auto_video ? "，已排队生成视频" : "，等待审核图片"}`);
  } else {
    await updateItem(db, row.id, { status: "video_done", video_asset: asset.assetId, video_key: key, job_started_at: null });
    await log(db, row.id, "视频已生成，等待审核");
  }
}

async function pollOne(env, db, api, row, cfg) {
  const stage = row.status === "image_running" ? "image" : "video";
  const jobid = stage === "image" ? row.image_job : row.video_job;
  const age = (Date.now() - Date.parse(row.job_started_at || row.updated_at)) / 60000;
  if (!jobid) {
    // 发起过程中断（比如 Worker 超时）：几分钟后退回队列
    if (age > 5) {
      await updateItem(db, row.id, { status: stage === "image" ? "composed" : "video_queued", job_started_at: null });
      await log(db, row.id, "发起任务中断，已退回队列", "warn");
    }
    return;
  }
  try {
    const job = await api.getJob(jobid);
    if (job.status === "completed") return await finishJob(env, db, api, row, stage, job);
    if (job.status === "failed") throw jobError(job);
    if (age > cfg.timeoutMin) throw new ProviderError(`任务超过 ${cfg.timeoutMin} 分钟未完成：${jobid}`, 504);
  } catch (e) {
    await failItem(db, row.id, stage, e.message || String(e));
    await log(db, row.id, `${stage === "image" ? "生图" : "生视频"}失败：${e.message || e}`, "error");
    if (e instanceof ProviderError && e.quotaExhausted) await pause(db, "Muse 每周额度已用完（412）");
    else if (e instanceof ProviderError && e.retryAt) await pause(db, "Muse 24 小时视频上限已到", e.retryAt);
  }
}

/** 推进一轮。返回本轮做了什么，便于测试与手动触发。 */
export async function tick(env, { fetcher = fetch } = {}) {
  const db = env.DB;
  const cfg = settings(env);
  const out = { polled: 0, started: 0, skipped: null };
  if (!cfg.token) {
    out.skipped = "未设置 USEAPI_TOKEN";
    return out;
  }
  await ensureSeed(db);
  const api = new Useapi({ token: cfg.token, base: cfg.base, email: cfg.email || null, fetcher });

  // 1) 轮询进行中的任务
  const running = await all(db, "SELECT * FROM items WHERE status IN ('image_running','video_running') ORDER BY job_started_at LIMIT ?", cfg.maxPolls);
  for (const row of running) {
    api.email = row.muse_email || cfg.email || null;
    await pollOne(env, db, api, row, cfg);
    out.polled += 1;
  }

  // 2) 发起新任务
  const paused = await pauseState(db);
  if (paused) {
    out.skipped = `已暂停：${paused.reason}`;
    return out;
  }
  const busy = (await first(db, "SELECT COUNT(*) AS n FROM items WHERE status IN ('image_running','video_running')")).n;
  let slots = cfg.maxRunning - busy;
  if (slots <= 0) return out;
  // 先把已经出图的做完视频，再出新图
  const queue = await all(db, `SELECT * FROM items WHERE status IN ('video_queued','composed')
    ORDER BY CASE status WHEN 'video_queued' THEN 0 ELSE 1 END, id LIMIT ?`, slots);
  let motions = null;
  for (const row of queue) {
    const stage = row.status === "composed" ? "image" : "video";
    const rowApi = new Useapi({ token: cfg.token, base: cfg.base, email: row.muse_email || cfg.email || null, fetcher });
    try {
      let ok;
      if (stage === "image") ok = await startImage(env, db, rowApi, row);
      else {
        motions = motions || (await loadMotions(db));
        ok = await startVideo(env, db, rowApi, row, motions, cfg.aspect);
      }
      if (ok) out.started += 1;
    } catch (e) {
      const stop = await handleStartError(db, row, stage, e);
      if (stop) break;
    }
  }
  // 日志只保留最近 2000 条
  await db.prepare("DELETE FROM logs WHERE id <= (SELECT MAX(id) - 2000 FROM logs)").run();
  return out;
}
