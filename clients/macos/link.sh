#!/bin/bash
set -euo pipefail
# Xcode 27 dyld rejects the 4-byte-aligned string pool emitted by some
# Rust cdylib builds. Link the same exports from Cargo's static archive.
sdk="$(cd ../../../offline-protocol-sdk && pwd)"
lib="$sdk/target/release/liboffline_protocol_uniffi"
nm -gUj "$lib.dylib" > build/exports.txt
xcrun swiftc -emit-library -target arm64-apple-macos14.0 -o build/sdk/offline_protocol_sdk/libuniffi.dylib \
  -Xlinker -all_load "$lib.a" -Xlinker -dead_strip \
  -Xlinker -exported_symbols_list -Xlinker "$PWD/build/exports.txt" \
  -Xlinker -install_name -Xlinker @rpath/libuniffi.dylib \
  -framework Security -framework Foundation -framework CryptoKit -lc++ -liconv
