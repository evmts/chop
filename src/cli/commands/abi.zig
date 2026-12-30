//! Scalar ABI commands. Voltaire owns the binary format. Each command
//! owns a short-lived arena for parsed arguments, codec data and output.
const std = @import("std");
const primitives = @import("primitives");
const abi = primitives.AbiEncoding;
const cli = @import("../mod.zig");
const Context = cli.Context;
const Allocator = std.mem.Allocator;
const Text = []const u8;
const Type = abi.AbiType;
const Value = abi.AbiValue;
const trim = std.mem.trim;
const spaces = " \t\r\n";

const Signature = struct {
    name: Text,
    inputs: []const Type,
    outputs: []const Type,

    fn parse(a: Allocator, source: Text) !Signature {
        const s = trim(u8, source, spaces);
        const open = std.mem.indexOfScalar(u8, s, '(') orelse return error.InvalidSignature;
        const name = s[0..open];
        for (name, 0..) |c, i| {
            if (c != '_' and !std.ascii.isAlphabetic(c) and !(i > 0 and std.ascii.isDigit(c))) return error.InvalidName;
        }
        var rest = s[open..];
        const inputs = try group(a, &rest);
        const outputs = if (rest.len > 0) try group(a, &rest) else &.{};
        if (rest.len != 0) return error.InvalidSignature;
        return .{ .name = name, .inputs = inputs, .outputs = outputs };
    }

    fn canonical(self: Signature, a: Allocator) !Text {
        if (self.name.len == 0) return error.MissingFunctionName;
        return abi.createFunctionSignature(a, self.name, self.inputs);
    }

    // Only scalar types have a single, unambiguous comma-separated group.
    fn group(a: Allocator, rest: *Text) ![]const Type {
        if (rest.*[0] != '(') return error.InvalidSignature;
        const close = std.mem.indexOfScalar(u8, rest.*, ')') orelse return error.InvalidSignature;
        const body = trim(u8, rest.*[1..close], spaces);
        rest.* = rest.*[close + 1 ..];
        if (body.len == 0) return &.{};
        var types: std.ArrayList(Type) = .empty;
        var tokens = std.mem.splitScalar(u8, body, ',');
        while (tokens.next()) |token| {
            const t = trim(u8, token, spaces);
            const kind: Type = if (std.mem.eql(u8, t, "uint"))
                .uint256
            else if (std.mem.eql(u8, t, "int"))
                .int256
            else
                std.meta.stringToEnum(Type, t) orelse return error.InvalidAbiType;
            if (std.mem.indexOfScalar(u8, t, '[') != null) return error.UnsupportedAbiType;
            try types.append(a, kind);
        }
        return types.items;
    }
};

fn withoutPrefix(s: Text) Text {
    return if (s.len >= 2 and s[0] == '0' and (s[1] == 'x' or s[1] == 'X')) s[2..] else s;
}

fn readHex(a: Allocator, input: Text) ![]u8 {
    const digits = withoutPrefix(input);
    if (digits.len % 2 != 0) return error.InvalidHex;
    return std.fmt.hexToBytes(try a.alloc(u8, digits.len / 2), digits) catch return error.InvalidHex;
}

fn number(comptime T: type, s: Text) !T {
    if (s.len == 0 or std.mem.indexOfScalar(u8, s, '_') != null) return error.InvalidNumber;
    const digits = withoutPrefix(s);
    if (digits.len != s.len) {
        if (digits.len == 0 or !std.ascii.isHex(digits[0])) return error.InvalidNumber;
        return std.fmt.parseInt(T, digits, 16) catch return error.InvalidNumber;
    }
    return std.fmt.parseInt(T, s, 10) catch return error.InvalidNumber;
}

fn argument(a: Allocator, kind: Type, s: Text) !Value {
    return switch (kind) {
        inline .uint8, .uint16, .uint32, .uint64, .uint128, .uint256, .int8, .int16, .int32, .int64, .int128 => |k| blk: {
            const tag = @tagName(k);
            break :blk @unionInit(Value, tag, try number(@FieldType(Value, tag), s));
        },
        // The pinned codec does not implement int256. Its unsigned word
        // has the same bit representation, including the sign bit.
        .int256 => .{ .uint256 = @bitCast(try number(i256, s)) },
        .address => .{ .address = primitives.Address.fromHex(s) catch return error.InvalidAddress },
        .bool => if (std.mem.eql(u8, s, "true") or std.mem.eql(u8, s, "1"))
            .{ .bool = true }
        else if (std.mem.eql(u8, s, "false") or std.mem.eql(u8, s, "0"))
            .{ .bool = false }
        else
            error.InvalidBoolean,
        inline .bytes1, .bytes2, .bytes3, .bytes4, .bytes8, .bytes16, .bytes32 => |k| blk: {
            const tag = @tagName(k);
            var bytes: @FieldType(Value, tag) = undefined;
            const hex = withoutPrefix(s);
            if (hex.len != 2 * bytes.len) return error.InvalidLength;
            _ = std.fmt.hexToBytes(&bytes, hex) catch return error.InvalidHex;
            break :blk @unionInit(Value, tag, bytes);
        },
        .string => if (std.unicode.utf8ValidateSlice(s)) .{ .string = s } else error.InvalidUtf8,
        .bytes => .{ .bytes = try readHex(a, s) },
        else => error.UnsupportedAbiType,
    };
}

pub fn encode(ctx: *Context, args: []const Text) cli.CliError!void {
    return encodeCommand(ctx, args, false);
}

pub fn calldata(ctx: *Context, args: []const Text) cli.CliError!void {
    return encodeCommand(ctx, args, true);
}

