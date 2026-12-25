/**
 * Minimal local stand-in for the `smithers` module that scripts/chop-workflow imports. It lets the
 * unmodified workflow.tsx run with canned agent answers: no model, provider, subprocess or database.
 *
 * Assumed semantics, taken from how workflow.tsx uses them: children run in order, the tree is rendered
 * again after every task, `outputMaybe` returns a node's latest output, and Ralph repeats its body until
 * `until` holds or `maxIterations` is reached, after which "return-last" continues normally.
 */
type Element = { readonly type: unknown; readonly props: Record<string, unknown> }
type Agent = { readonly role: string }
type Context = { readonly outputMaybe: (table: unknown, where: { nodeId: string }) => unknown }
export type Answer = (nodeId: string, prompt: string) => unknown

const tag = (name: string) => Object.assign(() => name, { tag: name })
export const Workflow = tag("Workflow")
export const Task = tag("Task")
export const Sequence = tag("Sequence")
export const Parallel = tag("Parallel")
export const Ralph = tag("Ralph")
const agent = (role: string) =>
	class {
		readonly role = role
	}
export const ClaudeCodeAgent = agent("claude")
export const CodexAgent = agent("codex")
export const GeminiAgent = agent("gemini")

export const smithers = (_db: unknown, render: (ctx: Context) => Element) => render
export const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
export const jsxs = jsx
export const jsxDEV = jsx
export const Fragment = Sequence

export const replay = (render: (ctx: Context) => Element, answer: Answer) => {
	const outputs = new Map<string, unknown>()
	const calls: { id: string; agent: string }[] = []
	const childrenOf = (e: Element): Element[] =>
		([e.props.children] as unknown[]).flat(9).filter((c): c is Element => typeof c === "object" && c !== null)
	/** Render the tree against current outputs and find the element at `path`. */
	const at = (path: readonly number[]): Element =>
		path.reduce((e, i) => childrenOf(e)[i] as Element, render({ outputMaybe: (_, { nodeId }) => outputs.get(nodeId) }))
	const visit = (path: readonly number[]): void => {
		const kind = (at(path).type as { tag: string }).tag
		if (kind === "Task") {
			const { id, agent, children, outputSchema, skipIf } = at(path).props as {
				id: string
				agent?: Agent
				children: unknown
				outputSchema?: { parse: (x: unknown) => unknown }
				skipIf?: boolean
			}
			if (skipIf) return
			if (!agent) outputs.set(id, children)
			else {
				const value = answer(id, String(children))
				outputs.set(id, outputSchema ? outputSchema.parse(value) : value)
				calls.push({ id, agent: agent.role })
			}
			return
		}
		const body = () => childrenOf(at(path)).forEach((_, i) => visit([...path, i]))
		if (kind !== "Ralph") {
			body()
			return
		}
		const limit = at(path).props.maxIterations as number
		for (let i = 0; i < limit && !at(path).props.until; i++) body()
	}
	visit([])
	return { outputs, calls }
}
