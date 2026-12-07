// 离线单元测试：node --test test/unit.test.mjs（不调用真实接口，不花 Muse 额度）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import {
  normalizeRecipe, makePick, buildPrompt, caption, comboKey, angleIndex, compose, poolSizes, clean, RecipeError,
} from "../public/lib/compose.js";
import { pickMotion, renderMotion } from "../public/lib/motion.js";
import { Useapi, ProviderError, jobAsset } from "../src/useapi.js";
import { authorize } from "../src/auth.js";

const LIB = JSON.parse(readFileSync(new URL("./fixtures/library.json", import.meta.url), "utf8"));
const PARITY = JSON.parse(readFileSync(new URL("./fixtures/parity.json", import.meta.url), "utf8"));

// ---- 与 Python 版逐字一致 -------------------------------------------------------
for (const c of PARITY.cases) {
  test(`与 Python 版一致：${c.name}`, async () => {
    const recipe = normalizeRecipe(c.recipe);
    const picks = {};
    for (const [set, [idx, angle]] of Object.entries(c.choose)) {
      picks[set] = makePick(set, LIB[set][idx], angle, recipe.slots[set]);
    }
    const { prompt, refs } = buildPrompt(recipe, picks, c.aspect);
    assert.equal(prompt, c.expected.prompt);
    assert.deepEqual(refs, c.expected.refs);
    assert.equal(caption(recipe, picks), c.expected.caption);
    assert.equal(await comboKey(picks), c.expected.key);
    for (const [set, p] of Object.entries(c.expected.picks)) {
      const { thumb, ...mine } = picks[set];
      assert.deepEqual(mine, p, `pick ${set}`);
    }
  });
}

test("视角选择与 Python 版一致", () => {
  for (const a of PARITY.angles) assert.equal(angleIndex(LIB[a.set][a.idx], a.want, Math.random), a.expected, JSON.stringify(a));
});

test("提示词冲突修复：人物参考图只取脸、mannequin 改写、视角只加在姿势上", async () => {
  assert.equal(clean("light on the mannequin's face. "), "light on the subject's face");
  const recipe = normalizeRecipe(yaml.load(readFileSync(new URL("../../recipes/spring_street.yaml", import.meta.url), "utf8")));
  const libs = { portraits: LIB.portraits, poses: LIB.poses, costumes: LIB.costumes, scenes: LIB.scenes, lights: LIB.lights, expressions: LIB.expressions };
  // 放宽筛选让测试素材够用
  for (const s of Object.values(recipe.slots)) { s.cat = null; s.where = {}; }
  const combos = await compose(recipe, libs, { count: 3, seed: 1 });
  assert.equal(combos.length, 3);
  for (const c of combos) {
    assert.match(c.prompt, /Person: keep the face and identity of the person in image_1\./);
    assert.doesNotMatch(c.prompt, /mannequin/);
    assert.doesNotMatch(c.prompt, /plain light grey background/); // 人物图原描述的背景不进提示词
    assert.ok(c.refs.length === 3);
    assert.equal(c.picks.scenes.angle, null);
    assert.ok(c.picks.poses.angle !== null);
    assert.match(c.prompt, /In exactly 9:16 aspect ratio\.$/);
  }
  assert.equal(new Set(combos.map((c) => c.key)).size, 3);
});

test("组合去重：已生成过的组合不会再出现", async () => {
  const recipe = normalizeRecipe({ name: "d", slots: { costumes: { cat: ["春季"] } } });
  const first = await compose(recipe, LIB, { count: 3 });
  assert.equal(first.length, 3);
  const again = await compose(recipe, LIB, { count: 3, seen: new Set(first.map((c) => c.key)) });
  assert.equal(again.length, 0);
});

test("配方校验", () => {
  assert.throws(() => normalizeRecipe({ name: "x", slots: { nope: {} } }), RecipeError);
  assert.throws(() => normalizeRecipe({ name: "x", slots: { poses: { cat: "站姿" } } }), /列表/);
  assert.throws(() => normalizeRecipe({ name: "x", slots: { poses: {} }, bogus: 1 }), /未知字段/);
  const r = normalizeRecipe({ name: "x", slots: { portraits: { where: { len: ["长发"] } } } });
  assert.deepEqual(poolSizes(r, LIB), { portraits: 3 });
});

