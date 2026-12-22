---
title: zgx theming reference
kind: builder's notes (not a finding)
checked: 6083aa0404de933683881fa7769204de99259168
sources:
  - apps/zgx/README.md
  - apps/zgx/ui/ds/themes/zeron-dark.json
  - apps/zgx/ui/ds/themes/zeron-light.json
  - apps/zgx/ui/ds/tokens.luau
  - apps/zgx/ui/ds/palette.luau
  - apps/zgx/ui/ds/palettes.luau
  - apps/zgx/ui/ds/material.luau
  - apps/zgx/ui/ds/glass_tint.luau
  - apps/zgx/ui/ds/window_glass.luau
  - apps/zgx/ui/ds/text.luau
  - apps/zgx/ui/app.luau
  - crates/theme/
  - apps/zgx/src/themes.rs
  - apps/zgx/src/transparency.rs
  - apps/zgx/src/window_glass.rs
  - apps/zgx/src/heavier_text.rs
  - apps/zgx/src/plugins/looks.rs
  - apps/zgx/src/plugins/retired_themes.rs
  - crates/engine/src/plugins/themes.rs
  - crates/mcp/src/tools/themes.rs
  - apps/zgx/docs/themes.md
  - apps/zgx/docs/templates.md
  - scripts/check-agent-rules.py
---

# zgx theming reference

Where Zeron's tokens, palettes, themes, glass/material, and plugin colour rules live. Read this before grepping theming code.

## Tokens

- **Standard tokens** live in `apps/zgx/ui/ds/themes/zeron-dark.json` (`extends: "zgx-dark"`) and `zeron-light.json` (`extends: "zgx-light"`): `background`, `glass.tint`, `popover.bg`, `surface.{sunken,base,raised,overlay}`, `text.{primary,secondary,tertiary,disabled}`, `border`, `border.{subtle,strong}`, `accent`, `accent.{hover,text}`, `danger`, `warning`, `success`, `info`, `hover`, `pressed`, `selection.item`, `focus.ring`, `backdrop`, `shadow.{sm,md,lg}`, `font.{sans,mono,size,line}`, `radius.{sm,md,lg,xl}` (4, 6, 8, 12), `control.height` (32), and the spacing scale `$space.1`..`$space.8` = 4, 8, 12, 16, 24, 32, 48, 64. Saving either JSON restyles open windows in place.
- **Zeron tokens (`zeron.*`)** are declared in `apps/zgx/ui/ds/tokens.luau` (`M.setup()`, exported as `ds.setup`) via `ui.theme.tokens` in terms of standard tokens (`{text.primary}`, `alpha({accent}, 0.14)`, etc.) so any theme restyles them. Half-step spacing is for controls only: `zeron.space.hair` (2), `tight` (6), `snug` (10) (`tokens.luau:17`). Concentric radii are computed with `control.nest` (`tokens.luau:461-477`).
- **Design-system rules** (the three layers, spacing scale, concentric corners, even container inset, in-place updates): see `apps/zgx/README.md` ("The design system's rules", lines 162–220).

## Where themes come from and are chosen

