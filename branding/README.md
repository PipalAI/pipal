# Pipal branding

Use **Pipal** in prose. The tagline is **A minimal, durable AI harness.**

The name comes from *peepal* (पीपल), the sacred fig tree, and the wordplay in *Pi pal*. The tree's trunk represents the small, durable core; its branches represent extensions growing from that base. The mark has three leaves, with a heart-shaped peepal leaf in the center. The [main README](../README.md) tells the naming story.

Pipal and Pipal Root share greens and botanical imagery. Pipal uses the tree; Pipal Root uses its own root mark.

## Choose an asset

| Use | Asset |
| --- | --- |
| README or interface on a light surface | [Light-surface logo](../packages/web/public/brand/logo.svg) |
| Interface on a dark surface | [Dark-surface logo](../packages/web/public/brand/logo-dark.svg) |
| Browser tab | [Simplified favicon](../packages/web/public/brand/favicon.svg), with [ICO fallback](../packages/web/public/favicon.ico) |
| Apple touch icon | [180 px PNG](../packages/web/public/brand/icon-180.png) |
| Installed app | [192 px PNG](../packages/web/public/brand/icon-192.png) or [512 px PNG](../packages/web/public/brand/icon-512.png) |
| Launcher that crops its own icon shape | [512 px maskable PNG](../packages/web/public/brand/icon-maskable-512.png) |

Keep the artwork's proportions and use a quiet, contrasting background. The favicon omits the leaf veins and thickens the trunk for small sizes. The regular PNGs have transparent backgrounds. The maskable icon places 320 px artwork in the center of an opaque white 512 px tile; preserve that padding when exporting it.

## Color and type

| Mark color | Light surface | Dark surface |
| --- | --- | --- |
| Trunk and center leaf | `#5F7F64` | `#A6C5A5` |
| Side leaves | `#87A989` | `#789B7D` |

These are artwork colors. Shade supplies the default [Catppuccin Latte](../packages/web/src/extensions/shade/themes/light/shade-catppuccin-latte.css) and [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/) ([palette CSS](../packages/web/src/extensions/shade/themes/dark/shade-starship-dawn.css)) palettes. The [web manifest](../packages/web/public/manifest.webmanifest) uses the dark palette’s background for the installed app’s launch screen. Once the workspace opens, Shade matches the browser toolbar to the selected background or accent.

The [appearance defaults](../packages/web/src/lib/appearance.css) use [Instrument Sans](../packages/web/src/lib/fonts/instrument-sans/LICENSE) for interface and chat text and [JetBrains Mono](../packages/web/src/lib/fonts/jetbrains/LICENSE) for code. They also select the logo for each color scheme. The Pipal name beside the tree is live text and follows [Shade’s UI font setting](../packages/web/src/extensions/shade/README.md#personalize-the-workspace).

## Edit and export

[svg/logo.svg](svg/logo.svg) is the editable master for the regular logo and app icons. [svg/favicon.svg](svg/favicon.svg) is the separate small-size drawing. Edit those sources, then regenerate the deployed assets. The exporter derives the dark logo from the regular master using the color mapping in [generate.mjs](generate.mjs).

Everything in [packages/web/public/brand](../packages/web/public/brand/) and [favicon.ico](../packages/web/public/favicon.ico) is generated. Keep those outputs checked in so the normal application build can use them directly. Edit the sources and export recipe rather than the generated copies.

Run these commands from the repository root with the project's Node.js version. `pnpm brand` is shorthand for `node branding/generate.mjs`.

```sh
node branding/generate.mjs --svg-only --check
node branding/generate.mjs
node branding/generate.mjs --check
```

SVG export uses Node's built-in modules. PNG and ICO export additionally requires the `rsvg-convert` command from librsvg on the design machine. It is not required to build or run Pipal. Pass `--renderer /path/to/rsvg-convert` to select a local installation. `--svg-only` skips all raster outputs and needs no renderer.

`--check` compares the expected output bytes with the files on disk without writing them, and exits unsuccessfully if an output is missing or differs. With `--svg-only`, it checks only the three SVG exports.

To inspect exports outside the checkout, use `--out`. That directory mirrors the web public directory: a `brand/` subdirectory plus `favicon.ico`.

```sh
brand_build=$(mktemp -d)
node branding/generate.mjs --out "$brand_build/first"
node branding/generate.mjs --out "$brand_build/second"
diff -rq "$brand_build/first" "$brand_build/second"
```

The checked-in raster assets use librsvg 2.63.4 and Cairo 1.18.6. Keep the renderer and its native libraries fixed when comparing PNG or ICO bytes. Renderer changes can alter antialiasing and encoding. After an artwork change, inspect both light and dark logos, the favicon at small sizes, and the padded maskable icon before keeping the exports.
