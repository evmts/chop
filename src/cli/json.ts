export class UnsafeNumberError extends Error {
	constructor() {
		super("Unsafe JSON number. Quote large integers to preserve their exact value.")
	}
}

export const parseCliJson = (raw: string): unknown =>
	JSON.parse(raw, (_, value: unknown) => {
		if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) {
			throw new UnsafeNumberError()
		}
		return value
	})
