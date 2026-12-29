import { createEffect, createSignal, onCleanup, onMount } from 'solid-js'
import { createStore } from 'solid-js/store'
import ErrorBoundary from '~/components/ErrorBoundary'
import EvmDebugger from '~/components/evm-debugger/EvmDebugger'
import { Toaster } from '~/components/ui/sonner'
import { type EvmState, sampleContracts } from '~/lib/types'
import { loadBytecode, resetEvm, stepEvm } from '~/lib/utils'

function App() {
	const [isDarkMode, setIsDarkMode] = createSignal(false)
	const [isRunning, setIsRunning] = createSignal(false)
	const [error, setError] = createSignal<string>('')
	const [bytecode, setBytecode] = createSignal(sampleContracts[7].bytecode)
	const [executionSpeed, setExecutionSpeed] = createSignal(200)
	const [state, setState] = createStore<EvmState>({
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

	const handleRunPause = () => {
		setIsRunning(!isRunning())
	}

	const handleStep = async () => {
		try {
			setError('')
			const newState = await stepEvm()
			setState(newState)
		} catch (err) {
			setError(`${err}`)
		}
	}

	const handleReset = async () => {
		try {
			setError('')
			setIsRunning(false)
			const newState = await resetEvm()
			setState(newState)
		} catch (err) {
			setError(`${err}`)
		}
	}

	let isReady = false
	let disposed = false
	let pendingReadyCalls = 0

	const initializeEvm = async () => {
		try {
			await loadBytecode(bytecode())
			if (disposed) return
			const initialState = await resetEvm()
			if (!disposed) setState(initialState)
		} catch (err) {
			if (!disposed) setError(err instanceof Error ? err.message : 'Unknown error')
		}
	}

	// Set up window functions before mount to avoid race condition
	window.handleRunPause = handleRunPause
	window.handleStep = handleStep
	window.handleReset = handleReset
	window.on_web_ui_ready = async () => {
		if (disposed) return
		if (isReady) await initializeEvm()
		else pendingReadyCalls++
	}

	onMount(async () => {
		// Load execution speed from localStorage
		const savedSpeed = localStorage.getItem('executionSpeed')
		if (savedSpeed) {
			const speed = Number.parseInt(savedSpeed, 10)
			if (!Number.isNaN(speed) && speed >= 10 && speed <= 5000) {
				setExecutionSpeed(speed)
			}
		}

		const handleKeyDown = (event: KeyboardEvent) => {
			const target = event.target instanceof HTMLElement ? event.target : null
			if (event.defaultPrevented || target?.isContentEditable || target?.matches('input, textarea, select')) {
				return
			}

			if (event.code === 'Space' || event.key === ' ') {
				// Space activates the focused button, including panel and execution controls.
				if (target?.closest('button, summary, [role="button"]')) return
				event.preventDefault()
				handleRunPause()
			} else if (event.key === 'r' || event.key === 'R') {
				event.preventDefault()
				handleReset()
			} else if (event.key === 's' || event.key === 'S') {
				event.preventDefault()
				if (!isRunning()) {
					handleStep()
				}
			}
		}
		window.addEventListener('keydown', handleKeyDown)

		const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
		setIsDarkMode(mediaQuery.matches)
		const listener = (event: MediaQueryListEvent) => {
			setIsDarkMode(event.matches)
		}
		mediaQuery.addEventListener('change', listener)
		onCleanup(() => {
			disposed = true
			window.removeEventListener('keydown', handleKeyDown)
			mediaQuery.removeEventListener('change', listener)
			delete window.handleRunPause
			delete window.handleStep
			delete window.handleReset
			delete window.on_web_ui_ready
		})

		// Register cleanup synchronously, while Solid still owns this mount.
		isReady = true
		while (pendingReadyCalls > 0 && !disposed) {
			pendingReadyCalls--
			await initializeEvm()
		}
	})

	createEffect(() => {
		if (isRunning() && bytecode()) {
			// Use executionSpeed with validation
			const speed = Math.max(10, Math.min(5000, executionSpeed()))
			const intervalId = setInterval(async () => {
				try {
					const newState = await stepEvm()
					if (newState.completed) {
						setIsRunning(false)
					}
					setState(newState)
				} catch (err) {
					setError(`${err}`)
					setIsRunning(false)
				}
			}, speed)
			onCleanup(() => {
				clearInterval(intervalId)
			})
		}
	})

	createEffect(() => {
		if (isDarkMode()) {
			document.documentElement.classList.add('dark')
		} else {
			document.documentElement.classList.remove('dark')
		}
	})

	return (
		<ErrorBoundary>
			<EvmDebugger
				isDarkMode={isDarkMode}
				setIsDarkMode={setIsDarkMode}
				isRunning={isRunning}
				setIsRunning={setIsRunning}
				error={error}
				setError={setError}
				state={state}
				setState={setState}
				bytecode={bytecode}
				setBytecode={setBytecode}
				executionSpeed={executionSpeed}
				setExecutionSpeed={setExecutionSpeed}
				handleRunPause={handleRunPause}
				handleStep={handleStep}
				handleReset={handleReset}
			/>
			<Toaster />
		</ErrorBoundary>
	)
}

export default App
