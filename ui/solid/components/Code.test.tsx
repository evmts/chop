import { render, screen } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { expect, it } from 'vitest'
import Code from './Code'

it('keeps inline code semantic while updating its variant', () => {
	const [variant, setVariant] = createSignal<'outline'>()
	render(() => (
		<Code variant={variant()} class="custom-code">
			0x5b
		</Code>
	))
	const snippet = screen.getByText('0x5b')
	expect(snippet.tagName).toBe('CODE')
	expect(snippet).toHaveClass('custom-code', 'bg-secondary')
	setVariant('outline')
	expect(snippet).toHaveClass('text-foreground')
	expect(snippet).not.toHaveClass('bg-secondary')
})
