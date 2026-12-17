#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sdk="$(cd ../../../offline-protocol-sdk && pwd)"
mkdir -p build/sdk/offline_protocol_sdk
if [[ ! -x .venv/bin/python ]]; then uv venv --python 3.12 .venv; fi
uv pip sync --python .venv/bin/python requirements.txt
(cd "$sdk" && cargo build --release --locked -p offline-protocol-uniffi --features webrtc-direct)
rsync -a --delete --exclude '__pycache__' --exclude '*.dylib' "$sdk/bindings/python/offline_protocol_sdk/" build/sdk/offline_protocol_sdk/
# Prefer the prelinked dylib when the host loader accepts it.
cp "$sdk/target/release/liboffline_protocol_uniffi.dylib" build/sdk/offline_protocol_sdk/libuniffi.dylib
if ! .venv/bin/python -c 'import ctypes; ctypes.CDLL("build/sdk/offline_protocol_sdk/libuniffi.dylib")' 2>/dev/null; then
  bash link.sh
fi
export PYTHONPATH="$PWD/build/sdk"
.venv/bin/python -c 'from offline_protocol_sdk import OfflineProtocol; assert OfflineProtocol.create_device_link_code'
.venv/bin/python -m PyInstaller --noconfirm --onedir --name SuiteEngine \
  --distpath build/helper --workpath build/freeze --specpath build \
  --add-binary "$PWD/build/sdk/offline_protocol_sdk/libuniffi.dylib:offline_protocol_sdk" \
  --collect-all zeroconf --collect-submodules bleak.backends.corebluetooth \
  --collect-submodules bless.backends.corebluetooth --collect-submodules ifaddr \
  "$PWD/engine.py"
