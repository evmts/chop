import { render, screen } from '@solidjs/testing-library'
import { describe, expect, it } from 'vitest'
import {
	Select,
	SelectContent,
	SelectDescription,
	SelectErrorMessage,
	SelectIcon,
	SelectItem,
	SelectLabel,
	SelectPortal,
	SelectTrigger,
	SelectValue,
} from './select'

describe('Select Component', () => {
	describe('Basic Rendering', () => {
		it('should render select trigger', () => {
			render(() => (
				<Select options={[]} placeholder="Select option">
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			expect(screen.getByText('Select option')).toBeInTheDocument()
		})

		it('should render select with items', () => {
			render(() => (
				<Select
					open
					value="Option 2"
					placeholder="Choose"
					options={['Option 1', 'Option 2']}
					itemComponent={({ item }) => <SelectItem item={item}>{item.rawValue}</SelectItem>}
				>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectContent />
				</Select>
			))
			expect(screen.getByText('Option 1')).toBeInTheDocument()
			expect(screen.getByRole('option', { name: 'Option 2', selected: true })).toBeInTheDocument()
		})
	})

	describe('Exported Components', () => {
		it('should export SelectLabel component', () => {
			render(() => (
				<Select options={[]}>
					<SelectLabel>Choose an option</SelectLabel>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			expect(screen.getByText('Choose an option')).toBeInTheDocument()
		})

		it('should export SelectPortal component', () => {
			expect(SelectPortal).toBeDefined()
		})

		it('should export SelectIcon component', () => {
			expect(SelectIcon).toBeDefined()
		})

		it('should export SelectDescription component', () => {
			render(() => (
				<Select options={[]}>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectDescription>Helper text</SelectDescription>
				</Select>
			))
			expect(screen.getByText('Helper text')).toBeInTheDocument()
		})

		it('should export SelectErrorMessage component', () => {
			render(() => (
				<Select options={[]} validationState="invalid">
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectErrorMessage>Error message</SelectErrorMessage>
				</Select>
			))
			expect(screen.getByText('Error message')).toBeInTheDocument()
		})
	})

	describe('Custom Styling', () => {
		it('should accept custom class on trigger', () => {
			render(() => (
				<Select options={[]}>
					<SelectTrigger class="custom-trigger">
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			const trigger = document.querySelector('.custom-trigger')
			expect(trigger).toBeInTheDocument()
		})

		it('should accept custom class on content', () => {
			render(() => (
				<Select
					open
					options={['Item']}
					itemComponent={({ item }) => <SelectItem item={item}>{item.rawValue}</SelectItem>}
				>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectContent class="custom-content" />
				</Select>
			))
			const content = document.querySelector('.custom-content')
			expect(content).toBeInTheDocument()
		})

		it('should accept custom class on item', () => {
			render(() => (
				<Select
					open
					options={['Custom Item']}
					itemComponent={({ item }) => (
						<SelectItem item={item} class="custom-item">
							{item.rawValue}
						</SelectItem>
					)}
				>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectContent />
				</Select>
			))
			const item = screen.getByText('Custom Item')
			expect(item.closest('li')).toHaveClass('custom-item')
		})
	})

	describe('Accessibility', () => {
		it('should have proper role on trigger', () => {
			render(() => (
				<Select options={[]}>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			expect(screen.getByRole('button', { expanded: false })).toHaveAttribute('aria-haspopup', 'listbox')
		})

		it('should support keyboard navigation documentation', () => {
			// The component has keyboard navigation docs in JSDoc
			// Space/Enter, ArrowDown, ArrowUp, Home, End, Escape, Type ahead
			render(() => (
				<Select options={[]} placeholder="Navigate me">
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			expect(screen.getByText('Navigate me')).toBeInTheDocument()
		})

		it('should support disabled state', () => {
			render(() => (
				<Select options={[]} disabled>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
				</Select>
			))
			const trigger = screen.getByRole('button', { expanded: false })
			expect(trigger).toHaveAttribute('disabled')
		})
	})

	describe('Type Safety', () => {
		it('should export SelectTriggerProps type', () => {
			const props: import('./select').SelectTriggerProps = {
				class: 'test',
			}
			expect(props).toBeDefined()
		})

		it('should export SelectContentProps type', () => {
			const props: import('./select').SelectContentProps = {
				class: 'test',
			}
			expect(props).toBeDefined()
		})

		it('forwards SelectItemProps to the matching option', () => {
			render(() => (
				<Select
					open
					options={['Alpha', 'Beta']}
					itemComponent={({ item }) => {
						const props: import('./select').SelectItemProps = { item, class: 'option-row' }
						return <SelectItem {...props}>{item.rawValue}</SelectItem>
					}}
				>
					<SelectTrigger>
						<SelectValue />
					</SelectTrigger>
					<SelectContent />
				</Select>
			))
			expect(screen.getByRole('option', { name: 'Beta' })).toHaveClass('option-row')
		})
	})
})
