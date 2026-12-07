// 配方 → 素材组合 → 生图提示词。与 Python 版 dy_motion/compose.py、library.py 逻辑一致（含提示词冲突修复）。
// 浏览器和 Worker / Node 测试共用这一份代码，不依赖任何运行时特有的 API（只用 crypto.subtle）。

// 图库名 -> [JSON 文件名, 中文名, 在提示词中的角色]
export const SETS = {
  portraits: ["portraits.json", "人物", "Person"],
  poses: ["poses.json", "姿势", "Pose"],
  costumes: ["costumes.json", "服装", "Outfit"],
  hair: ["hair.json", "发型", "Hair"],
  expressions: ["expressions.json", "表情", "Expression"],
  scenes: ["scenes.json", "场景", "Setting"],
  lights: ["lights.json", "光影", "Lighting"],
  props: ["props.json", "道具", "Prop"],
  anime: ["anime.json", "动画服装", "Outfit"],
  dynasties: ["dynasties.json", "历代服饰", "Outfit"],
  furniture: ["furniture.json", "家具", "Furniture"],
  depths: ["depths.json", "深度姿势", "Pose"],
};

export const LIBRARY = {
  data_site: "https://wearpose.karbutack.com/",
  ref_site: "https://posewear.pages.dev/",
  asset_host: "https://pwimg.0vo.pro/",
};

export const DEFAULT_ASPECT = "9:16";

// 默认带视角的图库（其他图库的视角词容易和姿势视角冲突）
const ANGLED = new Set(["poses", "depths"]);

// 带参考图时，告诉 Muse 每张图该取什么
const REF_HINT = {
  Person: "the face and identity of the person in {img}",
  Pose: "the exact body pose shown in {img}",
  Outfit: "the outfit shown in {img}",
  Hair: "the hairstyle shown in {img}",
  Expression: "the facial expression shown in {img}",
  Setting: "the location shown in {img}",
  Lighting: "the lighting shown in {img}",
  Prop: "the prop shown in {img}",
  Furniture: "the furniture shown in {img}",
};

export class RecipeError extends Error {}

// ---- 素材条目 ------------------------------------------------------------
export function itemTitle(item) {
  return item.ti || item.zh || item.id;
}

/** want: null/'random' 随机；数字 下标；字符串 按中文/英文视角名匹配（如 '正面'）。 */
export function angleIndex(item, want, rng) {
  const angles = item.angles;
  if (!angles || !angles.length) return null;
  if (typeof want === "number") return want >= 0 && want < angles.length ? want : 0;
  if (typeof want === "string" && want !== "random") {
    const idx = angles.findIndex((a) => want === a.zh || want === a.en);
    return idx >= 0 ? idx : 0;
  }
  return Math.floor(rng() * angles.length);
}

/** 与网站 app.js 的 prompt() 一致：条目描述 + 线别 + 视角。 */
export function itemPrompt(item, lang = "en", angle = null) {
  const view = item.angles && item.angles.length && angle !== null && angle !== undefined ? item.angles[angle] : null;
  const parts = [lang === "en" ? item.en : item.zh];
  if (view) parts.push(lang === "en" ? item.lineEn : item.line, lang === "en" ? view.en : view.zh);
  return parts.filter((p) => p).join(lang === "en" ? ", " : "，");
}

/** 与网站 references.js 一致：优先中图(i/m，ref_site)，否则原图(o，asset_host)。 */
export function refUrl(item, angle = null, lib = LIBRARY) {
  const view = item.angles && item.angles.length ? item.angles[angle ?? 0] : null;
  const src = view || item;
  const display = src.i || src.m;
  const path = display || src.o || src.t;
  if (!path) return null;
  if (path.startsWith("http")) return path;
  const base = display ? lib.ref_site : lib.asset_host;
  return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}

/** 缩略图地址（只用于网页显示）：小图 t 在图床 asset_host，没有小图时用中图。 */
export function thumbUrl(item, angle = null, lib = LIBRARY) {
  const view = item.angles && item.angles.length ? item.angles[angle ?? 0] : null;
  const src = view || item;
  const join = (b, p) => (p.startsWith("http") ? p : b.replace(/\/+$/, "") + "/" + p.replace(/^\/+/, ""));
  if (src.t) return join(lib.asset_host, src.t);
  const mid = src.m || src.i;
  return mid ? join(lib.ref_site, mid) : null;
}

