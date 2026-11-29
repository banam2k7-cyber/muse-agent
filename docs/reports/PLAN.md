# Muse Agent Sidebar — Cursor UI/UX Redesign Plan

> **Status:** Draft — awaiting approval. **No source code has been modified yet.**
> **Surface Mode (Impeccable):** `Operate` (IDE tool sidebar — precision, scanability, density, restraint, and native familiarity take priority over marketing theatrics).
> **Visual Source of Truth:** Cursor `DESIGN.md` (`VoltAgent/awesome-design-md`, adapted for a VS Code dark/light sidebar).
> **Review Standards:** Impeccable (`critique`, `audit`, `polish`) + Taste Skill (`design-taste-frontend`: one system, equal edges, no AI slop, max nesting depth, keyboard & contrast discipline).
> **Scope Constraint:** **UI/UX only.** Zero changes to features, backend logic, API endpoints, `extension/src/*`, `backend/*`, `postMessage` contracts, or security/journal/approval mechanics.

---

## 0. Current State Audit (Baseline)

Before making changes, the current sidebar (`extension/media/chat.html`, `chat.css`, `chat.js`, `markdown.js`) has the following mismatches against the Cursor visual target:

1. **Wrong design language:** `chat.css` currently implements **Claude `DESIGN.md`** tokens — terracotta accent (`#cc785c`), warm terracotta-tinted surfaces (`--muse-surface-warm`), and Cambria serif headline in `.empty-state`.
2. **Shadows & elevation drift:** `.mode-menu` and `.mention-menu` use heavy `box-shadow: 0 6px 18px rgba(0, 0, 0, 0.24)` instead of Cursor's hairline-only depth.
3. **Nested card violations:** `.approval-card` nests bordered boxes (`.approval-warn` and `.code-card`), and `.step-item` nests `.step-error-card` and `.step-detail` below a separate second-line `"Chi tiết"` toggle.
4. **Overused accent color:** `--muse-accent` is used on `.dot.online`, `.icon-btn:hover`, `.step-item.ok .step-icon`, `.step-raw > summary:hover`, `.mention-item:hover`, and `.suggestion-card:hover`, diluting accent scarcity.
5. **Mode selector state contrast:** A top tab bar is already absent in `chat.html` and the mode picker already lives at bottom-left of `.composer-bar` (with `Chat`, `Edit`, `Agent`, `Turbo`), **but** active vs. unselected mode contrast is weak (warm tint instead of a clearly darker/more filled active state).
6. **Tool-call verbosity:** `.step-raw` ("Chi tiết") renders on a second line below every tool step even when collapsed, doubling vertical height for every tool call.

---

## 1. Visual Source of Truth — Cursor `DESIGN.md` Tokens & VS Code Adaptation

### 1.1 Exact Raw Tokens from Cursor `DESIGN.md`

#### Colors
| Token | Raw Value | Original Role in Cursor `DESIGN.md` | Sidebar Usage Decision |
|---|---|---|---|
| `colors.primary` | `#f54e00` | Cursor Orange — primary CTAs, wordmark (scarce) | **Use as the sole brand accent** (`--muse-accent`) |
| `colors.primary-active` | `#d04200` | Press / hover state on primary CTA | **Use** (`--muse-accent-active`) |
| `colors.on-primary` | `#ffffff` | Text/icon on Cursor Orange | **Use** (`--muse-on-accent`) |
| `colors.ink` | `#26251e` | Display & strong emphasis ink (light) | Adapt to VS Code foreground |
| `colors.body` | `#5a5852` | Running body copy (light) | Adapt to VS Code foreground (90–95%) |
| `colors.body-strong` | `#26251e` | Bold/strong body ink | Adapt to VS Code foreground |
| `colors.muted` | `#807d72` | Subtitles, metadata, captions | Adapt to `--vscode-descriptionForeground` |
| `colors.muted-soft` | `#a09c92` | Disabled / tertiary text | Adapt via `color-mix` at lower opacity |
| `colors.canvas` | `#f7f7f4` | Base page floor (light) | Adapt to `--vscode-sideBar-background` |
| `colors.canvas-soft` | `#fafaf7` | IDE pane / code surface | Adapt to `--vscode-editor-background` / neutral mix |
| `colors.surface-card` | `#ffffff` | Card / input surface | Adapt to neutral elevated VS Code surface |
| `colors.surface-strong` | `#e6e5e0` | Active pill / badge / strong neutral fill | Adapt to darker/more filled neutral surface |
| `colors.hairline` | `#e6e5e0` | 1px divider & default border | Adapt to muted neutral 1px hairline |
| `colors.hairline-soft` | `#efeee8` | Subtle internal divider | Adapt to subtle 1px hairline |
| `colors.hairline-strong` | `#cfcdc4` | Panel outline & focus border | Adapt to darkened/sharpened focus border |
| `colors.semantic-success` | `#1f8a65` | Confirmation / success indicator | **Use for status icons only** (online dot, step `ok`) |
| `colors.semantic-error` | `#cf2d56` | Validation / error indicator | **Use for status/error only** (fail icon, stop, errors) |
| `colors.timeline-thinking` | `#dfa88f` | Peach timeline pill | **Excluded** — see single-accent rule below |
| `colors.timeline-grep` | `#9fc9a2` | Mint timeline pill | **Excluded** — see single-accent rule below |
| `colors.timeline-read` | `#9fbbe0` | Pastel blue timeline pill | **Excluded** — see single-accent rule below |
| `colors.timeline-edit` | `#c0a8dd` | Lavender timeline pill | **Excluded** — see single-accent rule below |
| `colors.timeline-done` | `#c08532` | Warm gold timeline pill | **Excluded** — see single-accent rule below |

> **Single-Accent Decision:** Cursor's marketing `DESIGN.md` defines 5 pastel timeline pills for web mockups, **but** this sidebar brief requires *"dark, minimal, precise"* and *"One accent color only"*. Therefore, the 5 pastel timeline colors are intentionally **not used**. Brand accent is strictly **Cursor Orange (`#f54e00`)** on primary CTAs only; operational status icons use muted neutral + semantic success (`#1f8a65`) / error (`#cf2d56`).

