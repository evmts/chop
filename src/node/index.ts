// Node module — composition root for local-mode and fork-mode EVM devnet

import { Context, Data, Effect, Layer } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { BlockchainApi } from "../blockchain/index.js"
import { BlockchainLive, BlockchainService, BlockStoreLive } from "../blockchain/index.js"
import { hexToBytes } from "../evm/conversions.js"
import type { WasmLoadError } from "../evm/errors.js"
import { EvmLive } from "../evm/ethereumjs.js"
import type { HostAdapterShape } from "../evm/host-adapter.js"
import { HostAdapterLive, HostAdapterService } from "../evm/host-adapter.js"
import type { ReleaseSpecShape } from "../evm/release-spec.js"
import { ReleaseSpecLive, ReleaseSpecService } from "../evm/release-spec.js"
import type { EvmWasmShape } from "../evm/wasm.js"
import { EvmWasmLive, EvmWasmService } from "../evm/wasm.js"
import { JournalLive } from "../state/journal.js"
import { WorldStateLive } from "../state/world-state.js"
import { fundAccounts, generateTestAccounts, getTestAccounts, type TestAccount } from "./accounts.js"
import { type FilterManagerApi, makeFilterManager } from "./filter-manager.js"
import type { ForkDataError } from "./fork/errors.js"
import { fetchForkNonces, resolveForkConfig } from "./fork/fork-config.js"
import { ForkWorldStateLive } from "./fork/fork-state.js"
import { HttpTransportLive, HttpTransportService } from "./fork/http-transport.js"
import { type ImpersonationManagerApi, makeImpersonationManager } from "./impersonation-manager.js"
import type { MiningServiceApi } from "./mining.js"
import { MiningService, MiningServiceLive, syntheticBlockHash } from "./mining.js"
import type { NodeConfig } from "./node-config.js"
import { makeNodeConfig } from "./node-config.js"
import { makeSnapshotManager, type SnapshotManagerApi } from "./snapshot-manager.js"
import { makeStateLock, type StateLock } from "./state-lock.js"
import type { TxPoolApi } from "./tx-pool.js"
import { TxPoolLive, TxPoolService } from "./tx-pool.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shape of the TevmNode service — single facade for all sub-services. */
export interface TevmNodeShape {
	/** EVM execution engine (WASM or test mini-interpreter). */
	readonly evm: EvmWasmShape
	/** Host adapter bridging EVM to WorldState (accounts, storage, snapshots). */
	readonly hostAdapter: HostAdapterShape
	/** Blockchain service (chain head, block storage). */
	readonly blockchain: BlockchainApi
	/** Earliest stored height on a fork, including a fork at block zero. */
	readonly forkBlockNumber?: bigint
	/** Hardfork feature flags. */
	readonly releaseSpec: ReleaseSpecShape
	/** Transaction pool (pending transactions and receipts). */
	readonly txPool: TxPoolApi
	/** Mining service (auto/manual/interval modes, block building). */
	readonly mining: MiningServiceApi
	/** Snapshot manager for evm_snapshot / evm_revert RPC methods. */
	readonly snapshotManager: SnapshotManagerApi
	/** Impersonation manager for anvil_impersonateAccount / anvil_stopImpersonatingAccount. */
	readonly impersonationManager: ImpersonationManagerApi
	/** Filter manager for eth_newFilter / eth_getFilterChanges / eth_uninstallFilter. */
	readonly filterManager: FilterManagerApi
	/** Chain ID (default: 31337 for local devnet). */
	readonly chainId: bigint
	/** Pre-funded test accounts (deterministic Hardhat/Anvil defaults). */
	readonly accounts: readonly TestAccount[]
	/** Taken once per RPC request, MCP tool call, scheduled block and state change from the terminal UI. */
	readonly stateLock: StateLock
	/** Replace the funded local accounts and invalidate existing snapshots. */
	readonly regenerateAccounts: () => Effect.Effect<void, AccountRegenerationError>
	/** Restore the initial chain and fund the current development accounts. */
	readonly reset: () => Effect.Effect<void>
	/** Mutable node configuration (gas, coinbase, timestamps, etc.). */
	readonly nodeConfig: NodeConfig
}

/** Options for creating a local-mode TevmNode. */
export interface NodeOptions {
	/** Chain ID (default: 31337). */
	readonly chainId?: bigint
	/** Hardfork name (default: "prague"). */
	readonly hardfork?: string
	/** Path to WASM binary (only for TevmNode.Local). */
	readonly wasmPath?: string
	/** Number of pre-funded test accounts (default: 10, max: 10). */
	readonly accounts?: number
}

