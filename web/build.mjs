// 把前端打成单个 HTML 内联进 APK assets，WebView 直接加载，不依赖网络开页。
import tailwind from "bun-plugin-tailwind";
import { mkdirSync, writeFileSync } from "node:fs";

const result = await Bun.build({
  entrypoints: ["./src/main.tsx"],
  outdir: "./dist",
  minify: true,
  target: "browser",
  plugins: [tailwind],
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

let js = "";
let css = "";
for (const output of result.outputs) {
  const text = await output.text();
  if (output.path.endsWith(".js")) js += text;
  else if (output.path.endsWith(".css")) css += text;
}
if (!js) {
  console.error("no js output");
  process.exit(1);
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no" />
<meta name="color-scheme" content="dark" />
<title>TeeVid</title>
<style>html,body{margin:0;padding:0;background:#0b1026}#root{min-height:100dvh}</style>
<style>${css.replaceAll("</style", "<\\/style")}</style>
</head>
<body>
<div id="root"></div>
<script>${js.replaceAll("</script", "<\\/script")}</script>
</body>
</html>`;

mkdirSync("./dist", { recursive: true });
writeFileSync("./dist/index.html", html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(0)} KB (js ${(js.length / 1024).toFixed(0)} KB, css ${(css.length / 1024).toFixed(0)} KB)`);
