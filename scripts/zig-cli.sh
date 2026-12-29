#!/bin/sh
# Build the experimental command dispatcher independently of the TUI.
set -eu
mode=${1:-}
case "$mode" in
    build|test) shift ;;
    *) echo "Usage: sh scripts/zig-cli.sh build|test [Zig options]" >&2; exit 2 ;;
esac
if ! test -f voltaire/src/primitives/root.zig; then
    echo "Populate the pinned Voltaire tree first. See CONTRIBUTING.md." >&2
    exit 1
fi

compile() {
    action=$1
    root=$2
    shift 2
    zig "$action" "$@" --dep primitives --dep crypto -Mroot="src/cli/$root.zig" \
        --dep crypto -Mprimitives=voltaire/src/primitives/root.zig \
        --dep primitives -Mcrypto=voltaire/src/crypto/root.zig
}

if test "$mode" = build; then
    mkdir -p zig-out/bin
    compile build-exe main -femit-bin=zig-out/bin/chop-native "$@"
    exit 0
fi

zig fmt --check src/cli/main.zig src/cli/commands/abi.zig src/cli/abi_test.zig
compile test abi_test "$@"

# Exercise argument parsing, exit codes and both output streams.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
compile build-exe main -femit-bin="$tmp/chop-native" "$@"
word=$(printf '%064d' 1)
"$tmp/chop-native" abi-encode '(bool)' true >"$tmp/out" 2>"$tmp/err"
printf '0x%s\n' "$word" | cmp - "$tmp/out"
test ! -s "$tmp/err"
"$tmp/chop-native" ad '(bool)' "0x$word" --json >"$tmp/out" 2>"$tmp/err"
printf '%s\n' '{"result":["true"]}' | cmp - "$tmp/out"
test ! -s "$tmp/err"
"$tmp/chop-native" -j cd 'totalSupply()(uint256)' >"$tmp/out" 2>"$tmp/err"
printf '%s\n' '{"calldata":"0x18160ddd"}' | cmp - "$tmp/out"
test ! -s "$tmp/err"
status=0
"$tmp/chop-native" ae '(int8)' 128 >"$tmp/out" 2>"$tmp/err" || status=$?
test "$status" -eq 1
test ! -s "$tmp/out"
printf '%s\n' 'error: error.InvalidNumber' | cmp - "$tmp/err"
