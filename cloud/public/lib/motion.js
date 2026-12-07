// 视频提示词库：按姿势、场景分类自动挑选，并填入占位。与 Python 版 dy_motion/motion.py 一致。
import { fillTemplate } from "./compose.js";

/** motions: [{id, text, tags:[], weight}]；combo 需要 picks。 */
export function pickMotion(motions, combo, rng = Math.random) {
  const cats = new Set(Object.values(combo.picks).map((p) => p.cat).filter(Boolean));
  const specific = motions.filter((m) => (m.tags || []).some((t) => cats.has(t)));
  const anyTagged = motions.filter((m) => (m.tags || []).includes("any"));
  const pool = specific.length ? specific : anyTagged.length ? anyTagged : motions;
  if (!pool.length) throw new Error("视频提示词库是空的");
  const weights = pool.map((m) => (m.weight ?? 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r < 0) return pool[i];
  }
  return pool[pool.length - 1];
}

export function renderMotion(motion, combo, aspect) {
  const p = combo.picks;
  const values = {
    aspect,
    ...Object.fromEntries(Object.entries(p).map(([s, x]) => [s, x.en])),
    pose: p.poses ? p.poses.en : "",
    scene: p.scenes ? p.scenes.en : "",
    costume: p.costumes ? p.costumes.en : "",
  };
  let text = fillTemplate(motion.text, values).trim();
  if (!text.toLowerCase().includes("aspect ratio")) text += ` Keep the vertical frame in exactly ${aspect} aspect ratio.`;
  if (!text.includes("image_1")) text = "Animate image_1. " + text;
  return text;
}
