// 悬浮图标小乖原始头像动画（待机 / 工作两态，不抠背景）
// 以 base64 文本存放在 float-assets/，构建前解码：
// - public/assets/*.mp4 保留原视频（兼容旧引用）
// - src/assets/*.webp + avatar-still.png 供悬浮球直接 import（图片动画，
//   不依赖 WebView2 视频解码；v0.8.2 实机视频加载失败时胶囊回退成应用图标）
// 解码失败不阻断构建：悬浮球会回退为小乖原始头像静态图。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sourceDir = join(here, "..", "float-assets");
const targetDir = join(here, "..", "public", "assets");

for (const name of ["avatar-idle.mp4", "avatar-working.mp4"]) {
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

const importTargetDir = join(here, "..", "src", "assets");
for (const name of ["avatar-idle.webp", "avatar-working.webp", "avatar-still.png"]) {
  try {
    const encoded = readFileSync(join(sourceDir, `${name}.b64`), "utf8");
    const bytes = Buffer.from(encoded.replace(/\s+/g, ""), "base64");
    if (bytes.length === 0) throw new Error("empty asset");
    mkdirSync(importTargetDir, { recursive: true });
    writeFileSync(join(importTargetDir, name), bytes);
    console.log(`decode-float-assets: ${name} (${bytes.length} bytes)`);
  } catch (error) {
    console.warn(`decode-float-assets: skipped ${name}: ${error.message}`);
  }
}

// 桌面通知品牌图标以 base64 文本存放，构建前解码到 src-tauri/icons/notifications/。
import { readdirSync } from "node:fs";
const notifSource = join(here, "..", "notification-assets");
const notifTarget = join(here, "..", "src-tauri", "icons", "notifications");
try {
  mkdirSync(notifTarget, { recursive: true });
  for (const file of readdirSync(notifSource)) {
    if (!file.endsWith(".png.b64")) continue;
    const encoded = readFileSync(join(notifSource, file), "utf8");
    const bytes = Buffer.from(encoded.replace(/\s+/g, ""), "base64");
    if (bytes.length === 0) throw new Error(`empty asset ${file}`);
    writeFileSync(join(notifTarget, file.slice(0, -4)), bytes);
  }
  console.log("decode-float-assets: notification icons decoded");
} catch (error) {
  console.warn(`decode-float-assets: notification icons skipped: ${error.message}`);
}
