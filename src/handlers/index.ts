// Handlers module — business logic layer for core eth_* methods.
// Each handler takes a TevmNodeShape and returns a function
// that produces domain-typed results via Effect.

export { blockNumberHandler } from "./blockNumber.js"
export type { CallParams, CallResult } from "./call.js"
export { callHandler } from "./call.js"
export { chainIdHandler } from "./chainId.js"
export type { CreateAccessListResult } from "./createAccessList.js"
export { createAccessListHandler } from "./createAccessList.js"
export {
	HandlerError,
	InsufficientBalanceError,
	IntrinsicGasTooLowError,
	MaxFeePerGasTooLowError,
	NonceTooLowError,
	NotImpersonatedError,
	TransactionNotFoundError,
	UnknownBlockError,
	UnknownSignerError,
} from "./errors.js"
export type { EstimateGasParams } from "./estimateGas.js"
export { estimateGasHandler } from "./estimateGas.js"
export { gasPriceHandler } from "./gasPrice.js"
export { getAccountsHandler } from "./getAccounts.js"
export type { GetBalanceParams } from "./getBalance.js"
export { getBalanceHandler } from "./getBalance.js"
export type { GetBlockByHashParams } from "./getBlockByHash.js"
export { getBlockByHashHandler } from "./getBlockByHash.js"
export type { GetBlockByNumberParams } from "./getBlockByNumber.js"
export { getBlockByNumberHandler } from "./getBlockByNumber.js"
export type { GetCodeParams } from "./getCode.js"
export { getCodeHandler } from "./getCode.js"
export type { GetLogsParams } from "./getLogs.js"
export { getLogsHandler } from "./getLogs.js"
export type { GetStorageAtParams } from "./getStorageAt.js"
export { getStorageAtHandler } from "./getStorageAt.js"
export type { GetTransactionByHashParams } from "./getTransactionByHash.js"
export { getTransactionByHashHandler } from "./getTransactionByHash.js"
export type { GetTransactionCountParams } from "./getTransactionCount.js"
export { getTransactionCountHandler } from "./getTransactionCount.js"
export type { GetTransactionReceiptParams } from "./getTransactionReceipt.js"
export { getTransactionReceiptHandler } from "./getTransactionReceipt.js"
export {
	autoImpersonateAccountHandler,
	impersonateAccountHandler,
	stopImpersonatingAccountHandler,
} from "./impersonate.js"
export type { MineParams, MineResult } from "./mine.js"
export { mineHandler, setAutomineHandler, setIntervalMiningHandler } from "./mine.js"
export { sendRawTransactionHandler } from "./sendRawTransaction.js"
export type { SendTransactionParams, SendTransactionResult } from "./sendTransaction.js"
export { sendTransactionHandler } from "./sendTransaction.js"
export type { SetBalanceParams } from "./setBalance.js"
export { setBalanceHandler } from "./setBalance.js"
export type { SetCodeParams } from "./setCode.js"
export { setCodeHandler } from "./setCode.js"
export type { SetNonceParams } from "./setNonce.js"
export { setNonceHandler } from "./setNonce.js"
export type { SetStorageAtParams } from "./setStorageAt.js"
export { setStorageAtHandler } from "./setStorageAt.js"
export { signMessageHandler, signTransactionHandler, signTypedDataHandler } from "./signing.js"
export type { SimulatedBlock, SimulatedBlockParams, SimulatedCall, SimulateParams } from "./simulate.js"
export { simulateHandler } from "./simulate.js"
export { revertHandler, snapshotHandler } from "./snapshot.js"
export type { BlockTraceResult, TraceBlockByHashParams, TraceBlockByNumberParams } from "./traceBlock.js"
export { traceBlockByHashHandler, traceBlockByNumberHandler, traceEach } from "./traceBlock.js"
export type { TraceCallParams } from "./traceCall.js"
export { traceCallHandler } from "./traceCall.js"
export type { AccountState, TouchedAccount, TracedExecution } from "./tracers.js"
export { traceCallTree, traceTransactionTree } from "./tracers.js"
export type { TraceTransactionParams } from "./traceTransaction.js"
export { traceTransactionHandler } from "./traceTransaction.js"