#### Typography
| Cursor Token | Raw Spec (Marketing) | Sidebar Adaptation (Operate Mode, Fixed Scale) |
|---|---|---|
| Sans stack | `'CursorGothic', system-ui, 'Helvetica Neue', Helvetica, Arial, sans-serif` (substitute: `Inter`) | `'CursorGothic', 'Inter', var(--vscode-font-family), system-ui, sans-serif` (CSP-safe — no external webfont fetch) |
| Mono stack | `'JetBrains Mono', 'Fira Code', monospace` | `'JetBrains Mono', 'Fira Code', var(--vscode-editor-font-family), monospace` |
| `display-sm` | `22px / 400 / lh 1.3 / ls -0.11px` | Empty-state headline: `18px / 400 / lh 1.3 / ls -0.015em` (weight stays `400`, never bold, no serif) |
| `title-sm` | `16px / 600 / lh 1.4 / ls 0` | Section / AI `h3` & Config header: `13.5px / 600 / lh 1.35` |
| `body-sm` | `14px / 400 / lh 1.5 / ls 0` | Chat prose & textarea: `13px / 400 / lh 1.55` |
| `caption` | `13px / 400 / lh 1.4 / ls 0` | Tool rows, suggestions, metadata: `12px / 400 / lh 1.4` |
| `caption-uppercase` | `11px / 600 / lh 1.4 / ls 0.88px / uppercase` | Micro-labels (e.g., code language or config section labels where helpful): `10.5px–11px / 500–600 / lh 1.35` |
| `code` | `13px / 400 / lh 1.5 / ls 0` | Code blocks & inline code: `12px / 400 / lh 1.55` in mono |
| `button` | `14px / 500 / lh 1.0 / ls 0` | Compact IDE buttons & pills: `11.5px–12px / 500 / lh 1.0` |

#### Spacing Scale (4px Base Unit)
Exact Cursor tokens:
- `--sp-1` (`xxs`): `4px`
- `--sp-2` (`xs`): `8px`
- `--sp-3` (`sm`): `12px`
- `--sp-4` (`base`): `16px`
- `--sp-5` (`md`): `20px`
- `--sp-6` (`lg`): `24px`
- (`xl: 32px`, `xxl: 48px`, `section: 80px` reserved for marketing; sidebar uses `4 / 8 / 12 / 16 / 20 / 24px` to match Operate-mode density).

#### Border Radius Scale
Exact Cursor tokens:
- `--r-none`: `0px`
- `--r-xs`: `4px` — inline code, micro action buttons (`Copy`, `Apply`)
- `--r-sm`: `6px` — icon buttons, menu items, compact rows, inputs inside config drawer
- `--r-md`: `8px` — **composer container** (8–10px rule: `8px` or `10px` — standardize on **`10px` for `.composer`** and **`8px` for `.code-card`, `.mode-menu`, `.mention-menu`, `.btn-primary`, `.btn-secondary`, `.suggestion-card`**)
- `--r-lg`: `10px` — `.composer` outer container (within required 8–10px range, giving concentric geometry with `6px` inner controls)
- `--r-pill`: `9999px` — mode trigger pill, context chips, circular send/stop buttons

#### Component & Depth Rules (from Cursor `DESIGN.md` + Brief)
- **Hairline-only depth:** Zero `box-shadow` anywhere (including dropdown menus `.mode-menu` and `.mention-menu`). Separation comes solely from 1px hairlines + subtle neutral surface luminance steps.
- **Zero gradients, zero glow:** No `linear-gradient`, no `radial-gradient`, no focus glow, no neon rings.
- **No cards nested in cards:** Maximum 1 container surface deep. Internal sections (like code preview + actions inside an approval block) use edge-to-edge 1px hairline dividers (`border-top`), never inner rounded bordered cards.
- **Composer focus rule:** `.composer` has `1px solid var(--muse-hairline)` at rest and **only darkens/sharpens its border** to `var(--muse-hairline-focus)` on `:focus-within` — `outline: none; box-shadow: none;` with zero blue VS Code glow.
- **Scarce single accent:** `#f54e00` appears ONLY on primary action buttons (`#send`, `.btn-primary`), active caret, and `Apply` action hover/primary emphasis — never on passive borders, generic hovers, or secondary badges.

---

### 1.2 VS Code Theme-Adaptive CSS Token Mapping (Dark + Light + High Contrast)

Because VS Code injects `--vscode-*` CSS variables and sets `body.vscode-dark`, `body.vscode-light`, `body.vscode-high-contrast`, and `body.vscode-high-contrast-light`, every surface and hairline maps dynamically:

