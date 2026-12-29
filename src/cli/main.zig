//! Standalone entry point for the native dispatcher without the terminal UI.
const std = @import("std");
const cli = @import("mod.zig");

pub fn main() !u8 {
    var arena = std.heap.ArenaAllocator.init(std.heap.page_allocator);
    defer arena.deinit();
    const status = try cli.run(arena.allocator());
    if (status != 255) return status;

    // The combined application interprets 255 as a request for the TUI.
    try std.fs.File.stderr().writeAll("The standalone CLI has no terminal UI. Run chop-native --help for commands.\n");
    return 1;
}
