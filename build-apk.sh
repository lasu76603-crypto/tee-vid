#!/usr/bin/env bash
# 一键打包 APK：前端单文件 HTML + 原生壳，不用 Gradle。
# 工具链在 ~/workspace/.toolchain（JDK17 + Android build-tools 34 + platform 34）。
set -euo pipefail
cd "$(dirname "$0")"

TC="$HOME/workspace/.toolchain"
export JAVA_HOME="$TC/jdk17"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$TC/android-sdk/build-tools/34.0.0"
ANDROID_JAR="$TC/android-sdk/platforms/android-34/android.jar"
APP_DIR="android/app/src/main"
OUT="build"
# 版本号唯一来源：web/src/update-config.json（发版时改那里）
VERSION_CODE=$(python3 -c "import json;print(json.load(open('web/src/update-config.json'))['currentVersionCode'])")
VERSION_NAME=$(python3 -c "import json;print(json.load(open('web/src/update-config.json'))['currentVersionName'])")
# 签名密码不进仓库：环境变量 DDNETCN_KEYSTORE_PASS 或本地 .keystore-pass（已 gitignore）
KEYSTORE_PASS="${DDNETCN_KEYSTORE_PASS:-}"
if [ -z "$KEYSTORE_PASS" ] && [ -f .keystore-pass ]; then KEYSTORE_PASS=$(cat .keystore-pass); fi
rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex" "$OUT/assets"

echo "== 构建前端 =="
(cd web && bun build.mjs)
cp web/dist/index.html "$OUT/assets/index.html"

echo "== 还原图标（仓库里存 base64 文本，打包时解码） =="
python3 -c "import base64,pathlib; p=pathlib.Path('$APP_DIR/res/drawable-nodpi/ic_launcher_foreground.png'); p.write_bytes(base64.b64decode(pathlib.Path(str(p)+'.b64').read_text()))"

echo "== 编译资源 =="
"$BT/aapt2" compile --dir "$APP_DIR/res" -o "$OUT/res.zip"
"$BT/aapt2" link \
  -o "$OUT/app-unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$APP_DIR/AndroidManifest.xml" \
  --java "$OUT/gen" \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
  "$OUT/res.zip"

echo "== 编译 Java =="
find "$APP_DIR/java" "$OUT/gen" -name "*.java" > "$OUT/sources.txt"
"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 17 -target 17 \
  -cp "$ANDROID_JAR" -d "$OUT/classes" @"$OUT/sources.txt"

echo "== 转 dex =="
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$OUT/dex" \
  $(find "$OUT/classes" -name "*.class")

echo "== 组装 APK =="
cd "$OUT"
cp dex/classes.dex .
zip -q app-unsigned.apk classes.dex
zip -q -r app-unsigned.apk assets
"$BT/zipalign" -f 4 app-unsigned.apk app-aligned.apk
cd ..

echo "== 签名 =="
if [ ! -f signing.keystore ]; then
  if [ -z "$KEYSTORE_PASS" ]; then
    KEYSTORE_PASS=$(python3 -c "import secrets;print(secrets.token_urlsafe(18))")
    printf '%s' "$KEYSTORE_PASS" > .keystore-pass
    chmod 600 .keystore-pass
    echo "已生成签名密码存到 .keystore-pass（不入库，务必备份）"
  fi
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore signing.keystore \
    -alias ddnetcn -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS" \
    -dname "CN=TeeVid, O=Personal, C=CN" >/dev/null 2>&1
  echo "已生成自签密钥 signing.keystore（不入库，丢了就得卸载重装新版）"
fi
if [ -z "$KEYSTORE_PASS" ]; then
  echo "缺签名密码：设环境变量 DDNETCN_KEYSTORE_PASS 或放 .keystore-pass 文件" >&2
  exit 1
fi
mkdir -p "$HOME/workspace/your_files"
APK="${OUT_APK:-$HOME/workspace/your_files/TeeVid-$VERSION_NAME.apk}"
"$BT/apksigner" sign --ks signing.keystore \
  --ks-pass "pass:$KEYSTORE_PASS" --key-pass "pass:$KEYSTORE_PASS" \
  --out "$APK" "$OUT/app-aligned.apk"
"$BT/apksigner" verify --verbose "$APK" | head -5
ls -lh "$APK"
