// 构建时把仓库里的配方（recipes/*.yaml）和视频提示词库（prompts/motion.yaml）打包进 src/seed.json。
// 云端数据库为空时用它初始化；网页上“从仓库导入”也用它。wrangler deploy / dev 会自动先运行本脚本。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { normalizeRecipe } from "../public/lib/compose.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const recipes = readdirSync(join(root, "recipes")).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => {
  const text = readFileSync(join(root, "recipes", f), "utf8");
  const r = normalizeRecipe(yaml.load(text)); // 坏配方直接让构建失败
  return { name: r.name, yaml: text };
});
const motions = (yaml.load(readFileSync(join(root, "prompts", "motion.yaml"), "utf8")) || []).map((m) => {
  if (!m.id || !m.text) throw new Error(`motion.yaml 有条目缺少 id 或 text: ${JSON.stringify(m)}`);
  return { id: m.id, text: m.text, tags: m.tags || ["any"], weight: m.weight ?? 1, source: m.source || "" };
});
const ids = motions.map((m) => m.id);
const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
if (dup.length) throw new Error(`motion.yaml 里 id 重复: ${dup}`);
writeFileSync(join(here, "..", "src", "seed.json"), JSON.stringify({ recipes, motions }, null, 2) + "\n");
console.log(`seed.json: ${recipes.length} 个配方, ${motions.length} 条视频提示词`);
