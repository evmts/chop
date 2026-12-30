//! Exercise the real CLI handlers without linking the TUI and EVM.
const std = @import("std");
const cli = @import("mod.zig");
const abi = cli.commands.abi;
const Text = []const u8;
const address = "0x1111111111111111111111111111111111111111";
const addr_word = "0" ** 24 ++ address[2..];
const zero = "0" ** 64;
const one = "0" ** 63 ++ "1";
const ff = "f" ** 64;
const word_42 = "0" ** 62 ++ "2a";
const transfer = "0xa9059cbb" ++ addr_word ++ word_42;
const Output = cli.OutputFormat;

/// A rejected request must fail for the expected reason without writing stdout.
fn check(comptime run: anytype, format: Output, args: []const Text, expected: anyerror!Text) !void {
    const a = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const out = try tmp.dir.createFile("out", .{ .read = true });
    defer out.close();
    const err = try tmp.dir.createFile("err", .{});
    defer err.close();
    var ctx = cli.Context{ .allocator = a, .stdout = out, .stderr = err, .format = format };
    const result = run(&ctx, args);
    try out.seekTo(0);
    const actual = try out.readToEndAlloc(a, 128 * 1024);
    defer a.free(actual);
    if (expected) |text| {
        try result;
        try std.testing.expectEqualStrings(text, actual);
        try std.testing.expectEqual(0, try err.getEndPos());
    } else |e| {
        try std.testing.expectError(e, result);
        try std.testing.expectEqualStrings("", actual);
    }
}

test "one, two, four and zero arguments preserve the declared types and order" {
    try check(abi.encode, .text, &.{ "(uint256)", "42" }, "0x" ++ word_42 ++ "\n");
    try check(abi.encode, .text, &.{ "(uint8,bool)", "0x2a", "true" }, "0x" ++ word_42 ++ one ++ "\n");
    try check(abi.encode, .json, &.{ "f(address,uint8,int8,bool)", address, "42", "-1", "0" }, "{\"encoded\":\"0x" ++ addr_word ++ word_42 ++ ff ++ zero ++ "\"}\n");
    try check(abi.encode, .text, &.{"f()"}, "0x\n");
    try check(abi.decode, .json, &.{ "f()", "0x" }, "{\"result\":[]}\n");
}

test "calldata selector uses the name and canonical input types alone" {
    try check(abi.calldata, .text, &.{ "transfer(address,uint256)", address, "42" }, transfer ++ "\n");
    try check(abi.calldata, .json, &.{ " transfer(address, uint)(bool) ", address, "42" }, "{\"calldata\":\"" ++ transfer ++ "\"}\n");
    try check(abi.calldata, .text, &.{"totalSupply()"}, "0x18160ddd\n");
    try check(abi.calldata, .text, &.{ "(address)", address }, error.MissingFunctionName);
}

test "malformed signatures, unsupported types and argument count mismatches fail closed" {
    for ([_]Text{ "(invalidType999)", "(address,)", "(,address)", "(address)(unknown)", "((address))", "(address owner)", "(uint24)", "(bytes20)" }) |bad|
        try check(abi.encode, .text, &.{ bad, address }, error.InvalidAbiType);
    for ([_]Text{ "f(address)junk", "f(address", "f(address)()()", "f(", "no_parens" }) |bad|
        try check(abi.encode, .text, &.{ bad, address }, error.InvalidSignature);
    try check(abi.encode, .text, &.{ "1x(address)", address }, error.InvalidName);
    try check(abi.encode, .text, &.{ "(address[])", address }, error.UnsupportedAbiType);
    try check(abi.encode, .text, &.{ "f(address,uint8,uint8,uint8)", address, "1" }, error.ArgCountMismatch);
    try check(abi.encode, .text, &.{ "f(uint8)", "1", "2" }, error.ArgCountMismatch);
    try check(abi.decode, .text, &.{ "f()", "0x", "ignored" }, error.ArgCountMismatch);
}