// ---- 配方 ----------------------------------------------------------------
const SLOT_KEYS = new Set(["ids", "where", "cat", "kw", "exclude", "angle", "ref"]);
const RECIPE_KEYS = new Set(["name", "count", "character", "style", "extra", "aspect_ratio", "slots", "caption", "seed"]);

/** 校验并补默认值（对应 Python 的 Recipe / SlotRule 模型）。raw 是 YAML 解析后的对象。 */
export function normalizeRecipe(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RecipeError("配方必须是一个 YAML 对象");
  for (const k of Object.keys(raw)) if (!RECIPE_KEYS.has(k)) throw new RecipeError(`配方里有未知字段: ${k}`);
  if (!raw.name || typeof raw.name !== "string") throw new RecipeError("配方缺少 name");
  if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/.test(raw.name)) throw new RecipeError("name 只能包含字母、数字、下划线、横线或中文");
  if (!raw.slots || typeof raw.slots !== "object" || !Object.keys(raw.slots).length) throw new RecipeError("配方缺少 slots");
  const unknown = Object.keys(raw.slots).filter((s) => !(s in SETS));
  if (unknown.length) throw new RecipeError(`配方 ${raw.name} 里有未知图库: ${unknown.join(", ")}（可选: ${Object.keys(SETS).join(", ")}）`);
  const slots = {};
  for (const [name, rule0] of Object.entries(raw.slots)) {
    const rule = rule0 || {};
    for (const k of Object.keys(rule)) if (!SLOT_KEYS.has(k)) throw new RecipeError(`槽位 ${name} 有未知条件: ${k}`);
    const list = (v, f) => {
      if (v === undefined || v === null) return null;
      if (!Array.isArray(v)) throw new RecipeError(`槽位 ${name} 的 ${f} 必须是列表，例如 [春季]`);
      return v.map(String);
    };
    const where = {};
    for (const [f, vals] of Object.entries(rule.where || {})) where[f] = list(vals, `where.${f}`) || [];
    slots[name] = {
      ids: list(rule.ids, "ids"), where, cat: list(rule.cat, "cat"), kw: list(rule.kw, "kw"),
      exclude: list(rule.exclude, "exclude"),
      angle: rule.angle === undefined ? null : rule.angle,
      ref: rule.ref === true,
    };
  }
  const count = raw.count === undefined ? 5 : Number(raw.count);
  if (!Number.isInteger(count) || count < 1) throw new RecipeError("count 必须是正整数");
  return {
    name: raw.name,
    count,
    character: raw.character ?? "a young woman",
    style: raw.style ?? "photorealistic photo, high detail, natural skin texture",
    extra: raw.extra ?? "",
    aspect_ratio: raw.aspect_ratio ?? null,
    slots,
    caption: raw.caption ?? "",
    seed: raw.seed ?? null,
  };
}

function fieldStr(item, f) {
  const v = item[f];
  if (v === undefined || v === null) return "None"; // 与 Python str(None) 一致
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

export function matches(item, rule) {
  if (rule.ids && !rule.ids.includes(item.id)) return false;
  if (rule.exclude && rule.exclude.includes(item.id)) return false;
  const where = { ...rule.where };
  if (rule.cat) where.cat = rule.cat;
  for (const [f, allowed] of Object.entries(where)) {
    if (!allowed.includes(fieldStr(item, f))) return false;
  }
  if (rule.kw && rule.kw.length) {
    const text = [item.en, item.zh, item.kw, item.ti].filter(Boolean).join(" ").toLowerCase();
    if (!rule.kw.some((k) => text.includes(k.toLowerCase()))) return false;
  }
  return true;
}

export function candidates(items, rule) {
  return items.filter((it) => matches(it, rule));
}

export function poolSizes(recipe, libs) {
  return Object.fromEntries(Object.entries(recipe.slots).map(([s, r]) => [s, candidates(libs[s] || [], r).length]));
}

// ---- 组合 ----------------------------------------------------------------
export function makePick(setName, item, angle, rule, lib = LIBRARY) {
  return {
    set: setName, id: item.id, title: itemTitle(item), cat: item.cat ?? null, angle,
    angle_name: item.angles && item.angles.length && angle !== null ? item.angles[angle].zh : null,
    en: itemPrompt(item, "en", angle), zh: itemPrompt(item, "zh", angle),
    ref_url: refUrl(item, angle, lib), ref: !!rule.ref,
    thumb: thumbUrl(item, angle, lib),
  };
}

/** 网站的光影/场景描述是按人台(mannequin)写的，换成通用说法。 */
export function clean(text) {
  return text.split("the mannequin's").join("the subject's").split("the mannequin").join("the subject")
    .split("mannequin").join("subject").replace(/[. ]+$/, "");
}

export function buildPrompt(recipe, picks, aspect) {
  const lines = [`${recipe.style}. A single photo of ${recipe.character}.`];
  const refs = [];
  for (const [setName, pick] of Object.entries(picks)) {
    const role = SETS[setName][2];
    let desc = clean(pick.en);
    if (pick.ref && pick.ref_url) {
      refs.push(pick.ref_url);
      const hint = (REF_HINT[role] || "the reference in {img}").replace("{img}", `image_${refs.length}`);
      // 人物图只取脸：原描述里的背景、光线、拍法会和场景冲突，不写进提示词
      desc = setName === "portraits" ? `keep ${hint}` : `${desc} (match ${hint})`;
    }
    lines.push(`${role}: ${desc}.`);
  }
  if (refs.length) {
    lines.push("Use the reference images only for what is stated above; keep one consistent person, " +
      "photorealistic, no text, no watermark, no collage.");
  }
  if (recipe.extra) lines.push(recipe.extra);
  lines.push(`In exactly ${aspect} aspect ratio.`);
  return { prompt: lines.join("\n"), refs };
}

export function fillTemplate(tpl, values) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (values[k] ?? ""));
}

