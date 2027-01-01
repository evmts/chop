// Loopback JSON-RPC server: node rpc.mjs [--port 8545] [--sol File.sol]... [--hardfork prague|cancun]
import http from "node:http"
import { parseArgs } from "node:util"
import { Devnet, RpcError } from "./devnet.mjs"
import { compile } from "./sol.mjs"

const { values } = parseArgs({ options: { port: { type: "string", default: "8545" }, sol: { type: "string", multiple: true, default: [] }, hardfork: { type: "string", default: "prague" } } })
// Both optimizer settings are registered, since a deployer may have used either.
const net = new Devnet({ hardfork: values.hardfork, artifacts: values.sol.flatMap((f) => [true, false].flatMap((optimize) => compile(f, { optimize }))) })
const answer = ({ id = null, method, params }) => {
	try {
		return { jsonrpc: "2.0", id, result: net.rpc(method, params) }
	} catch (e) {
		return { jsonrpc: "2.0", id, error: { code: e instanceof RpcError ? e.code : -32602, message: e.message, ...(e.data ? { data: e.data } : {}) } }
	}
}
const reply = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)) }
const refuse = (res, status, message) => reply(res, status, { jsonrpc: "2.0", id: null, error: { code: -32600, message } })
// Same boundary rules as chop's own server: loopback, POST only, no browser origins, 1 MiB bodies.
const server = http.createServer((req, res) => {
	if (req.method !== "POST") return refuse(res, 405, "Only POST method is allowed")
	if (req.headers.origin !== undefined) return refuse(res, 403, "Browser requests are disabled")
	const chunks = []
	let size = 0
	req.on("data", (c) => {
		size += c.length
		if (size <= 1 << 20) chunks.push(c)
		else if (!res.headersSent) refuse(res, 413, "Request body too large")
	})
	req.on("end", () => {
		if (res.headersSent) return
		let body
		try { body = JSON.parse(Buffer.concat(chunks).toString()) } catch { return refuse(res, 200, "Invalid JSON") }
		reply(res, 200, Array.isArray(body) ? body.map(answer) : answer(body))
	})
})
server.listen(Number(values.port), "127.0.0.1", () => console.log(`Listening on http://127.0.0.1:${server.address().port}`))
