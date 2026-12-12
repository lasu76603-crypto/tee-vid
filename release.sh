#!/usr/bin/env bash
# 一条命令发版：打包 APK + 生成版本清单 release/manifest.json。
# 用法：./release.sh "更新说明"
# 前置：先把 web/src/update-config.json 的 currentVersionCode/Name 改到新版，
#       并填 githubRepo（仓库地址，填了清单和下载地址自动按 GitHub Releases 生成）。
# 发版后手动两步（需要 GitHub 账号，脚本不代登录）：
#   1. git add -A && git commit && git tag v<版本> && git push origin main --tags
#   2. 在 GitHub 仓库 Releases 新建 v<版本>，把打好的 APK 传上去（文件名别改）
# 用户手机上的 app 会拉仓库里的 release/manifest.json，发现新版就推通知。
set -euo pipefail
cd "$(dirname "$0")"
NOTES="${1:-}"
if [ -z "$NOTES" ]; then
  echo "用法：./release.sh \"更新说明\"" >&2
  exit 1
fi

VERSION_CODE=$(python3 -c "import json;print(json.load(open('web/src/update-config.json'))['currentVersionCode'])")
VERSION_NAME=$(python3 -c "import json;print(json.load(open('web/src/update-config.json'))['currentVersionName'])")
GITHUB_REPO=$(python3 -c "import json;print(json.load(open('web/src/update-config.json')).get('githubRepo',''))")

echo "== 打包 $VERSION_NAME (code $VERSION_CODE) =="
./build-apk.sh

mkdir -p release
python3 - "$VERSION_CODE" "$VERSION_NAME" "$NOTES" "$GITHUB_REPO" << 'PY'
import json, sys
from datetime import datetime, timezone, timedelta
code, name, notes, repo = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4].rstrip("/")
apk = f"TeeVid-{name}.apk"
apk_url = f"{repo}/releases/download/v{name}/{apk}" if repo else ""
manifest = {
    "versionCode": code,
    "versionName": name,
    "notes": notes,
    "apkUrl": apk_url,
    "publishedAt": datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds"),
}
with open("release/manifest.json", "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
    f.write("\n")
print("已生成 release/manifest.json")
if not repo:
    print("提醒：update-config.json 还没填 githubRepo，清单里 apkUrl 是空的，填上仓库地址后重跑本脚本")
PY

echo
echo "下一步（手动）："
echo "  git add -A && git commit -m \"$VERSION_NAME\" && git tag v$VERSION_NAME && git push origin main --tags"
echo "  然后在 GitHub Releases 新建 v$VERSION_NAME，上传 ~/workspace/your_files/TeeVid-$VERSION_NAME.apk"
