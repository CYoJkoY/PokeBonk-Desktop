# Upstream issue triage

Reviewed against the nine issues open in `CharcherGit/pokebonk-app` on 2026-12-12. This is a scope and evidence record, not an upstream issue update. No comment, close, or pull request was made.

## Upstream synchronization

The seven commits through upstream `f520c86` are ported or covered by the fork's existing behavior, not merged into its Git ancestry. The fork retains its isolated diagnostic profiles, loopback CI fixtures, validated settings and disabled-by-default fork update feed.

| Upstream commits | Local coverage |
| --- | --- |
| `31e2121`, `de681ff` | Static zstd AppImage runtime in `electron-builder.yml`. These commits cover the same upstream change, not two separate optimizations. |
| `c189840` | Linux sandbox relaunch, ARM64 AppImage target, graphics-backend trial/rollback, macOS backend list, remembered language, Italian texts and Linux package checks. |
| `edc0524` | macOS smoke launches use `--use-mock-keychain`. |
| `319198d` | Smoke rejects crashes and deadlines. The fork keeps stricter failures because its pages are local fixtures; upstream's live-site timeout warning is unnecessary here. |
| `ba533c9` | The fork does not curl the live game during package checks; local fixtures avoid that command and its quoting problem altogether. |
| `f520c86` | The macOS check copies the app off the DMG and detaches before launching it, so running helpers cannot keep that image mounted. |

## Triage

| Issue | Classification | Evidence and disposition |
| --- | --- | --- |
| [#11 Vulkan and Linux GPU selection](https://github.com/CharcherGit/pokebonk-app/issues/11) | Desktop-client relevant; partially addressed, GPU-selection cause unresolved | The report is NixOS, Wayland, Radeon RX 7700S + Radeon 780M. On 1.5.0 the reporter's WebGL context reported the 780M; `DRI_PRIME` in the launching shell was empty, and Vulkan separately logged that it is incompatible with `--ozone-platform=wayland`. The reporter could not isolate Automatic from OpenGL because self-test used the normal profile. Upstream 1.5.0 already added a graphics-backend trial/rollback and sets `DRI_PRIME=1` when unset. This checkout adds `--selftest-angle` and reports the requested `--use-angle` value, the switch on the browser command line, inherited and used `DRI_PRIME`, session type, Ozone switch, WebGL availability and the GPU information (`src/main.ts`, `docs/RUNTIME.md`) so a fresh, isolated test can distinguish those factors. The existing 1.5.0 report does not establish whether the variable reached the GPU process or what device OpenGL selected under the current build. Do not claim discrete-GPU selection is fixed without a current report from that system. |
| [#14 Linux arm64 AppImage UI is unusable](https://github.com/CharcherGit/pokebonk-app/issues/14) | ARM64 distribution/runtime regression candidate; game UI rendering is outside this repository; root cause unresolved | The issue says Retroid Pocket 6 with Armada OS and includes four screenshots. The screenshots show the game scene rendering while text in its right-side in-game panels is absent; one shows an otherwise-rendered game loading screen. They do not show the desktop shell's `static/splash.html`. This checkout builds an arm64 AppImage, but the page and its in-game UI are loaded remotely from `pokebonk.com`; the desktop shell does not own those labels or their renderer. The shell splash embeds Latin and Cyrillic fonts and uses system fallbacks for other scripts, which is not evidence for the missing in-game labels. The screenshots do not distinguish ARM64/browser rendering, game font assets, or a game UI defect. Need device-side version, app logs/console errors, and a same-device browser comparison before assigning a cause. No local code change can be represented as fixing the observed game UI. |
| [#13 Crowded overtime frame drops](https://github.com/CharcherGit/pokebonk-app/issues/13) | Remote game performance; desktop-specific cause unproven | The report gives passive Windows samples with high renderer/GPU-process CPU and low GPU 3D utilization, but no trace identifying the hot work. The desktop loads the live game remotely. A browser comparison and performance trace are needed to locate a client-shell hotspot; no evidence supports a desktop optimization here. |
| [#2 Frame drop opening map](https://github.com/CharcherGit/pokebonk-app/issues/2) | Remote game UI | The issue only says the drop occurs when opening the map with M or touch. Map rendering and its event handling belong to the game page, not the Electron desktop shell. |
| [#3 Search and filters for item list](https://github.com/CharcherGit/pokebonk-app/issues/3) | Remote game feature request | Search, rarity/owned filters, sorting, and item data are game UI features. This repository only hosts the desktop client that loads the game. |
| [#8 Android skin-selection swipe](https://github.com/CharcherGit/pokebonk-app/issues/8) | Android application | The report concerns touch interaction in the Android app. This repository builds Electron desktop distributions and does not contain that app. |
| [#4 High latency behind symmetric NAT](https://github.com/CharcherGit/pokebonk-app/issues/4) | Server/network infrastructure | The report attributes 400–1500 ms RTT to fallback onto a single Germany TURN server and proposes regional relays or configurable ICE servers. Relay deployment and game signaling configuration are not controlled by this desktop repository. |
| [#10 PS5 app permission](https://github.com/CharcherGit/pokebonk-app/issues/10) | Owner authorization and third-party rights | The request asks for permission to publish a PS5 client and reuse services/code. This requires the game owner's and relevant rights holders' decisions, not a desktop code change. |
| [#6 macOS Apple Silicon 1.4.0 launch crash](https://github.com/CharcherGit/pokebonk-app/issues/6) | Likely duplicate of #5; current status unverified | A maintainer asked the reporter to try 1.5.0 and provide a crash report if it persisted. No report or follow-up is present. Treat it as a likely duplicate, not a confirmed fixed issue, until the reporter confirms on a current build. |

## Verification boundary

The upstream repository's open issue list and available comments were checked on 2026-12-12. For #14, the four issue attachments were inspected: the missing text is on the remotely loaded game's screens, not the desktop loading screen. For #11, the posted 1.5.0 report and follow-up were checked; neither contains a test using the current client diagnostic fields. These observations support classification, not a claim that all issues are fixed.

Local validation uses Windows Electron and loopback pages. Linux package checks are configured in release CI but have not been executed by this local validation; neither ARM64 hardware nor the reporter's hybrid-GPU Wayland system is available here. The macOS packaged checks likewise require their own runner. Passing Windows tests does not establish a fix for #11, #14 or #6.

Run `bun run verify`, `bun run smoke`, and `git diff --check` after code changes. Use `docs/RUNTIME.md` for the current graphics diagnostic procedure. Upstream comments, issue closure, and pull requests require explicit user authorization.