```css
:root {
  color-scheme: light dark;

  /* Brand Accent (Single Accent — Cursor Orange) */
  --muse-accent: #f54e00;
  --muse-accent-active: #d04200;
  --muse-on-accent: #ffffff;

  /* Semantic Status (Functional only, not decorative accents) */
  --muse-success: var(--vscode-testing-iconPassed, #1f8a65);
  --muse-error: var(--vscode-errorForeground, #cf2d56);
  --muse-error-soft: color-mix(in srgb, var(--muse-error) 10%, transparent);

  /* Base Surfaces — Dark-first VS Code theme adaptation */
  --muse-bg: var(--vscode-sideBar-background, var(--vscode-editor-background, #141413));
  --muse-fg: var(--vscode-sideBar-foreground, var(--vscode-editor-foreground, #e4e4e2));
  --muse-fg-body: color-mix(in srgb, var(--muse-fg) 88%, var(--muse-bg));
  --muse-muted: var(--vscode-descriptionForeground, #8a8a85);
  --muse-muted-soft: color-mix(in srgb, var(--muse-muted) 68%, var(--muse-bg));

  /* Neutral Surface Ladder (No warm terracotta tint) */
  --muse-surface: var(--vscode-editor-background, color-mix(in srgb, #ffffff 3%, var(--muse-bg)));
  --muse-surface-raised: var(--vscode-input-background, color-mix(in srgb, #ffffff 5%, var(--muse-bg)));
  --muse-surface-strong: color-mix(in srgb, #000000 32%, var(--muse-surface-raised)); /* Darker/more filled active state in dark mode */
  --muse-surface-hover: color-mix(in srgb, var(--muse-fg) 6%, transparent);
  --muse-surface-active: color-mix(in srgb, var(--muse-fg) 12%, transparent);
  --muse-menu-bg: var(--vscode-menu-background, var(--vscode-editorWidget-background, var(--muse-surface-raised)));
  --muse-code-bg: var(--vscode-editor-background, color-mix(in srgb, #000000 24%, var(--muse-bg)));
  --muse-code-head-bg: color-mix(in srgb, var(--muse-fg) 3.5%, var(--muse-code-bg));

  /* Hairlines (1px depth only) */
  --muse-hairline-soft: color-mix(in srgb, var(--muse-fg) 8%, var(--muse-bg));
  --muse-hairline: color-mix(in srgb, var(--muse-fg) 13%, var(--muse-bg));
  --muse-hairline-strong: color-mix(in srgb, var(--muse-fg) 26%, var(--muse-bg));
  /* Focus border: visibly darker/sharper with zero blue glow */
  --muse-hairline-focus: color-mix(in srgb, var(--muse-fg) 38%, var(--muse-bg));
}

/* Light theme adaptation (Cursor warm-neutral editorial calm on VS Code light themes) */
body.vscode-light,
body.vscode-high-contrast-light {
  --muse-surface: var(--vscode-editor-background, #ffffff);
  --muse-surface-raised: var(--vscode-input-background, #ffffff);
  /* Clearly darker/more filled neutral surface for active mode pill/option in light mode */
  --muse-surface-strong: color-mix(in srgb, #000000 11%, var(--muse-bg));
  --muse-surface-hover: color-mix(in srgb, #000000 5%, transparent);
  --muse-surface-active: color-mix(in srgb, #000000 10%, transparent);
  --muse-code-bg: color-mix(in srgb, #000000 3.5%, var(--muse-bg));
  --muse-code-head-bg: color-mix(in srgb, #000000 5.5%, var(--muse-bg));
  --muse-hairline-soft: color-mix(in srgb, #000000 7%, var(--muse-bg));
  --muse-hairline: color-mix(in srgb, #000000 13%, var(--muse-bg));
  --muse-hairline-strong: color-mix(in srgb, #000000 24%, var(--muse-bg));
  /* On light theme, focus border genuinely darkens */
  --muse-hairline-focus: color-mix(in srgb, #000000 42%, var(--muse-bg));
}
```

> **Note on "darken the border on focus" in Dark vs. Light themes:**
> - In **Light themes**, `--muse-hairline-focus` literally darkens the 1px muted grey border (`13%` → `42%` black mix).
> - In **Dark themes**, a darker border than `#1e1e1e` can vanish into the background, so `--muse-hairline-focus` uses a deeper/higher-contrast neutral hairline (`color-mix(in srgb, var(--muse-fg) 38%, var(--muse-bg))` — crisp muted neutral, NOT blue and NOT orange glow). If the user prefers an even subtler border darken on dark surfaces (e.g., `#3a3a38` → `#52524f`), this single CSS token tunes it in one line without touching any component rule.

---

## 2. Phased Implementation Roadmap

Each phase is self-contained, independently reviewable in the VS Code Extension Development Host, and strictly scoped to UI/UX files in `extension/media/`.

---

### Phase 1: Composer + Mode Pill (plus Shared Cursor Token Foundation)

- **Goal:** Establish the Cursor `:root` design token foundation in `chat.css` and transform the sticky composer, context chips, `@` mention menu, and bottom-left compact mode pill/dropdown into a crisp, Cursor-style developer input with strict border-only focus feedback and distinct active mode fill.
- **Exact files to change:**
  - `extension/media/chat.css` (replace `:root` / `body.vscode-light` token block with Cursor-adapted tokens; update `.composer-wrap`, `.composer`, `textarea`, `.chips`, `.chip`, `.composer-bar`, `.mode-picker`, `.mode-trigger`, `.mode-menu`, `.mode-option`, `.composer-hint`, `.circle-btn`, `.send-btn`, `.stop-btn`, `.mention-menu`, `.mention-item`)
  - `extension/media/chat.html` (minor attribute/copy polish only if needed inside `footer.composer-wrap`, e.g., cleaner placeholder text or compact hint; confirm no top tab bar exists)
- **What to change:**
  1. **Foundation tokens (`:root` & light theme override):** Replace Claude `#cc785c` and `--muse-surface-warm` tokens with the Cursor token set from Section 1.2 (keep legacy alias variables temporarily only if needed during intermediate phases, or cleanly map all existing variable names in `:root` so no rule breaks while phases 2–5 are pending).
  2. **Composer container (`.composer`):**
     - `border-radius: 10px` (`--r-lg`, within 8–10px requirement), `border: 1px solid var(--muse-hairline)`, neutral background `var(--muse-surface-raised)`, tight `padding: 8px 10px`.
     - Focus state (`.composer:focus`, `.composer:focus-within`, `.composer:focus-visible`): **only** change `border-color: var(--muse-hairline-focus)` — explicitly enforce `outline: none !important; box-shadow: none !important;` on `.composer`, `textarea`, and interactive controls inside `.composer` so VS Code's blue `--vscode-focusBorder` never leaks in.
  3. **Mode selector (`.mode-picker`, `.mode-trigger`, `.mode-menu`, `.mode-option`):**
     - Confirm **zero top tab bar** exists; keep mode selector strictly inside `.composer-left` at bottom-left of `.composer-bar`.
     - Preserve all 4 existing modes (`Chat`, `Edit`, `Agent`, `Turbo`) — do not remove `Turbo`.
     - Make `.mode-trigger` a compact pill (`height: 22px`, `padding: 0 8px`, `font-size: 11px`, `font-weight: 500`, `border-radius: var(--r-pill)`) with a **clearly darker / more filled** neutral background (`var(--muse-surface-strong)` + `1px solid var(--muse-hairline-strong)`) so the active mode reads as solidly anchored vs. the quiet composer background.
     - Remove `box-shadow` from `.mode-menu`; replace with `background: var(--muse-menu-bg)` + crisp `1px solid var(--muse-hairline-strong)` + `border-radius: var(--r-md)` (`8px`).
     - Inside `.mode-menu`: unselected `.mode-option` has `background: transparent`, `color: var(--muse-muted)`, `font-weight: 400`; selected `.mode-option.active` has **darker / more filled** `background: var(--muse-surface-strong)` (or `var(--muse-surface-active)`), `color: var(--muse-fg)`, `font-weight: 600`, and subtle neutral/check affordance (no multi-color accents; `Turbo` uses a subtle icon tint only when active).
  4. **Context chips (`.chip`) & `@` mention dropdown (`.mention-menu`):**
     - Neutral surface + `1px solid var(--muse-hairline)` (no warm tint), mono font for file paths (`@path`), subtle error border/text only on `.chip.diag`.
     - Remove `box-shadow` from `.mention-menu`; use `var(--muse-menu-bg)` + `1px solid var(--muse-hairline-strong)` + neutral `.mention-item.active` highlight (`var(--muse-surface-active)` + `var(--muse-fg)` instead of orange tint).
  5. **Action buttons (`#send`, `#stop`, `#attach`):**
     - `#send` enabled: sole primary CTA using Cursor Orange `var(--muse-accent)` + `var(--muse-on-accent)`, hover `var(--muse-accent-active)`, `width: 26px; height: 26px`, `border-radius: var(--r-sm)` (`6px`) or circular pill — flat, zero shadow, zero glow.
     - `#send:disabled`: muted neutral fill (`var(--muse-surface-hover)`), low-contrast arrow, zero accent leakage.
     - `#stop`: flat semantic error fill (`var(--muse-error)`), zero glow.
     - `#attach`: quiet neutral icon button (`24×24px`, neutral hover only — no orange hover).
     - `.composer-hint`: ultra-quiet (`10.5px`, `var(--muse-muted-soft)`), hidden automatically below `300px` sidebar width via `@media (max-width: 300px)` so it never squeezes the mode pill or send button.
