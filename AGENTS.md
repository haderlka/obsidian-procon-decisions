# AGENTS.md

Guidance for AI coding agents (and humans) working on **Pro-Con Decisions**, an Obsidian community plugin.

- Repo: https://github.com/haderlka/obsidian-procon-decisions (author `haderlka`, default branch `main`)
- Donations: `fundingUrl` in `manifest.json` → https://buymeacoffee.com/haderlka. Keep links out of the manifest `description`; the review wants a plain one-line description.
- README images and links are **absolute** GitHub URLs, so they also work in Obsidian's plugin browser, which renders the README outside GitHub. Images come from `raw.githubusercontent.com/.../main/docs/`.
- **Host every README image in `docs/`** and reference it via `raw.githubusercontent.com`.
- **The Buy Me a Coffee button sits at the top of the README**, under the intro — just the linked button, **no** extra text link (the user removed it). The community site (community.obsidian.md) removes README images whose URL contains "buymeacoffee", whatever the host. It dropped both `cdn.buymeacoffee.com/…` and our own `docs/buymeacoffee.png`. So the button is `docs/support-button.png` (the official button scaled to 42px height). Keep "buymeacoffee"/"coffee" out of the image file name and alt text.

## What it does

A `procon` fenced code block contains a Markdown table of weighted pro/con arguments. The plugin renders the block as interactive cards (two columns plus a result bar). All editing happens in the rendered view and is written back into the table.

````markdown
```procon
| Side | Argument    | Weight |
| ---- | ----------- | ------ |
| pro  | Good reason | 4      |
| con  | Bad reason  | 2      |
```
````

## Commands

