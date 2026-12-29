import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { afterEach, expect, it, vi } from 'vitest'
import type { EvmState } from '~/lib/types'
import LogsAndReturn from './LogsAndReturn'
import Memory from './Memory'
import Stack from './Stack'
import Storage from './Storage'

vi.mock('@solid-primitives/platform', async (load) => ({
	...(await load<typeof import('@solid-primitives/platform')>()),
	isMobile: true,
}))

afterEach(() => {
	vi.unstubAllGlobals()
})

it('shortens long words on mobile while copying every byte of the selected value', () => {
	const state: EvmState = {
		gasLeft: 200000,
		depth: 0,
		completed: false,
		currentInstructionIndex: 0,
		currentBlockStartIndex: 0,
		blocks: [],
		logs: ['event 0'],
		returnData: '0x1234',
		memory: '0x' + 'ab'.repeat(32),
		stack: ['0x' + 'cd'.repeat(32)],
		storage: [{ key: '0x00', value: '0xff' }],
	}
	const writeText = vi.fn().mockResolvedValue(undefined)
	vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
	const { container } = render(() => (
		<>
			<section aria-label="Stack">
				<Stack state={state} />
			</section>
			<section aria-label="Memory">
				<Memory state={state} />
			</section>
			<section aria-label="Storage">
				<Storage state={state} />
			</section>
			<section aria-label="Execution output">
				<LogsAndReturn state={state} />
			</section>
		</>
	))

	for (const [panel, display, full] of [
		['Stack', '0xcdcd...cdcd', state.stack[0]],
		['Memory', '0xabab...abab', state.memory],
	]) {
		const view = within(screen.getByRole('region', { name: panel }))
		expect(view.getByText(display)).toBeInTheDocument()
		const copy = view.getByRole('button', { name: 'Copy to clipboard' })
		expect(copy).not.toHaveClass('opacity-0')
		fireEvent.click(copy)
		expect(writeText).toHaveBeenLastCalledWith(full)
	}
	const storage = within(screen.getByRole('region', { name: 'Storage' }))
	fireEvent.click(storage.getByRole('button', { name: 'Copy key to clipboard' }))
	expect(writeText).toHaveBeenLastCalledWith('0x00')
	const output = within(screen.getByRole('region', { name: 'Execution output' }))
	fireEvent.click(output.getByRole('button', { name: 'Copy to clipboard' }))
	expect(writeText).toHaveBeenLastCalledWith('0x1234')
	fireEvent.click(output.getByRole('button', { name: 'Show logs' }))
	fireEvent.click(output.getByRole('button', { name: 'Copy to clipboard' }))
	expect(writeText).toHaveBeenLastCalledWith('event 0')
	expect(container.querySelectorAll('button.opacity-0')).toHaveLength(0)
})
