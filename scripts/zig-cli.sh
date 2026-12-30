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

zig fmt --check src/cli/main.zig src/cli/commands/abi.zig src/cli/abi.test.zig
compile test abi.test "$@"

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

"$tmp/chop-native" calldata-decode 'totalSupply()(uint256)' 0x18160ddd >"$tmp/out" 2>"$tmp/err"
printf '%s\n' 'totalSupply()' | cmp - "$tmp/out"
test ! -s "$tmp/err"
"$tmp/chop-native" cdd 'totalSupply()' 0x18160ddd --json >"$tmp/out" 2>"$tmp/err"
printf '%s\n' '{"name":"totalSupply","args":[]}' | cmp - "$tmp/out"
test ! -s "$tmp/err"
status=0
"$tmp/chop-native" cdd 'totalSupply()' 0x18160dde >"$tmp/out" 2>"$tmp/err" || status=$?
test "$status" -eq 1
test ! -s "$tmp/out"
printf '%s\n' 'error: error.SelectorMismatch' | cmp - "$tmp/err"

call=$("$tmp/chop-native" calldata 'f(int256)' -1)
"$tmp/chop-native" cdd 'f(int)' "$call" --json >"$tmp/out" 2>"$tmp/err"
printf '%s\n' '{"name":"f","args":["-1"]}' | cmp - "$tmp/out"
test ! -s "$tmp/err"
status=0
"$tmp/chop-native" cdd 'f(int)' >"$tmp/out" 2>"$tmp/err" || status=$?
test "$status" -eq 1
test ! -s "$tmp/out"
printf '%s\n' 'Usage: chop calldata-decode <signature> <data>' 'error: error.MissingArgument' | cmp - "$tmp/err"
