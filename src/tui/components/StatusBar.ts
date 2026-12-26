import type { BoxRenderable } from "@opentui/core"
import { getOpenTui } from "../opentui.js"
import { DRACULA } from "../theme.js"
import type { DashboardData } from "../views/dashboard-data.js"

/** Handle returned by createStatusBar. */
export interface StatusBarHandle {
	/** The root box renderable (for layout composition). */
	readonly container: BoxRenderable
	readonly update: (data: DashboardData) => void
}

/**
 * Create a status bar with live chain info.
 *
 * Layout: single row at bottom with chain info and help hint.
 *
 * @param renderer - The OpenTUI render context (CliRenderer)
 * @returns A handle with `container` for composition.
 */
export const createStatusBar = (renderer: import("@opentui/core").CliRenderer): StatusBarHandle => {
	const { BoxRenderable: Box, TextRenderable: Text } = getOpenTui()

	const container = new Box(renderer, {
		width: "100%",
		height: 1,
		flexDirection: "row",
		backgroundColor: DRACULA.currentLine,
	})

	const statusText = new Text(renderer, {
		content: " Loading chain info…",
		fg: DRACULA.foreground,
		bg: DRACULA.currentLine,
		truncate: true,
		flexGrow: 1,
	})

	container.add(statusText)

	return {
		container,
		update: (data) => {
			statusText.content = formatStatus(data)
		},
	}
}

export const formatStatus = ({ accounts, chainInfo }: DashboardData): string => {
	const { chainId, blockNumber, gasPrice, miningMode } = chainInfo
	const fraction = (gasPrice % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "")
	const gwei = `${gasPrice / 1_000_000_000n}${fraction ? `.${fraction}` : ""}`
	return ` Chain ${chainId} │ #${blockNumber} │ ${gwei} gwei │ ${accounts.length} accounts │ ${miningMode} │ ?=help `
}
