import { Effect } from "effect"
import type { TevmNodeShape } from "../node/index.js"
import {
	anvilAddBalance,
	anvilAutoImpersonateAccount,
	anvilDropAllTransactions,
	anvilDropTransaction,
	anvilDumpState,
	anvilEnableTraces,
	anvilGetAutomine,
	anvilGetIntervalMining,
	anvilImpersonateAccount,
	anvilLoadState,
	anvilMine,
	anvilNodeInfo,
	anvilRemoveBlockTimestampInterval,
	anvilReset,
	anvilSetBalance,
	anvilSetBlockGasLimit,
	anvilSetBlockTimestampInterval,
	anvilSetChainId,
	anvilSetCode,
	anvilSetCoinbase,
	anvilSetMinGasPrice,
	anvilSetNextBlockBaseFeePerGas,
	anvilSetNonce,
	anvilSetRpcUrl,
	anvilSetStorageAt,
	anvilSetTime,
	anvilStopImpersonatingAccount,
} from "./anvil.js"
import { debugTraceBlockByHash, debugTraceBlockByNumber, debugTraceCall, debugTraceTransaction } from "./debug.js"
import { type ExecutionError, type InvalidParamsError, MethodNotFoundError } from "./errors.js"
import {
	ethAccounts,
	ethBlockNumber,
	ethCall,
	ethChainId,
	ethCreateAccessList,
	ethEstimateGas,
	ethFeeHistory,
	ethGasPrice,
	ethGetBalance,
	ethGetBlockByHash,
	ethGetBlockByNumber,
	ethGetBlockTransactionCountByHash,
	ethGetBlockTransactionCountByNumber,
	ethGetCode,
	ethGetFilterChanges,
	ethGetLogs,
	ethGetProof,
	ethGetStorageAt,
	ethGetTransactionByBlockHashAndIndex,
	ethGetTransactionByBlockNumberAndIndex,
	ethGetTransactionByHash,
	ethGetTransactionCount,
	ethGetTransactionReceipt,
	ethMaxPriorityFeePerGas,
	ethNewBlockFilter,
	ethNewFilter,
	ethNewPendingTransactionFilter,
	ethSendRawTransaction,
	ethSendTransaction,
	ethUninstallFilter,
	type Procedure,
	type ProcedureResult,
} from "./eth.js"
import {
	ethBlobBaseFee,
	ethGetBlockReceipts,
	ethGetFilterLogs,
	ethGetRawTransactionByHash,
	ethGetUncleCount,
	ethSyncing,
	txpoolContent,
	txpoolInspect,
	txpoolStatus,
} from "./eth-reads.js"
import {
	evmIncreaseTime,
	evmMine,
	evmRevert,
	evmSetAutomine,
	evmSetIntervalMining,
	evmSetNextBlockTimestamp,
	evmSnapshot,
} from "./evm.js"
import { netListening, netPeerCount, netVersion } from "./net.js"
import { ethSign, ethSignTransaction, ethSignTypedData, personalSign } from "./signing.js"
import { ethSimulateV1 } from "./simulate.js"
import { web3ClientVersion, web3Sha3 } from "./web3.js"

// ---------------------------------------------------------------------------
// Method → Procedure mapping
// ---------------------------------------------------------------------------

