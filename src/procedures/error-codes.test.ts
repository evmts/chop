import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import * as Handler from "../handlers/errors.js"
import { InvalidParamsError, rpcErrorCode, rpcErrorMessage, wrapErrors } from "./errors.js"

const message = "why it failed"
const reply = (error: unknown) =>
	Effect.map(Effect.flip(wrapErrors(Effect.fail(error))), (e) => [rpcErrorCode(e), rpcErrorMessage(e)])

describe("codes of failed requests", () => {
	it.effect("tell a client whether to change the parameters or the transaction", () =>
		Effect.gen(function* () {
			for (const error of [
				new InvalidParamsError({ message }),
				new Handler.UnknownBlockError({ message }),
				new Handler.UnknownSignerError({ message }),
				new Handler.InvalidTransactionError({ message }),
			])
				expect(yield* reply(error)).toEqual([-32602, message])
			for (const error of [
				new Handler.TransactionRejectedError({ message }),
				new Handler.InsufficientBalanceError({ message, required: 1n, available: 0n }),
				new Handler.NonceTooLowError({ message, expected: 1n, actual: 0n }),
				new Handler.IntrinsicGasTooLowError({ message, required: 1n, provided: 0n }),
				new Handler.MaxFeePerGasTooLowError({ message, maxFeePerGas: 0n, baseFee: 1n }),
			])
				expect(yield* reply(error)).toEqual([-32003, message])
			const address = `0x${"ab".repeat(20)}`
			expect(yield* reply(new Handler.NotImpersonatedError({ address }))).toEqual([
				-32602,
				expect.stringContaining(address),
			])
		}),
	)

	it.effect("mark everything else as internal, without the name of its type", () =>
		Effect.gen(function* () {
			expect(yield* reply(new Handler.HandlerError({ message }))).toEqual([-32603, message])
			expect(yield* reply(new Handler.TransactionNotFoundError({ hash: "0x1" }))).toEqual([
				-32603,
				"Transaction 0x1 not found",
			])
			expect(yield* reply("plain text")).toEqual([-32603, "plain text"])
			const defect = yield* Effect.flip(wrapErrors(Effect.die(new TypeError("a bug"))))
			expect([rpcErrorCode(defect), rpcErrorMessage(defect)]).toEqual([-32603, "TypeError: a bug"])
		}),
	)

	it.effect("return the data of a revert, and its reason if there is one", () =>
		Effect.gen(function* () {
			const word = (value: number) => value.toString(16).padStart(64, "0")
			const text = Buffer.from("nope").toString("hex").padEnd(64, "0")
			for (const [data, expected] of [
				["0x", "execution reverted"],
				["0x12345678", "execution reverted"],
				[`0x08c379a0${word(32)}${word(4)}${text}`, "execution reverted: nope"],
				[`0x4e487b71${word(17)}`, "execution reverted: arithmetic underflow or overflow"],
			] as const) {
				const error = yield* Effect.flip(wrapErrors(Effect.fail(new Handler.ExecutionRevertedError({ message, data }))))
				expect(error).toMatchObject({ _tag: "CallRevertedError", data })
				expect([rpcErrorCode(error), rpcErrorMessage(error)]).toEqual([3, expected])
			}
		}),
	)
})
