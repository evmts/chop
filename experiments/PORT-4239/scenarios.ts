/** What a developer does with a freshly compiled contract: deploy it, send transactions, read results. */
export type Step = {
	readonly contract: string
	/** Function name; omit to deploy. */
	readonly fn?: string
	readonly args?: readonly unknown[]
	readonly value?: bigint
	/** Index of the funded development account that sends. */
	readonly sender?: number
	/**
	 * Hand-written expectation, independent of the reference EVM: the decoded return value, or
	 * `{ revert: "<error name>" }`. Transactions only expose success, so `true` means "status 0x1".
	 */
	readonly expect?: unknown
}
export type Scenario = { readonly name: string; readonly source: string; readonly steps: readonly Step[] }

/** Placeholders resolved by the runner: `$Name` is a deployed contract, `@n` is funded account n. */
const long = "a note that is comfortably longer than thirty-two bytes, so storage needs several slots"
const s = (
	contract: string,
	fn: string,
	args: readonly unknown[],
	expect?: unknown,
	rest: Partial<Step> = {},
): Step => ({
	contract,
	fn,
	args,
	...(expect !== undefined ? { expect } : {}),
	...rest,
})

const scenario = (name: string, steps: readonly Step[]): Scenario => ({ name, source: "contracts/Corpus.sol", steps })

export const corpus: readonly Scenario[] = [
	scenario("counter", [
		{ contract: "Counter", args: [40n] },
		s("Counter", "owner", [], "@0"),
		s("Counter", "increment", [], true),
		s("Counter", "add", [5n], true),
		s("Counter", "count", [], 46n),
		s("Counter", "subtract", [100n], { revert: "Panic" }),
		s("Counter", "subtract", [6n], true),
		s("Counter", "count", [], 40n),
	]),
	scenario("points", [
		{ contract: "Points", args: ["Points with a deliberately long label for storage", 1000n] },
		s("Points", "name", [], "Points with a deliberately long label for storage"),
		s("Points", "move", ["@1", 250n], true),
		s("Points", "move", ["@1", 5000n], { revert: "NotEnough" }),
		s("Points", "pointsOf", ["@0"], 750n),
		s("Points", "allow", ["@2", 60n], true, { sender: 1 }),
		s("Points", "moveFor", ["@1", "@3", 50n], true, { sender: 2 }),
		s("Points", "moveFor", ["@1", "@3", 50n], { revert: "Panic" }, { sender: 2 }),
		s("Points", "allowed", ["@1", "@2"], 10n),
		s("Points", "pointsOf", ["@3"], 50n),
	]),
	scenario("notebook", [
		{ contract: "Notebook" },
		s("Notebook", "write", ["short"], true),
		s("Notebook", "write", [long], true),
		s("Notebook", "write", [""], { revert: "Error" }),
		s("Notebook", "read", [1n], { size: BigInt(long.length), author: "@0", text: long }),
		s("Notebook", "read", [7n], { revert: "Panic" }),
		s("Notebook", "joined", [], `short;${long};`),
	]),
	scenario("arithmetic", [
		{ contract: "Arithmetic" },
		s("Arithmetic", "signedOps", [-17n, 5n], [-3n, -2n, -3n, true]),
		s("Arithmetic", "signedOps", [1n, 0n], { revert: "Panic" }),
		s("Arithmetic", "narrow", [-7, 9], -63),
		s("Arithmetic", "narrow", [100, 2], { revert: "Panic" }),
		s("Arithmetic", "modular", [2n ** 256n - 1n, 2n ** 256n - 1n, 7n], [2n, 1n]),
		s("Arithmetic", "pow", [3n, 200n], 3n ** 200n % 2n ** 256n),
		s(
			"Arithmetic",
			"digests",
			["0x616263"],
			[
				"0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
				"0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			],
		),
		s("Arithmetic", "sorted", [[5n, 1n, 4n, 1n, 9n, 0n]], [0n, 1n, 1n, 4n, 5n, 9n]),
	]),
	scenario("calls between contracts", [
		{ contract: "Counter", args: [10n] },
		{ contract: "CounterLogic" },
		{ contract: "Caller" },
		s("Caller", "peek", ["$Counter"], 11n),
		s("Caller", "addTwice", ["$Counter", 4n], true),
		s("Counter", "count", [], 18n),
		s("Caller", "trySubtract", ["$Counter", 99n], "underflow"),
		s("Caller", "survivesFailure", ["$CounterLogic", 5n], true),
		s("CounterLogic", "value", [], 0n),
		s("Caller", "delegateSet", ["$CounterLogic", 77n], true),
		s("Caller", "value", [], 77n),
		s("Caller", "lastCaller", [], "@0"),
		s("CounterLogic", "value", [], 0n),
	]),
	scenario("vault", [
		{ contract: "Vault" },
		s("Vault", "deposit", [], true, { value: 1000n }),
		s("Vault", "deposit", [], true, { value: 5n, sender: 1 }),
		s("Vault", "deposits", ["@1"], 5n),
		s("Vault", "holdings", [], 1005n),
		s("Vault", "withdraw", [400n], true),
		s("Vault", "holdings", [], 605n),
	]),
	scenario("factory", [{ contract: "Factory" }, s("Factory", "make", [3n], true), s("Factory", "latest", [])]),
]