fn encodeCommand(ctx: *Context, args: []const Text, with_selector: bool) !void {
    if (args.len == 0) {
        try ctx.err("Usage: chop {s} <signature> [args...]\n", .{if (with_selector) "calldata" else "abi-encode"});
        return error.MissingArgument;
    }

    var arena = std.heap.ArenaAllocator.init(ctx.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const sig = try Signature.parse(a, args[0]);
    const call = if (with_selector) try sig.canonical(a) else null;
    if (sig.inputs.len != args.len - 1) return error.ArgCountMismatch;

    const values = try a.alloc(Value, sig.inputs.len);
    for (values, sig.inputs, args[1..]) |*v, kind, arg| v.* = try argument(a, kind, arg);
    const data = try abi.encodeAbiParameters(a, values);
    const prefix = if (call) |signature|
        try std.fmt.allocPrint(a, "{x}", .{abi.computeSelector(signature)})
    else
        "";
    const line = if (ctx.format == .json)
        try std.fmt.allocPrint(a, "{{\"{s}\":\"0x{s}{x}\"}}\n", .{ if (with_selector) "calldata" else "encoded", prefix, data })
    else
        try std.fmt.allocPrint(a, "0x{s}{x}\n", .{ prefix, data });
    try ctx.stdout.writeAll(line);
}

/// Require disjoint, consecutive dynamic tails before Voltaire follows
/// offsets. This bounds the total decoded storage by the supplied data.
fn checkLayout(data: Text, types: []const Type) !void {
    if (data.len % 32 != 0 or types.len > data.len / 32) return error.InvalidAbiData;
    var tail = types.len * 32;
    for (types, 0..) |kind, i| {
        if (kind != .bytes and kind != .string) continue;
        const offset = std.mem.readInt(u256, data[i * 32 ..][0..32], .big);
        if (offset != tail or data.len - tail < 32) return error.InvalidAbiOffset;
        const size = std.mem.readInt(u256, data[tail..][0..32], .big);
        tail += 32;
        if (size > data.len - tail) return error.InvalidAbiLength;
        tail += std.mem.alignForward(usize, @intCast(size), 32);
    }
    if (tail != data.len) return error.TrailingAbiData;
}

fn formatValue(a: Allocator, kind: Type, value: Value) !Text {
    if (kind == .int256) return std.fmt.allocPrint(a, "{d}", .{@as(i256, @bitCast(value.uint256))});
    return switch (value) {
        inline .uint8, .uint16, .uint32, .uint64, .uint128, .uint256, .int8, .int16, .int32, .int64, .int128 => |n| try std.fmt.allocPrint(a, "{d}", .{n}),
        .bool => |b| if (b) "true" else "false",
        .address => |addr| try std.fmt.allocPrint(a, "0x{x}", .{addr.bytes}),
        .string => |s| s,
        inline .bytes, .bytes1, .bytes2, .bytes3, .bytes4, .bytes8, .bytes16, .bytes32 => |b| try std.fmt.allocPrint(a, "0x{x}", .{b}),
        else => error.UnsupportedAbiType,
    };
}

pub fn decode(ctx: *Context, args: []const Text) cli.CliError!void {
    return decodeCommand(ctx, args, false);
}

pub fn calldataDecode(ctx: *Context, args: []const Text) cli.CliError!void {
    return decodeCommand(ctx, args, true);
}

fn decodeCommand(ctx: *Context, args: []const Text, with_selector: bool) !void {
    if (args.len != 2) {
        try ctx.err("Usage: chop {s} <signature> <data>\n", .{if (with_selector) "calldata-decode" else "abi-decode"});
        return if (args.len < 2) error.MissingArgument else error.ArgCountMismatch;
    }

    var arena = std.heap.ArenaAllocator.init(ctx.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const sig = try Signature.parse(a, args[0]);
    const call = if (with_selector) try sig.canonical(a) else null;
    const types = if (with_selector or sig.outputs.len == 0) sig.inputs else sig.outputs;
    var data = try readHex(a, args[1]);
    if (call) |signature| {
        const selector = abi.computeSelector(signature);
        if (data.len < selector.len) return error.MissingSelector;
        if (!std.mem.eql(u8, data[0..selector.len], &selector)) return error.SelectorMismatch;
        // Dynamic offsets are relative to the first byte after the selector.
        data = data[selector.len..];
    }
    try checkLayout(data, types);

    const wire_types = try a.dupe(Type, types);
    for (wire_types) |*kind| {
        if (kind.* == .int256) kind.* = .uint256;
    }
    const values = try abi.decodeAbiParameters(a, data, wire_types);
    // The decoder accepts nonzero padding, truncated integers and noncanonical
    // booleans. Reject any input that cannot be reproduced byte for byte.
    if (!std.mem.eql(u8, data, try abi.encodeAbiParameters(a, values))) return error.NonCanonicalData;
    const fields = try a.alloc(Text, types.len);
    for (fields, types, values) |*field, kind, value| field.* = try formatValue(a, kind, value);

    if (ctx.format == .json) {
        const line = if (with_selector)
            try std.json.Stringify.valueAlloc(a, .{ .name = sig.name, .args = fields }, .{})
        else
            try std.json.Stringify.valueAlloc(a, .{ .result = fields }, .{});
        try ctx.stdout.writeAll(line);
        try ctx.stdout.writeAll("\n");
    } else {
        if (call) |signature| {
            try ctx.stdout.writeAll(signature);
            try ctx.stdout.writeAll("\n");
        }
        for (fields) |field| {
            try ctx.stdout.writeAll(field);
            try ctx.stdout.writeAll("\n");
        }
    }
}
