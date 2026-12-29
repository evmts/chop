import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import type { ComponentProps } from 'solid-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type EvmDebugger from '~/components/evm-debugger/EvmDebugger'
import type { EvmState } from '~/lib/types'
import App from './App'

// Mock the child components to focus on App.tsx behavior
vi.mock('~/components/evm-debugger/EvmDebugger', () => ({
	default: (props: ComponentProps<typeof EvmDebugger>) => (
		<div data-testid="evm-debugger">
			<button type="button" data-testid="run-pause-btn" onClick={props.handleRunPause}>
				{props.isRunning() ? 'Pause' : 'Run'}
			</button>
			<button type="button" data-testid="step-btn" onClick={props.handleStep}>
				Step
			</button>
			<button type="button" data-testid="reset-btn" onClick={props.handleReset}>
				Reset
			</button>
			<div data-testid="error-message">{props.error()}</div>
			<div data-testid="dark-mode">{props.isDarkMode() ? 'dark' : 'light'}</div>
			<div data-testid="execution-speed">{props.executionSpeed()}</div>
		</div>
	),
}))

vi.mock('~/components/ui/sonner', () => ({
	Toaster: () => <div data-testid="toaster" />,
}))

const mockEvmState: EvmState = {
	gasLeft: 1000000,
	depth: 0,
	stack: ['0x01', '0x02'],
	memory: '0x',
	storage: [],
	logs: [],
	returnData: '0x',
	completed: false,
	currentInstructionIndex: 0,
	currentBlockStartIndex: 0,
	blocks: [],
}

function notifyReady() {
	if (!window.on_web_ui_ready) throw new Error('App did not install the ready callback')
	return window.on_web_ui_ready()
}

