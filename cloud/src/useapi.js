// useapi.net Muse 接口（https://useapi.net/docs/api-muse-v1），Worker 版。
// 与 Python 版不同：这里只“发起”任务（async: true），由 Cron 定时轮询 GET /jobs/{jobid}，不在一次请求里等待。

export class ProviderError extends Error {
  constructor(message, code = null, retryAt = null) {
    super(message);
    this.code = code;
    this.retryAt = retryAt;
  }
  /** 额度用完（412）：整批停下，别再继续扣请求。 */
  get quotaExhausted() { return this.code === 412; }
  /** 并发占满或限流（429 且没有 retryAt）：稍后再试，不算失败。 */
  get busy() { return this.code === 429 && !this.retryAt; }
}

export const DEFAULT_BASE = "https://api.useapi.net/v1/muse";

export class Useapi {
  constructor({ token, base = DEFAULT_BASE, email = null, fetcher = fetch }) {
    if (!token) throw new ProviderError("缺少 USEAPI_TOKEN（Worker secret），见 README「云端控制台」一节", 401);
    this.base = base.replace(/\/+$/, "");
    this.token = token;
    this.email = email || null;
    this.fetch = (...args) => fetcher(...args); // 不能直接存全局 fetch，Workers 会报 Illegal invocation
  }

  async request(method, path, { json, query } = {}) {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(query || {})) if (v) url.searchParams.set(k, v);
    const headers = { Authorization: `Bearer ${this.token}` };
    let body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    return this.fetch(url.toString(), { method, headers, body });
  }

  async check(resp) {
    const text = await resp.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    if (resp.status >= 400) {
      const err = body.error;
      const retryAt = err && typeof err === "object" ? err.retryAt || null : null;
      const msg = err && typeof err === "object" ? err.message || JSON.stringify(err) : (err || text.slice(0, 300));
      throw new ProviderError(`HTTP ${resp.status}: ${msg}`, resp.status, retryAt);
    }
    return body && typeof body === "object" && !Array.isArray(body) ? body : { data: body };
  }

  /** 上传参考图（传 URL，useapi 去下载）。同一任务的所有输入必须在同一个 Muse 账号上，第一次上传后锁定账号。 */
  async uploadUrl(url) {
    const body = await this.check(await this.request("POST", "/assets", { json: { url }, query: { email: this.email } }));
    if (!body.assetId) throw new ProviderError(`上传 ${url} 后没有返回 assetId: ${JSON.stringify(body).slice(0, 300)}`);
    if (!this.email && body.email) this.email = body.email;
    return body.assetId;
  }

  /** 发起任务，返回 job 记录（含 jobid、status）。 */
  async startJob(kind, prompt, imageAssets) {
    if (imageAssets.length > 9) throw new ProviderError("参考图最多 9 张");
    const payload = { prompt, async: true };
    imageAssets.forEach((a, i) => { payload[`image_${i + 1}`] = a; });
    if (this.email) payload.email = this.email;
    const job = await this.check(await this.request("POST", `/jobs/${kind}`, { json: payload }));
    if (!job.jobid) throw new ProviderError(`发起 ${kind} 任务没有返回 jobid: ${JSON.stringify(job).slice(0, 300)}`);
    return job;
  }

  async getJob(jobid) {
    return this.check(await this.request("GET", "/jobs/" + encodeURIComponent(jobid)));
  }

  /** 下载生成的文件，返回 {bytes, contentType}。 */
  async download(assetId) {
    const resp = await this.request("GET", "/assets/" + encodeURIComponent(assetId));
    if (resp.status >= 400) {
      const t = await resp.text();
      throw new ProviderError(`下载失败 HTTP ${resp.status}: ${t.slice(0, 300)}`, resp.status);
    }
    const bytes = await resp.arrayBuffer();
    if (!bytes.byteLength) throw new ProviderError(`下载到的文件是空的：${assetId}`);
    return { bytes, contentType: resp.headers.get("Content-Type") || "application/octet-stream" };
  }
}

/** 从已完成的 job 里取出想要类型的文件。 */
export function jobAsset(job, want) {
  const assets = (job.result && job.result.assets) || [];
  return assets.find((a) => a.type === want) || null;
}

export function jobError(job) {
  const err = job.error || {};
  const msg = typeof err === "object" ? err.message || JSON.stringify(err) : String(err);
  return new ProviderError(`Muse 任务失败：${msg}`, typeof err === "object" ? err.code ?? null : null,
    typeof err === "object" ? err.retryAt ?? null : null);
}