- **What NOT to change:**
  - Do NOT change any DOM IDs (`#prompt`, `#chips`, `#modeTrigger`, `#modeIcon`, `#modeLabel`, `#modeMenu`, `#attach`, `#stop`, `#send`, `#mentionMenu`, `#statusLine`).
  - Do NOT change `chat.js` mode state machine, `vscode.setState` schema, `start()` payload (`mode`, `autoApprove`), `@` mention keyboard navigation, or draft auto-save.
  - Do NOT remove `Turbo` mode option.
  - Do NOT touch Header, Message list, Tool cards, or Empty state CSS rules yet (except inherited `:root` variables).
- **Acceptance criteria (visual & interactive checks):**
  1. Click inside `#prompt` in both **Dark+** and **Light+** VS Code themes: the composer border cleanly darkens/sharpens with **zero blue outline, zero box-shadow, zero glow**.
  2. Composer corners measure `8–10px` with a crisp `1px` hairline border.
  3. No large mode tab bar exists at the top; `Chat / Edit / Agent / Turbo` live in the compact bottom-left pill inside the composer.
  4. Opening the mode dropdown shows **no drop shadow** (hairline border only); the active mode item is noticeably **darker / more filled** than unselected items in both Dark and Light themes.
  5. Type `@` to open `#mentionMenu`: no drop shadow, no clipping, keyboard Up/Down/Enter works cleanly.
  6. Resize the VS Code sidebar down to `~260px`: mode pill, attach button, and send button stay on one crisp line with zero overflow or wrapping.
  7. Only `#send` (when enabled) carries Cursor Orange; disabled send, attach, and hover states stay neutral.
- **Review standard & Impeccable command:**
  - Run **`/impeccable critique`** targeting `extension/media/chat.html` & `extension/media/chat.css` (focus: composer interaction states, mode picker contrast/clarity, cognitive load, keyboard focus behavior, and Taste Skill single-system check).

---

### Phase 2: Message List + Code Blocks

- **Goal:** Restyle user prompts, AI markdown responses, inline code/file links, and fenced code/diff blocks to match Cursor's minimal, high-readability developer reading surface — sans-serif prose + `JetBrains Mono` code surfaces with crisp 1px hairlines and zero nested cards.
- **Exact files to change:**
  - `extension/media/chat.css` (`.msg`, `.msg-user`, `.msg-user .bubble`, `.msg-ai`, typography inside `.msg-ai`, `.inline-code`, `.file-link`, `.code-card`, `.code-head`, `.code-lang`, `.code-actions`, `.code-btn`, `.code-body`, `.code-apply-bar`, `.code-apply-btn`, `.diff-add`, `.diff-del`, `.stream-line`, `.stream-cursor`, `.error-inline`)
  - `extension/media/markdown.js` *(optional minimal DOM refinement only if moving the `Apply` button into `.code-head` actions to eliminate the extra footer bar and reduce vertical clutter; keeping `buildCodeCard` & `renderMarkdown` signatures and callbacks identical)*
- **What to change:**
  1. **Message list container (`main`):**
     - Equal left/right padding (`12px` matching header & composer edges — Taste Skill equal edges rule), vertical rhythm `gap: 16px`, subtle hairline scrollbar.
  2. **User message (`.msg-user .bubble`):**
     - Replace consumer-style right-aligned warm bubble with Cursor's developer prompt surface: full-width (or clean `width: 100%`) neutral surface container (`background: var(--muse-surface-raised)`, `border: 1px solid var(--muse-hairline)`, `border-radius: var(--r-md)` `8px`, `padding: 8px 12px`, left-aligned text, `13px / 1.5`). Clearly separates user prompts from AI prose without looking like a chat app.
  3. **AI response prose (`.msg-ai`):**
     - Flat directly on `var(--muse-bg)` (no outer bubble/card), `color: var(--muse-fg-body)`, `font-size: 13px`, `line-height: 1.58`.
     - Headings (`h3`: `13.5px / 600`, `h4`: `13px / 600`, `color: var(--muse-fg)`, tight tracking `-0.01em`), compact lists (`padding-left: 18px`, `gap: 4px`), clean paragraph rhythm (`margin: 0 0 10px`).
     - Inline code (`.inline-code`): `var(--muse-font-mono)`, `11.5px`, `padding: 1px 5px`, `border-radius: var(--r-xs)` (`4px`), neutral background `var(--muse-surface-hover)` + subtle `1px solid var(--muse-hairline-soft)` (no terracotta tint).
     - File links (`.file-link`): `var(--muse-font-mono)`, `11.5px`, `color: var(--muse-fg)` with muted dotted/solid hairline underline (`var(--muse-hairline-strong)`), sharpening to `var(--muse-accent)` underline/text on hover only (keeps prose calm and prevents orange noise when many files are referenced).
  4. **Code blocks (`.code-card`) & Diffs:**
     - `border-radius: var(--r-md)` (`8px`), `border: 1px solid var(--muse-hairline)`, `background: var(--muse-code-bg)`, zero shadow.
     - `.code-head`: compact `28px` hairline header (`background: var(--muse-code-head-bg)`, `border-bottom: 1px solid var(--muse-hairline-soft)`), monospace language/filename on the left (`11px`, `var(--muse-muted)`), quiet action buttons (`Copy`, `Mở`, and optionally `Apply` when not in `chat` mode) on the right so code blocks stay lean with a single top chrome bar instead of top + bottom bars.
     - `.code-body`: `var(--muse-font-mono)`, `12px`, `line-height: 1.55`, `padding: 10px 12px`, horizontal scroll only inside `<pre>` (never overflowing the sidebar).
     - `.diff-add` / `.diff-del`: flat muted semantic diff tints using VS Code `--vscode-diffEditor-insertedLineBackground` / `--vscode-diffEditor-removedLineBackground` with clean dark/light fallbacks.
  5. **Streaming & Inline Errors (`.stream-line`, `.error-inline`):**
     - `.stream-cursor`: crisp `2px` hairline caret (Cursor-like, not chunky block), `var(--muse-accent)`.
     - `.error-inline`: flat 1px semantic error border (`color-mix(in srgb, var(--muse-error) 35%, var(--muse-hairline))`), `var(--muse-error-soft)` fill, `8px` radius, `Thử lại` button using `.btn-secondary`.