describe('App Component', () => {
	beforeEach(() => {
		// Setup window function mocks - return JSON strings
		window.load_bytecode = vi.fn().mockResolvedValue(JSON.stringify({ success: true }))
		window.reset_evm = vi.fn().mockResolvedValue(JSON.stringify(mockEvmState))
		window.step_evm = vi.fn().mockResolvedValue(JSON.stringify(mockEvmState))
		window.get_evm_state = vi.fn().mockResolvedValue(JSON.stringify(mockEvmState))
	})

	describe('Initialization', () => {
		it('should initialize with light mode by default', () => {
			render(() => <App />)
			expect(screen.getByTestId('dark-mode')).toHaveTextContent('light')
		})

		it('should initialize with default execution speed of 200ms', () => {
			render(() => <App />)
			expect(screen.getByTestId('execution-speed')).toHaveTextContent('200')
		})

		it('should not be running initially', () => {
			render(() => <App />)
			expect(screen.getByTestId('run-pause-btn')).toHaveTextContent('Run')
		})

		it('should have no error message initially', () => {
			render(() => <App />)
			expect(screen.getByTestId('error-message')).toBeEmptyDOMElement()
		})

		it.each([
			['10', '10'],
			['500', '500'],
			['5000', '5000'],
			['9', '200'],
			['5001', '200'],
			['invalid', '200'],
		])('uses %s from storage or falls back to the default (expected %s ms)', (saved, expected) => {
			localStorage.setItem('executionSpeed', saved)
			render(() => <App />)
			expect(screen.getByTestId('execution-speed').textContent).toBe(expected)
		})
	})

	describe('Native callbacks', () => {
		const callbacks = ['handleRunPause', 'handleStep', 'handleReset', 'on_web_ui_ready'] as const

		it('queues an early ready notification and releases the callbacks on unmount', async () => {
			const { unmount } = render(() => {
				const app = <App />
				// Solid runs onMount after this render function returns.
				for (const name of callbacks) expect(window[name]).toBeTypeOf('function')
				void notifyReady()
				expect(window.load_bytecode).not.toHaveBeenCalled()
				return app
			})

			await waitFor(() => expect(window.reset_evm).toHaveBeenCalledTimes(1))
			expect(window.load_bytecode).toHaveBeenCalledTimes(1)
			unmount()
			for (const name of callbacks) expect(window[name]).toBeUndefined()
			fireEvent.keyDown(window, { key: 's' })
			expect(window.step_evm).not.toHaveBeenCalled()
		})

		it('waits for the mounted backend to load bytecode before resetting', async () => {
			render(() => <App />)
			expect(window.load_bytecode).not.toHaveBeenCalled()
			await notifyReady()
			expect(window.load_bytecode).toHaveBeenCalledTimes(1)
			expect(window.reset_evm).toHaveBeenCalledTimes(1)
			expect(window.load_bytecode).toHaveBeenCalledBefore(vi.mocked(window.reset_evm))
		})

		it('does not reset the backend if the app unmounts during bytecode loading', async () => {
			const { unmount } = render(() => <App />)
			const initializing = notifyReady()
			expect(window.load_bytecode).toHaveBeenCalledTimes(1)
			unmount()
			await initializing
			expect(window.reset_evm).not.toHaveBeenCalled()
		})

		it('stops handling keyboard input on unmount', async () => {
			const { unmount } = render(() => <App />)
			fireEvent.keyDown(window, { key: 's' })
			await waitFor(() => expect(window.step_evm).toHaveBeenCalledTimes(1))
			unmount()
			for (const name of callbacks) expect(window[name]).toBeUndefined()
			fireEvent.keyDown(window, { key: 's' })
			expect(window.step_evm).toHaveBeenCalledTimes(1)
		})
	})

	describe('Dark Mode', () => {
		it('should detect system dark mode preference', () => {
			const matchMediaMock = vi.fn().mockReturnValue({
				matches: true,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			})
			window.matchMedia = matchMediaMock

			render(() => <App />)
			expect(screen.getByTestId('dark-mode')).toHaveTextContent('dark')
		})

		it('should add dark class to documentElement when dark mode is enabled', async () => {
			const matchMediaMock = vi.fn().mockReturnValue({
				matches: true,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			})
			window.matchMedia = matchMediaMock

			render(() => <App />)

			await waitFor(() => {
				expect(document.documentElement.classList.contains('dark')).toBe(true)
			})
		})

		it('should remove dark class when dark mode is disabled', async () => {
			const matchMediaMock = vi.fn().mockReturnValue({
				matches: false,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			})
			window.matchMedia = matchMediaMock

			render(() => <App />)

			await waitFor(() => {
				expect(document.documentElement.classList.contains('dark')).toBe(false)
			})
		})
	})

	describe('Run/Pause Functionality', () => {
		it('should toggle running state when handleRunPause is called', async () => {
			render(() => <App />)
			const button = screen.getByTestId('run-pause-btn')

			expect(button).toHaveTextContent('Run')

			fireEvent.click(button)
			await waitFor(() => {
				expect(button).toHaveTextContent('Pause')
			})

			fireEvent.click(button)
			await waitFor(() => {
				expect(button).toHaveTextContent('Run')
			})
		})

		it('should call step_evm repeatedly when running', async () => {
			vi.useFakeTimers()
			render(() => <App />)

			const button = screen.getByTestId('run-pause-btn')
			fireEvent.click(button)

			// Advance timers to trigger interval
			await vi.advanceTimersByTimeAsync(200)
			expect(window.step_evm).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(200)
			expect(window.step_evm).toHaveBeenCalledTimes(2)

			vi.useRealTimers()
		})

		it('should stop running when EVM completes', async () => {
			const completedState = { ...mockEvmState, completed: true }
			window.step_evm = vi.fn().mockResolvedValue(JSON.stringify(completedState))

			vi.useFakeTimers()
			render(() => <App />)

			const button = screen.getByTestId('run-pause-btn')
			fireEvent.click(button)

			await vi.advanceTimersByTimeAsync(200)

			await waitFor(() => {
				expect(button).toHaveTextContent('Run')
			})

			vi.useRealTimers()
		})

		it('should stop running and set error on step failure', async () => {
			window.step_evm = vi.fn().mockRejectedValue(new Error('Step failed'))

			vi.useFakeTimers()
			render(() => <App />)

			const button = screen.getByTestId('run-pause-btn')
			fireEvent.click(button)

			await vi.advanceTimersByTimeAsync(200)

			await waitFor(() => {
				expect(button).toHaveTextContent('Run')
				expect(screen.getByTestId('error-message')).toHaveTextContent('Step failed')
			})

			vi.useRealTimers()
		})

		it('should clear interval on cleanup when running', async () => {
			vi.useFakeTimers()
			const { unmount } = render(() => <App />)

			const button = screen.getByTestId('run-pause-btn')
			fireEvent.click(button)

			await vi.advanceTimersByTimeAsync(200)
			const callCount = vi.mocked(window.step_evm).mock.calls.length

			unmount()

			await vi.advanceTimersByTimeAsync(200)
			// Should not increase after unmount
			expect(vi.mocked(window.step_evm).mock.calls.length).toBe(callCount)

			vi.useRealTimers()
		})
	})

	describe('Step Functionality', () => {
		it('should call step_evm when handleStep is called', async () => {
			render(() => <App />)
			const button = screen.getByTestId('step-btn')

			await fireEvent.click(button)

			await waitFor(() => {
				expect(window.step_evm).toHaveBeenCalledTimes(1)
			})
		})

		it('should clear error before stepping', async () => {
			window.step_evm = vi
				.fn()
				.mockRejectedValueOnce(new Error('First error'))
				.mockResolvedValueOnce(JSON.stringify(mockEvmState))

			render(() => <App />)
			const button = screen.getByTestId('step-btn')

			// First step - should error
			await fireEvent.click(button)
			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('First error')
			})

			// Second step - should clear error
			await fireEvent.click(button)
			await waitFor(() => {
				const errorEl = screen.getByTestId('error-message')
				expect(errorEl.textContent).toBe('')
			})
		})

		it('should set error when step fails', async () => {
			window.step_evm = vi.fn().mockRejectedValue(new Error('Step failed'))

			render(() => <App />)
			const button = screen.getByTestId('step-btn')

			await fireEvent.click(button)

			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('Step failed')
			})
		})
	})

	describe('Reset Functionality', () => {
		it('should call reset_evm when handleReset is called', async () => {
			render(() => <App />)
			const button = screen.getByTestId('reset-btn')

			await fireEvent.click(button)

			await waitFor(() => {
				expect(window.reset_evm).toHaveBeenCalled()
			})
		})

		it('should stop running when reset is called', async () => {
			render(() => <App />)
			const runPauseBtn = screen.getByTestId('run-pause-btn')
			const resetBtn = screen.getByTestId('reset-btn')

			// Start running
			fireEvent.click(runPauseBtn)
			await waitFor(() => {
				expect(runPauseBtn).toHaveTextContent('Pause')
			})

			// Reset
			await fireEvent.click(resetBtn)

			await waitFor(() => {
				expect(runPauseBtn).toHaveTextContent('Run')
			})
		})

		it('should clear error before resetting', async () => {
			window.reset_evm = vi
				.fn()
				.mockRejectedValueOnce(new Error('First error'))
				.mockResolvedValueOnce(JSON.stringify(mockEvmState))

			render(() => <App />)
			const button = screen.getByTestId('reset-btn')

			// First reset - should error
			await fireEvent.click(button)
			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('First error')
			})

			// Second reset - should clear error
			await fireEvent.click(button)
			await waitFor(() => {
				const errorEl = screen.getByTestId('error-message')
				expect(errorEl.textContent).toBe('')
			})
		})

		it('should set error when reset fails', async () => {
			window.reset_evm = vi.fn().mockRejectedValue(new Error('Reset failed'))

			render(() => <App />)
			const button = screen.getByTestId('reset-btn')

			await fireEvent.click(button)

			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('Reset failed')
			})
		})
	})

	describe('Keyboard Shortcuts', () => {
		it('should toggle run/pause on Space key', async () => {
			render(() => <App />)
			const button = screen.getByTestId('run-pause-btn')

			expect(button).toHaveTextContent('Run')

			fireEvent.keyDown(window, { code: 'Space', key: ' ' })

			await waitFor(() => {
				expect(button).toHaveTextContent('Pause')
			})
		})

		it('should call reset on R key', async () => {
			render(() => <App />)

			fireEvent.keyDown(window, { key: 'r' })

			await waitFor(() => {
				expect(window.reset_evm).toHaveBeenCalled()
			})
		})

		it('should call reset on uppercase R key', async () => {
			render(() => <App />)

			fireEvent.keyDown(window, { key: 'R' })

			await waitFor(() => {
				expect(window.reset_evm).toHaveBeenCalled()
			})
		})

		it('should step on S key when not running', async () => {
			render(() => <App />)

			fireEvent.keyDown(window, { key: 's' })

			await waitFor(() => {
				expect(window.step_evm).toHaveBeenCalled()
			})
		})

		it('should not step on S key when running', async () => {
			vi.useFakeTimers()
			render(() => <App />)

			// Start running
			fireEvent.keyDown(window, { code: 'Space', key: ' ' })
			await waitFor(() => {
				expect(screen.getByTestId('run-pause-btn')).toHaveTextContent('Pause')
			})

			const initialCallCount = vi.mocked(window.step_evm).mock.calls.length

			// Try to step while running
			fireEvent.keyDown(window, { key: 's' })
			await vi.advanceTimersByTimeAsync(50)

			// Should not increase call count
			expect(vi.mocked(window.step_evm).mock.calls.length).toBe(initialCallCount)

			vi.useRealTimers()
		})

		it.each(['input', 'textarea', 'select', 'div'])('leaves keyboard input to a focused %s', (tag) => {
			const { container } = render(() => <App />)
			const field = document.createElement(tag)
			if (tag === 'div') field.contentEditable = 'true'
			container.append(field)
			field.focus()

			expect(fireEvent.keyDown(field, { code: 'Space', key: ' ' })).toBe(true)
			expect(fireEvent.keyDown(field, { key: 'r' })).toBe(true)
			expect(fireEvent.keyDown(field, { key: 's' })).toBe(true)
			expect(screen.getByTestId('run-pause-btn')).toHaveTextContent('Run')
			expect(window.reset_evm).not.toHaveBeenCalled()
			expect(window.step_evm).not.toHaveBeenCalled()
		})
	})

	describe('Error Handling', () => {
		it('should handle error from on_web_ui_ready', async () => {
			window.load_bytecode = vi.fn().mockRejectedValue(new Error('Load failed'))

			render(() => <App />)
			await notifyReady()

			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('Load failed')
			})
		})

		it('should handle non-Error objects in catch blocks', async () => {
			window.step_evm = vi.fn().mockRejectedValue('String error')

			render(() => <App />)
			const button = screen.getByTestId('step-btn')

			await fireEvent.click(button)

			await waitFor(() => {
				expect(screen.getByTestId('error-message')).toHaveTextContent('String error')
			})
		})
	})

	describe('Component Integration', () => {
		it('should render Toaster component', () => {
			render(() => <App />)
			expect(screen.getByTestId('toaster')).toBeInTheDocument()
		})

		it('should render EvmDebugger component', () => {
			render(() => <App />)
			expect(screen.getByTestId('evm-debugger')).toBeInTheDocument()
		})
	})
})
