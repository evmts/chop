/**
 * Pure TUI state management — reducer + key-to-action mapping.
 *
 * Extracted from the TUI render loop for testability.
 * No OpenTUI dependency — runs in any JS runtime.
 */

import { TAB_COUNT } from "./tabs.js"

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Immutable TUI state. */
export interface TuiState {
	/** Index of the active tab (0..8). */
	readonly activeTab: number
	/** Whether the help overlay is visible. */
	readonly helpVisible: boolean
}

/** Default state — Dashboard tab, help hidden. */
export const initialState: TuiState = { activeTab: 0, helpVisible: false }

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Discriminated union of all TUI actions. */
export type TuiAction =
	| { readonly _tag: "SetTab"; readonly tab: number }
	| { readonly _tag: "ToggleHelp" }
	| { readonly _tag: "Quit" }
	| { readonly _tag: "ViewKey"; readonly key: string }

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

/**
 * Pure state reducer.
 *
 * Returns a new state for the given action.
 * `Quit` is a signal — it returns state unchanged (the caller handles exit).
 * `ViewKey` is a pass-through — the App dispatches it to the active view.
 */
export const reduce = (state: TuiState, action: TuiAction): TuiState => {
	switch (action._tag) {
		case "SetTab":
			return { ...state, activeTab: action.tab }
		case "ToggleHelp":
			return { ...state, helpVisible: !state.helpVisible }
		case "Quit":
			return state
		case "ViewKey":
			return state
	}
}

// ---------------------------------------------------------------------------
// Key Mapping
// ---------------------------------------------------------------------------

/** Keys that map to ViewKey actions (dispatched to the active view). */
const VIEW_KEYS = new Set([
	"j",
	"k",
	"return",
	"escape",
	"/",
	"f",
	"i",
	"m",
	"space",
	"d",
	"s",
	"h",
	"l",
	"x",
	"e",
	"g",
	"r",
])

/**
 * Maps a key name (from keyboard event) to a TuiAction, or `null` if unmapped.
 *
 * - "1".."9"          → SetTab(0..8)
 * - "?"               → ToggleHelp
 * - "q"               → Quit
 * - "j","k","return","escape","/" → ViewKey (dispatched to active view)
 *
 * While help is open, only Escape and ? are handled.
 * When `inputMode` is true (active view is capturing text input, e.g. filter),
 * **all** keys are forwarded as ViewKey — overriding Quit, ToggleHelp, and
 * SetTab so the view can receive typed characters, backspace, etc.
 */
export const keyToAction = (keyName: string, inputMode = false, helpVisible = false): TuiAction | null => {
	if (helpVisible) {
		return keyName === "escape" || keyName === "?" ? { _tag: "ToggleHelp" } : null
	}

	// Input mode: forward all keys to the active view
	if (inputMode) {
		return { _tag: "ViewKey", key: keyName }
	}

	if (keyName === "?") return { _tag: "ToggleHelp" }
	if (keyName === "q") return { _tag: "Quit" }

	// Use the same navigation actions for arrows and the corresponding letter keys.
	if (keyName === "down") return { _tag: "ViewKey", key: "j" }
	if (keyName === "up") return { _tag: "ViewKey", key: "k" }
	if (keyName === "left") return { _tag: "ViewKey", key: "h" }
	if (keyName === "right") return { _tag: "ViewKey", key: "l" }

	// View-specific keys (navigation, detail, filter)
	if (VIEW_KEYS.has(keyName)) {
		return { _tag: "ViewKey", key: keyName }
	}

	// Tab switching via number keys 1-9
	const num = Number(keyName)
	if (Number.isInteger(num) && num >= 1 && num <= TAB_COUNT) {
		return { _tag: "SetTab", tab: num - 1 }
	}

	return null
}
