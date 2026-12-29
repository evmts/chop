/**
 * Tab bar component — horizontal row of numbered tabs.
 *
 * Uses @opentui/core renderables. Active tab is highlighted
 * with Dracula `currentLine` background and `foreground` text.
 * Inactive tabs use `comment` color.
 */

import type { BoxRenderable, TextRenderable } from "@opentui/core"
import { getOpenTui } from "../opentui.js"
import { TABS } from "../tabs.js"
import { DRACULA } from "../theme.js"

/** Handle returned by createTabBar for updating active tab. */
export interface TabBarHandle {
	/** Re-render tab bar to reflect a new active tab index. */
	readonly update: (activeTab: number) => void
	/** The root box renderable (for layout composition). */
	readonly container: BoxRenderable
}

/**
 * Create a tab bar with compact labels for narrow terminals.
 *
 * @param renderer - The OpenTUI render context (CliRenderer)
 * @returns A handle with `update(activeTab)` and `container` for composition.
 */
export const createTabBar = (renderer: import("@opentui/core").CliRenderer): TabBarHandle => {
	const { BoxRenderable: Box, TextRenderable: Text } = getOpenTui()

	const container = new Box(renderer, {
		width: "100%",
		height: 1,
		flexShrink: 0,
		flexDirection: "row",
		backgroundColor: DRACULA.background,
	})

	const tabTexts: TextRenderable[] = []

	for (const tab of TABS) {
		const text = new Text(renderer, {
			content: tab.key,
			fg: DRACULA.comment,
			truncate: true,
			wrapMode: "none",
		})
		tabTexts.push(text)
		container.add(text)
	}

	const compact = TABS.map(({ shortName }) =>
		shortName === "History" ? "Hist" : shortName === "Accounts" ? "Accts" : shortName,
	)
	const fullWidth = TABS.reduce((sum, tab) => sum + tab.shortName.length + 4, 0)
	const compactWidth = compact.reduce((sum, name) => sum + name.length + 3, 0)
	let selected = 0
	const update = (activeTab: number): void => {
		selected = activeTab
		const width = container.width
		for (let i = 0; i < tabTexts.length; i++) {
			const text = tabTexts[i]
			const tab = TABS[i]
			if (!text || !tab) continue
			const active = i === activeTab
			const label = width >= fullWidth ? tab.shortName : compact[i]
			const showLabel = active || width >= compactWidth
			text.fg = active ? DRACULA.foreground : DRACULA.comment
			text.bg = active ? DRACULA.currentLine : DRACULA.background
			text.content = `${active ? "▸" : " "}${tab.key}${showLabel ? `:${label}` : ""}${width >= fullWidth ? " " : ""}`
		}
	}

	container.onSizeChange = () => update(selected)
	update(0)

	return { update, container }
}
