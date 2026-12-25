/**
 * Bun preload that answers openchain.xyz signature lookups from fixtures, so
 * CLI subprocess tests don't depend on a live API. Any other request fails.
 */

const lookup = "https://api.openchain.xyz/signature-database/v1/lookup"
const transferSelector = "0xa9059cbb"
const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"

const responses: Record<string, unknown> = {
	[`${lookup}?function=${transferSelector}&filter=true`]: {
		ok: true,
		result: { event: {}, function: { [transferSelector]: [{ name: "transfer(address,uint256)" }] } },
	},
	[`${lookup}?event=${transferTopic}&filter=true`]: {
		ok: true,
		result: { event: { [transferTopic]: [{ name: "Transfer(address,address,uint256)" }] }, function: {} },
	},
}

globalThis.fetch = (async (input: string | URL) => {
	const body = responses[String(input)]
	if (body === undefined) throw new Error(`Unexpected request in test: ${String(input)}`)
	return Response.json(body)
}) as typeof fetch
