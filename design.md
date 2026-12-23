# Design: Muse Friends

The locked system. Every Hallmark run reads this first and pages share it. Change it on purpose; the file is the rule.

Note: the product design spec lives at `../design.md` (30 Oct 2026, group-first design, permission model, data model). This file is the visual system only; it does not replace that spec.

Genre: playful. Shape: app screen (landing page: hero Stage). Theme: brand (vibe: "quiet, warm, a little playful"). Locking this as the project's system.

## System
- Genre: playful
- Shape of the first page: app screen (Home); landing page: hero Stage
- Theme: brand (vibe: "quiet, warm, a little playful")
- Axes: light / grotesk-sans / chromatic-green · posture: restrained (app), Stage (landing hero)

## Tokens
`tokens.css` is the source of truth. The roles:
```css
:root {
  --color-paper: oklch(97.1% 0.006 85);  --color-paper-2: oklch(98.9% 0.006 85);  --color-paper-3: oklch(95.4% 0.011 77);
  --color-ink: oklch(22.5% 0.011 73);  --color-ink-2: oklch(45.5% 0.021 73);  --color-muted: oklch(50.7% 0.018 77);  --color-rule: oklch(90.9% 0.015 81);
  --color-accent: oklch(44.1% 0.056 173);  --color-accent-ink: oklch(98.9% 0.006 85);  --color-focus: oklch(22.5% 0.011 73);
  --font-display: "IBM Plex Sans", system-ui, sans-serif;  --font-body: "IBM Plex Sans", system-ui, sans-serif;  --font-outlier: "IBM Plex Mono", ui-monospace, monospace;
  --radius-card: 16px;  --radius-pill: 999px;  --rule-hair: 1px;  --shadow-card: none;
}
```
The spacing scale (4px), the type scale (1.2 ratio, heads 600), the easings and the durations are the scaffold's and live in `tokens.css`. Dark mode is a second block in the same file; brand green stays the brand surface in both themes, sage is the dark-mode accent. The app's own token names (--paper, --brand, --warn, --sans, --mono, --radius) are aliases of these and stay readable. Hex originals: design-language.md §2. Focus on the green band is cream, not ink (per-band rule, not a token).

## Controls
- Primary: deep-green fill, cream text · 12px radius · 32–40px tall, 44px hit target
- Secondary: outline or text · same radius and height

## Motion
- Character: calm; one reveal at most (confirm-in, 220ms); under reduced motion everything ends at once.

## Shell (the project's own, kept)
- Desktop ≥1024px: left rail 232px + fluid content, max 1280px. Below: rail becomes a pill row under the header.
- Header band: deep green, A mark + cream name, the one bright moment at the top of every screen.
- Signature: the green confirmed card (cream on green, everyone's names on it). Landing: the walking-to-cafe illustration + the rotating hero word.

## Exports
`tokens.css` in this project (web/app/tokens.css). The landing page links it (`app/tokens.css`) and keeps its page-specific rules inline. Tailwind, DTCG or shadcn blocks are added here on request, per `export-formats.md`.

## Variants
- None yet. A page that genuinely needs something else amends this file here instead of overriding it locally.