- **What NOT to change:**
  - Do NOT change markdown parsing rules, regexes (`FILE_REF_RE`, `fenceRe`), clipboard copy logic, `openFileRef`, or `applyCodeSnippet` behavior in `markdown.js` or `chat.js`.
  - Do NOT break `body[data-mode="chat"]` hiding the `Apply` action.
  - Do NOT introduce external syntax-highlighting libraries or CDN assets (CSP forbids external loads and keeps bundle minimal).
- **Acceptance criteria (visual & interactive checks):**
  1. Send a prompt and receive an AI reply containing headings, bullet lists, inline code, file references, and a fenced code block (plus a diff block): user prompt sits in a crisp neutral hairline block; AI response reads flat on the canvas with clear typographic hierarchy.
  2. Every code surface (inline code, code block header, code block body, file links) renders in monospace.
  3. Switching to `Chat` mode hides `Apply`; switching to `Edit`/`Agent`/`Turbo` reveals `Apply` cleanly.
  4. Long code lines scroll horizontally inside `.code-body` without causing horizontal scrollbar on `<main>` or `<body>` at `280px` width.
  5. Both **Dark** and **Light** VS Code themes maintain >= 4.5:1 text contrast on prose, inline code, code blocks, and diff lines.
- **Review standard & Impeccable command:**
  - Run **`/impeccable audit`** targeting `extension/media/chat.css` & `extension/media/markdown.js` (focus: WCAG AA contrast in light & dark themes, horizontal overflow at narrow widths, semantic markup, and zero hard-coded theme-breaking colors).

---

### Phase 3: Tool-Call / Progress Cards (plus Inline Approval & Checkpoint Rows)

- **Goal:** Redesign tool-call steps into ultra-clean, Cursor-like **one-line friendly summary + status icon** rows where raw JSON is strictly hidden behind a collapsed `"Chi tiết"` expander on the same row — eliminating vertical clutter and removing all nested cards in approvals and step errors.
- **Exact files to change:**
  - `extension/media/chat.css` (`.thinking-box`, `.thinking-list`, `.step-item`, `.step-row`, `.step-icon`, `.step-text`, `.step-raw`, `.step-detail`, `.step-error-card`, `.approval-card`, `.checkpoint-row`)
  - `extension/media/chat.js` (DOM construction ONLY inside `addStep`, `completeRunningStep`, `makeRawExpander`, `buildStepErrorCard`, `addApprovalCard` — preserve all state tracking, `savedMessages`, `history` replay, and `postMessage` handlers)
- **What to change:**
  1. **One-line Tool-Call Row (`.step-item` / `.step-raw`):**
     - Restructure each tool step into a single compact row (`min-height: 24px`):
       - Left: crisp `13px` status icon (`.step-icon`):
         - `running`: subtle neutral/accent thin spinner
         - `ok`: `var(--muse-success)` checkmark (NOT orange)
         - `fail`: `var(--muse-error)` cross
         - `thought`/neutral: muted hairline dot
       - Middle: single-line friendly summary (`.step-text`, `12px`, `text-overflow: ellipsis`, full text in `title` tooltip), e.g., `Đọc extension/media/chat.css`, `Chạy lệnh: npm test`, `Tìm kiếm "modeTrigger"`.
       - Right (inline on the **same line**): compact collapsed `"Chi tiết"` toggle button/summary (`11px`, `var(--muse-muted)`, hover `var(--muse-fg)`).
     - When collapsed (default): the tool step occupies **exactly ONE line** — raw JSON is completely hidden.
     - When expanded: a flat monospace `<pre class="step-detail">` unfolds directly beneath the row with a clean `1px` left hairline or subtle `var(--muse-code-bg)` inset (`border-top/bottom` hairline, **no nested bordered card box**).
     - Ensure `chat.js` `completeRunningStep()` updates the same row cleanly when transitioning from `running` → `ok` / `fail` and updates the raw JSON payload (`{ input, result }`) without duplicating expanders.
  2. **Thinking / Progress Group (`.thinking-box`):**
     - Quiet hairline collapsible summary (`Tiến trình (N bước)` / `Đang xử lý (N bước)…`) with subtle chevron rotation (`160ms`), thin `1px solid var(--muse-hairline-soft)` vertical guide line on `.thinking-list`, zero outer card box so individual rows never nest inside a card.
  3. **Step Failure Row (`.step-error-card`):**
     - Flatten from a nested card into a subtle hairline inline row (`border-left: 2px solid var(--muse-error)`, `padding: 4px 0 4px 8px`, transparent/minimal tint, no rounded bordered box) holding the concise error summary + compact `Thử lại` ghost/secondary button.
  4. **Inline Approval Block (`.approval-card`) & Checkpoint Row (`.checkpoint-row`):**
     - Single flat container (`border: 1px solid var(--muse-hairline-strong)`, `border-radius: var(--r-md)` `8px`, `background: var(--muse-surface-raised)`, `padding: 0`, `overflow: hidden`) mimicking Cursor's `ide-mockup-card` edge-to-edge bands:
       - Top band: title + path/metadata (`padding: 8px 10px`, `border-bottom: 1px solid var(--muse-hairline-soft)`).
       - Middle band (diff or shell command): edge-to-edge `<pre>` (`border: 0; border-radius: 0; margin: 0`) — **zero card nested inside card**.
       - Warning band (if `data.warning`): flat hairline-separated strip (`border-top: 1px solid var(--muse-hairline-soft)`, `background: var(--muse-error-soft)`, `color: var(--muse-error)`, `padding: 6px 10px`, **no inner rounded border**).
       - Footer band: `.approval-actions` (`padding: 8px 10px`, `border-top: 1px solid var(--muse-hairline-soft)`), with `Chấp nhận` / `Chạy lệnh` as `.btn-primary` (Cursor Orange), `Từ chối` as `.btn-secondary`, and `Tự duyệt lượt này` / `Xem Diff` as `.btn-ghost`.
     - `.checkpoint-row`: compact single-line hairline row (`padding: 6px 10px`, `border: 1px solid var(--muse-hairline)`, `border-radius: var(--r-sm)` `6px`, `background: transparent`), mono file path + subtle `Hoàn tác` ghost button.
