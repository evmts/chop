import { type Accessor, createEffect, onCleanup } from 'solid-js'

interface DismissOptions {
	isOpen: Accessor<boolean>
	/** Elements that belong to the menu, including its trigger. */
	elements: () => (HTMLElement | undefined)[]
	/** Called when the pointer or focus lands outside the menu. */
	onOutside: () => void
	/** Called on Escape, where focus should return to the trigger. */
	onEscape: () => void
}

/** Closes a lightweight menu on Escape, outside pointer presses and focus leaving it. */
export const createDismiss = (options: DismissOptions) => {
	createEffect(() => {
		if (!options.isOpen()) return

		const handleOutside = (event: Event) => {
			if (!options.elements().some((element) => element?.contains(event.target as Node))) options.onOutside()
		}
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented) return
			event.preventDefault()
			options.onEscape()
		}

		document.addEventListener('pointerdown', handleOutside)
		document.addEventListener('focusin', handleOutside)
		document.addEventListener('keydown', handleKeyDown)
		onCleanup(() => {
			document.removeEventListener('pointerdown', handleOutside)
			document.removeEventListener('focusin', handleOutside)
			document.removeEventListener('keydown', handleKeyDown)
		})
	})
}
