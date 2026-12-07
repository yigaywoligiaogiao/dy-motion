// 第二道锁：校验 Cloudflare Access 签发的 JWT（Cf-Access-Jwt-Assertion）。
// 第一道锁是 Cloudflare Access 本身（只允许指定邮箱登录）。即使 Access 被误删，Worker 也会拒绝所有请求。

const certCache = new Map(); // teamDomain -> {at, keys: Map(kid -> CryptoKey)}

function b64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getKeys(team, fetcher, force = false) {
  const hit = certCache.get(team);
  if (hit && !force && Date.now() - hit.at < 3600_000) return hit.keys;
  const resp = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!resp.ok) throw new Error(`读取 Access 公钥失败 HTTP ${resp.status}`);
  const { keys = [] } = await resp.json();
  const map = new Map();
  for (const jwk of keys) {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    map.set(jwk.kid, key);
  }
  certCache.set(team, { at: Date.now(), keys: map });
  return map;
}

function getCookie(req, name) {
  const c = req.headers.get("Cookie") || "";
  for (const part of c.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

/** 返回 {email} 或 {error, status}。 */
export async function authorize(req, env, fetcher = fetch) {
  if (env.DEV_NO_AUTH === "1") return { email: "dev@local" };
  const team = (env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const aud = env.ACCESS_AUD || "";
  if (!team || !aud) return { status: 503, error: "访问保护（Cloudflare Access）尚未配置，已拒绝所有访问。" };
  const token = req.headers.get("Cf-Access-Jwt-Assertion") || getCookie(req, "CF_Authorization");
  if (!token) return { status: 403, error: "需要先通过 Cloudflare Access 登录。" };
  const parts = token.split(".");
  if (parts.length !== 3) return { status: 403, error: "登录凭证格式不对。" };
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    return { status: 403, error: "登录凭证无法解析。" };
  }
  if (header.alg !== "RS256") return { status: 403, error: "登录凭证算法不对。" };
  let keys = await getKeys(team, fetcher);
  if (!keys.has(header.kid)) keys = await getKeys(team, fetcher, true);
  const key = keys.get(header.kid);
  if (!key) return { status: 403, error: "登录凭证的签名密钥未知。" };
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) return { status: 403, error: "登录凭证签名无效。" };
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return { status: 403, error: "登录已过期，请刷新页面重新登录。" };
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return { status: 403, error: "登录凭证不属于本应用。" };
  if (payload.iss && payload.iss !== `https://${team}`) return { status: 403, error: "登录凭证签发方不对。" };
  const email = String(payload.email || "").toLowerCase();
  const allowed = String(env.ALLOWED_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.length || !allowed.includes(email)) return { status: 403, error: `账号 ${email || "(未知)"} 没有访问权限。` };
  return { email };
}
