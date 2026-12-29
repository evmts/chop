import { readFileSync } from 'node:fs'
import { parse } from 'postcss'
import { expect, it } from 'vitest'
import { badgeVariants } from './components/ui/badge'
import { buttonVariants } from './components/ui/button'

// Vitest stubs CSS imports. Verify the theme Tailwind receives.
const stylesheet = parse(readFileSync('solid/app.css', 'utf8'))

function token(selector: string, name: string) {
	let value = ''
	stylesheet.walkDecls(name, (declaration) => {
		const parent = declaration.parent
		if (parent?.type === 'rule' && parent.selector === selector) value = declaration.value
	})
	expect(value, `${name} in ${selector}`).toMatch(/^#[0-9a-f]{6}$/i)
	return [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16))
}

function luminance(rgb: number[]) {
	const [red, green, blue] = rgb.map((channel) => {
		const x = channel / 255
		return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
	})
	return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

it('exposes the foreground utility used by destructive controls', () => {
	const theme: Record<string, string> = {}
	stylesheet.walkAtRules('theme', (rule) => {
		if (rule.params !== 'inline') return
		rule.walkDecls((decl) => {
			theme[decl.prop] = decl.value
		})
	})
	expect(theme['--color-destructive']).toBe('var(--destructive)')
	expect(theme['--color-destructive-foreground']).toBe('var(--destructive-foreground)')
})

it.each([':root', '.dark'])('keeps destructive text readable at rest and on hover in %s', (selector) => {
	const bg = token(selector, '--destructive')
	const text = luminance(token(selector, '--destructive-foreground'))
	// White and black bound the light and dark surfaces behind the translucent hover fill.
	const backdrop = selector === ':root' ? 255 : 0
	for (const variant of [buttonVariants, badgeVariants]) {
		const classes = variant({ variant: 'destructive' })
		const match = classes.match(/\bhover:bg-destructive\/(\d+)\b/)
		expect(match, classes).not.toBeNull()
		for (const opacity of [1, Number(match?.[1]) / 100]) {
			const fill = luminance(bg.map((channel) => channel * opacity + backdrop * (1 - opacity)))
			const ratio = (Math.max(fill, text) + 0.05) / (Math.min(fill, text) + 0.05)
			expect(ratio, classes).toBeGreaterThanOrEqual(4.5)
		}
	}
})