- **What NOT to change:**
  - Do NOT alter `summarizeToolCall()`, `summarizeToolFailure()`, `serializeDetail()`, `clipStoredDetail()`, `mergeStoredDetail()`, `savedMessages` serialization format, or `history` replay logic.
  - Do NOT change approval security semantics (`approval_response`, `autoApproveRun`, `openDiff`, `warning` hiding `Tự duyệt lượt này`, `expirePendingApprovals`, `undo`).
  - Do NOT auto-expand raw JSON by default.
- **Acceptance criteria (visual & interactive checks):**
  1. Trigger a multi-tool agent run (e.g., `list_files` + `read_file` + `search_files`): every collapsed tool step renders as **one clean line** with `[status icon] [friendly summary] [Chi tiết]`.
  2. Click `"Chi tiết"` on any step: raw JSON expands cleanly in monospace below the row; clicking again collapses it cleanly.
  3. Trigger a failed tool step: red status icon + flat inline error message + working `Thử lại` button, with **zero nested card boxes**.
  4. Trigger a write/command approval: single outer hairline container with edge-to-edge divider bands (diff/command preview + optional warning + action buttons) — **zero cards nested in cards**.
  5. Reload/reopen history: replayed steps render identically to live steps with `"Chi tiết"` collapsed by default.
- **Review standard & Impeccable command:**
  - Run **`/impeccable critique`** targeting `extension/media/chat.js` & `extension/media/chat.css` (focus: progressive disclosure of `"Chi tiết"`, scannability during active runs, zero card-in-card nesting, error recovery clarity).

---

### Phase 4: Header + Status Bar (plus Configuration Drawer)

- **Goal:** Refine the top header bar, workspace strip, resume banner, configuration drawer, and bottom status line above the composer into Cursor's quiet, low-chrome IDE chrome — crisp neutral icon buttons, single semantic status dot, and zero visual clutter.
- **Exact files to change:**
  - `extension/media/chat.css` (`.topbar`, `.header-row`, `.model-pill`, `.dot`, `.model-name`, `.conn-label`, `.header-actions`, `.icon-btn`, `.workspace-strip`, `.resume-banner`, `#configuration`, `.config-head`, `.config-actions`, `#probeResult`, `.status-line`, `.btn-primary`, `.btn-secondary`, `.btn-ghost`)
  - `extension/media/chat.html` (only minor spacing/aria cleanup inside `<header class="topbar">` or `<section id="configuration">` if needed; keep all controls and IDs intact)
- **What to change:**
  1. **Topbar (`.topbar` & `.header-row`):**
     - Compact single-row height (`padding: 7px 12px`, `border-bottom: 1px solid var(--muse-hairline)`), equal `12px` side edges matching `<main>` and `.composer-wrap`.
     - `.model-pill`: clean neutral label (`12.5px / 500`, `color: var(--muse-fg)`), status `.dot` (`6px` circle) using `var(--muse-success)` when `.online` (NOT orange) and `var(--muse-muted-soft)` when offline; compact `#connection` label (`11px`, `var(--muse-muted)`).
     - `.header-actions` (`.icon-btn`): `24×24px`, `border-radius: var(--r-sm)` (`6px`), `color: var(--muse-muted)`; hover switches to **neutral** `background: var(--muse-surface-hover)` + `color: var(--muse-fg)` (remove terracotta hover so the header stays calm and developer-focused).
     - Subtle `1px` focus-visible ring (`var(--muse-hairline-focus)`) on header icon buttons for keyboard accessibility without blue glow.
  2. **Workspace strip & Resume banner:**
     - `#workspace` (`.workspace-strip`): quiet monospace path (`10.5px`, `var(--muse-muted-soft)`), single-line ellipsis, minimal gap.
     - `#resume` (`.resume-banner`): flat hairline banner (`border: 1px solid var(--muse-hairline-strong)`, `background: var(--muse-surface-raised)`, `border-radius: var(--r-sm)` `6px`, `11.5px / 500`), subtle Cursor Orange left accent indicator or clean primary text on hover — zero glow/gradient.
  3. **Configuration drawer (`#configuration`):**
     - Replace `--muse-surface-warm` with `var(--muse-surface-raised)` + `border-bottom: 1px solid var(--muse-hairline)`.
     - Inputs: `border-radius: var(--r-sm)` (`6px`), `border: 1px solid var(--muse-hairline)`, on `:focus` darken border to `var(--muse-hairline-focus)` (`outline: none; box-shadow: none`).
     - Buttons: `#saveConfig` uses `.btn-primary` (Cursor Orange `#f54e00`), `#probe` uses `.btn-secondary` (neutral 1px hairline).
  4. **Status bar (`#statusLine`):**
     - Sits quietly between `<main>` and `.composer` inside `.composer-wrap`: `11px`, `color: var(--muse-muted)`, tight single-line truncation (`white-space: nowrap; overflow: hidden; text-overflow: ellipsis;`) with full text preserved in `title` attribute (already wired in `chat.js` `setStatus()`), preventing multi-line status updates from making the composer jump vertically!