export function caption(recipe, picks) {
  if (!recipe.caption) return "";
  return fillTemplate(recipe.caption, Object.fromEntries(Object.entries(picks).map(([s, p]) => [s, p.title])));
}

export function summary(picks) {
  return Object.entries(picks)
    .map(([s, p]) => `${SETS[s][1]}:${p.title}${p.angle_name ? "·" + p.angle_name : ""}`).join(" / ");
}

/** Python json.dumps(sort_keys=True) 的格式，保证组合指纹与命令行版一致。 */
function pyJson(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "[" + v.map(pyJson).join(", ") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).sort().map((k) => pyJson(k) + ": " + pyJson(v[k])).join(", ") + "}";
  if (typeof v === "string") return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return String(v);
}

export async function comboKey(picks) {
  const obj = Object.fromEntries(Object.entries(picks).map(([s, p]) => [s, [p.id, p.angle]]));
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(pyJson(obj)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

export function makeRng(seed) {
  if (seed === null || seed === undefined) return Math.random;
  let a = Number(seed) >>> 0;
  return () => { // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按配方随机组合 count 组，跳过 seen 中已生成过的组合。 */
export async function compose(recipe, libs, { count = null, seen = new Set(), rng = null, maxTries = 200, aspect = null, lib = LIBRARY } = {}) {
  rng = rng || makeRng(recipe.seed);
  seen = new Set(seen);
  count = count || recipe.count;
  aspect = recipe.aspect_ratio || aspect || DEFAULT_ASPECT;
  const pools = {};
  for (const [setName, rule] of Object.entries(recipe.slots)) {
    const pool = candidates(libs[setName] || [], rule);
    if (!pool.length) throw new RecipeError(`配方 ${recipe.name} 的槽位 ${setName} 没有符合条件的素材，检查筛选条件`);
    pools[setName] = pool;
  }
  const combos = [];
  let tries = 0;
  while (combos.length < count && tries < maxTries) {
    tries += 1;
    const picks = {};
    for (const [setName, rule] of Object.entries(recipe.slots)) {
      const pool = pools[setName];
      const item = pool[Math.floor(rng() * pool.length)];
      const want = rule.angle !== null ? rule.angle : (ANGLED.has(setName) ? "random" : null);
      const ai = want !== null ? angleIndex(item, want, rng) : null;
      picks[setName] = makePick(setName, item, ai, rule, lib);
    }
    const key = await comboKey(picks);
    if (seen.has(key)) continue;
    seen.add(key);
    const { prompt, refs } = buildPrompt(recipe, picks, aspect);
    combos.push({ recipe: recipe.name, picks, prompt, refs, caption: caption(recipe, picks), key, summary: summary(picks) });
  }
  return combos;
}

export function libraryUrl(setName, lib = LIBRARY) {
  return lib.data_site.replace(/\/+$/, "") + "/" + SETS[setName][0];
}