| Command | Purpose |
| ------- | ------- |
| `npm ci` | Install dependencies |
| `npm run dev` | esbuild watch → `main.js` |
| `npm run build` | `tsc` type-check + production bundle |
| `npm run lint` | ESLint with `eslint-plugin-obsidianmd`, the rules the official review uses, with `--max-warnings 0`. Also runs `validate-manifest` on manifest.json and `validate-license` on LICENSE (custom parsers in `tools/eslint-parsers.mjs`; the recommended config doesn't reach those files) and `@typescript-eslint/no-deprecated`. **Must be clean before a release.** |
| `npm audit` | Must report 0 vulnerabilities (CI runs it). `moment` is pinned via `overrides` because `obsidian` pulls in a vulnerable version. `minimatch@^9` is overridden to 11 because `@microsoft/eslint-plugin-sdl` (via `eslint-plugin-obsidianmd`) pins `eslint-plugin-n` 17.10.3, which uses the vulnerable minimatch 9. Keep the override version-scoped: a nested `"eslint-plugin-n": { "minimatch": … }` override leaked minimatch 11 into eslint itself, which needs 3.x. Drop it once sdl updates. |
| `npm test` | `node:test` unit tests in `tests/`. Node ≥ 22.18 runs `.ts` directly, so tests import `../src/model.ts` with the extension. |
| `npm run screenshots` | Regenerates the README images in `docs/` (see "Testing UI changes without Obsidian"). Run it after any visual change. |

Run `lint`, `test` and `build` after every change.

**Git is the user's job.** Agents must not run git commands that change the repository: no `commit`, `push`, `tag`, `merge`, `rebase`, `reset`, `checkout`/`switch`, `stash`, `add` and so on. This also rules out `npm version`, which commits and tags. Read-only commands (`status`, `diff`, `log`, `show`, `ls-remote`) are fine. When a change is ready, tell the user which commands to run.

## Layout

```
src/model.ts     Pure logic, no Obsidian imports: parse, serialize, tally, ratingOf, fence options, diffEntries
src/main.ts      Plugin, DecisionRenderer (MarkdownRenderChild), writeBlock, settings tab
styles.css       All styling. Colored design first, the "Plain" overrides at the end
tests/           Unit tests for model.ts
tools/screenshots/  Screenshot tool: Obsidian API shim + note-like page + headless-browser script
docs/            README screenshots (generated, committed)
manifest.json    id "procon-decisions". Keep version in sync via `npm version`
versions.json    plugin version → minAppVersion
.github/workflows  ci.yml (lint/test/build), release.yml (tag → attested draft release)
```

Keep `model.ts` free of Obsidian and DOM dependencies so it stays unit-testable.

## Architecture and non-obvious decisions

- **Data format.** A code block (not a bare table) was chosen because it's the only reliable way to render custom, interactive UI in *both* Live Preview and Reading view via `registerMarkdownCodeBlockProcessor`. The content is still a plain Markdown table.
- **Parsing is lenient.** Side accepts `pro/+/yes/for` and `con/contra/-/no/against`. Weight accepts numbers or runs of symbols (`★★★`). Words in the weight column must *not* count as symbols; that was an actual bug. Rows with unknown sides (such as the header) are skipped.
- **Per-block options** live on the fence line (````procon 2/3-majority hide-results````), parsed by `parseFenceOptions` from `getSectionInfo().text`. Each option has one word per value (`OPTION_WORDS`) and falls back to the global setting. `max-weight=N` is the one option with a value (`MAX_WEIGHT_WORD`): it is clamped to 3–20 and kept by `setFenceOption`; the renderer stores the effective value in `this.maxWeight`, so use that, not `settings.maxWeight`, inside a block. Embeds (no section info) always use the globals. Unknown words are ignored and kept.
- **Hidden results.** "Show results" / the eye button write `show-results` / `hide-results` into the fence line (`writeFence`), so revealing is permanent and syncs. **Obsidian does not re-render a block when only its fence line changes**, so `setRevealed` re-renders itself and keeps the clicked state in `shownResults` until a render reads the same value from the note (read-only embeds only have that map). The hide button only appears when hiding is on globally or the fence line has a hide/show word. Hidden also hides the Σ column sums (they give the result away). With no entries, neither bar nor button shows.
- **Verdict** (`ratingOf`, issue #1) is always shown. The "Verdict" setting is a dropdown (the earlier on/off toggle confused the user): **1/2 majority** (default; heavier side wins, tie = maybe) or **2/3 majority** (from markusfisch/Libra: yes if pro ≥ 2 × con, no if con ≥ 2 × pro, else maybe; in the bar that's the middle third).
- **Title line.** An optional `#…` or `title:` line is parsed and preserved on write, including its heading level, but **not rendered**. The user explicitly didn't want a heading in the card.
- **Writing back** (`writeBlock` in `main.ts`):
  - `ctx.getSectionInfo(el)` gives the fence lines. Always verify that `lineStart` matches the opening ```` ```procon ```` fence and `lineEnd` a closing fence before writing. Otherwise abort and show a notice.
  - If a MarkdownView in *source/Live Preview* mode has the file open, use `editor.replaceRange`, which keeps undo history and cursor. Otherwise use `vault.process` and preserve the file's line endings (`\r\n` vs `\n`).
  - If `getSectionInfo` returns null (for example inside an embed), the block renders **read-only** (`is-readonly`).
- **Re-render model.** Every write makes Obsidian destroy and re-create the block. So:
  - Animations of *what changed* use a module-level `memory` map (key: `sourcePath::lineStart`) holding the previous entries and tally. `diffEntries` classifies each entry as `new`/`changed`/`moved`.
  - Focus after adding an entry is restored through `focusHints`, so the user can keep typing.
  - The add field also commits on **blur** (user request: Enter must not be the only way). Enter sets a `submitted` flag so the blur from the re-render doesn't add twice. A blur commit restores focus only if the user moved straight to the other add field (`relatedTarget`); otherwise focus goes where the user clicked. Esc clears the text first, so its blur adds nothing.
  - Transitions (bar width, count-up numbers) start from the previous values. `whenConnected()` waits until the element is in the DOM before changing values, because the processor runs before the element is attached and a transition would not fire.
  - Removal animates *before* writing (`is-removing`, then commit after 260 ms).
  - Scroll position: `commit` stores the block's viewport offset in `scrollAnchors`. After the re-render, `keepInView` scrolls the nearest scroll container so the block sits there again. Without this, a star or delete tap on a phone jumped the view to the end of the Con list or to the top of the block.
    - The correction must happen **before the jump is painted**: in the first frame after the block is attached, then on every `scroll` event for about 400 ms (at least 5 frames). It stops early if the user scrolls. A correction even one or two frames late is a visible scroll, and Obsidian mobile then flashes its toolbar (which shows on scroll-up).
    - `commit` also blurs a focused star/button in the card before writing (except when adding, where focus is restored on purpose). The card sits inside CodeMirror's content, so a focused element there makes the editor think it has focus, and on phones it can scroll to its cursor during the rewrite.
- **Live Preview event isolation.** `isolateEvents()` stops propagation of mouse, pointer, touch, key and input events at the card root. Without this, CodeMirror moves the cursor into the block and swaps the widget for raw source. Don't remove events from that list without testing in Live Preview.
- **Dragging uses Pointer Events, not HTML5 drag-and-drop.** HTML5 DnD does not work on touch devices. The grip has `touch-action: none` so a finger drags instead of scrolling. The card follows the pointer via CSS variables `--pc-drag-x/y`.
- **No inline styles.** The review (and `obsidianmd/no-static-styles-assignment`) wants CSS classes. Dynamic values go through `el.setCssProps({"--pc-…": value})` and CSS reads the variables (`--pc-share` for the bar, `--pc-delay` for staggered animations).
- **Popout windows.** Use `window.requestAnimationFrame` / `window.setTimeout`, not the bare globals (lint rule `prefer-window-timers`).
- **Settings** are validated on load (unknown `design`/`symbol`, or out-of-range `maxWeight`, fall back to defaults). `saveSettings()` re-renders every live block through the `renderers` set, so no reload is needed.
- **Settings tab has two paths.** `getSettingDefinitions()` (Obsidian 1.13+, shows up in settings search) and `display()` as the fallback for older versions, which is never called when definitions are returned. Both share `SETTING_TEXT`, so keep them in sync. `setControlValue` goes through `saveSettings()` so blocks re-render. The `obsidian` dev dependency is 1.13.x for these types. That's fine with `minAppVersion` 1.4.0 as long as the code only *implements* new APIs and never *calls* them. `setDynamicTooltip` is deprecated and `no-deprecated` may not be disabled, so the fallback slider shows its value in a span.

## Design decisions requested by the user (don't reintroduce)

- **No** balance-scale graphic, **no** icon or heading at the top of the card.
- Result area = **only** the green/red bar plus the legend line (`10 pro · 59%` … `41% · 7 con`). No icon, no 50% marker line in the bar. **Changed later on request:** a verdict line (`Yes`/`Maybe`/`No`, a short reason, and a badge naming the rule, `1/2 majority` or `2/3 majority`) always sits above the bar, so it's clear which decision logic is used. The bar is **only green and red**, also with 2/3 majority: **no** yellow maybe zone and no split marker in the bar. "Maybe" shows only in the yellow verdict line. (Earlier tries — a translucent yellow overlay on the middle third, then a solid yellow zone drawn only while the verdict was Maybe — all looked weird to the user.)
- Hidden results: a "Show results" pill button replaces the result area; when shown, a small eye-off button sits centered in the legend line.
- **No** drop shadow under the whole card.
- Card glows (Colored): green top-left, red top-right side by side. When the columns stack (`@container (max-width: 560px)`), red moves to the **bottom** behind Con, so it doesn't bleed into Pro. The glows live on `.procon:not(.is-plain)::before`, because only the container's own pseudo-element can react to its width. `.procon` has `isolation: isolate` so the `z-index: -1` glow stays inside the card.
- Wording is **"con"**, never "contra" ("pros and cons" is the English idiom), in UI, docs and manifest. `contra` stays only as an accepted parser alias.
- **No** animation when a new entry is added (Colored design). Other animations stay: intro fade, change flash, star pop, move slide, delete fade, bar/number transitions.
- Two designs selectable in settings: **Colored** (default) and **Plain** (minimal color, *no* animations or transitions at all; the bar keeps muted green/red so it stays readable).
- Weight symbols render in groups of 5 (`SYMBOL_GROUP`, `.procon-sym-group`), so a high `max-weight` (up to 20) doesn't squeeze the text into many lines. `.procon-weight` is a grid of groups: two groups per row (rows of 10) by default, one group per row (5 + 5 + …) with two columns and a card up to 1000px wide. A pure flex-wrap version was tried and dropped: the wrapped symbol box keeps its unwrapped width, which leaves a gap and still wraps the text.
- Must work on phones: controls always visible on `(hover: none)`, finger-sized targets, and on narrow containers (`@container (max-width: 480px)`) the text sits on its own line above stars and buttons.

## CSS conventions

- Every class is prefixed with `procon-`, and state classes use `is-…`. The root `.procon` is a size container (`container-type: inline-size`), so layout reacts to the pane width rather than the window.
- Only Obsidian theme variables are used (`--background-*`, `--text-*`, `--color-green(-rgb)`, …), so light/dark themes work automatically.
- Hover-only effects belong inside `@media (hover: hover)`. On touch, `:hover` sticks after a tap.
- The Plain design is a block of `.procon.is-plain …` overrides at the end of `styles.css`.
- **No `!important`** (review warning). All `animation`/`transition` declarations live in the "Motion" block, gated by `@media (prefers-reduced-motion: no-preference)` and `.procon:not(.is-plain)`. Plain and reduced motion therefore need no overrides. Never put motion into base rules.
- The dragged card moves via the individual `translate` property, not `transform`, so animations and hover transforms can't override it.

## Obsidian review checklist

- `npm run lint` clean. The review also checks things the local lint doesn't, such as `!important` in `styles.css`.
- No `innerHTML`/`outerHTML`, no network requests, no Node/Electron APIs (`isDesktopOnly: false`).
- `manifest.json` name: Basic Latin only, no punctuation except `-`, `+` and `()`, no "Obsidian" and no "Plugin". A `/` ("Pro/Con") was rejected by the directory, which is why the name is **Pro-Con Decisions**.
- Command id/name must not contain the plugin id/name. No default hotkeys.
- UI text in sentence case.
- `manifest.json` description: short, ends with a period, doesn't start with "This plugin".
- Releases: tag == manifest version, no `v` prefix (`.npmrc` sets `tag-version-prefix=""`). Assets: `main.js`, `manifest.json`, `styles.css`. `release.yml` signs them with `actions/attest@v4` (build-provenance attestations, which the review recommends). This needs the `id-token`, `attestations` and `artifact-metadata` permissions.
- `main.js` is build output and is git-ignored.

## Testing UI changes without Obsidian

`tools/screenshots/` contains a working setup you can reuse:

- `obsidian-shim.ts` stands in for the `obsidian` module (esbuild alias). It covers the `createDiv`/`createEl`/`createSpan`/`createSvg`/`empty`/`addClass`/`toggleClass`/`setCssProps` prototype helpers, `setIcon` via the Lucide UMD build, and minimal `Plugin`/`MarkdownRenderChild`/`TFile`/`MarkdownView`/`Notice` classes. Extend it when `main.ts` starts using new Obsidian APIs.
- `entry.ts` fakes `ctx.getSectionInfo` and `app.vault.process` and re-renders after each write. Query params: `theme=light|dark`, `design=colored|plain`, `symbol=…`, `set=laptop`, `mobile=1`, `hover=<card index>`, `majority=1/2|2/3`, `hide=1` (global settings), `fence=<words>` (fence-line options).
- `page.html` is a note-like page with Obsidian's default light/dark theme variables.
- `shoot.mjs` bundles everything and captures `docs/*.png` with headless Chrome/Edge at 2× scale.

Lessons learned:
- Headless screenshots are taken right after load, before animations finish. The entry therefore renders **twice** (the second render has no diff to animate) and the page disables animations.
- Headless Chrome/Edge won't make the window narrower than about 500px. The mobile shot uses a 375px "phone frame" inside a wider window.
- `--blink-settings=primaryHoverType=1,availableHoverTypes=1,primaryPointerType=2,availablePointerTypes=2` makes `(hover: none)` match, so the touch layout is shown.
- For interactive checks in a browser pane, serve the page over http (file:// pages may be static snapshots) and add a viewport meta tag, or mobile emulation will lie.

Final verification must still happen in real Obsidian (Live Preview, Reading view, mobile).
