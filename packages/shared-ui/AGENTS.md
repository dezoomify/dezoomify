# Shared UI

- Keep reusable components host-neutral: products supply storage, actions, and
  platform capabilities.
- Preserve the light palette inherited from [the legacy app](../../legacy/style.css)
  and its walnut dark-mode counterpart. Use the shared [theme](src/styles/theme.css)
  for control sizes, type, color, and focus. Edit the [logo](../../favicon.svg)
  once and regenerate its browser and desktop icons from the repository root
  with `node scripts/gen-web-icons.mjs` and `node scripts/gen-desktop-icons.mjs`.
- Use the shared [controls](src/styles/controls.css) for text and icon actions.
  Icon-only actions need an accessible name. Use the shared action row for
  wrapping and let the parent set space between sections.
- Keep the default view uncluttered, with automatic format detection. Use
  left-aligned copy, visible keyboard focus, and accessible controls. Give errors
  a plain explanation and a next action before collapsible diagnostics. Show the
  active transport; report saves only when the product confirms its disposition.
- Use the shared [translation system](src/i18n.ts) for user copy. Keep placeholders
  aligned with English; keep names, codes, URLs, and diagnostics
  literal. Use the existing lookup and fallback path.
- Bundle shared sources directly; do not maintain copied JavaScript or translation
  tables in products. Link to the [user guides](../../docs/user/README.md) for help.
