/** Bottom bar showing the most recent dashboard snapshot and a help hint. */
import type { BoxRenderable, CliRenderer } from "@opentui/core"
import { getOpenTui } from "../opentui.js"
import { DRACULA } from "../theme.js"
import type { DashboardData } from "../views/dashboard-data.js"
import { formatWei } from "../views/dashboard-format.js"

export interface StatusBarHandle {
	readonly container: BoxRenderable
	readonly update: (data?: DashboardData) => void
}

export const createStatusBar = (renderer: CliRenderer): StatusBarHandle => {
	const { BoxRenderable: Box, TextRenderable: Text } = getOpenTui()
	const container = new Box(renderer, {
		width: "100%",
		height: 1,
		flexShrink: 0,
		flexDirection: "row",
		backgroundColor: DRACULA.currentLine,
	})
	const statusText = new Text(renderer, {
		fg: DRACULA.foreground,
		bg: DRACULA.currentLine,
		wrapMode: "none",
		truncate: true,
		flexGrow: 1,
	})
	container.add(statusText)
	const hint = " ?=help "
	container.add(
		new Text(renderer, {
			content: hint,
			fg: DRACULA.foreground,
			bg: DRACULA.currentLine,
			flexShrink: 0,
		}),
	)

	let snapshot: DashboardData | undefined
	const render = () => {
		if (!snapshot) {
			statusText.content = " Chain data unavailable"
			return
		}
		const { chainId, blockNumber, gasPrice } = snapshot.chainInfo
		const count = snapshot.accounts.length
		const chain = ` Chain ${chainId} │ #${blockNumber}`
		const full = `${chain} │ Gas ${formatWei(gasPrice)} │ ${count} account${count === 1 ? "" : "s"}`
		statusText.content = full.length + hint.length <= container.width ? full : chain
	}
	container.onSizeChange = render
	const update = (data?: DashboardData) => {
		snapshot = data
		render()
	}
	render()
	return { container, update }
}
