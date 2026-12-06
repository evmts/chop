import { render, screen } from '@solidjs/testing-library'
import { toast } from 'solid-sonner'
import { expect, it } from 'vitest'
import { Toaster } from './sonner'

it('announces a debugger notification with its description', async () => {
	render(() => <Toaster />)
	const id = toast('Bytecode loaded', { description: 'Ready to step', duration: Infinity })
	try {
		expect(await screen.findByText('Bytecode loaded')).toBeInTheDocument()
		const description = screen.getByText('Ready to step')
		expect(description.closest('[data-sonner-toast]')).toHaveClass('toast')
	} finally {
		toast.dismiss(id)
	}
})
