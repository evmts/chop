import { describe, expect, it, vi } from 'vitest'
import { copyToClipboard, getEvmState, loadBytecode, opcodeToString, resetEvm, stepEvm, toggleRunPause } from './utils'

describe('debugger bridge', () => {
	it.each(['', '0xg1', '123', '0x123'])('rejects malformed bytecode %j before a native call', async (input) => {
		window.load_bytecode = vi.fn()
		await expect(loadBytecode(input)).rejects.toThrow('Invalid bytecode format')
		expect(window.load_bytecode).not.toHaveBeenCalled()
	})

	it.each(['0x', '0x6001', '60FF'])('preserves validated input %j across the bridge', async (input) => {
		window.load_bytecode = vi.fn().mockResolvedValue('{}')
		await loadBytecode(input)
		expect(window.load_bytecode).toHaveBeenCalledWith(input)
	})

	it('accepts a native load callback without a return payload', async () => {
		window.load_bytecode = vi.fn().mockResolvedValue(undefined)
		await expect(loadBytecode('00')).resolves.toBeUndefined()
	})

	it.each([
		['load_bytecode', () => loadBytecode('00')],
		['step_evm', stepEvm],
		['reset_evm', resetEvm],
		['get_evm_state', getEvmState],
	] as const)('reports backend errors and malformed JSON at %s', async (method, invoke) => {
		window[method] = vi
			.fn()
			.mockResolvedValueOnce('{"error":"backend unavailable"}')
			.mockRejectedValueOnce('bridge closed')
			.mockResolvedValueOnce('{')
		await expect(invoke()).rejects.toThrow('backend unavailable')
		await expect(invoke()).rejects.toThrow('bridge closed')
		await expect(invoke()).rejects.toThrow(/Failed to/)
	})

	it('supplies defaults for fields omitted by the native debugger', async () => {
		window.get_evm_state = vi.fn().mockResolvedValue('{}')
		expect(await getEvmState()).toEqual({
			gasLeft: 0,
			depth: 0,
			stack: [],
			memory: '0x',
			storage: [],
			logs: [],
			returnData: '0x',
			completed: false,
			currentInstructionIndex: 0,
			currentBlockStartIndex: 0,
			blocks: [],
		})
	})

	it('preserves the full native state through both bridge encodings', async () => {
		const state = {
			gasLeft: 733,
			depth: 2,
			stack: ['0x05'],
			memory: '0x99',
			storage: [{ key: '0x01', value: '0x03' }],
			logs: ['event'],
			returnData: '0xff',
			completed: true,
			currentInstructionIndex: 7,
			currentBlockStartIndex: 4,
			blocks: [{ beginIndex: 4, opcodes: ['STOP'] }],
		}
		window.get_evm_state = vi.fn().mockResolvedValueOnce(JSON.stringify(state)).mockResolvedValueOnce(state)
		expect(await toggleRunPause()).toEqual(state)
		expect(await getEvmState()).toEqual(state)
		for (const [method, invoke] of [
			['step_evm', stepEvm],
			['reset_evm', resetEvm],
		] as const) {
			window[method] = vi.fn().mockResolvedValueOnce(JSON.stringify(state)).mockResolvedValueOnce(state)
			expect(await invoke()).toEqual(state)
			expect(await invoke()).toEqual(state)
		}
	})

	it('propagates unavailable state through run/pause', async () => {
		window.get_evm_state = vi.fn().mockRejectedValue('bridge disconnected')
		await expect(toggleRunPause()).rejects.toThrow(
			'Failed to toggle run/pause: Failed to get state: bridge disconnected',
		)
	})

	it('maps byte values including both ends of PUSH and unknown opcodes', () => {
		expect([0, 0x5b, 0x5f, 0x60, 0x7f, 0x0c].map(opcodeToString)).toEqual([
			'STOP',
			'JUMPDEST',
			'PUSH0',
			'PUSH1',
			'PUSH32',
			'UNKNOWN',
		])
	})

	it('sends only nonempty text to the clipboard and tolerates a denied write', async () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
		try {
			copyToClipboard('')
			copyToClipboard('0x60')
			await Promise.resolve()
			expect(write.mock.calls).toEqual([['0x60']])
		} finally {
			write.mockRestore()
		}
	})
})
