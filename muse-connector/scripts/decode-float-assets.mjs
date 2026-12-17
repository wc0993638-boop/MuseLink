// 悬浮图标小乖头像动画（待机 / 工作两态，带透明通道的 WebM，只留人物无背景）
// 以 base64 文本存放在 float-assets/，构建前解码为 public/assets/*.webm。
// 解码失败不阻断构建：悬浮球会回退为静态应用图标。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sourceDir = join(here, "..", "float-assets");
const targetDir = join(here, "..", "public", "assets");

for (const name of ["avatar-idle.webm", "avatar-working.webm"]) {
  try {
    const encoded = readFileSync(join(sourceDir, `${name}.b64`), "utf8");
    const bytes = Buffer.from(encoded.replace(/\s+/g, ""), "base64");
    if (bytes.length === 0) throw new Error("empty asset");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, name), bytes);
    console.log(`decode-float-assets: ${name} (${bytes.length} bytes)`);
  } catch (error) {
    console.warn(`decode-float-assets: skipped ${name}: ${error.message}`);
  }
}