/** Options for creating a fork-mode TevmNode. */
export interface ForkNodeOptions extends NodeOptions {
	/** Upstream RPC URL to fork from. */
	readonly forkUrl: string
	/** Pin to a specific block number (default: latest). */
	readonly forkBlockNumber?: bigint
	/** HTTP transport timeout in ms (default: 10_000). */
	readonly transportTimeoutMs?: number
	/** HTTP transport max retries (default: 3). */
	readonly transportMaxRetries?: number
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

export class AccountRegenerationError extends Data.TaggedError("AccountRegenerationError")<{
	readonly message: string
}> {}

/** Context tag for the TevmNode service. */
export class TevmNodeService extends Context.Tag("TevmNode")<TevmNodeService, TevmNodeShape>() {}

// ---------------------------------------------------------------------------
// Internal layer — requires sub-services in context
// ---------------------------------------------------------------------------

const TevmNodeLive = (
	options: NodeOptions = {},
	forkBlockNumber?: bigint,
	/** Upstream nonces of the development accounts. Starting at zero would deploy to addresses already used upstream. */
	forkNonces?: readonly bigint[],
): Layer.Layer<
	TevmNodeService,
	never,
	EvmWasmService | HostAdapterService | BlockchainService | ReleaseSpecService | TxPoolService | MiningService
> =>
	Layer.effect(
		TevmNodeService,
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const hostAdapter = yield* HostAdapterService
			const blockchain = yield* BlockchainService
			const releaseSpec = yield* ReleaseSpecService
			const txPool = yield* TxPoolService
			const mining = yield* MiningService
			const chainId = options.chainId ?? 31337n

			// Fork state is pinned to this height. Earlier headers are not stored locally.
			const firstHeight = forkBlockNumber ?? 0n
			const genesisBlock: Block = {
				hash: syntheticBlockHash(firstHeight),
				parentHash: `0x${"00".repeat(32)}`,
				number: firstHeight,
				timestamp: BigInt(Math.floor(Date.now() / 1000)),
				gasLimit: 30_000_000n,
				gasUsed: 0n,
				baseFeePerGas: 1_000_000_000n,
			}

			yield* blockchain.initGenesis(genesisBlock).pipe(
				Effect.catchTag("GenesisError", (e) => Effect.die(e)), // Should never fail on fresh node
			)

			const filterManager = makeFilterManager()

			// Create snapshot manager
			const snapshotManager = makeSnapshotManager(
				hostAdapter,
				Effect.gen(function* () {
					const restoreBlocks = yield* blockchain.checkpoint()
					const restoreTransactions = yield* txPool.checkpoint()
					return Effect.gen(function* () {
						yield* restoreBlocks
						yield* restoreTransactions
						// Mining may replace discarded blocks before the next poll.
						const head = yield* blockchain.getHead().pipe(Effect.orDie)
						filterManager.rewind(head.number)
					})
				}),
			)

			// Create impersonation manager
			const impersonationManager = makeImpersonationManager()

			// Create mutable node configuration
			const nodeConfig = yield* makeNodeConfig({ chainId })

			// Create and fund deterministic test accounts
			let accounts = getTestAccounts(options.accounts ?? 10)
			yield* fundAccounts(hostAdapter, accounts, forkNonces)
			const accountLock = yield* Effect.makeSemaphore(1)
			const stateLock = yield* makeStateLock

			// These checkpoints can be reused. Restoring them rebuilds fresh indexes each time.
			const restoreGenesis = yield* blockchain.checkpoint()
			const restoreEmptyPool = yield* txPool.checkpoint()
			const reset = () =>
				accountLock.withPermits(1)(
					Effect.uninterruptible(
						Effect.gen(function* () {
							// Join the last scheduled block before discarding its chain.
							yield* mining.setAutomine(true)
							yield* snapshotManager.invalidate()
							yield* restoreGenesis
							yield* restoreEmptyPool
							yield* hostAdapter.clearState()
							yield* fundAccounts(hostAdapter, accounts, forkNonces)
							yield* nodeConfig.reset()
							yield* impersonationManager.clear()
							filterManager.clear()
						}),
					),
				)

			const regenerateAccounts = () =>
				stateLock.exclusive(
					accountLock.withPermits(1)(
						Effect.uninterruptible(
							Effect.gen(function* () {
								if (forkBlockNumber !== undefined) {
									return yield* Effect.fail(
										new AccountRegenerationError({
											message: "Account regeneration is available on local nodes only",
										}),
									)
								}
								const next = yield* Effect.try({
									try: () => generateTestAccounts(accounts),
									catch: () => new AccountRegenerationError({ message: "Failed to generate development keys" }),
								})
								for (const { address } of accounts) {
									yield* hostAdapter.deleteAccount(hexToBytes(address))
									yield* impersonationManager.stopImpersonating(address)
								}
								yield* fundAccounts(hostAdapter, next)
								yield* snapshotManager.invalidate()
								accounts = next
							}),
						),
					),
				)

			return {
				evm,
				hostAdapter,
				blockchain,
				releaseSpec,
				txPool,
				mining: { ...mining, setIntervalMining: (ms) => mining.setIntervalMining(ms, nodeConfig, stateLock) },
				snapshotManager,
				impersonationManager,
				filterManager,
				chainId,
				...(forkBlockNumber !== undefined ? { forkBlockNumber } : {}),
				get accounts() {
					return accounts
				},
				stateLock,
				reset,
				regenerateAccounts,
				nodeConfig,
			} satisfies TevmNodeShape
		}),
	)

