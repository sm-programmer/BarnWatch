# BlindSpotFarmFinder

## Design goal

The app should look like a data-journalism or mission-control tool that someone designed with care. It is confident, clean and visually striking on the map. It is not a startup landing page and not a Windows-era form.

## Layout

- Full-bleed map.
- Floating left panel, about 360px wide. It holds the controls, the counts and the query results.
- Slim top bar. It holds the title and the status banner.
- Inside the panel, use generous spacing and a clear hierarchy:
  - One large number per source (the candidate count).
  - Small labels beneath each number.
  - A results table below.
- Panels have 8-12px rounded corners, soft shadows and subtle 1px borders. A slightly translucent background with a mild blur is allowed.
- Do not use any of these:
  - icon-in-a-circle blocks
  - a three-column feature row
  - a stepper
  - a fake footer

## Visual rules

- Never use purple or pink gradients, gradient text, or neon glows on text.
- Never use emojis, decorative icons or stock illustrations.
- Simple inline SVG icons are fine for toggles and close buttons.

## Motion

Keep motion small and purposeful, under 400ms.

- Clicking the map drops a query point. The radius ring expands from it, and the results fade into the table.
- Counts tick up when a query returns.
- Layer toggles fade footprints in and out.
- Nothing else moves. No looping animations, no parallax, no confetti, and no spinners over static files.

## Copy

- Write plain, specific copy. Use short sentences and the active voice.
- Banned words: revolutionize, seamless, powerful, leverage, cutting-edge, unlock, empower, journey, "AI-powered", "next-generation", game-changing.
- No exclamation marks and no emojis.
- No invented stats, testimonials, logos or team photos.
- No lorem ipsum. Use real data or clearly empty states.

## Design skills

Project skills live in `.claude/skills/`. Use them when building or reviewing UI:

- `frontend-design`, `ui-ux-pro-max`, `taste-skill`: direction, layout and type.
- `impeccable` (`/audit`, `/polish`), `hallmark`, `unslop`: remove generic or AI-looking output.
- `emil-design-eng`, `animate`, `review-animations`, `gsap-*`: motion. Follow the Motion rules above.

If a skill's advice conflicts with this file, this file wins.
