#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPS_DIR="$REPO_ROOT/.deps/models"
MODELS_DIR="$REPO_ROOT/models"

mkdir -p "$DEPS_DIR" "$MODELS_DIR"

# Read deps.lock.json
LOCK_FILE="$REPO_ROOT/deps.lock.json"

clone_model() {
    local name="$1"
    local repo="$2"
    local commit="$3"
    local dest="$DEPS_DIR/$name"
    
    if [ ! -d "$dest/.git" ]; then
        echo "Cloning $name..."
        GIT_LFS_SKIP_SMUDGE=1 git clone --filter=blob:none --no-checkout "$repo" "$dest"
    fi
    
    git -C "$dest" remote set-url origin "$repo"
    git -C "$dest" fetch --depth 1 origin "$commit"
    git -C "$dest" checkout --detach --force "$commit"
    
    local actual
    actual=$(git -C "$dest" rev-parse HEAD)
    if [ "$actual" != "$commit" ]; then
        echo "ERROR: revision mismatch for $name: expected $commit, got $actual"
        exit 1
    fi
}

pull_lfs_files() {
    local dest="$1"
    shift
    local include_patterns=("$@")
    
    if [ ${#include_patterns[@]} -gt 0 ]; then
        local include_arg
        include_arg=$(IFS=','; echo "${include_patterns[*]}")
        git -C "$dest" lfs pull --include="$include_arg" --exclude=""
    else
        git -C "$dest" lfs pull
    fi
}

sha256_file() {
    shasum -a 256 "$1" | awk '{print $1}'
}

# ---- Download Offline Model ----
echo "=== Downloading offline model ==="
OFFLINE_COMMIT=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['offline']['commit'])")
OFFLINE_REPO=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['offline']['repo'])")
clone_model "offline" "$OFFLINE_REPO" "$OFFLINE_COMMIT"
pull_lfs_files "$DEPS_DIR/offline" "am.mvn" "config.yaml" "model_quant.onnx" "tokens.json"

# Copy offline model files
mkdir -p "$MODELS_DIR/offline"
for f in am.mvn config.yaml model_quant.onnx tokens.json; do
    cp "$DEPS_DIR/offline/$f" "$MODELS_DIR/offline/$f"
done

# ---- Download Online Model ----
echo "=== Downloading online model ==="
ONLINE_COMMIT=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['online']['commit'])")
ONLINE_REPO=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['online']['repo'])")
clone_model "online" "$ONLINE_REPO" "$ONLINE_COMMIT"
pull_lfs_files "$DEPS_DIR/online" "am.mvn" "config.yaml" "model_quant.onnx" "decoder_quant.onnx" "tokens.json"

mkdir -p "$MODELS_DIR/online"
for f in am.mvn config.yaml model_quant.onnx decoder_quant.onnx tokens.json; do
    cp "$DEPS_DIR/online/$f" "$MODELS_DIR/online/$f"
done

# ---- Download VAD Model ----
echo "=== Downloading VAD model ==="
VAD_COMMIT=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['vad']['commit'])")
VAD_REPO=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['vad']['repo'])")
clone_model "vad" "$VAD_REPO" "$VAD_COMMIT"
pull_lfs_files "$DEPS_DIR/vad" "am.mvn" "config.yaml" "model_quant.onnx"

mkdir -p "$MODELS_DIR/vad"
for f in am.mvn config.yaml model_quant.onnx; do
    cp "$DEPS_DIR/vad/$f" "$MODELS_DIR/vad/$f"
done

# ---- Download Punc Model ----
echo "=== Downloading punc model ==="
PUNC_COMMIT=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['punc']['commit'])")
PUNC_REPO=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['punc']['repo'])")
clone_model "punc" "$PUNC_REPO" "$PUNC_COMMIT"
pull_lfs_files "$DEPS_DIR/punc" "config.yaml" "model_quant.onnx" "tokens.json"

mkdir -p "$MODELS_DIR/punc"
for f in config.yaml model_quant.onnx tokens.json; do
    cp "$DEPS_DIR/punc/$f" "$MODELS_DIR/punc/$f"
done

# ---- Download Punc-Online Model ----
echo "=== Downloading punc-online model ==="
PUNC_ONLINE_COMMIT=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['punc-online']['commit'])")
PUNC_ONLINE_REPO=$(python3 -c "import json; print(json.load(open('$LOCK_FILE'))['models']['punc-online']['repo'])")
clone_model "punc-online" "$PUNC_ONLINE_REPO" "$PUNC_ONLINE_COMMIT"
pull_lfs_files "$DEPS_DIR/punc-online" "config.yaml" "model_quant.onnx" "tokens.json"

mkdir -p "$MODELS_DIR/punc-online"
for f in config.yaml model_quant.onnx tokens.json; do
    cp "$DEPS_DIR/punc-online/$f" "$MODELS_DIR/punc-online/$f"
done

echo ""
echo "=== Models downloaded to $MODELS_DIR ==="
echo "Files:"
find "$MODELS_DIR" -type f | sort

# Generate manifest
echo "=== Generating manifest ==="
python3 << 'PYEOF'
import json, os, hashlib, datetime

models_dir = os.environ.get('MODELS_DIR', '')
if not models_dir:
    models_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'models')
    models_dir = os.path.abspath(models_dir)

files = []
for root, dirs, filenames in os.walk(models_dir):
    for fn in sorted(filenames):
        if fn == 'manifest.json':
            continue
        full = os.path.join(root, fn)
        rel = os.path.relpath(full, models_dir)
        component = rel.split('/')[0]
        
        with open(full, 'rb') as f:
            data = f.read()
        
        sha = hashlib.sha256(data).hexdigest()
        
        precision = 'int8' if fn.endswith('_quant.onnx') else 'metadata'
        
        files.append({
            'component': component,
            'path': rel,
            'bytes': len(data),
            'sha256': sha,
            'precision': precision,
        })

manifest = {
    'schema_version': 1,
    'generated_utc': datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z',
    'files': files,
}

manifest_path = os.path.join(models_dir, 'manifest.json')
with open(manifest_path, 'w', encoding='utf-8') as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)

print(f'Manifest written: {manifest_path}')
print(f'Total files: {len(files)}')
PYEOF

echo ""
echo "=== Done! ==="
