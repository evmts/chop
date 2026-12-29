/** OpenTUI uses Bun FFI. Drive the real app with read-only, in-memory node fixtures. */
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { createApp } from "../src/tui/App.js"

const creation = { hash: `0x${"cc".repeat(32)}`, from: `0x${"11".repeat(20)}`, to: null, value: 0n }
const transfer = {
	hash: `0x${"ab".repeat(32)}`,
	from: `0x${"12".repeat(20)}`,
	to: `0x${"22".repeat(20)}`,
	value: 10n ** 18n,
}
let head = 19_000_000n
const firstRead = Promise.withResolvers()
let pending = true
const block = {
	number: head,
	timestamp: BigInt(Math.floor(Date.now() / 1000)) - 5n,
	transactionHashes: [creation.hash, transfer.hash],
	gasUsed: 42_000n,
}
const node = {
	chainId: 99n,
	accounts: Array.from({ length: 10 }, (_, i) => ({ address: `0x${String(30 + i).repeat(20)}` })),
	hostAdapter: { getAccount: () => Effect.succeed({ balance: 10_000n * 10n ** 18n }) },
	mining: { getMode: () => Effect.succeed("manual") },
	blockchain: {
		getHead: () =>
			pending
				? Effect.promise(() => firstRead.promise)
				: Effect.succeed({ number: head, baseFeePerGas: head ? 30_000_000_000n : 0n }),
		getHeadBlockNumber: () => Effect.succeed(head),
		getBlockByNumber: (number) => Effect.succeed(number === block.number ? block : null),
	},
	txPool: { getTransaction: (hash) => Effect.succeed(hash === creation.hash ? creation : transfer) },
}

const t = await createTestRenderer({ width: 160, height: 40 })
try {
	const app = createApp(t.renderer, node)
	const frame = async (width, height) => {
		t.resize(width, height)
		await t.flush()
		return t.captureCharFrame()
	}
	// Keep the first read pending while a second read succeeds.
	const loading = await frame(160, 40)
	pending = false
	t.mockInput.pressKey("1")
	const wide = await frame(160, 40)
	const short = await frame(160, 24)
	const narrow = await frame(80, 24)
	const small = await frame(64, 20)
	const tiny = await frame(40, 15)
	const restored = await frame(160, 40)

	head = 0n
	node.accounts = []
	t.mockInput.pressKey("2")
	const history = await frame(160, 40)
	t.mockInput.pressKey("1")
	const empty = await frame(160, 40)
	firstRead.resolve({ number: 42n, baseFeePerGas: 1n })
	await firstRead.promise
	const late = await frame(160, 40)
	t.mockInput.pressKey("q")
	await app.waitForQuit
	process.stdout.write(JSON.stringify({ loading, wide, short, narrow, small, tiny, restored, history, empty, late }))
} finally {
	await t.dispose()
}
