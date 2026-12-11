# Design tokens

You won't find a written design spec here. That's deliberate. The running
app is the source of truth:

| What | File | Notes |
|------|------|-------|
| Color tokens | `client/src/index.css` | HSL custom properties, light + dark blocks. Never hardcode a hex. |
| shadcn config | `components.json` | style `new-york`, baseColor `neutral`. |
| Fonts, status colors | `tailwind.config.ts` | `font-sans` / `font-serif` / `font-mono` resolve to CSS variables. |
| Spacing | Tailwind default scale | 4px grid: 4, 8, 16, 24, 32, 48, 64. No arbitrary values. |
| Components | `client/src/components/ui/` | shadcn/ui over Radix, icons from `lucide-react`. |

Don't keep a second hand-written copy of these tokens here. If a value
matters, put it in `client/src/index.css`.

`tokens-v3-handoff.css` in this folder is a locked reference file.
`client/src/lib/design-tokens.test.ts` checks production CSS against it as a
regression guard. Only that test reads it.
