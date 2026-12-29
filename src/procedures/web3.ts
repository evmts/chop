// web3_* JSON-RPC procedures.

import { Effect } from "effect"
import { keccakHandler } from "../cli/commands/crypto.js"
import { VERSION } from "../cli/version.js"
import type { TevmNodeShape } from "../node/index.js"
import { wrapErrors } from "./errors.js"
import type { Procedure } from "./eth.js"

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/** web3_clientVersion → version string identifying the client. */
export const web3ClientVersion =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.succeed(`chop/${VERSION}`)

/** web3_sha3 → keccak256 of input data (0x-prefixed hex). */
export const web3Sha3 =
	(_node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const data = params[0] as string
				return yield* keccakHandler(data)
			}),
		)
