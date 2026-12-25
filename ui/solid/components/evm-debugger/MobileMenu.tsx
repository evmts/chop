import MenuIcon from 'lucide-solid/icons/menu'
import XIcon from 'lucide-solid/icons/x'
import { type Component, createEffect, createSignal, For, onCleanup, onMount, Show, type Setter } from 'solid-js'
import { Portal } from 'solid-js/web'
import { Button } from '~/components/ui/button'
import { createDismiss } from '~/lib/createDismiss'
import { panels } from '~/lib/panels'

const MENU_ID = 'mobile-panel-menu'

interface MobileMenuProps {
	activePanel: string
	setActivePanel: Setter<string>
}

const MobileMenu: Component<MobileMenuProps> = (props) => {
	const [isOpen, setIsOpen] = createSignal(false)
	const [isMobile, setIsMobile] = createSignal(false)
	let trigger: HTMLButtonElement | undefined
	let menu: HTMLElement | undefined
	let backdrop: HTMLDivElement | undefined

	onMount(() => {
		const updateViewport = () => {
			const mobile = window.innerWidth < 768
			setIsMobile(mobile)
			if (!mobile) setIsOpen(false)
		}
		updateViewport()
		window.addEventListener('resize', updateViewport)
		onCleanup(() => window.removeEventListener('resize', updateViewport))
	})

	const closeAndRestoreFocus = () => {
		setIsOpen(false)
		trigger?.focus()
	}

	const handlePanelSelect = (panelId: string) => {
		props.setActivePanel(panelId)
		closeAndRestoreFocus()
	}

	createDismiss({
		isOpen,
		// The backdrop closes the menu on click, so a press on it never reaches the page underneath.
		elements: () => [trigger, menu, backdrop],
		onOutside: () => setIsOpen(false),
		onEscape: closeAndRestoreFocus,
	})

	// The menu is portalled to the end of the document, so move focus into it on open.
	createEffect(() => {
		if (isOpen()) menu?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
	})

	return (
		<>
			<Button
				ref={trigger}
				variant="ghost"
				size="icon"
				onClick={() => setIsOpen(!isOpen())}
				hidden={!isMobile()}
				class="pointer-coarse:size-10 md:hidden"
				aria-label="Open menu"
				aria-expanded={isOpen()}
				aria-controls={isOpen() ? MENU_ID : undefined}
			>
				<Show when={isOpen()} fallback={<MenuIcon class="h-5 w-5" />}>
					<XIcon class="h-5 w-5" />
				</Show>
			</Button>

			<Show when={isOpen()}>
				<Portal>
					<div
						ref={backdrop}
						class="fixed inset-0 z-50 bg-black/50 md:hidden"
						onClick={closeAndRestoreFocus}
						aria-hidden="true"
					/>
					<nav
						ref={menu}
						id={MENU_ID}
						aria-label="Mobile panel selection"
						class="fixed inset-x-0 top-18 z-50 mx-3 max-h-[calc(100dvh-5.25rem)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-background shadow-lg sm:mx-6 md:hidden"
					>
						<div class="flex flex-col p-4">
							<h2 class="mb-4 text-sm font-medium text-muted-foreground">Select Panel</h2>
							<div class="flex flex-col gap-2">
								<For each={panels}>
									{(panel) => (
										<button
											type="button"
											onClick={() => handlePanelSelect(panel.id)}
											class={`min-h-[44px] rounded-md px-4 py-2 text-left transition-colors ${
												props.activePanel === panel.id
													? 'bg-amber-100 font-medium text-foreground dark:bg-amber-950'
													: 'text-foreground/80 hover:bg-accent hover:text-foreground'
											}`}
											aria-pressed={props.activePanel === panel.id}
										>
											{panel.label}
										</button>
									)}
								</For>
							</div>
						</div>
					</nav>
				</Portal>
			</Show>
		</>
	)
}

export default MobileMenu