- **`crates/theme/src/`** (shared between zgx and the engine):
  - `builtins.rs`: `builtin_registry()` defines 19 built-in families (Zeron, VS Code Default, Catppuccin, Tokyo Night, Dracula, GitHub, Ayu, Gruvbox, Rosé Pine, Nord, One Dark Pro, Atom One Dark, Night Owl, Winter is Coming, Palenight, SynthWave '84, Shades of Purple, Cobalt2, Andromeda).
  - `catalog.rs`: `Palette` struct (lines 37–52), `legibility()` contrast checker (line 336), `theme-choice.json` (`CHOICE_FILE`, `chosen`/`save_choice`/`choose`), and `describe`/`list`/`get`/`create`/`create_from_vscode`/`import`/`update`/`delete`/`rename`/`use_theme`.
  - `library.rs`: `CustomThemeLibrary` stored in `<data>/theme-library.json` (max 256 entries, 1024 variants, 16 MiB).
  - `vscode.rs`: compiles VS Code JSONC files or extension folders (`compile_source`) into `ThemeFamily` + `ImportReport`.
  - `luau_data.rs`: data-only Luau literal parser (`parse()`, 256 KiB cap) used to read a template's `theme.luau` safely without running code.
- **Host side (`apps/zgx/src/`)**:
  - `themes.rs`: `install()` publishes `themes.library` shared state, subscribes to engine `WatchThemes` for live updates, and wires `themes.{import,remove,rename,choose}` actions.
  - `transparency.rs`: publishes `system.popups_blur` (`!cfg!(windows)`) and `system.reduced_transparency` (watching Windows' `EnableTransparency` registry key).
  - `window_glass.rs`: Daemon's `window.glass_blur` shared state toggles `WindowHandle::set_glass` for Clear vs Frosted/Opaque.
  - `heavier_text.rs`: Settings → Appearance's Heavier text (macOS only): text is thin by default, `appearance.set_heavier_text` brings the heavier smoothing back.
  - `plugins/looks.rs`: `Cache` reads template `theme.luau` (`luau_data::parse`) and `ds/themes/zeron-{light,dark}.json` (`json5`) with file-stamp caching.
  - `plugins/retired_themes.rs`: `retire()` migrates legacy `theme-<key>` templates written by Zeron back to the default template with `theme-choice.json` set, removing only unmodified Zeron-authored folders.
- **Settings UI**: `apps/zgx/ui/screens/themes/` (Settings → Themes) and Settings → Appearance.

## Palettes, schemes, and material

- **Base scale (`apps/zgx/ui/ds/palette.luau`)**: 18 hues × 50–950 steps, registered under `palette.*` in `tokens.luau:4`.
- **Palette shape (`apps/zgx/ui/ds/palettes.luau:3-22`)**: 9 required colours (`background`, `raised`, `text`, `muted`, `faint`, `accent`, `danger`, `warning`, `success`), `syntax` (12 colours in order: comment, keyword, string, number, type, function, property, variable, punctuation, tag, attribute, invalid), plus optional `shell`, `card`, `terminal`, and `ansi` (16 colours).
- **Derivation & legibility (`palettes.luau:173-348`)**: `M.tokens(p)` expands a palette into standard, `zeron.*`, and `terminal.*` tokens; `M.ensure()` clamps contrast toward black/white (4.5:1 for text, tone inks, most syntax; 3:1 for faint text, fills, comments, punctuation).
- **Separate light/dark choice (`palettes.luau:350-468`)**: `M.slots(own)` picks `light` and `dark` independently from `themes.library.chosen` (`<data>/theme-choice.json`), falling back to the running template's `theme.luau` and then `zeron-{light,dark}`. `M.wear()` registers `theme-light` and `theme-dark` extending `zeron-{light,dark}`, and `tokens.luau:427` binds `ui.theme.follow_system(palettes.scheme)`.
- **A template's own values (Zeron 0.3.39)**: `theme.luau`'s `tokens` (nested tables or dotted keys; values may refer to other tokens) are flattened by `M.template_tokens(own)` (`palettes.luau:418`) and passed as `M.wear(slots, extra)`, laid over both `theme-light` and `theme-dark` whichever theme is worn. If they don't register, the theme is worn without them. A `theme.luau` with only `tokens` adds no theme to the Themes page.
- **Material & glass (`apps/zgx/ui/ds/material.luau`, `glass_tint.luau`, `window_glass.luau`)**: `M.frosted`, `M.blur`, `see_through()`, `menus_see_through()`, `glass_theme()`, `solid_theme()`, and `pick(tint, solid)` govern frosted vs solid surfaces and menu transparency (`tokens.luau:6-14`). Daemon's `window_glass.luau` exposes `"frosted" | "clear" | "opaque"` modes.

## Theme tools and user docs

- **Engine & MCP tools**: `crates/engine/src/plugins/themes.rs` and `crates/mcp/src/tools/themes.rs` expose `list_themes`, `get_theme`, `create_theme` (palettes or `vscode` JSON), `update_theme`, `delete_theme`, and `use_theme` (`slot`: `"light"`, `"dark"`, or `"both"`). Built-in and template themes are read-only.
- **User guides**: `apps/zgx/docs/themes.md` (tool reference, palette table, legibility) and `apps/zgx/docs/templates.md` ("Colours and themes", lines 69–90).

## How plugins use themes

- **Tokens by name, never raw colours**: reference `$text.primary`, `$accent`, `$space.3`, `$zeron.secondary.bg`, etc. Declare token layers with `ui.theme.tokens` and typed component style recipes with `ui.variants` (see `apps/zgx/ui/ds/text.luau`).
- **Design lint**: `apps/zgx/ui/app.luau:6` enables `ui.theme.strict("warn")` (`ZGX_DESIGN_LINT=error` fails; `ui.raw(value, "why")` is the escape hatch). For enabling and asserting design lint in headless page tests, see `docs/zgx/reference/zgx-plugin-ui.md` ("The design lint in a page test").
- **Machine check**: `theme_colours` in `scripts/check-agent-rules.py` (lines 75–85) rejects any raw hex or `rgb()`/`rgba()` literal in `apps/zgx/plugins-builtin/droid/*.luau`; only `"#00000000"` (clear) is allowed.
