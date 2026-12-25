#!/bin/sh
# Builds evm.wasm next to this script. Needs clang with the wasm32 target and wasm-ld.
set -eu
cd "$(dirname "$0")"
"${CC:-clang}" --target=wasm32 -O3 -nostdlib -ffreestanding -fno-strict-aliasing -mbulk-memory -msimd128 \
	-Wall -Wextra -Wno-unused-parameter \
	-Wl,--no-entry -Wl,--max-memory=4294901760 -Wl,-z,stack-size=65536 \
	-o evm.wasm evm.c
wc -c evm.wasm
