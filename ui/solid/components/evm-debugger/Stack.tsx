import { isMobile } from '@solid-primitives/platform'
import CopyIcon from 'lucide-solid/icons/copy'
import RectangleEllipsisIcon from 'lucide-solid/icons/rectangle-ellipsis'
import { type Component, createMemo, For, Show } from 'solid-js'
import { toast } from 'solid-sonner'
import Code from '~/components/Code'
import InfoTooltip from '~/components/InfoTooltip'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '~/components/ui/card'
import { cn } from '~/lib/cn'
import { type EvmState, formatHex } from '~/lib/types'
import { copyToClipboard } from '~/lib/utils'

/**
 * Stack component displays the EVM stack in reverse order (top at bottom).
 *
 * @remarks
 * Shows stack values with their indices, supports copying individual items.
 * The stack is displayed in reverse order for easier debugging (top of stack at bottom).
 *
 * @param props - Component props
 * @param props.state - Current EVM execution state containing the stack
 */
interface StackProps {
	state: EvmState
}

const Stack: Component<StackProps> = (props) => {
	// CRITICAL FIX: Use spread operator to avoid mutating original array
	const reversedStack = createMemo(() => [...props.state.stack].reverse())

	const handleCopy = (item: string, index: number) => {
		try {
			copyToClipboard(item)
			toast.info(
				<>
					Item at index <Code>{reversedStack().length - 1 - index}</Code> copied to clipboard
				</>,
			)
		} catch (error) {
			toast.error('Failed to copy to clipboard')
			console.error('Clipboard copy failed:', error)
		}
	}

	return (
		<Card class="overflow-hidden">
			<CardHeader class="border-b p-3">
				<div class="flex items-center justify-between">
					<CardTitle class="text-sm">Stack ({reversedStack().length})</CardTitle>
					<InfoTooltip>Top of stack at bottom</InfoTooltip>
				</div>
			</CardHeader>
			<CardContent class="max-h-[300px] overflow-y-auto p-0">
				<Show
					when={reversedStack().length > 0}
					fallback={
						<div class="flex items-center justify-center gap-2 p-8 text-muted-foreground text-sm italic">
							<RectangleEllipsisIcon class="h-5 w-5" />
							Stack is empty
						</div>
					}
				>
					<div class="divide-y">
						<For each={reversedStack()}>
							{(item, index) => (
								<div class="group flex justify-between px-4 py-1.5 transition-colors hover:bg-muted/50">
									<div class="flex items-center">
										<span class="w-16 font-medium text-muted-foreground text-xs">
											{reversedStack().length - 1 - index()}:
										</span>
										<Code class="break-all text-sm">{isMobile ? formatHex(item) : item}</Code>
									</div>
									<Button
										variant="ghost"
										size="icon"
										onClick={() => handleCopy(item, index())}
										class={cn('h-7 w-7', !isMobile && 'opacity-0 transition-opacity group-hover:opacity-100')}
										aria-label="Copy to clipboard"
									>
										<CopyIcon class="h-4 w-4" />
									</Button>
								</div>
							)}
						</For>
					</div>
				</Show>
			</CardContent>
		</Card>
	)
}

export default Stack