/** Factory map: method name → (node) => Procedure. */
const methods: Record<string, (node: TevmNodeShape) => Procedure> = {
	// eth_* methods
	eth_chainId: ethChainId,
	eth_blockNumber: ethBlockNumber,
	eth_call: ethCall,
	eth_accounts: ethAccounts,
	eth_getBalance: ethGetBalance,
	eth_getCode: ethGetCode,
	eth_getStorageAt: ethGetStorageAt,
	eth_getTransactionCount: ethGetTransactionCount,
	eth_sendTransaction: ethSendTransaction,
	eth_getTransactionReceipt: ethGetTransactionReceipt,
	eth_getBlockByNumber: ethGetBlockByNumber,
	eth_getBlockByHash: ethGetBlockByHash,
	eth_getTransactionByHash: ethGetTransactionByHash,
	eth_gasPrice: ethGasPrice,
	eth_maxPriorityFeePerGas: ethMaxPriorityFeePerGas,
	eth_estimateGas: ethEstimateGas,
	eth_createAccessList: ethCreateAccessList,
	eth_simulateV1: ethSimulateV1,
	eth_feeHistory: ethFeeHistory,
	eth_getLogs: ethGetLogs,
	eth_sign: ethSign,
	eth_signTransaction: ethSignTransaction,
	eth_signTypedData_v4: ethSignTypedData,
	personal_sign: personalSign,
	eth_getProof: ethGetProof,
	eth_newFilter: ethNewFilter,
	eth_getFilterChanges: ethGetFilterChanges,
	eth_uninstallFilter: ethUninstallFilter,
	eth_newBlockFilter: ethNewBlockFilter,
	eth_newPendingTransactionFilter: ethNewPendingTransactionFilter,
	eth_sendRawTransaction: ethSendRawTransaction,
	eth_getBlockTransactionCountByHash: ethGetBlockTransactionCountByHash,
	eth_getBlockTransactionCountByNumber: ethGetBlockTransactionCountByNumber,
	eth_getTransactionByBlockHashAndIndex: ethGetTransactionByBlockHashAndIndex,
	eth_getTransactionByBlockNumberAndIndex: ethGetTransactionByBlockNumberAndIndex,
	eth_getBlockReceipts: ethGetBlockReceipts,
	eth_getUncleCountByBlockHash: ethGetUncleCount,
	eth_getUncleCountByBlockNumber: ethGetUncleCount,
	eth_getRawTransactionByHash: ethGetRawTransactionByHash,
	eth_getFilterLogs: ethGetFilterLogs,
	eth_blobBaseFee: ethBlobBaseFee,
	eth_syncing: ethSyncing,
	// txpool_* methods
	txpool_content: txpoolContent,
	txpool_inspect: txpoolInspect,
	txpool_status: txpoolStatus,
	// net_* methods
	net_version: netVersion,
	net_listening: netListening,
	net_peerCount: netPeerCount,
	// web3_* methods
	web3_clientVersion: web3ClientVersion,
	web3_sha3: web3Sha3,
	// Anvil methods
	anvil_mine: anvilMine,
	anvil_setBalance: anvilSetBalance,
	anvil_addBalance: anvilAddBalance,
	anvil_getAutomine: anvilGetAutomine,
	anvil_getIntervalMining: anvilGetIntervalMining,
	anvil_setTime: anvilSetTime,
	anvil_setCode: anvilSetCode,
	anvil_setNonce: anvilSetNonce,
	anvil_setStorageAt: anvilSetStorageAt,
	anvil_impersonateAccount: anvilImpersonateAccount,
	anvil_stopImpersonatingAccount: anvilStopImpersonatingAccount,
	anvil_autoImpersonateAccount: anvilAutoImpersonateAccount,
	anvil_dumpState: anvilDumpState,
	anvil_loadState: anvilLoadState,
	anvil_reset: anvilReset,
	anvil_setMinGasPrice: anvilSetMinGasPrice,
	anvil_setNextBlockBaseFeePerGas: anvilSetNextBlockBaseFeePerGas,
	anvil_setCoinbase: anvilSetCoinbase,
	anvil_setBlockGasLimit: anvilSetBlockGasLimit,
	anvil_setBlockTimestampInterval: anvilSetBlockTimestampInterval,
	anvil_removeBlockTimestampInterval: anvilRemoveBlockTimestampInterval,
	anvil_setChainId: anvilSetChainId,
	anvil_setRpcUrl: anvilSetRpcUrl,
	anvil_dropTransaction: anvilDropTransaction,
	anvil_dropAllTransactions: anvilDropAllTransactions,
	anvil_enableTraces: anvilEnableTraces,
	anvil_nodeInfo: anvilNodeInfo,
	// debug_* methods
	debug_traceCall: debugTraceCall,
	debug_traceTransaction: debugTraceTransaction,
	debug_traceBlockByNumber: debugTraceBlockByNumber,
	debug_traceBlockByHash: debugTraceBlockByHash,
	// EVM methods
	evm_mine: evmMine,
	evm_setAccountNonce: anvilSetNonce,
	evm_setTime: anvilSetTime,
	evm_setAutomine: evmSetAutomine,
	evm_setIntervalMining: evmSetIntervalMining,
	evm_snapshot: evmSnapshot,
	evm_revert: evmRevert,
	evm_increaseTime: evmIncreaseTime,
	evm_setNextBlockTimestamp: evmSetNextBlockTimestamp,
}

// ---------------------------------------------------------------------------
// Compatibility aliases
// ---------------------------------------------------------------------------

/**
 * Resolve compatibility aliases.
 * hardhat_* and ganache_* prefixes map to anvil_* methods.
 * Returns the original method name if no alias match is found.
 */
const resolveMethodAlias = (method: string): string => {
	if (method.startsWith("hardhat_")) {
		const suffix = method.slice(8) // Remove "hardhat_"
		const anvilMethod = `anvil_${suffix}`
		if (anvilMethod in methods) return anvilMethod
	}
	if (method.startsWith("ganache_")) {
		const suffix = method.slice(8) // Remove "ganache_"
		const anvilMethod = `anvil_${suffix}`
		if (anvilMethod in methods) return anvilMethod
	}
	return method
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * Route a JSON-RPC method name + params to the appropriate procedure.
 * Unknown methods fail with MethodNotFoundError. Known methods preserve their procedure errors.
 *
 * Supports hardhat_* and ganache_* compatibility aliases for all anvil_* methods.
 *
 * Contract execution is asynchronous, so requests can overlap. A method that can change the node runs alone.
 * Every other method shares the lock with its peers, so it sees no half-applied change. Requests take the lock
 * in arrival order, so later items of a batch see the changes of earlier ones.
 */
export const methodRouter =
	(node: TevmNodeShape) =>
	(
		method: string,
		params: readonly unknown[],
	): Effect.Effect<ProcedureResult, MethodNotFoundError | ExecutionError | InvalidParamsError> => {
		const resolved = resolveMethodAlias(method)
		const factory = methods[resolved]
		if (!factory) {
			return Effect.fail(new MethodNotFoundError({ method }))
		}
		const { exclusive, shared } = node.stateLock
		const run = /^(eth_send|anvil_|evm_)/.test(resolved) ? exclusive : shared
		return run(factory(node)(params))
	}
