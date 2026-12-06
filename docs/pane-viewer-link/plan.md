# Plan: web viewer link in the terminal Plan pane

Linear: 0XN-69.

## Reading of the request

"A UI view in the Claude Code terminal for the todo web view URL" is read as a footer row in the existing Plan pane. The footer shows the viewer address and has two buttons: one opens the viewer in the browser, the other copies a working login link. Today the URL only appears in `/todo web` output or a toast, and the toast disappears.

## Finish line

- The Plan pane shows a footer: `Web 127.0.0.1:<port>  [w] Open  [c] Copy link`. Before the viewer has started this session, it shows `Web  [w] Open` and no address.
- `w` (or a click, or Enter on the focused button) starts the viewer if needed and opens it, exactly as `/todo web` does.
- `c` copies a fresh login URL to the clipboard and shows a toast saying it works once, within 2 minutes.
- The footer never hides the current plan step. The tree loses the footer's rows, and the pane asks for them.
- `npm run check` passes, including new tests for every behavior below.
- The README documents the footer.

## Constraints from the code (checked 2026-12-06)

- The login URL `http://127.0.0.1:<port>/?c=<code>` holds a one-time code that expires after 120 seconds (`viewer/server.mjs` `CODE_TTL_MS`, `redeemCode`). A URL drawn in the pane would stop working after one use or two minutes. So the pane never draws a `?c=` URL.
- `Link` (`LinkProps`, vendored d.ts) has no click hook, so it cannot mint a code when clicked. `Button` has `onPress`, which runs in the plugin's environment and may call `$.process.run`. Codes are minted only on a button press, through the existing `launchViewer` / `ensureViewer`. Render never mints a code, because render cannot run processes or write atoms.
- The browser cookie lives in the server's memory (`webSessions`). A plain `http://127.0.0.1:<port>/` works in a browser that already logged in to the running server. After a restart it shows the locked page. So the address is drawn as a `Link` to the plain URL with no code, which is useful when the page is already logged in and harmless when it is not.
- Do not read `viewer.json`: it holds the master secret. The port comes from the last successful `launchViewer` in this session and is stored in an atom.
- `$.ui.copy({ text, surface })` writes to the clipboard and returns `{ isCopied }`. The terminal writes the way `/copy` does.

## Design

1. New atom `viewerAddress`: `{ port: number; at: number } | null`, declared inline in `types/index.d.ts`. `launchViewer` sets it when it gets a URL. The port is parsed from the URL by a pure helper.
2. New pure module `hooks/viewer-link.ts`, with `viewer-link.test.ts` beside it:
   - `portOf(url)`: the port from a `viewerUrl`-valid URL, else undefined.
   - `plainAddress(port)`: `http://127.0.0.1:<port>/`.
   - `footerModel({ webViewer, agentView, address, width })`: whether to draw the footer, its label, whether Copy shows, and the truncated address. Returns null when the `webViewer` option is off or the pane is drawn for a subagent view (`e.props.view?.agentId`).
   - `FOOTER_ROWS`: the rows the footer uses (one).
3. Row budget, all in one change:
   - The render hook takes `FOOTER_ROWS` from `maxLines` before `buildTree`.
   - `paneRows` (in `tree.ts`) gets an argument for the extra rows, so the pane asks for them. `openPane` and `refitPane` pass `FOOTER_ROWS` when the footer shows.
   - `wantRows` in `PaneFit` includes the footer, so `needsRefit` does not flap when the footer appears.
4. `register.tsx` changes (wiring only):
   - The pane render adds a footer `Box` row: a dim `Text` "Web", a `Link` with the plain address (when known), a `Button` `key="viewer-open"` `hotkey="w"` `plain`, and a `Button` `key="viewer-copy"` `hotkey="c"` `plain` (only when an address is known; it re-mints anyway).
   - Open's `onPress` calls `launchViewer($, cfg.webViewer)` inside `guard`. It shows the returned text as a toast only on failure, because the browser opening is the success signal.
   - Copy's `onPress` calls `ensureViewer` for a fresh URL (this does not open the browser), then `$.ui.copy({ text: url, surface: e.surface })`. It toasts `Login link copied; it works once, within 2 minutes.` or the copy failure reason.
   - A refactor makes `launchViewer` record the address, so `/todo web`, the builder auto-open and the footer all keep it current.