test "booleans, address size, fixed bytes and integer ranges are checked" {
    for ([_]Text{ "256", "-1", "0x100", "", "1_0" }) |bad|
        try check(abi.encode, .text, &.{ "(address,uint8)", address, bad }, error.InvalidNumber);
    for ([_]Text{ "-129", "128" }) |bad|
        try check(abi.encode, .text, &.{ "(int8)", bad }, error.InvalidNumber);
    try check(abi.encode, .text, &.{ "(address,bool)", address, "2" }, error.InvalidBoolean);
    try check(abi.encode, .text, &.{ "(address)", "0x1111" }, error.InvalidAddress);
    try check(abi.encode, .text, &.{ "(address,bytes32)", address, "0x01" }, error.InvalidLength);
    try check(abi.encode, .text, &.{ "(bytes4)", "0xabcdef01" }, "0xabcdef01" ++ "0" ** 56 ++ "\n");
    try check(abi.encode, .text, &.{ "(int8,int)", "-128", "-1" }, "0x" ++ "f" ** 62 ++ "80" ++ ff ++ "\n");
}

test "decode outputs if present, otherwise inputs, preserving integer precision" {
    try check(abi.decode, .text, &.{ "balanceOf(address)(uint256)", "0x" ++ word_42 }, "42\n");
    try check(abi.decode, .text, &.{ "f(uint8)()", "0x" ++ word_42 }, "42\n");
    try check(abi.decode, .json, &.{ "(bool,address,int8,int256)", "0x" ++ one ++ addr_word ++ ff ++ ff }, "{\"result\":[\"true\",\"" ++ address ++ "\",\"-1\",\"-1\"]}\n");
    try check(abi.decode, .text, &.{ "(uint256)", "0x" ++ ff }, "115792089237316195423570985008687907853269984665640564039457584007913129639935\n");
}

test "strings and bytes occupy separate dynamic tails and JSON escapes strings" {
    const data = "0x" ++ "0" ** 62 ++ "40" ++ "0" ** 62 ++ "80" ++
        "0" ** 63 ++ "3" ++ "61220a" ++ "0" ** 58 ++
        "0" ** 63 ++ "2" ++ "00ff" ++ "0" ** 60;
    try check(abi.encode, .text, &.{ "(string,bytes)", "a\"\n", "0x00ff" }, data ++ "\n");
    try check(abi.decode, .json, &.{ "(string,bytes)", data }, "{\"result\":[\"a\\\"\\n\",\"0x00ff\"]}\n");
    const large = "q" ** 5000;
    const long_data = "0x" ++ "0" ** 62 ++ "20" ++ "0" ** 60 ++ "1388" ++ "71" ** 5000 ++ "0" ** 48;
    try check(abi.decode, .text, &.{ "(string)", long_data }, large ++ "\n");
}

test "empty and word-sized bytes do not add extra padding" {
    const offset = "0" ** 62 ++ "20";
    const empty = "0x" ++ offset ++ zero;
    const full = "0x" ++ offset ++ offset ++ ff;
    try check(abi.encode, .text, &.{ "(bytes)", "0x" }, empty ++ "\n");
    try check(abi.decode, .text, &.{ "(bytes)", empty }, "0x\n");
    try check(abi.encode, .text, &.{ "(bytes)", "0x" ++ ff }, full ++ "\n");
    try check(abi.decode, .text, &.{ "(bytes)", full }, "0x" ++ ff ++ "\n");
}

