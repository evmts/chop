import '@testing-library/jest-dom/vitest'
import { cleanup } from '@solidjs/testing-library'
import { Storage } from 'happy-dom'
import { afterEach, beforeEach, vi } from 'vitest'

// Happy DOM leaves the CSS initial animation name empty. Presence transitions
// consult this property to decide whether an animationend event is pending.
const initialStyles = document.createElement('style')
initialStyles.textContent = ':where(*) { animation-name: none; }'
document.head.append(initialStyles)

// Cleanup after each test
afterEach(() => {
	cleanup()
	vi.clearAllMocks()
	vi.unstubAllGlobals()
})

// Setup window mocks before each test
beforeEach(() => {
	// Node can expose an unconfigured localStorage global before happy-dom starts.
	vi.stubGlobal('localStorage', new Storage())
	// Mock window functions that are used by App.tsx
	window.hello_world = async (name: string) => `Hello, ${name}!`
	window.load_bytecode = async (_bytecode: string) => 'OK'
	window.reset_evm = async () => 'OK'
	window.step_evm = async () => 'OK'
	window.get_evm_state = async () => 'OK'

	// Reset other window properties
	for (const name of ['handleRunPause', 'handleStep', 'handleReset', 'on_web_ui_ready']) {
		Reflect.deleteProperty(window, name)
	}
})

// Mock matchMedia
Object.defineProperty(window, 'matchMedia', {
	writable: true,
	value: (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener: () => {}, // deprecated
		removeListener: () => {}, // deprecated
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => true,
	}),
})