- **What NOT to change:**
  - Do NOT remove or rename any header button IDs (`#connectionPill`, `#connDot`, `#connection`, `#openBrowser`, `#refresh`, `#settings`, `#history`, `#new`, `#workspace`, `#resume`).
  - Do NOT change any configuration input IDs (`#url`, `#input_selector`, `#send_selector`, `#response_selector`, `#stop_selector`, `#saveConfig`, `#probe`, `#probeResult`, `#closeConfig`).
  - Do NOT change `extension/src/extension.ts` VS Code bottom status bar item or any backend `/api/browser/*` calls.
- **Acceptance criteria (visual & interactive checks):**
  1. Header stays clean and aligned on a single horizontal row down to `260px` sidebar width without wrapping icons or clipping `#connection`.
  2. Hovering all 5 header icons shows crisp neutral feedback (no orange tint, no jitter).
  3. Online indicator dot renders in semantic green (`--muse-success`), offline in muted grey.
  4. Long status messages (e.g., `"Backend sẵn sàng · Bấm Mở trình duyệt Muse để đăng nhập."`) truncate cleanly on one line with tooltip on hover, keeping composer height rock-steady.
  5. Opening `#configuration` drawer shows neutral surface, hairline inputs that darken border on focus without blue glow, and single Cursor Orange CTA on `Lưu cấu hình`.
- **Review standard & Impeccable command:**
  - Run **`/impeccable audit`** targeting `extension/media/chat.html` & `extension/media/chat.css` (focus: interactive target spacing, keyboard focus-visible on header/config controls, narrow-width truncation, and light/dark theming integrity).

---

### Phase 5: Empty State (+ Final End-to-End Polish)

- **Goal:** Replace the Claude-inspired serif empty state with Cursor's minimal, precise developer welcome view — weight-400 sans-serif headline with negative tracking, flat hairline starter prompts, quiet connection status — followed by a full-sidebar consistency & cleanup pass across all 5 phases.
- **Exact files to change:**
  - `extension/media/chat.html` (`.empty-state` markup inside `<main id="messages">`, keeping `#emptyConn`, `#emptyConnDot`, `#emptyConnText`, and `.suggestion-card[data-prompt]` intact)
  - `extension/media/chat.css` (`.empty-state`, `.empty-headline`, `.suggestions`, `.suggestion-card`, `.empty-conn`, plus final dead-CSS cleanup and `@media (prefers-reduced-motion: reduce)` verification)
- **What to change:**
  1. **Empty-state typography (`.empty-headline`):**
     - Remove `--muse-font-serif` completely from `chat.css`!
     - Use Cursor's display rule: `font-family: var(--muse-font-sans)`, `font-size: 18px`, **`font-weight: 400`** (never bold), `line-height: 1.3`, `letter-spacing: -0.02em`, `color: var(--muse-fg)`.
     - Optional minimal monochrome mark or quiet `caption-uppercase` eyebrow (`MUSE AGENT`, `10.5px / 600 / letter-spacing 0.08em / var(--muse-muted)`) above the headline for quiet developer authority — zero gradients, zero decorative glows.
  2. **Starter suggestions (`.suggestions`, `.suggestion-card`):**
     - Switch from loose floating pills to a crisp vertical stack (`display: flex; flex-direction: column; gap: 6px; width: 100%`) of equal-edge hairline rows (`padding: 8px 10px`, `border-radius: var(--r-md)` `8px`, `border: 1px solid var(--muse-hairline)`, `background: transparent`, `font-size: 12px`, `color: var(--muse-fg-body)`).
     - Hover: `background: var(--muse-surface-hover)`, `border-color: var(--muse-hairline-strong)`, `color: var(--muse-fg)` (calm neutral developer hover — no orange text flood).
     - Include a subtle right-aligned muted arrow/chevron (`→` or inline SVG) that shifts subtly on hover (`160ms`).
  3. **Connection status footer (`.empty-conn`):**
     - Clean quiet row (`11.5px`, `var(--muse-muted)`), semantic status dot (`#emptyConnDot` turning `--muse-success` when `.online`).
  4. **Final cross-surface cleanup:**
     - Remove any leftover unused Claude CSS custom properties (e.g., `--muse-font-serif`, `--muse-surface-warm`, `--muse-accent-soft`, `--muse-accent-border` if no longer referenced).
     - Verify `@media (prefers-reduced-motion: reduce)` covers all transitions/animations cleanly without breaking state visibility.
     - Verify equal `12px` left/right edges across Header, Empty State, Message List, Tool Cards, and Composer.
- **What NOT to change:**
  - Do NOT break `chat.js` `emptyTemplate` cloning (`restoreEmptyState()`), `bindSuggestions()` (`.suggestion-card` + `data-prompt`), or `syncEmptyConn()` (`#emptyConnDot`, `#emptyConnText`).
  - Do NOT change the actual Vietnamese prompt texts in `data-prompt` unless explicitly requested.
  - Do NOT touch any TypeScript or Python files.
- **Acceptance criteria (visual & interactive checks):**
  1. Fresh sidebar (and after clicking `Chat mới` / `#new`) displays the new sans-serif `weight 400` headline, stacked equal-edge starter rows, and connection status dot with zero serif fonts anywhere in the sidebar.
  2. Clicking any suggestion populates `#prompt`, focuses the composer (border darkens, no glow), and enables the Cursor Orange `#send` button.
  3. Visually compare the entire sidebar in **VS Code Dark+** and **VS Code Light+** (and narrow `260px` vs wide `480px`):
     - Single accent color (`#f54e00`) used sparingly.
     - Zero gradients, zero box-shadows, zero focus glows, zero cards nested in cards.
     - Equal left/right content edges from top to bottom.
  4. All existing tests pass (`node scripts/dev.cjs typecheck` and `node scripts/dev.cjs test` — confirming zero build/extension regressions).
- **Review standard & Impeccable command:**
  - Run **`/impeccable polish`** targeting `extension/media/chat.html` & `extension/media/chat.css` (final cross-phase alignment, token cleanliness, light/dark parity, reduced-motion check, and Taste Skill checklist sign-off).

---

## 3. Summary Matrix of Phases