test "reject truncated, noncanonical and trailing data before emitting any values" {
    for ([_]Text{ "0x", "0x00" }) |bad|
        try check(abi.decode, .json, &.{ "(bool)", bad }, error.InvalidAbiData);
    for ([_]Text{ "0xzz", "0x0" }) |bad|
        try check(abi.decode, .json, &.{ "(bool)", bad }, error.InvalidHex);
    for ([_]Text{ "0x" ++ ff, "0x" ++ word_42, "0x" ++ "1" ** 63 ++ "0" }) |bad|
        try check(abi.decode, .json, &.{ "(bool)", bad }, error.NonCanonicalData);
    try check(abi.decode, .json, &.{ "(bool)", "0x" ++ one ++ zero }, error.TrailingAbiData);
    const offset = "0" ** 62 ++ "20";
    const second = "0" ** 62 ++ "40";
    for ([_]Text{ "0x" ++ zero, "0x" ++ ff, "0x" ++ offset, "0x" ++ second ++ zero ++ zero }) |bad|
        try check(abi.decode, .text, &.{ "(bytes)", bad }, error.InvalidAbiOffset);
    try check(abi.decode, .text, &.{ "(bytes,string)", "0x" ++ second ++ second ++ zero }, error.InvalidAbiOffset);
    for ([_]Text{ "0x" ++ offset ++ ff, "0x" ++ offset ++ one }) |bad|
        try check(abi.decode, .text, &.{ "(bytes)", bad }, error.InvalidAbiLength);
    try check(abi.decode, .text, &.{ "(bytes)", "0x" ++ offset ++ one ++ ff }, error.NonCanonicalData);
    try check(abi.decode, .json, &.{ "(string)", "0x" ++ offset ++ one ++ "ff" ++ "0" ** 62 }, error.InvalidUtf8);
    try check(abi.decode, .text, &.{ "(uint8)", "0x" ++ ff }, error.NonCanonicalData);
    try check(abi.decode, .text, &.{ "(int8)", "0x" ++ "0" ** 62 ++ "ff" }, error.NonCanonicalData);
}

test "calldata-decode checks the selector and reads inputs even when outputs are present" {
    const signature = "transfer(address,uint256)";
    try check(abi.calldataDecode, .text, &.{ " transfer(address, uint)(bool) ", transfer }, signature ++ "\n" ++ address ++ "\n42\n");
    try check(abi.calldataDecode, .json, &.{ signature, transfer }, "{\"name\":\"transfer\",\"args\":[\"" ++ address ++ "\",\"42\"]}\n");
    try check(abi.calldataDecode, .text, &.{ "totalSupply()(uint256)", "18160DDD" }, "totalSupply()\n");
    try check(abi.calldataDecode, .json, &.{ "totalSupply()", "0x18160ddd" }, "{\"name\":\"totalSupply\",\"args\":[]}\n");
}

test "calldata dynamic offsets start after the selector" {
    const offset = "0" ** 62 ++ "20";
    const payload = "0x368b8772" ++ offset ++ "0" ** 63 ++ "3" ++ "61220a" ++ "0" ** 58;
    try check(abi.calldataDecode, .json, &.{ "setMessage(string)", payload }, "{\"name\":\"setMessage\",\"args\":[\"a\\\"\\n\"]}\n");
    try check(abi.calldataDecode, .text, &.{ "setMessage(string)", "0x368b8772" ++ zero ++ zero }, error.InvalidAbiOffset);
    try check(abi.calldataDecode, .json, &.{ "setMessage(string)", "0x368b8772" ++ offset ++ one ++ "ff" ++ "0" ** 62 }, error.InvalidUtf8);
}

test "invalid calldata fails before printing the signature or any arguments" {
    try check(abi.calldataDecode, .text, &.{"totalSupply()"}, error.MissingArgument);
    try check(abi.calldataDecode, .text, &.{ "totalSupply()", "0x18160ddd", "extra" }, error.ArgCountMismatch);
    try check(abi.calldataDecode, .text, &.{ "(address,uint256)", transfer }, error.MissingFunctionName);
    try check(abi.calldataDecode, .json, &.{ "totalSupply()", "0x18160dd" }, error.InvalidHex);
    for ([_]Text{ "0x", "0x18", "0x1816", "0x18160d" }) |short|
        try check(abi.calldataDecode, .text, &.{ "totalSupply()", short }, error.MissingSelector);
    try check(abi.calldataDecode, .json, &.{ "approve(address,uint256)", transfer }, error.SelectorMismatch);
    try check(abi.calldataDecode, .text, &.{ "transfer(address,uint8)", transfer }, error.SelectorMismatch);
    try check(abi.calldataDecode, .json, &.{ "transfer(address,uint256)", "0xa9059cbb00" }, error.InvalidAbiData);
    try check(abi.calldataDecode, .text, &.{ "transfer(address,uint256)", "0xa9059cbb" ++ addr_word }, error.InvalidAbiData);
    try check(abi.calldataDecode, .text, &.{ "totalSupply()", "0x18160ddd" ++ zero }, error.TrailingAbiData);
}
