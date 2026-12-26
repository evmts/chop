Source demos/theme.tape
Set Height 800
Output demos/tui-navigation.gif

# TUI Navigation
# Start the interactive TUI and navigate through tabs

Sleep 500ms

Type "bun run bin/chop.ts"
Enter
Sleep 5s

# Switch between tabs using number keys
Type "2"
Sleep 2s

Type "3"
Sleep 2s

Type "4"
Sleep 2s

Type "1"
Sleep 2s

# Show help overlay
Type "?"
Sleep 3s

# Dismiss help and quit
Escape
Sleep 500ms
Type "q"
Sleep 2s