| Phase | Area | Files Touched | Impeccable Review | Key Guardrail |
|---|---|---|---|---|
| **1** | Composer + mode pill (+ `:root` tokens) | `chat.css`, `chat.html` (minimal) | `/impeccable critique` | 8–10px radius, border-darken-only focus, no glow/shadow, darker/filled active mode, keep `Turbo` |
| **2** | Message list + code blocks | `chat.css`, `markdown.js` (minimal) | `/impeccable audit` | Monospace on all code, AA contrast light/dark, keep `chat`-mode `Apply` hiding |
| **3** | Tool-call / progress cards (+ approvals) | `chat.css`, `chat.js` (DOM helpers only) | `/impeccable critique` | 1-line summary + status icon, collapsed `"Chi tiết"` raw JSON, zero nested cards |
| **4** | Header + status bar (+ config drawer) | `chat.css`, `chat.html` (minimal) | `/impeccable audit` | Neutral icon hovers, semantic green online dot, 1-line non-jumping status bar |
| **5** | Empty state + final polish | `chat.html`, `chat.css` | `/impeccable polish` | Remove serif, weight-400 sans display, equal-edge rows, dead-CSS cleanup |

---

## 4. Risk List & Mitigations

| # | Severity | Risk | Cause | Mitigation |
|---|---|---|---|---|
| **1** | High | **VS Code default blue focus ring leaks into composer** | VS Code webview base stylesheet injects `outline: 1px solid var(--vscode-focusBorder)` on focused `textarea` and `button` elements. | Explicitly set `outline: none; box-shadow: none;` on `.composer`, `.composer:focus-within`, `textarea:focus`, `.mode-trigger:focus`, and `.composer button:focus-visible`, while retaining visible `:focus-visible` hairlines on non-composer controls for keyboard a11y. |
| **2** | High | **Floating menus (`.mode-menu`, `.mention-menu`) blend into messages after removing `box-shadow`** | Cursor's hairline-only rule removes `box-shadow: 0 6px 18px ...`; if menu background equals sidebar background, menus may visually merge with chat messages behind them. | Use `--vscode-menu-background` / `--vscode-editorWidget-background` (which VS Code themes contrast against sidebar bg) paired with a crisp `1px solid var(--muse-hairline-strong)` border. Verify in both Dark+ and Light+. |
| **3** | Medium | **Cursor Orange `#f54e00` contrast on small text or light backgrounds** | `#f54e00` on white has ~3.45:1 contrast (passes large text / UI components >= 3:1, fails normal small text 4.5:1). | Never use `#f54e00` for small body text or secondary labels. Reserve it for filled primary CTAs (`#ffffff` on `#f54e00` / `#d04200` hover) and graphical icons/indicators, keeping all running text on high-contrast neutral foreground tokens. |
| **4** | Medium | **Phase 1 `:root` token swap temporarily affects unmigrated Phase 2–5 components** | Changing shared `--muse-*` tokens in Phase 1 immediately alters colors in Messages/Header/Empty state before Phases 2–5 refine them. | Define clean Cursor tokens in Phase 1 and verify no component becomes unreadable in Phases 2–5 (keep temporary aliases for any removed variable until Phase 5 cleanup). |
| **5** | Medium | **Tool-call DOM refactor breaks live updates or history replay** | `chat.js` mutates `.step-item` in `completeRunningStep()`, restores from `vscode.getState()` (`saved.messages`), and replays `history` events. | Keep `handle` shape (`item`, `iconWrap`, `label`, `errCard`, `rawExpander`, `tool`, `status`, `detail`) consistent across `addStep()` and `completeRunningStep()`; test live run, failed step, reload restore, and history reopen in Phase 3. |
| **6** | Medium | **CSP blocks external fonts (`CursorGothic`, `Inter`, `JetBrains Mono`)** | `chat.html` enforces strict CSP: `default-src 'none'; style-src {{CSP}}; script-src 'nonce-{{NONCE}}';`. | Do NOT add `<link>` or `@import` font URLs. Use local/installed font stacks with VS Code's `--vscode-font-family` and `--vscode-editor-font-family` fallbacks. |
| **7** | Low | **Dark theme "darken border on focus" disappears if made too dark** | On dark backgrounds (`#181818`), making a border darker than the background reduces visibility instead of signaling focus. | In Light themes, darken border (`13%` → `42%` black); in Dark themes, deepen/sharpen border with a neutral hairline step (`13%` → `38%` fg mix) — zero blue glow, zero shadow. |
| **8** | Low | **Empty-state clone breaks on "Chat mới"** | `chat.js` caches `.empty-state` at startup (`emptyTemplate`) and queries `.suggestion-card`, `#emptyConnDot`, `#emptyConnText`. | Preserve those exact selectors, IDs, and `data-prompt` attributes in Phase 5. |
| **9** | Low | **High-contrast VS Code themes lose hairline visibility** | `color-mix()` hairlines can look too faint in `vscode-high-contrast` / `vscode-high-contrast-light`. | Add a small `body.vscode-high-contrast` override mapping `--muse-hairline` / `--muse-hairline-focus` to `var(--vscode-contrastBorder)`. |

---

## 5. Pre-Execution Approval Checklist

Review and confirm each item below before execution begins:

- [ ] **Visual Direction & Accent:** Approve Cursor `DESIGN.md` adapted to VS Code themes with **Cursor Orange (`#f54e00`)** as the sole brand accent (and Cursor's 5 pastel timeline pills intentionally excluded to keep the sidebar dark, minimal, and single-accent).
- [ ] **Mode Selector Scope:** Confirm keeping all 4 existing modes (`Chat`, `Edit`, `Agent`, and existing `Turbo`) inside the compact bottom-left pill/dropdown so no existing functionality is removed.
- [ ] **Composer Focus Treatment:** Confirm `10px` (or `8px`) rounded composer, `1px` muted border, border-only focus tightening (darker in light mode, crisper neutral in dark mode) with **no outline, no box-shadow, no blue glow**.
- [ ] **Tool-Call Layout:** Confirm single-line friendly summary + semantic status icon + right-aligned collapsed `"Chi tiết"` toggle (raw JSON hidden until clicked), and flattened approval blocks with zero nested cards.
- [ ] **Phase Order & Review Cadence:** Approve executing strictly one phase at a time in order `(1) Composer + mode pill → (2) Message list + code blocks → (3) Tool-call / progress cards → (4) Header + status bar → (5) Empty state`, running the assigned Impeccable review (`critique` / `audit` / `polish`) after each phase.
- [ ] **Strict UI-Only Boundary:** Confirm zero edits to `extension/src/*`, `backend/*`, API endpoints, `postMessage` contracts, or security/approval logic.

---

*Once you approve (or note any adjustments to the checklist above), execution will begin with **Phase 1: Composer + mode pill**.*
