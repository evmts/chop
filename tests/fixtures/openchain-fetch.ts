// Bun preload for CLI subprocesses. A mismatched URL fails without going online.
const base = "https://api.openchain.xyz/signature-database/v1/lookup"
const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const replies = new Map<string, unknown>()
for (const [type, width] of [
	["function", 8],
	["event", 64],
] as const) {
	const add = (hash: string, matches: unknown) => {
		replies.set(`${base}?${type}=${hash}&filter=true`, { ok: true, result: { [type]: { [hash]: matches } } })
	}
	if (type === "function") add("0xa9059cbb", [{ name: "transfer(address,uint256)" }])
	else add(transferTopic, [{ name: "Transfer(address,address,uint256)" }])
	add(`0x${"1".repeat(width)}`, null)
	add(`0x${"2".repeat(width)}`, [{ name: "first()" }, { name: "second()" }])
	add(`0x${"3".repeat(width)}`, [{}])
	add(`0x${"4".repeat(width)}`, [{ name: "first()" }, { name: 123 }])
	add(`0x${"5".repeat(width)}`, [{ name: "  " }])
}

Object.assign(globalThis, {
	fetch: async (url: string) => {
		if (!replies.has(url)) throw new Error(`Unexpected signature request: ${url}`)
		return { ok: true, json: async () => replies.get(url) }
	},
})
export {}
