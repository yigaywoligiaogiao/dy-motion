// dy-motion 云端控制台入口：页面（Workers Static Assets）+ /api 接口 + Cron 定时推进生成任务。
import { authorize } from "./auth.js";
import { handleApi } from "./api.js";
import { tick } from "./pipeline.js";
import { setKv, now, log } from "./db.js";

const deny = (status, msg, isApi) => isApi
  ? new Response(JSON.stringify({ error: msg }), { status, headers: { "Content-Type": "application/json; charset=utf-8" } })
  : new Response(`<!doctype html><meta charset="utf-8"><title>dy-motion</title><body style="font-family:system-ui;padding:40px"><h2>无法访问</h2><p>${msg}</p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const isApi = url.pathname.startsWith("/api/");
    const user = await authorize(req, env);
    if (!user.email) return deny(user.status || 403, user.error || "没有访问权限", isApi);
    if (isApi) return handleApi(req, env, ctx, user);
    return env.ASSETS.fetch(req);
  },

  async scheduled(event, env, ctx) {
    try {
      const res = await tick(env);
      await setKv(env.DB, "last_tick", now());
      await setKv(env.DB, "last_tick_result", JSON.stringify(res));
    } catch (e) {
      console.error("tick failed", e);
      await log(env.DB, null, `定时任务出错：${e.message || e}`, "error");
      throw e;
    }
  },
};
