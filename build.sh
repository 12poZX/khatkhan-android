#!/usr/bin/env bash
# Build «خط‌خوان» Android APK without Gradle.
# The OCR engine is the upstream Khatkhan browser reader (Apache-2.0,
# github.com/RezaRoustaei/khatkhan) + its khatkhan-k8 models, bundled in
# assets/www and served to the WebView from inside the APK. No network,
# no permissions.
# Toolchain: JDK 17 + Android SDK (platform 34 + build-tools).
# JAVA_HOME / ANDROID_HOME override the default locations below.
set -euo pipefail
cd "$(dirname "$0")"

export JAVA_HOME="${JAVA_HOME:-$HOME/workspace/tools/jdk}"
export PATH="$JAVA_HOME/bin:$PATH"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/workspace/tools/android-sdk}}"
BT="$SDK/build-tools/${ANDROID_BUILD_TOOLS_VERSION:-37.0.0}"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
OUT_DIR="${KHATKHAN_OUT_DIR:-$HOME/workspace/your_files/khatkhan-android}"
UPSTREAM="${KHATKHAN_UPSTREAM:-$HOME/workspace/khatkhan-upstream}"
MODEL_DIR="${KHATKHAN_MODEL:-work/model}"
mkdir -p build/classes build/dex "$OUT_DIR"

# Refresh bundled web assets when the upstream checkout + built vendor/models
# are present (browser: npm ci && node build.mjs MODEL_DIR). Otherwise the
# assets/www already in this folder is used as-is.
if [ -d "$UPSTREAM/browser/vendor" ] && [ -d "$UPSTREAM/browser/models" ]; then
  echo "refreshing assets/www from $UPSTREAM"
  rm -rf assets/www
  mkdir -p assets/www/models
  for f in "$UPSTREAM"/browser/*.js; do
    case "$(basename "$f")" in demo.js) ;; *) cp "$f" assets/www/ ;; esac
  done
  # The app's own web files overlay upstream's (notably worker.js, which
  # upstream also ships); copying them first would lose the app worker.
  cp web/index.html web/*.js assets/www/
  cp -r "$UPSTREAM/browser/vendor" assets/www/vendor
  # pdf.js's worker calls Uint8Array.toHex() unguarded; give older WebViews
  # the polyfill by prepending it to the bundled worker file.
  cat web/polyfill.js assets/www/vendor/pdfjs/pdf.worker.min.mjs > build/pdf.worker.min.mjs
  mv build/pdf.worker.min.mjs assets/www/vendor/pdfjs/pdf.worker.min.mjs
  cp -r "$UPSTREAM/browser/models/." assets/www/models/
  # The Nastaliq reader (loaded only when its toggle is turned on).
  cp "$MODEL_DIR/nastaliq/rec.onnx"      assets/www/models/nastaliq-rec.onnx
  cp "$MODEL_DIR/nastaliq/rec.dict.txt"  assets/www/models/nastaliq-rec.dict.txt
  cp "$MODEL_DIR/nastaliq/rec.json"      assets/www/models/nastaliq-rec.json
  cp "$UPSTREAM/LICENSE" "$UPSTREAM/NOTICE" assets/www/
fi
test -f assets/www/models/rec.onnx
test -f assets/www/vendor/ort-wasm-simd-threaded.wasm
du -sh assets/www

# Launcher icon PNGs are generated, not kept in the repository.
if [ ! -f app/res/mipmap-xxxhdpi/ic_launcher.png ]; then
  python3 tools/make_icons.py
fi

# Resources + manifest + assets -> unsigned APK
"$BT/aapt2" compile --dir app/res -o build/compiled.zip
"$BT/aapt2" link -o build/unsigned.apk \
  -I "$ANDROID_JAR" \
  --manifest app/AndroidManifest.xml \
  -A assets \
  --min-sdk-version 24 --target-sdk-version 34 \
  --version-code 3 --version-name 1.2 \
  build/compiled.zip

# Java -> class -> dex
rm -rf build/classes build/dex && mkdir -p build/classes build/dex
javac -source 8 -target 8 -encoding UTF-8 -cp "$ANDROID_JAR" \
  -d build/classes app/src/ir/kani/khatkhan/*.java
"$BT/d8" --lib "$ANDROID_JAR" --min-api 24 --output build/dex \
  build/classes/ir/kani/khatkhan/*.class
(cd build/dex && zip -q ../unsigned.apk classes.dex)

"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk
if [ ! -f debug.keystore ]; then
  keytool -genkeypair -keystore debug.keystore -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Kani,C=IR"
fi
"$BT/apksigner" sign --ks debug.keystore --ks-pass pass:android --key-pass pass:android \
  --v4-signing-enabled false \
  --out "$OUT_DIR/khatkhan-android.apk" build/aligned.apk
rm -f "$OUT_DIR/khatkhan-android.apk.idsig"
cp README.txt "$OUT_DIR/README.txt"

"$BT/apksigner" verify --verbose "$OUT_DIR/khatkhan-android.apk"
"$BT/aapt2" dump badging "$OUT_DIR/khatkhan-android.apk" > build/badging.txt
head -12 build/badging.txt
grep -i permission build/badging.txt || echo "permissions: none"
unzip -l "$OUT_DIR/khatkhan-android.apk" > build/contents.txt
grep -E "classes.dex|rec.onnx|det.onnx|ort-wasm.*wasm|index.html" build/contents.txt
ls -lh "$OUT_DIR/khatkhan-android.apk"
