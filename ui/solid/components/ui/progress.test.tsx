import { render, screen } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'
import { Progress, ProgressLabel, ProgressValueLabel } from './progress'

describe('Progress Component', () => {
	describe('Basic Rendering', () => {
		it('should render progress with value', () => {
			render(() => <Progress value={50} />)
			// Progress component from Kobalte should be in document
			expect(document.querySelector('[role="progressbar"]')).toBeInTheDocument()
		})

		it('should render with label', () => {
			render(() => (
				<Progress value={60}>
					<ProgressLabel>Loading...</ProgressLabel>
				</Progress>
			))
			expect(screen.getByText('Loading...')).toBeInTheDocument()
		})

		it('should render with value label', () => {
			render(() => (
				<Progress value={75}>
					<ProgressValueLabel />
				</Progress>
			))
			expect(document.querySelector('[role="progressbar"]')).toBeInTheDocument()
		})
	})

	describe('Size Variants', () => {
		it('should render small size', () => {
			const { container } = render(() => <Progress value={50} size="sm" />)
			const track = container.querySelector('.h-1')
			expect(track).toBeInTheDocument()
		})

		it('should render medium size (default)', () => {
			const { container } = render(() => <Progress value={50} size="md" />)
			const track = container.querySelector('.h-2')
			expect(track).toBeInTheDocument()
		})

		it('should render large size', () => {
			const { container } = render(() => <Progress value={50} size="lg" />)
			const track = container.querySelector('.h-3')
			expect(track).toBeInTheDocument()
		})

		it('should use medium as default size', () => {
			const { container } = render(() => <Progress value={50} />)
			const track = container.querySelector('.h-2')
			expect(track).toBeInTheDocument()
		})
	})

	describe('Indeterminate State', () => {
		it('should render indeterminate progress with animation', () => {
			const { container } = render(() => <Progress indeterminate value={0} />)
			const fill = container.querySelector('.animate-pulse')
			expect(fill).toBeInTheDocument()
			expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
		})

		it('should not animate when indeterminate is false', () => {
			const { container } = render(() => <Progress indeterminate={false} value={50} />)
			const fill = container.querySelector('.animate-pulse')
			expect(fill).not.toBeInTheDocument()
			expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
		})
	})

	describe('Custom Styling', () => {
		it('should accept custom className', () => {
			const { container } = render(() => <Progress value={50} class="custom-progress" />)
			const progress = container.querySelector('.custom-progress')
			expect(progress).toBeInTheDocument()
		})

		it('should accept custom fill className', () => {
			const { container } = render(() => <Progress value={50} fillClass="custom-fill" />)
			const fill = container.querySelector('.custom-fill')
			expect(fill).toBeInTheDocument()
		})
	})

	describe('Progress Values', () => {
		it('sizes the fill to the current percentage through completion and reset', async ({ onTestFinished }) => {
			const [value, setValue] = createSignal(0)
			render(() => <Progress value={value()} fillClass="test-fill" />)
			const fill = screen.getByRole('progressbar').querySelector('.test-fill')!

			// Vitest omits app.css. Apply the actual Tailwind utilities from the rendered fill.
			const { build } = await compile('@tailwind utilities;')
			const styles = document.createElement('style')
			styles.textContent = build([...fill.classList])
			document.head.append(styles)
			onTestFinished(() => styles.remove())

			for (const percentage of [0, 25, 100, 0]) {
				setValue(percentage)
				expect(getComputedStyle(fill).width).toBe(`${percentage}%`)
			}
		})
	})

	describe('Accessibility', () => {
		it('should have proper role', () => {
			render(() => <Progress value={50} />)
			expect(document.querySelector('[role="progressbar"]')).toBeInTheDocument()
		})

		it('should support aria-label', () => {
			render(() => <Progress value={50} aria-label="Upload progress" />)
			const progress = document.querySelector('[role="progressbar"]')
			expect(progress).toHaveAttribute('aria-label', 'Upload progress')
		})
	})

	describe('Type Safety', () => {
		it('should export ProgressProps type', () => {
			// Type-only test - if this compiles, it passes
			const props: import('./progress').ProgressProps = {
				value: 50,
				size: 'md',
				indeterminate: false,
			}
			expect(props).toBeDefined()
		})
	})
})