test("视频提示词：按分类挑选、填占位、补首帧和比例", () => {
  const combo = { picks: { poses: { cat: "站姿", en: "standing" }, scenes: { cat: "城市", en: "a street" } } };
  const motions = [
    { id: "a", tags: ["any"], text: "she smiles", weight: 1 },
    { id: "b", tags: ["站姿"], text: "Animate image_1: she walks on {scene}. In exactly {aspect} aspect ratio.", weight: 1 },
  ];
  const m = pickMotion(motions, combo);
  assert.equal(m.id, "b");
  assert.equal(renderMotion(m, combo, "9:16"), "Animate image_1: she walks on a street. In exactly 9:16 aspect ratio.");
  assert.equal(renderMotion(motions[0], combo, "9:16"), "Animate image_1. she smiles Keep the vertical frame in exactly 9:16 aspect ratio.");
  assert.equal(pickMotion(motions, { picks: { poses: { cat: "坐姿" } } }).id, "a");
});

// ---- useapi 客户端 ---------------------------------------------------------------
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    const key = `${init.method || "GET"} ${u.pathname}`;
    const h = routes[key];
    if (!h) return new Response(JSON.stringify({ error: "no route " + key }), { status: 404 });
    const [status, body] = h(u, init);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  f.calls = calls;
  return f;
}

test("useapi：上传锁定账号、发起任务带 email、错误分类", async () => {
  const f = fakeFetch({
    "POST /v1/muse/assets": () => [200, { assetId: "A1", email: "me@x.com" }],
    "POST /v1/muse/jobs/image": (u, init) => [201, { jobid: "J1", status: "started", echo: JSON.parse(init.body) }],
    "GET /v1/muse/jobs/J%3A1": () => [412, { error: { message: "quota" } }],
  });
  const api = new Useapi({ token: "t", fetcher: f });
  assert.equal(await api.uploadUrl("https://x/y.webp"), "A1");
  assert.equal(api.email, "me@x.com");
  const job = await api.startJob("image", "p", ["A1"]);
  assert.deepEqual(job.echo, { prompt: "p", async: true, image_1: "A1", email: "me@x.com" });
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer t");
  await assert.rejects(api.getJob("J:1"), (e) => e instanceof ProviderError && e.quotaExhausted);
  assert.ok(new ProviderError("x", 429).busy);
  assert.ok(!new ProviderError("x", 429, "2026-01-01").busy);
  assert.deepEqual(jobAsset({ result: { assets: [{ type: "image", assetId: "I" }, { type: "video", assetId: "V" }] } }, "video"), { type: "video", assetId: "V" });
  assert.throws(() => new Useapi({ token: "" }), /USEAPI_TOKEN/);
});

// ---- Access 登录校验 --------------------------------------------------------------
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function setupKeys() {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1" };
  const sign = async (payload, kid = "k1") => {
    const h = b64u(JSON.stringify({ alg: "RS256", kid }));
    const p = b64u(JSON.stringify(payload));
    const s = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(h + "." + p));
    return `${h}.${p}.${b64u(s)}`;
  };
  return { jwk, sign };
}

test("Access 校验：只放行指定邮箱，拒绝伪造/过期/别的应用", async () => {
  const { jwk, sign } = await setupKeys();
  const team = "team-test.cloudflareaccess.com";
  const fetcher = async (url) => {
    assert.equal(url, `https://${team}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
  const env = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: "aud1", ALLOWED_EMAILS: "Leeloud1994@gmail.com" };
  const exp = Math.floor(Date.now() / 1000) + 600;
  const req = (tok, cookie = false) => new Request("https://x/", { headers: cookie ? { Cookie: `a=b; CF_Authorization=${tok}` } : { "Cf-Access-Jwt-Assertion": tok } });
  const good = await sign({ aud: ["aud1"], email: "leeloud1994@gmail.com", exp, iss: `https://${team}` });
  assert.deepEqual(await authorize(req(good), env, fetcher), { email: "leeloud1994@gmail.com" });
  assert.deepEqual(await authorize(req(good, true), env, fetcher), { email: "leeloud1994@gmail.com" });
  const other = await sign({ aud: ["aud1"], email: "someone@else.com", exp, iss: `https://${team}` });
  assert.equal((await authorize(req(other), env, fetcher)).status, 403);
  const expired = await sign({ aud: ["aud1"], email: "leeloud1994@gmail.com", exp: 1000 });
  assert.equal((await authorize(req(expired), env, fetcher)).status, 403);
  const wrongAud = await sign({ aud: ["aud2"], email: "leeloud1994@gmail.com", exp });
  assert.equal((await authorize(req(wrongAud), env, fetcher)).status, 403);
  const tampered = good.split(".");
  tampered[1] = b64u(JSON.stringify({ aud: ["aud1"], email: "leeloud1994@gmail.com", exp: exp + 9999 }));
  assert.equal((await authorize(req(tampered.join(".")), env, fetcher)).status, 403);
  assert.equal((await authorize(new Request("https://x/"), env, fetcher)).status, 403);
  assert.equal((await authorize(req(good), { ...env, ACCESS_AUD: "" }, fetcher)).status, 503);
});