// ---------------------------------------------------------------------------
// Shared sub-service layers (without EVM — EVM varies between Local/LocalTest)
// ---------------------------------------------------------------------------

const sharedSubLayers = (options: NodeOptions = {}) => {
	const base = Layer.mergeAll(
		HostAdapterLive.pipe(Layer.provide(WorldStateLive), Layer.provide(JournalLive())),
		BlockchainLive.pipe(Layer.provide(BlockStoreLive())),
		ReleaseSpecLive(options.hardfork ?? "prague"),
		TxPoolLive(),
	)
	// MiningServiceLive needs BlockchainService + TxPoolService from base.
	// Layer.provide feeds base's output into MiningServiceLive's requirements.
	// Layer.mergeAll merges both outputs; Effect memoizes the shared `base` reference.
	return Layer.mergeAll(base, MiningServiceLive.pipe(Layer.provide(base)))
}

// ---------------------------------------------------------------------------
// Fork-mode shared sub-service layers
// ---------------------------------------------------------------------------

const forkSharedSubLayers = (options: NodeOptions, forkBlockNumber: bigint) => {
	const journalLayer = JournalLive()
	const forkWorldState = ForkWorldStateLive({ blockNumber: forkBlockNumber }).pipe(
		Layer.provide(journalLayer),
		// HttpTransportService is provided externally
	)

	const base = Layer.mergeAll(
		HostAdapterLive.pipe(Layer.provide(forkWorldState)),
		BlockchainLive.pipe(Layer.provide(BlockStoreLive())),
		ReleaseSpecLive(options.hardfork ?? "prague"),
		TxPoolLive(),
	)
	return Layer.mergeAll(base, MiningServiceLive.pipe(Layer.provide(base)))
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const TevmNode = {
	/**
	 * Local mode layer with real WASM EVM.
	 * Requires the guillotine-mini WASM binary on disk.
	 */
	Local: (options: NodeOptions = {}): Layer.Layer<TevmNodeService, WasmLoadError> =>
		TevmNodeLive(options).pipe(
			Layer.provide(sharedSubLayers(options)),
			Layer.provide(EvmWasmLive(options.wasmPath, options.hardfork)),
		),

	/**
	 * Local mode layer with the bundled JavaScript EVM. Used by the CLI, TUI and MCP server.
	 * No WASM binary needed.
	 */
	LocalTest: (options: NodeOptions = {}): Layer.Layer<TevmNodeService> =>
		TevmNodeLive(options).pipe(Layer.provide(sharedSubLayers(options)), Layer.provide(EvmLive(options.hardfork))),

	/**
	 * Fork mode layer with real WASM EVM.
	 *
	 * Resolves chain ID and block number from the upstream RPC,
	 * then creates a node with a ForkWorldState overlay.
	 * Requires the guillotine-mini WASM binary on disk.
	 *
	 * The returned Effect must be run to resolve the fork config
	 * before building the layer.
	 */
	Fork: (options: ForkNodeOptions): Effect.Effect<Layer.Layer<TevmNodeService, WasmLoadError>, ForkDataError> =>
		Effect.gen(function* () {
			const transportLayer = HttpTransportLive({
				url: options.forkUrl,
				...(options.transportTimeoutMs !== undefined ? { timeoutMs: options.transportTimeoutMs } : {}),
				...(options.transportMaxRetries !== undefined ? { maxRetries: options.transportMaxRetries } : {}),
			})

			// Resolve fork config (chain ID + block number) from remote
			const transport = yield* Effect.provide(HttpTransportService, transportLayer)
			const config = yield* resolveForkConfig(transport, {
				url: options.forkUrl,
				...(options.forkBlockNumber !== undefined ? { blockNumber: options.forkBlockNumber } : {}),
			})

			const nodeOpts: NodeOptions = {
				chainId: options.chainId ?? config.chainId,
				...(options.hardfork !== undefined ? { hardfork: options.hardfork } : {}),
				...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
				...(options.wasmPath !== undefined ? { wasmPath: options.wasmPath } : {}),
			}

			const nonces = yield* fetchForkNonces(
				transport,
				getTestAccounts(options.accounts ?? 10).map(({ address }) => address),
				config.blockNumber,
			)

			return TevmNodeLive(nodeOpts, config.blockNumber, nonces).pipe(
				Layer.provide(forkSharedSubLayers(nodeOpts, config.blockNumber)),
				Layer.provide(transportLayer),
				Layer.provide(EvmWasmLive(options.wasmPath, options.hardfork)),
			)
		}),

	/**
	 * Fork mode layer with test EVM.
	 *
	 * Resolves chain ID and block number from the upstream RPC,
	 * then creates a node with a ForkWorldState overlay.
	 *
	 * The returned Effect must be run to resolve the fork config
	 * before building the layer.
	 */
	ForkTest: (options: ForkNodeOptions): Effect.Effect<Layer.Layer<TevmNodeService>, ForkDataError> =>
		Effect.gen(function* () {
			const transportLayer = HttpTransportLive({
				url: options.forkUrl,
				...(options.transportTimeoutMs !== undefined ? { timeoutMs: options.transportTimeoutMs } : {}),
				...(options.transportMaxRetries !== undefined ? { maxRetries: options.transportMaxRetries } : {}),
			})

			// Resolve fork config (chain ID + block number) from remote
			const transport = yield* Effect.provide(HttpTransportService, transportLayer)
			const config = yield* resolveForkConfig(transport, {
				url: options.forkUrl,
				...(options.forkBlockNumber !== undefined ? { blockNumber: options.forkBlockNumber } : {}),
			})

			const nodeOpts: NodeOptions = {
				chainId: options.chainId ?? config.chainId,
				...(options.hardfork !== undefined ? { hardfork: options.hardfork } : {}),
				...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
			}

			const nonces = yield* fetchForkNonces(
				transport,
				getTestAccounts(options.accounts ?? 10).map(({ address }) => address),
				config.blockNumber,
			)

			return TevmNodeLive(nodeOpts, config.blockNumber, nonces).pipe(
				Layer.provide(forkSharedSubLayers(nodeOpts, config.blockNumber)),
				Layer.provide(transportLayer),
				Layer.provide(EvmLive(options.hardfork)),
			)
		}),

	/**
	 * Create a fork-mode node layer from a pre-resolved config and mock transport.
	 * Useful for tests that don't need a real RPC endpoint.
	 */
	ForkTestWithTransport: (
		options: NodeOptions & { readonly blockNumber: bigint },
		transportLayer: Layer.Layer<HttpTransportService>,
	): Layer.Layer<TevmNodeService> =>
		TevmNodeLive(options, options.blockNumber).pipe(
			Layer.provide(forkSharedSubLayers(options, options.blockNumber)),
			Layer.provide(transportLayer),
			Layer.provide(EvmLive(options.hardfork)),
		),
} as const

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------

export { NodeInitError } from "./errors.js"
export type { FilterManagerApi } from "./filter-manager.js"
export { ForkDataError, ForkRpcError, TransportTimeoutError } from "./fork/errors.js"
export type { ForkConfig, ForkOptions } from "./fork/fork-config.js"
export { ForkConfigFromRpc, ForkConfigService, ForkConfigStatic } from "./fork/fork-config.js"
export type { HttpTransportApi } from "./fork/http-transport.js"
export { HttpTransportLive, HttpTransportService } from "./fork/http-transport.js"
export type { ImpersonationManagerApi } from "./impersonation-manager.js"
export type { BlockBuildOptions, MiningMode, MiningServiceApi } from "./mining.js"
export { MiningService, MiningServiceLive } from "./mining.js"
export type { NodeConfig } from "./node-config.js"
export { makeNodeConfig } from "./node-config.js"
export type { SnapshotManagerApi } from "./snapshot-manager.js"
export { UnknownSnapshotError } from "./snapshot-manager.js"
