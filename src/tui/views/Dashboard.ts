/**
 * Dashboard view — a 2x2 grid of chain info, recent blocks, transactions
 * and accounts. Each record occupies one row, even on a short terminal.
 */

import type { BoxRenderable, CliRenderer, TextRenderable } from "@opentui/core"
import { getOpenTui } from "../opentui.js"
import { DRACULA, SEMANTIC } from "../theme.js"
import type { DashboardData } from "./dashboard-data.js"
import { formatGas, formatTimestamp, formatWei, truncateAddress, truncateHash } from "./dashboard-format.js"

export interface DashboardHandle {
	readonly container: BoxRenderable
	readonly update: (data: DashboardData) => void
}

const createPanel = (renderer: CliRenderer, title: string, width: `${number}%`) => {
	const { BoxRenderable: Box } = getOpenTui()
	const panel = new Box(renderer, {
		width,
		title: ` ${title} `,
		titleColor: DRACULA.cyan,
		flexDirection: "column",
		borderStyle: "rounded",
		borderColor: DRACULA.comment,
		backgroundColor: DRACULA.background,
		paddingLeft: 1,
		paddingRight: 1,
	})

	// Only clip the tail of a list. Never shrink individual records to zero
	// height or draw over the border when the terminal is short.
	const body = new Box(renderer, {
		flexDirection: "column",
		flexBasis: 0,
		flexGrow: 1,
		overflow: "hidden",
	})
	panel.add(body)
	const resize = (stacked: boolean) => {
		panel.width = stacked ? "100%" : width
		panel.height = stacked ? "50%" : "100%"
	}
	return { panel, body, resize }
}

const createTable = (
	renderer: CliRenderer,
	title: string,
	width: `${number}%`,
	columns: [label: string, width: number, minTableWidth?: number][],
	limit: number,
	color: string,
) => {
	const { BoxRenderable: Box, TextRenderable: Text } = getOpenTui()
	const { panel, body, resize } = createPanel(renderer, title, width)
	const rows: TextRenderable[][] = []
	const rowOptions = { flexDirection: "row", height: 1, flexShrink: 0, columnGap: 1 } as const
	const header = new Box(renderer, rowOptions)
	for (let index = 0; index <= limit; index++) {
		const row = index === 0 ? header : new Box(renderer, rowOptions)
		body.add(row)
		const cells = columns.map(([label, size], column) => {
			const cell = new Text(renderer, {
				content: index === 0 ? label : "",
				fg: index === 0 ? DRACULA.comment : color,
				width: size,
				wrapMode: "none",
				truncate: true,
				// Give spare space to amounts. Compress sender and destination
				// before the transaction hash, which identifies the row.
				flexGrow: column === columns.length - 1 ? 1 : 0,
				flexShrink: column === columns.length - 1 ? 0 : column === 0 && columns.length > 2 ? 0.1 : 1,
			})
			row.add(cell)
			return cell
		})
		rows.push(cells)
	}

	let count = 0
	const showCount = () => {
		const visible = Math.max(0, Math.min(body.height - Number(header.visible), limit))
		panel.bottomTitle = count > visible ? ` ${visible} of ${count} ` : ""
	}
	body.onSizeChange = () => {
		header.visible = body.height > 2
		for (const [column, [, , minimum]] of columns.entries()) {
			if (!minimum) continue
			for (const row of rows) {
				const cell = row[column]
				if (cell) cell.visible = body.width >= minimum
			}
		}
		showCount()
	}
	const update = (records: string[][]) => {
		count = records.length
		showCount()
		for (const [index, cells] of rows.entries()) {
			if (index === 0) continue
			for (const [column, cell] of cells.entries()) {
				cell.content = records[index - 1]?.[column] ?? ""
			}
		}
	}
	return { panel, resize, update }
}

export const createDashboard = (renderer: CliRenderer): DashboardHandle => {
	const { BoxRenderable: Box, TextRenderable: Text } = getOpenTui()
	const chain = createPanel(renderer, "Chain Info", "45%")
	const chainLines = [
		SEMANTIC.primary,
		DRACULA.purple,
		SEMANTIC.gas,
		SEMANTIC.gas,
		DRACULA.foreground,
		DRACULA.green,
	].map((fg) => {
		const line = new Text(renderer, { fg, height: 1, flexShrink: 0, wrapMode: "none", truncate: true })
		chain.body.add(line)
		return line
	})
	const blocks = createTable(
		renderer,
		"Recent Blocks",
		"55%",
		[
			["Block", 10],
			["Time", 10],
			["Txs", 5],
			["Gas Used", 8],
		],
		5,
		DRACULA.foreground,
	)
	const transactions = createTable(
		renderer,
		"Recent Transactions",
		"60%",
		[
			["Hash", 13],
			["From", 13, 39],
			["To", 13],
			["Value", 9],
		],
		10,
		DRACULA.foreground,
	)
	const accounts = createTable(
		renderer,
		"Accounts",
		"40%",
		[
			["Address", 13],
			["Balance", 13],
		],
		10,
		SEMANTIC.address,
	)

	const container = new Box(renderer, {
		width: "100%",
		flexBasis: 0,
		flexGrow: 1,
		flexDirection: "column",
		backgroundColor: DRACULA.background,
	})
	// Two border rows plus six chain fields above, a header and ten rows below.
	const topRow = new Box(renderer, { height: 8, minHeight: 6, flexGrow: 1, flexShrink: 1, flexDirection: "row" })
	topRow.add(chain.panel)
	topRow.add(blocks.panel)
	const bottomRow = new Box(renderer, { height: 13, flexGrow: 1, flexShrink: 1, flexDirection: "row" })
	bottomRow.add(transactions.panel)
	bottomRow.add(accounts.panel)
	container.add(topRow)
	container.add(bottomRow)
	container.onSizeChange = () => {
		// Stack the panels when side by side columns no longer fit.
		const stacked = container.width < 60
		for (const row of [topRow, bottomRow]) row.flexDirection = stacked ? "column" : "row"
		for (const view of [chain, blocks, transactions, accounts]) view.resize(stacked)
	}

	const update = (data: DashboardData): void => {
		const ci = data.chainInfo
		const fields = [
			`Chain ID:  ${ci.chainId}`,
			`Block:     #${ci.blockNumber}`,
			`Gas Price: ${formatWei(ci.gasPrice)}`,
			`Base Fee:  ${formatWei(ci.baseFee)}`,
			`Client:    ${ci.clientVersion}`,
			`Mining:    ${ci.miningMode}`,
		]
		for (const [index, line] of chainLines.entries()) line.content = fields[index] ?? ""
		blocks.update(
			data.recentBlocks.map((block) => [
				`#${block.number}`,
				formatTimestamp(block.timestamp),
				String(block.txCount),
				formatGas(block.gasUsed),
			]),
		)
		transactions.update(
			data.recentTxs.map((tx) => [
				truncateHash(tx.hash),
				truncateAddress(tx.from),
				tx.to ? truncateAddress(tx.to) : "CREATE",
				formatWei(tx.value),
			]),
		)
		accounts.update(data.accounts.map((account) => [truncateAddress(account.address), formatWei(account.balance)]))
	}
	return { container, update }
}
