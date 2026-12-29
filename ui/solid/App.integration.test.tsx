import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from './App'

describe('native debugger and panel integration', () => {
	it('keeps the execution badge in sync with Run and Pause', () => {
		render(() => <App />)
		expect(screen.getByText('paused')).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Run EVM (Space)' }))
		expect(screen.getByText('running')).toBeInTheDocument()
		expect(screen.queryByText('paused')).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Pause EVM (Space)' }))
		expect(screen.getByText('paused')).toBeInTheDocument()
		expect(screen.queryByText('running')).not.toBeInTheDocument()
	})

	it('keeps Space on the focused panel button without starting the debugger', async () => {
		const user = userEvent.setup()
		render(() => <App />)
		const stack = screen.getByRole('button', { name: 'Show stack panel only' })
		stack.focus()
		await user.keyboard(' ')

		expect(stack).toHaveFocus()
		expect(stack).toHaveAttribute('aria-pressed', 'true')
		expect(screen.queryByRole('heading', { name: /^Memory \(/ })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Run EVM (Space)' })).toBeInTheDocument()
	})

	it('filters live panels and restores the full debugger after a step', async () => {
		window.step_evm = vi.fn().mockResolvedValue(
			JSON.stringify({
				gasLeft: 99,
				depth: 0,
				stack: ['0x03'],
				memory: '0x00',
				storage: [],
				logs: [],
				returnData: '0x',
				completed: false,
				currentInstructionIndex: 1,
				currentBlockStartIndex: 0,
				blocks: [],
			}),
		)
		render(() => <App />)
		const nav = within(screen.getByRole('navigation', { name: 'Panel view selection' }))
		const panels = {
			stack: /^Stack \(/,
			storage: /^Storage \(/,
			memory: /^Memory \(/,
			bytecode: /^Execution Steps$/,
			gas: /^Gas Usage$/,
			logs: /return data.*logs/i,
		}
		for (const [panel, heading] of Object.entries(panels)) {
			fireEvent.click(nav.getByRole('button', { name: `Show ${panel} panel only` }))
			expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument()
			for (const [other, otherHeading] of Object.entries(panels)) {
				if (other !== panel) expect(screen.queryByRole('heading', { name: otherHeading })).toBeNull()
			}
		}
		fireEvent.click(screen.getByRole('button', { name: 'Step EVM (S)' }))
		await waitFor(() => expect(window.step_evm).toHaveBeenCalledOnce())
		fireEvent.click(nav.getByRole('button', { name: 'Show all panels' }))
		expect(await screen.findByRole('heading', { name: 'Stack (1)' })).toBeInTheDocument()
		for (const name of Object.values(panels)) expect(screen.getByRole('heading', { name })).toBeInTheDocument()
	})

	it('shows a native step error and dismisses it without resetting the VM', async () => {
		window.step_evm = vi.fn().mockRejectedValue(new Error('native debugger disconnected'))
		window.reset_evm = vi.fn()
		render(() => <App />)
		fireEvent.click(screen.getByRole('button', { name: 'Step EVM (S)' }))
		expect(await screen.findByText(/native debugger disconnected/)).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }))
		expect(screen.queryByText(/native debugger disconnected/)).toBeNull()
		expect(window.reset_evm).not.toHaveBeenCalled()
	})
})
