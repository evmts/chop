// RPC module — HTTP JSON-RPC server + client for the TevmNode.

// Client — makes JSON-RPC calls to a remote node
export type { JsonRpcResponseShape } from "./client.js"
export { RpcClientError, rpcCall } from "./client.js"
export { handleRequest } from "./handler.js"
export type { RpcCompletion, RpcServer, RpcServerConfig } from "./server.js"
export { startRpcServer } from "./server.js"
