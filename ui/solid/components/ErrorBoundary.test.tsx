import { fireEvent, render, screen } from '@solidjs/testing-library'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ErrorBoundary from './ErrorBoundary'

describe('ErrorBoundary', () => {
	afterEach(() => vi.restoreAllMocks())

	it('remounts the failed child on retry without reloading the page', async () => {
		const problem = new Error('Temporary initialization failure')
		const report = vi.fn()
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
		let available = false
		const Child = () => {
			if (!available) throw problem
			return <div>Debugger ready</div>
		}
		render(() => (
			<ErrorBoundary onError={report}>
				<Child />
			</ErrorBoundary>
		))

		expect(screen.getByText(problem.message)).toBeInTheDocument()
		expect(screen.getByText('View details')).toBeInTheDocument()
		expect(report).toHaveBeenCalledWith(problem)
		available = true
		fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

		expect(await screen.findByText('Debugger ready')).toBeInTheDocument()
		expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument()
		expect(reload).not.toHaveBeenCalled()
	})

	it('offers a page reload when an error has no diagnostic details', () => {
		const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const Child = () => {
			const problem = new Error()
			problem.stack = undefined
			throw problem
		}
		render(() => (
			<ErrorBoundary>
				<Child />
			</ErrorBoundary>
		))
		expect(screen.getByText('An unexpected error occurred')).toBeInTheDocument()
		expect(screen.queryByText('View details')).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
		expect(reload).toHaveBeenCalledOnce()
	})

	it('passes a working retry to custom fallbacks after repeated failures', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {})
		let attempts = 0
		const Child = () => {
			attempts++
			if (attempts < 3) throw new Error(`attempt ${attempts}`)
			return <div>Recovered</div>
		}
		render(() => (
			<ErrorBoundary
				fallback={(error, retry) => (
					<button type="button" onClick={retry}>
						{error.message}
					</button>
				)}
			>
				<Child />
			</ErrorBoundary>
		))

		fireEvent.click(screen.getByRole('button', { name: 'attempt 1' }))
		fireEvent.click(await screen.findByRole('button', { name: 'attempt 2' }))
		expect(await screen.findByText('Recovered')).toBeInTheDocument()
		expect(attempts).toBe(3)
	})
})