5. `viewer/server.mjs` `LOCKED_PAGE` text becomes: "Open the viewer with /todo web or the Open button in the Plan pane in Claude Code." A plain-address click from a logged-out browser lands there.
6. README: one bullet under "Web viewer" for the footer, and the pane section mentions the `w` and `c` keys.

## Edge cases

| Case | Behavior |
|---|---|
| `webViewer` off | No footer; the pane keeps its current height. |
| Node missing | Open toasts `NO_NODE_TEXT`; the footer stays. |
| Viewer exited after 30 idle minutes | The address link shows the locked page or fails to connect; Open or Copy restarts the server and updates the port. |
| Port changes (47390 taken) | The atom updates on the next launch; the footer redraws. |
| Narrow pane | The address truncates first; the buttons stay. |
| Subagent pane view | No footer. |
| Press during a render | Presses run outside render, so atom writes are allowed. |
| Copy on a remote surface | `isCopied: false` with a reason; the toast shows the reason. |

## Tests

- `viewer-link.test.ts`: `portOf` accepts valid URLs and rejects others (bad host, no code, port out of range); `footerModel` returns null when `webViewer` is off or in an agent view, hides Copy until the address is known, and truncates the address before the buttons.
- `tree.test.ts`: `paneRows` with extra rows adds them and still clamps to the max.
- `register.test.ts`, using `$.ui.mount({ surface: 'terminal', component: 'Pane', ... })` (check the exact `MountTarget` props first; there is no pane-mount test in the repo yet):
  - The footer is drawn and the tree loses one line (the current step stays visible at a tight `bodyRows`).
  - Pressing `viewer-open` runs `node server.mjs --ensure` and then `open`, using the existing `process.run` mock at line 70.
  - Pressing `viewer-copy` calls `ui.copy` with a `?c=` URL and toasts.
  - With `webViewer` off, no footer is drawn.
- `server.test.mjs`: the locked page text.

## Delivery

1. Branch: `feat/pane-viewer-link`, based on `origin/feat/web-viewer` (corrected 2026-12-06: the viewer is not on `main`; `feat/web-viewer` is 7 commits ahead of main and is the base of `feat/ultraplan-chain`). The PR targets `feat/web-viewer`. Expect a small conflict in README and `server.mjs` with `feat/ultraplan-chain`.
2. Files: `hooks/viewer-link.ts` and its test (new), `hooks/register.tsx`, `hooks/register.test.ts`, `hooks/tree.ts`, `hooks/tree.test.ts`, `types/index.d.ts`, `viewer/server.mjs`, `viewer/server.test.mjs`, `README.md`.
3. Build with a sonnet implementation agent that loads the `plugin-authoring` skill first (budget: 80 tool calls; multi-file with tests).
4. Gate: `npm run check`. Then a live check: `claude --plugin-dir <worktree>/.claude/skills/todo-list`, `/todo`, press `w` and `c`.
5. A `/code-review` pass, then a PR into `feat/web-viewer`.

## Decision you are most likely to disagree with

The footer is always on while `webViewer` is on, and it costs the tree one row. The alternative is to show it only after `/todo web` has run once. I chose always-on because the point is to reach the viewer without remembering the command.

## Estimate

About 1.5 to 2 hours of agent time including tests and the live check, mostly the pane-mount tests, since the repo has none yet.
## As built (2026-12-06)

Changes from the plan above, from the build and its review:

- The address is plain `Text`, not a `Link`. A terminal without OSC 8 draws a Link's URL after its text, which would push the footer onto a second row.
- Buttons are plain with hotkeys, so they draw as `w: Open` and `c: Copy link`. `footerModel` sizes every part to the pane width (address shortens, then Copy goes, then the footer), so the row never wraps.
- The footer is not drawn when the pane body is under 3 rows.
- Open toasts when the server started but the browser did not open, without the login URL. Copy failures map to a sentence per reason.
- The `viewerAddress` atom holds only `{ port }`.
- The PR targets `feat/web-viewer`: the viewer is not on `main`.
- Merge check against `origin/feat/ultraplan-chain` (`git merge-tree`, 2026-12-06): only `README.md` conflicts. `register.tsx`, `server.mjs` and their tests merge cleanly.
