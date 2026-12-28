// Deterministic test accounts — same as Hardhat/Anvil defaults.
// Shared funding for deterministic and randomly generated development accounts.

import { randomBytes } from "node:crypto"
import { Address } from "@tevm/voltaire/Address"
import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import type { HostAdapterShape } from "../evm/host-adapter.js"
import { EMPTY_CODE_HASH } from "../state/account.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A pre-funded test account with its private key. */
export interface TestAccount {
	/** Checksummed 0x-prefixed address (40 hex chars). */
	readonly address: string
	/** 0x-prefixed private key (64 hex chars). */
	readonly privateKey: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default balance for funded test accounts: 10,000 ETH in wei. */
export const DEFAULT_BALANCE: bigint = 10_000n * 10n ** 18n

// ---------------------------------------------------------------------------
// Hardhat / Anvil default accounts (deterministic from HD mnemonic)
// ---------------------------------------------------------------------------

const HARDHAT_ACCOUNTS: readonly TestAccount[] = [
	{
		address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
	},
	{
		address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
		privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	},
	{
		address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
		privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
	},
	{
		address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
		privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
	},
	{
		address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
		privateKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
	},
	{
		address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
		privateKey: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
	},
	{
		address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
		privateKey: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
	},
	{
		address: "0x14dC79964da2C08dda4F72e7Eba39e70D94D64F6",
		privateKey: "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
	},
	{
		address: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
		privateKey: "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
	},
	{
		address: "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
		privateKey: "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
	},
] as const

// ---------------------------------------------------------------------------
// Pure function
// ---------------------------------------------------------------------------

/**
 * Get N deterministic test accounts (max 10).
 * Returns the first `n` Hardhat/Anvil default accounts.
 *
 * @param n - Number of accounts (default 10, clamped to 0..10).
 */
export const getTestAccounts = (n = 10): readonly TestAccount[] => {
	const clamped = Math.max(0, Math.min(n, HARDHAT_ACCOUNTS.length))
	return HARDHAT_ACCOUNTS.slice(0, clamped)
}

// ---------------------------------------------------------------------------
// Generated accounts and funding
// ---------------------------------------------------------------------------

/** Generate ten fresh secp256k1 keypairs without reusing an existing address. */
const SECP256K1_ORDER = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141")

export const generateTestAccounts = (previous: readonly TestAccount[]): readonly TestAccount[] => {
	const seen = new Set(previous.map(({ address }) => address.toLowerCase()))
	const accounts: TestAccount[] = []

	while (accounts.length < HARDHAT_ACCOUNTS.length) {
		const key = randomBytes(32)
		const privateKey = `0x${key.toString("hex")}`
		const scalar = BigInt(privateKey)
		if (scalar === 0n || scalar >= SECP256K1_ORDER) continue
		const address = Address.toChecksummed(Address.fromPrivateKey(key))
		const canonical = address.toLowerCase()
		if (seen.has(canonical)) continue
		seen.add(canonical)
		accounts.push({ address, privateKey })
	}

	return accounts
}

/**
 * Fund test accounts with DEFAULT_BALANCE on the host adapter.
 * Sets each account's balance to 10,000 ETH and removes its code. Nonces start at zero unless given.
 */
export const fundAccounts = (
	hostAdapter: HostAdapterShape,
	accounts: readonly TestAccount[],
	nonces: readonly bigint[] = [],
): Effect.Effect<void> =>
	Effect.gen(function* () {
		for (const [i, acct] of accounts.entries()) {
			const addrBytes = hexToBytes(acct.address)
			yield* hostAdapter.setAccount(addrBytes, {
				nonce: nonces[i] ?? 0n,
				balance: DEFAULT_BALANCE,
				codeHash: EMPTY_CODE_HASH,
				code: new Uint8Array(0),
			})
		}
	})
