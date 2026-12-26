import * as http from "node:http"
import { Data, Effect } from "effect"
import type { TevmNodeShape } from "../node/index.js"
import { handleRequest } from "./handler.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export class RpcServerError extends Data.TaggedError("RpcServerError")<{ readonly message: string }> {}

/** Configuration for the RPC HTTP server. */
export interface RpcServerConfig {
	/** Port to listen on (use 0 for random available port). */
	readonly port: number
	/** Host to bind to (default: "127.0.0.1"). */
	readonly host?: string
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
): Effect.Effect<RpcServer, RpcServerError> =>
	Effect.async<RpcServer, RpcServerError>((resume) => {
		const server = http.createServer((req, res) => {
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
				Effect.runPromise(handleRequest(node)(body)).then(
					(result) => {
						if (!result) {
							res.writeHead(204)
							res.end()
							return
						}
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

		let cancelled = false
		const close = () =>
			Effect.async<void>((done) => {
				server.close(() => done(Effect.void))
			}).pipe(Effect.zipRight(node.mining.close()))
		const failed = (error: Error) => {
			if (!cancelled) resume(Effect.fail(new RpcServerError({ message: error.message })))
		}
		server.once("error", failed)
		try {
			server.listen(config.port, host, () => {
				server.off("error", failed)
				if (cancelled) {
					server.close()
					return
				}
				const addr = server.address()
				const port = typeof addr === "object" && addr !== null ? addr.port : config.port
				resume(Effect.succeed({ port, close }))
			})
		} catch (error) {
			failed(error instanceof Error ? error : new Error(String(error)))
		}
		return Effect.sync(() => {
			cancelled = true
			if (server.listening) server.close()
		})
	})
