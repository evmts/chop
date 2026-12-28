import * as http from "node:http"
import { Effect } from "effect"
import type { TevmNodeShape } from "../node/index.js"
import { handleRequest, type RpcCounts } from "./handler.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Fixed fields only. Request and response data can contain secrets. */
export interface RpcCompletion extends Readonly<RpcCounts> {
	readonly event: "rpc.complete"
	readonly status: number | null
	readonly outcome: "ok" | "rpc_error" | "http_error" | "aborted"
	readonly durationMs: number
}

/** Configuration for the RPC HTTP server. */
export interface RpcServerConfig {
	/** Port to listen on (use 0 for random available port). */
	readonly port: number
	/** Host to bind to (default: "127.0.0.1"). */
	readonly host?: string
	/** Called once on response completion or disconnect. */
	readonly onComplete?: (event: RpcCompletion) => void | Promise<void>
}

/** A running RPC server instance. */
export interface RpcServer {
	/** Actual port the server is listening on. */
	readonly port: number
	/** Gracefully shut down the server. */
	readonly close: () => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const outcomeOf = (status: number | null, errors: number): RpcCompletion["outcome"] => {
	if (status === null) return "aborted"
	if (status >= 400) return "http_error"
	return errors ? "rpc_error" : "ok"
}

const observe = (res: http.ServerResponse, onComplete: NonNullable<RpcServerConfig["onComplete"]>): RpcCounts => {
	const started = performance.now()
	const counts = { calls: 0, errors: 0 }
	// Node emits close both after finish and on a premature disconnect.
	res.once("close", async () => {
		const status = res.writableFinished ? res.statusCode : null
		try {
			await onComplete({
				event: "rpc.complete",
				status,
				outcome: outcomeOf(status, counts.errors),
				durationMs: performance.now() - started,
				calls: counts.calls,
				errors: counts.errors,
			})
		} catch {
			// A failed diagnostics sink must never affect the server.
		}
	})
	return counts
}

/**
 * Start an HTTP JSON-RPC server.
 *
 * Uses Effect.runPromise at the HTTP boundary (application edge) to bridge
 * the Effect world with Node.js http callbacks.
 *
 * @param config - Server configuration (port, host).
 * @param node - The TevmNode facade for handling RPC requests.
 * @returns An Effect that resolves to the running server.
 */
export const startRpcServer = (
	config: RpcServerConfig,
	node: TevmNodeShape,
): Effect.Effect<RpcServer, NodeJS.ErrnoException> =>
	Effect.async<RpcServer, NodeJS.ErrnoException>((resume) => {
		const server = http.createServer((req, res) => {
			const counts = config.onComplete && observe(res, config.onComplete)

			// Only accept POST requests
			if (req.method !== "POST") {
				res.writeHead(405, { "Content-Type": "application/json" })
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						error: { code: -32600, message: "Only POST method is allowed" },
						id: null,
					}),
				)
				return
			}

			// A local node exposes unlocked accounts and state mutations.
			if (req.headers.origin !== undefined) {
				res.writeHead(403, { "Content-Type": "application/json" })
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						error: { code: -32600, message: "Browser requests are disabled" },
						id: null,
					}),
				)
				return
			}

			const maxRequestBytes = 1024 * 1024
			let size = 0
			const chunks: Buffer[] = []
			req.on("data", (chunk: Buffer) => {
				size += chunk.length
				if (size <= maxRequestBytes) chunks.push(chunk)
				else if (!res.headersSent) {
					res.writeHead(413, { "Content-Type": "application/json", Connection: "close" })
					res.end(
						JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Request body too large" }, id: null }),
					)
				}
			})

			req.on("end", () => {
				if (res.headersSent) return
				const body = Buffer.concat(chunks).toString("utf8")
				Effect.runPromise(handleRequest(node)(body, counts)).then(
					(result) => {
						res.writeHead(200, { "Content-Type": "application/json" })
						res.end(result)
					},
					(_error) => {
						// Should never happen — handleRequest catches all errors
						res.writeHead(500, { "Content-Type": "application/json" })
						res.end(
							JSON.stringify({
								jsonrpc: "2.0",
								error: { code: -32603, message: "Unexpected server error" },
								id: null,
							}),
						)
					},
				)
			})
		})

		const host = config.host ?? "127.0.0.1"

		function onError(error: NodeJS.ErrnoException) {
			server.off("listening", onListening)
			resume(Effect.fail(error))
		}

		function onListening() {
			server.off("error", onError)
			const addr = server.address()
			const actualPort = typeof addr === "object" && addr !== null ? addr.port : config.port

			resume(
				Effect.succeed({
					port: actualPort,
					close: () =>
						Effect.async<void>((resumeClose) => {
							server.close(() => {
								resumeClose(Effect.succeed(undefined as void))
							})
						}),
				}),
			)
		}

		server.once("error", onError)
		try {
			server.listen(config.port, host, onListening)
		} catch (cause) {
			server.off("error", onError)
			onError(cause instanceof Error ? cause : new Error(String(cause)))
		}
	})
