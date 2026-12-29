#!/usr/bin/env bash
# One-time: fetch the upstream Khatkhan code + khatkhan-k8 models and build
# its browser vendor/models, so ./build.sh can bundle them into the APK.
# Needs git, node/npm, python3, curl. After this, builds are offline.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d upstream ]; then
  git clone --depth 1 https://github.com/RezaRoustaei/khatkhan.git upstream
fi

mkdir -p work
if [ ! -f work/model/rec.onnx ]; then
  curl -L --fail -o work/khatkhan-k8.zip \
    https://github.com/RezaRoustaei/khatkhan/releases/download/v1.0.0/khatkhan-k8.zip
  python3 - <<'PY'
import hashlib, json, pathlib, zipfile
rel = json.load(open('upstream/khatkhan/release.json'))
out = pathlib.Path('work/model')
with zipfile.ZipFile('work/khatkhan-k8.zip') as z:
    for name, want in rel['files'].items():
        data = z.read(name)
        assert len(data) == want['size'], name
        assert hashlib.sha256(data).hexdigest() == want['sha256'], name
        p = out / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
print('model files verified against release.json')
PY
fi

cd upstream/browser
npm ci --no-audit --no-fund
node build.mjs "$OLDPWD/work/model"
cd "$OLDPWD"
echo "done: now run  KHATKHAN_UPSTREAM=\$PWD/upstream ./build.sh"
