# slicc — SLICC 6 (archived)

> [!IMPORTANT]
> **This repository is archived.** It was SLICC 6, the Self-Licking Ice Cream Cone. SLICC continues as **SLICC 7**: same idea, rebuilt around a WebAssembly kernel that runs real GNU tools in your browser. This repository is read-only; nothing here gets fixes or releases.

**Website:** [www.sliccy.com](https://www.sliccy.com)

## Get SLICC 7

| Where | How |
|---|---|
| In the browser | [www.sliccy.ai/7/](https://www.sliccy.ai/7/) |
| On a Mac | [Sliccy](https://www.sliccy.ai/download/sliccy.dmg), the Mac app. Apple silicon, macOS 26 or later; on other Macs, use the browser |
| From a terminal | `npx sliccy`, or `curl -fsSL https://get.sliccy.ai/slicc \| sh` (Windows: `irm https://get.sliccy.ai/slicc.ps1 \| iex`) |
| In Chrome | the [SLICC extension](https://chromewebstore.google.com/detail/slicc/akjjllgokmbgpbdbmafpiefnhidlmbgf), which opens SLICC 7 |

## Coming from SLICC 6

- **SLICC 6 on www.sliccy.ai:** open [www.sliccy.ai/7/](https://www.sliccy.ai/7/) in the same browser. SLICC 7 offers to move your SLICC 6 files, cones and skills over in place. Until it has, SLICC 6 shows the upgrade and won't take new prompts.
- **Sliccstart:** its last update installs Sliccy and hands your session over. Sliccstart then starts no new sessions, and you can remove it.
- **`npx sliccy`:** now runs SLICC 7. SLICC 6 is still on npm as `npx sliccy@6`, but gets no updates.
- **SLICC 6 elsewhere** (a custom origin, an old `localhost:5710` profile): open Settings → **Export for SLICC 7…** while SLICC 6 still runs there. Data that SLICC 6 versions before June 2026 kept on `localhost:5710` isn't moved.

## Where SLICC 6's parts went

| SLICC 6 (this repo) | SLICC 7 |
|---|---|
| The web app (`packages/webapp`) | [slicc-bios](https://github.com/ai-ecoverse/slicc-bios): boots SLICC 7 into the browser's storage and serves its UI |
| The agent: cones, scoops, tools, memory | [slicc-agent](https://github.com/ai-ecoverse/slicc-agent) |
| The shell and its commands | [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel) runs real GNU tools, built in [homescoop](https://github.com/ai-ecoverse/homescoop). SLICC's own commands are separate repos: [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) (`playwright-cli`), [slicc-jsh](https://github.com/ai-ecoverse/slicc-jsh) (`node`), [slicc-serve](https://github.com/ai-ecoverse/slicc-serve), [slicc-audio](https://github.com/ai-ecoverse/slicc-audio), [slicc-capture](https://github.com/ai-ecoverse/slicc-capture), [slicc-clipboard](https://github.com/ai-ecoverse/slicc-clipboard), [slicc-devices](https://github.com/ai-ecoverse/slicc-devices), [slicc-media](https://github.com/ai-ecoverse/slicc-media), [slicc-open](https://github.com/ai-ecoverse/slicc-open), [slicc-man](https://github.com/ai-ecoverse/slicc-man), [mcpcat](https://github.com/ai-ecoverse/mcpcat) and more |
| UI components | [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) and [slicc-webcomponents](https://github.com/ai-ecoverse/slicc-webcomponents) |
| Secrets | [slicc-vault](https://github.com/ai-ecoverse/slicc-vault) |
| The CLI (`node-server`, the Go follower, `swift-server`) | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli): `npx sliccy` and `slicc` |
| Sliccstart (`swift-launcher`) | [sliccy-app](https://github.com/ai-ecoverse/sliccy-app): Sliccy |
| The Chrome extension | [slicc-extension](https://github.com/ai-ecoverse/slicc-extension) |
| The tray hub and `www.sliccy.ai` (`cloudflare-worker`) | [sliccy-ai](https://github.com/ai-ecoverse/sliccy-ai) |
| Linux, Windows and macOS programs (`v86`) | [slicc-linux](https://github.com/ai-ecoverse/slicc-linux), [slicc-windows](https://github.com/ai-ecoverse/slicc-windows), [slicc-darwin](https://github.com/ai-ecoverse/slicc-darwin) |
| Skills (`vfs-root`) | [skills](https://github.com/ai-ecoverse/skills), installed with [gh-upskill](https://github.com/ai-ecoverse/gh-upskill) |
| The preview bridge (`@ai-ecoverse/cherry`) | [slicc-serve](https://github.com/ai-ecoverse/slicc-serve) (`@ai-ecoverse/slicc-serve-bridge`) |
| `@ai-ecoverse/biome-jsh` | [slicc-jsh](https://github.com/ai-ecoverse/slicc-jsh) |
| The no-comment linter (`dev-tools`) | [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web) |
| `go-optel` | [go-optel](https://github.com/ai-ecoverse/go-optel) |
| The iOS follower (SliccFollower), Cherry embedding, the benchmark (`bench`) | retired. Benchmark results stay on Hugging Face as [ai-ecoverse/slicc-bench](https://huggingface.co/datasets/ai-ecoverse/slicc-bench) |

## Archived repositories

All read-only:

| Repository | What it was | Now |
|---|---|---|
| **slicc** (this one) | SLICC 6 | the SLICC 7 repos above |
| [slicc-node](https://github.com/ai-ecoverse/slicc-node) | SLICC 7's early local network proxy, for Node, split out of SLICC 6's server | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) |
| [slicc-swift](https://github.com/ai-ecoverse/slicc-swift) | the same proxy in Swift, for macOS and iOS | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) |
| [fnox](https://github.com/ai-ecoverse/fnox), [fnox-build](https://github.com/ai-ecoverse/fnox-build) | SLICC's patched fnox secret manager and its native builds | `@ai-ecoverse/wasi-fnox`, built in [homescoop](https://github.com/ai-ecoverse/homescoop) |

## SLICC 6's last release

[v6.264.0](https://github.com/ai-ecoverse/slicc/releases/tag/v6.264.0) (7 December 2026), with the final Sliccstart. Its README, docs and code stay readable at that tag ([README at v6.264.0](https://github.com/ai-ecoverse/slicc/blob/v6.264.0/README.md)). Older releases remain on the [releases page](https://github.com/ai-ecoverse/slicc/releases).

## License

[Apache-2.0](LICENSE).
