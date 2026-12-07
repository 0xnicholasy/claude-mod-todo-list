<div align="center">
  <img src=".claude/skills/todo-list/.claude-plugin/icon.png" alt="Todo List icon" width="120" height="120">
  <h1>Todo List for Claude Code</h1>
  <p>Claude's task plan as a live flowchart you review and approve, plus a terminal pane and the status line.</p>

  [![CI](https://github.com/0xnicholasy/claude-mod-todo-list/actions/workflows/ci.yml/badge.svg)](https://github.com/0xnicholasy/claude-mod-todo-list/actions/workflows/ci.yml) ![Version](https://img.shields.io/github/package-json/v/0xnicholasy/claude-mod-todo-list?filename=.claude%2Fskills%2Ftodo-list%2F.claude-plugin%2Fplugin.json&label=version) [![License](https://img.shields.io/github/license/0xnicholasy/claude-mod-todo-list)](LICENSE) [![Stars](https://img.shields.io/github/stars/0xnicholasy/claude-mod-todo-list?style=flat)](https://github.com/0xnicholasy/claude-mod-todo-list/stargazers)

  <a href="#installation">Install</a> · <a href="#usage">Usage</a> · <a href="#configuration">Configuration</a> · <a href="#how-it-works-hooks">How it works</a>
</div>

Todo List is a Claude Code plugin that shows Claude's task plan as a live flowchart in a local web viewer, as a tree in a pane, and in the status line, with live activity. Claude writes the plan through a plugin tool, `mcp__todo-list__plan`, and state-changing tools wait until a plan exists. You can edit the plan and approve it before Claude starts.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/viewer-dark.png">
  <img src="docs/viewer-light.png" alt="The web viewer: live sessions on the left, and the selected plan as a flowchart with done, running, parallel and blocked steps">
</picture>

## Features

- Plan tree tool. Claude writes a tree (up to 3 levels, 60 nodes) through `mcp__todo-list__plan`. Steps that do not conflict can be grouped as parallel.
- Web viewer. `/todo web` opens a local page with each live session's plan as a flowchart: groups, parallel branches with fork and join bars, and live status. On a wide window a long plan wraps into side-by-side columns, read top to bottom, with a bent connector from the foot of one column to the head of the next; a plan that fits at full size, or a narrow window, stays one column. It updates as the plan changes, reuses the tab you already have open, and lists only live sessions until you ask for the rest.
- Workflow builder. Edit the plan on the canvas, give steps to yourself or Claude, and approve it. Big plans wait for your approval before Claude changes anything; small ones start at once. Where that line sits is yours to set on the viewer's Settings page.
- Chain view. For a feature planned with `/ultraplan`, the web viewer draws its whole todo chain from `docs/<slug>/TODO.md`: every todo, its dependencies, its status and PR, and which session is working on which todo.
- Pane and status line. Both draw the tree with per-node status and a progress bar. The pane opens when you run `/todo`, and its footer has Approve, Open (the web viewer) and Copy link (a login link) buttons.
- Live activity. The current activity (running a tool, waiting for permission, compacting, subagents running) comes from session events, not from Claude's own report.
- Plan-first enforcement. Edit, Write, Bash and other state-changing tools are denied until a plan exists. Enforcement fails open and can be turned off.
- `/todo` command. Open the pane or the web viewer, approve the plan, clear it, and switch enforcement. Approve by pressing Enter on an empty prompt, or with `/todo a`; subcommands autocomplete.

## Installation

Install from GitHub:

```
/plugin marketplace add 0xnicholasy/claude-mod-todo-list
/plugin install todo-list@claude-mod-todo-list
```

It is also listed in the [claude-mods](https://github.com/0xnicholasy/claude-mods) marketplace with the other mods: `/plugin marketplace add 0xnicholasy/claude-mods`, then `/plugin install todo-list@claude-mods`.

The same works from the shell as `claude plugin marketplace add ...` and `claude plugin install ...`. Set options at install with `--config`, for example `--config enforce=false` or `--config approval=false`. Add `-s project` to install for one project only (scopes: `user`, `project`, `local`; default `user`).

To run from a checkout instead:

```
git clone https://github.com/0xnicholasy/claude-mod-todo-list.git
cd claude-mod-todo-list
claude --plugin-dir .claude/skills/todo-list
```

Run it from the repo root, or pass the absolute path to `.claude/skills/todo-list`. An installed plugin takes precedence over a local copy with the same name, so uninstall it while developing. If `/todo` is not offered, run `claude plugin list` to check that the plugin is loaded and enabled.

Update (restart required):

```
claude plugin marketplace update claude-mod-todo-list
claude plugin update todo-list@claude-mod-todo-list
```

Uninstall with `claude plugin uninstall todo-list@claude-mod-todo-list`.

## Usage

Claude creates the plan on its own: the plugin adds one instruction to the system prompt that asks for a plan before any tool other than read-only ones. You control the plugin with `/todo`:

| Command | Effect |
|---|---|
| `/todo` | Open the pane (reopens it at the height the plan needs). |
| `/todo web` | Start the web viewer if it is not running and open it in your browser. |
| `/todo copy` | Copy a one-time login link to the web viewer (works once, within 2 minutes). |
| `/todo approve` | Approve the plan as it is now, so Claude starts. |
| `/todo approval on\|off` | Turn the approval wait on or off for this session. |
| `/todo clear` | Empty the plan. |
| `/todo off` | Turn plan enforcement off for this session. |
| `/todo on` | Turn plan enforcement back on. |

Short forms: `/todo a` (also `y`, `yes`, `ok`) approves, `/todo w` opens the viewer, and `/todo c` copies the login link. `clear`, `off` and `approval off` have no short form, so a slip cannot drop the plan or a guard.

You rarely need to type the approve command at all:

- While a plan waits for you, press Enter on an empty prompt to approve it. A toast shows the result. Enter with text in the box sends your message as usual, so you can still answer Claude instead.
- The prompt box also shows `/todo approve` as its dim suggestion after Claude's turn; Tab, then Enter, runs it.
- Type `/todo ` and a letter to get completions for the subcommands and their values (`approval on|off`). While a plan waits, typing `/to` also offers the whole `/todo approve` line.

The pane opens only when you run `/todo`. Turn on the `autoOpenPane` option to have it open at session start on an interactive terminal 110 columns or wider; on a narrower terminal the host holds an unasked pane undrawn, so it opens on your first prompt instead (once per session, so a pane you close stays closed). The status line shows a short form, for example `Plan 3/7 · Escaping quotes and commas · Running Bash`.

### Web viewer

`/todo web` starts a small local server (`viewer/server.mjs`, plain Node, no dependencies) and opens it in your default browser. The page lists the live Claude Code sessions that have the mod and draws the selected session's plan as a flowchart.

- One tab. When a viewer page is already open, `/todo web`, the pane's Open button and the builder opening on its own switch that page to this session instead of opening a new tab. A page cannot bring its own tab to the front, so when the browser is behind your terminal the tab's title flashes "Plan ready" until you look. A new tab opens only when no open page answers.
- Sessions. Only live sessions are listed. Show N inactive under them lists inactive and ended sessions until the page reloads, and the session you have open stays listed after it ends. A page opened with no session in its link opens the first live one, or shows "No active sessions." Each session has its own colour from a muted palette, shown as a stripe in the list and as the frame around its flowchart. Sessions are named by their title (the name Claude Code gives the session, else the project folder) and short id; in the header, click the id to copy `claude --resume <id>`, or the link icon to copy a link to that session. Ended sessions have a remove button, and Clear on the Ended heading removes all of them after a confirm, deleting their snapshot, inbox and ack files. Live and inactive sessions cannot be removed.
- Canvas. Drag to pan, scroll or pinch to zoom, scroll sideways (a horizontal wheel, a trackpad swipe, or Shift with the wheel) to pan left and right, and use Fit to reset the view. The dot grid and panning stop at the plan's frame; a plan that fits stays centred. Steps show their status: completed (check mark), running (orange border and the active form), pending, blocked (red border and note) and skipped (struck through).
- Settings. The Settings button in the header (beside `?`) edits the approval rule (see Workflow builder), approval on or off, plan enforcement, opening the builder on its own, and opening the pane at session start. Each change saves at once to `settings.json` in the viewer folder (`~/.claude/todo-list` by default), takes precedence over the plugin options, and reaches running sessions at their next prompt or plan change. The `webViewer` option is not on the page, so the page cannot switch itself off.

- Help and shortcuts. The `?` button at the right of the header, or the `?` key, opens a one-screen sheet of every shortcut and mouse gesture, in three columns on a desktop window; Esc or a click outside closes it. Buttons name themselves in their tooltips. Shortcuts use Cmd on a Mac and Ctrl elsewhere, and the panel and button tooltips show them in the platform's own symbols. Besides the editing keys under Workflow builder: Cmd/Ctrl+= and Cmd/Ctrl+- zoom, Cmd/Ctrl+0 fits the view (these replace the browser's page zoom while the viewer has focus; View > Zoom in the menu still works), Option/Alt+1 and Option/Alt+2 switch between Plan and Chain, Option/Alt+Up and Option/Alt+Down move to the previous or next session, Cmd/Ctrl+K jumps to the message field (Esc leaves it), Cmd/Ctrl+A selects every step, Cmd/Ctrl+E edits the selected step's title (F2 without the Fn key) and Cmd/Ctrl+Backspace deletes the selected steps. No shortcut acts while you type in a field, except Cmd/Ctrl+K.
- Snapshots. Each session writes its plan to `<CLAUDE_CONFIG_DIR>/todo-list/sessions/<session id>.json` (`~/.claude/todo-list/sessions` by default) whenever the plan or activity changes, and marks the file ended when the session ends. A session that never wrote an ended record (a crash, a closed terminal, a headless run) is shown as Inactive after 6 hours without an update. The viewer hides any session not updated for a day. It deletes an ended session with its inbox and ack files after a week, and a session that never ended after 30 days without an update. The chains answer holds at most 20 chains and 4000 needs links; the chain header shows "Truncated" when the server dropped some.
- Privacy. Snapshots hold plan titles, notes, the working directory and the current tool name, and stay on your machine. The server listens on `127.0.0.1` only (port 47390, or a free port if that one is taken, for example when another user's viewer holds it) and refuses requests with another `Host` header. Plan data needs a login: the server keeps a master secret in `viewer.json` (mode 0600, in a 0700 folder) that never appears in a command line or the terminal. `/todo web` asks the running server for a one-time login code and opens `http://127.0.0.1:<port>/?c=<code>`; the code works once and expires after 120 seconds, and the page sets an `HttpOnly`, `SameSite=Strict` session cookie and redirects; `/api/sessions` and `/events` answer 401 without it. Other local users, and web pages in your browser, cannot read your plans. The server serves a fixed set of files, sends a strict Content-Security-Policy, and reuses a running server only when it serves the same folder and the same plugin version; an older one is stopped and replaced. It exits after 30 minutes with no open page and no live session. Set the `webViewer` option to `false` to write no snapshots.
- Plan pane footer. While `webViewer` is on, the pane ends with `Web 127.0.0.1:<port>  /todo w: Open  /todo c: Copy link`. While a plan waits for approval it starts with `Enter: Approve`, also when `webViewer` is off. Inside the focused pane (ctrl+x tab or a click on the pane) single letters press the buttons, and the footer shows them: `a: Approve  w: Open  c: Copy link`. Open starts the viewer if needed and shows this session; if the browser does not open, a toast says so and names `/todo web`, which prints the login link. Copy link copies a fresh login link to the clipboard; it works once, within 2 minutes. The address and Copy appear after the viewer has started once in the session. The address is the server's, for reference: the plain page loads only in a browser that is already logged in, and the pane never draws a login code. The footer takes one row from the tree (the pane asks for that row only when it will draw the footer) and is not drawn in a subagent view or when the pane body is under 3 rows. On a narrow pane the address shortens first, then Copy, Open and Approve drop in that order.
- Requirements. Node.js 18 or newer on `PATH` (Bun works as a fallback). Without it the plugin, pane and status line still work; only `/todo web` reports the problem.

### Chain view

A long feature planned with `/ultraplan` runs as a chain of todos (T01, T02, ... TZZ), one `/implement` run per todo, often across many sessions. The plan flowchart shows only the current session's steps; the Chain view shows the whole chain. When the selected session's repository holds an ultraplan feature, a Plan/Chain control appears in the header.

- What it shows. One box per todo, in rows by dependency, top to bottom (a todo sits below everything it needs; todos that can run side by side share a row), with arrows for `needs`. Each box shows the id, title, size and status: done (with its PR), in progress, blocked, skipped, ready (all needs met) or waiting on the todos it still needs. The header shows the feature, the progress (done and skipped out of the total, computed from the todos rather than the file's own Progress line) and the running or next ready todo. Click a todo to see its scope, files, done when, verify, needs (each a link to that todo; an unknown id is flagged) and the sessions working on it. Drag to pan, scroll to zoom, scroll sideways or Shift+scroll to pan left and right, Fit to reset; the first view centres on the current todo.
- Sessions. A session is tied to a todo only by its branch or worktree folder name, the names `/implement` gives them (`feat/<slug>-t05` or a worktree folder `<slug>-t05`, any case), never by its title. Each such session shows as a dot in its own colour on that todo's box; click it to open that session in the Chain view.
- Where it reads. From the session's working directory the server finds the repository root and reads each `feat/<slug>` branch's `docs/<slug>/TODO.md` (preferring `origin/feat/<slug>`) through `git for-each-ref` and `git cat-file`, so the chain shows the feature branch even when the checkout is on another branch. The viewer never fetches: `origin/feat/<slug>` is as new as your last `git fetch`, and a local `feat/<slug>` as new as your last commit or pull on it. Git runs with every network transport refused. A chain with no such branch is read from `docs/<slug>/TODO.md` in the working tree. Only files whose header has the `ultraplan:` line count. The page names the source it used.
- Live. While the Chain view is shown it refreshes every 4 seconds (a new commit on a branch can take up to 10 seconds to appear); otherwise every 30 seconds, so a new chain makes its control appear. It is read-only: status in TODO.md is owned by the `/implement` PRs, and nothing in the page edits it.
- Limits and safety. `GET /api/chains/<session id>` needs the same login as the rest of the viewer and takes the directory from the session's snapshot, never from the request. Slugs must match `[a-z0-9-]`, files must resolve inside the repository and not be symlinks, and each file is capped at the viewer's file size limit. At most 20 chains, 150 todos per chain, 4000 characters per line and 20 `cat-file` reads per request; git calls use a fixed argument list and a 2 second timeout. If the viewer server running is older than the page, the Chain control stays hidden and the plan view works as before; `/todo web` replaces the old server.

### Workflow builder

The web viewer is also a builder: you review and edit the plan Claude drafts, then approve it. Claude does not start until you do.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/builder-dark.png">
  <img src="docs/builder-light.png" alt="A draft plan in the workflow builder with the Approve and start button">
</picture>

- Which plans wait. A plan waits for your approval when it has at least 5 steps, has nested steps, has parallel steps, or has a step you own. Each condition can be switched off and the step count changed (0 to 50; 0 or 1 makes every plan wait) on the viewer's Settings page. Steps mirrored from TodoWrite or the Task tools count toward the step count, so a long task list cannot skip the wait. A smaller plan is approved on its own and Claude starts at once. If such a plan later grows past the rule, it waits like any other.
- Approval flow. When Claude writes or reworks a plan that waits (adds, removes or moves steps, or changes a title, how, done-when, owner or parallel flag) the plan becomes a draft. While it is a draft, only an allowlist runs: the plan tool, Read, Grep, Glob, LS, NotebookRead, WebFetch, WebSearch, ToolSearch, AskUserQuestion, the task mirrors (TodoWrite, TaskCreate, TaskUpdate, TaskList, TaskGet) and ExitPlanMode and EnterPlanMode. Everything else is denied, including every other MCP tool and any call made by a subagent, and Claude is told to summarize the plan and ask you to review it (naming the builder and `/todo approve`, or only `/todo approve` when `webViewer` is off). The builder opens in your browser the first time per session (`openBuilder`), with a one-line notice. Press "Approve and start" in the page, or type `/todo approve` in the terminal. Claude then starts: at once with a prompt if the session is idle, or as a note it reads before its next step if it is mid-turn. Status, note and activeForm changes by Claude never put the plan back to draft, and your own edits never change the approval state. Once the plan is approved, Claude adding new steps does not void the approval: the new steps are marked "Added by Claude after approval" until you approve again, while changing the title, how, done-when, owner or parallel flag of, removing or moving a step that existed at approval, or replacing the plan, puts it back to draft. You can approve the revision you looked at even after your own edits; if Claude changed the plan since, it is refused ("The plan changed since you looked; review it again.").
- Owners. Each step has an owner: Claude (default), you, or both. Claude cannot mark a step you own as done, change its owner back, or remove it; you do it in the builder. When Claude's task list tries to change the status of a step you own, the change is not applied and Claude is told. If you add a sub-step under a step Claude already has work in, that step's own work moves into a new first sub-step, so the group's status (which comes from its sub-steps) never hides it; Claude is told. Claude cannot replace (`set`) a plan you have edited or that holds a step you own; it uses add, update, remove or move. Give steps only you can do (decisions, credentials, purchases, manual checks, reviews) to yourself.
- Canvas editing. Every step is a rectangle you edit on the canvas. Double-click a step (or press F2, or start typing with one selected) to edit its title in place; Enter or clicking away saves, Escape cancels. Double-click empty canvas to add a step where you clicked. A selected step gets a bar with its status, owner, add after, add sub-step and delete. Shift-click or Shift-drag selects several steps; the bar then sets their status or deletes them in one change. Cmd/Ctrl+D duplicates the selection, Cmd/Ctrl+C and Cmd/Ctrl+V copy and paste it, Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z undo and redo. Drag a step to move it in the tree, Enter adds a step after, Tab and Shift+Tab nest and un-nest.
- Editing. In the page you can add, remove, move and nest steps, edit what (title), how, done when, owner, status and note, and message Claude. Each saved batch is applied by the mod as one unit: if any change is invalid, none of it applies. Steps keep their ids when moved. A step holds at most 2000 characters of how and 400 of done-when, the tree is at most 3 levels deep and 60 steps.
- Exemptions. Approval is not required in non-interactive runs (headless, `-p`, unattended), which count as approved, when the `approval` option is `false`, or after `/todo approval off`. The wait also lets calls through if the plan tool is not available.
- What is sent to Claude. The plan with each step's id, status, owner and title, plus how and done-when for the running steps and the first pending one (`op show` with an id returns any step in full). When you edit mid-run, a short note lists what you added, changed, removed or moved. The current plan follows only when Claude needs it: steps were added, removed or moved (ids may have changed), a how or done-when text changed, or Claude did not hold the plan. Your messages and approval are sent as the text you wrote, with the plan only when Claude does not already hold it. Nothing else leaves the plan.
- Security. Approval and ownership guard against mistakes, not against a compromised or prompt-injected Claude that has shell access: anything running as your user can write the inbox file or read `viewer.json`. As defense in depth, Write, Edit, NotebookEdit and MultiEdit calls whose target path is inside the builder folder (`~/.claude/todo-list`, or `todo-list` under `CLAUDE_CONFIG_DIR`), and Bash and Monitor commands that name that folder, are denied (main loop and subagents). Files elsewhere that share these names, and text that only mentions them, are not affected. A command that builds the path at run time is not caught. The sessions folder is created mode 0700, and edits older than 24 hours are ignored.
- Files. The page writes edits to `<session>.inbox.jsonl` next to the snapshot; the mod applies them (checked every second while the viewer is on) and answers in `<session>.ack.json`. Both stay in the snapshot folder on your machine.

### Pane

![Todo List pane showing a plan tree with completed, running and blocked steps](docs/pane.png)

```
Add CSV export
━━━━━━━━━━━─────────────────────────────  2/7 · 29%
◉ Running Bash · 1 subagent

├─ ✓ 1 Read the existing exporter                    2/2
├─ ◉ 2 Write the CSV writer ∥ parallel               0/3
│  ├─ ◉ 2.1 Header row ◂
│  ├─ ◉ 2.2 Escape quotes and commas
│  └─ ○ 2.3 Stream large files
├─ ■ 3 Wire the CLI flag (blocked: flag name?)
└─ ○ 4 Tests
```

The first line is the plan title and the second is a progress bar (leaves done out of total leaves). Then comes the live activity, then the tree with each node's id. Parent rows show their done/total count at the right edge. The current step is marked with `◂`. A parallel group shows `∥ parallel` after its title; every running step in it is drawn in Claude orange with a bold title, but only the first carries `◂`. When the tree is too tall, the paths to all running steps stay visible and the rest is summarized as `+N more`.

Below 50 columns the pane compacts: a shorter bar, `done/total` with no percentage, the count after a parent's title, a bare `∥` for a parallel group, notes cut to 20 characters, and no subagent count when it does not fit.

Claude Code chooses where the pane goes; a plugin cannot force it. The pane docks beside the transcript only in the fullscreen layout, from 110 columns. The main screen always shows it inline above the prompt. The plugin's type declarations describe the main screen as "`CLAUDE_CODE_NO_FLICKER=0`, tmux by default", so setting `CLAUDE_CODE_NO_FLICKER=1` should give the fullscreen layout (inferred from that note; the declarations name only the `=0` value). The pane asks for 56 columns when docked and for as many rows as the tree needs, plus one for the web footer (6 to 20) when inline. A size you dragged wins.

### Node status

| Glyph | Status | Meaning |
|---|---|---|
| `✓` | Completed | The step is done. |
| `◉` | In progress | The step is running. Outside a parallel group, one leaf runs at a time. |
| `○` | Pending | Not started. |
| `■` | Blocked | The step cannot proceed; the note says why. |
| `–` | Skipped | The step was dropped; the note says why. |

A parent takes its status from its children. Any child in progress makes the parent in progress. Otherwise any blocked child makes it blocked. If every child is completed or skipped, the parent is completed. If some are done and the rest are pending, it is in progress. Otherwise it is pending. Only leaves are set through the tool.

### Activity

| Label | When |
|---|---|
| Working | A prompt was submitted and Claude is thinking. |
| Running `<tool>` | A tool call from the main session is running. In a parallel batch it shows the most recently started call until the last one ends. |
| Waiting for permission: `<tool>` | A tool call is waiting on a permission dialog. |
| Waiting for your answer | Claude asked a question with AskUserQuestion. |
| Compacting | The conversation is being compacted. |
| N subagents | Appended to any label while N subagents run. |
| Interrupted | The turn was aborted, for example with Esc. |
| Error | The turn ended in an error or a refusal. |
| (none) | The turn ended with an answer. The activity line is left out. |

### The plan tool

`mcp__todo-list__plan` takes an `op` field.

| Op | Input | Effect |
|---|---|---|
| `set` | `title`, `nodes` | Replaces the plan. Nodes nest up to 3 levels, 60 nodes in total. |
| `add` | `parent?`, `nodes` | Appends children under a node, or at the top level when `parent` is absent. |
| `update` | `updates` of `{ id, status?, title?, note? }` | Batch patch. Status applies to leaves only. Answers with one line (what changed, progress, next step), not the tree. |
| `remove` | `id` | Drops a node and its subtree. Ids are never reused. |
| `show` | none | Returns the current tree with ids. |
| `move` | `id`, `parent`, `index?` | Moves a node and its subtree. |

A node may set `parallel: true` (on `set` or `add`). Its children may then be in progress at the same time; anywhere else a second in-progress leaf is rejected with an error naming the shared parent. `set`, `add`, `move`, `remove` and `show` answer with the plain-text tree, where a finished subtree is one line with a count of the sub-steps it hides (`show` with its id lists them; a subtree holding a skipped step with a note is not collapsed); `update` answers with one line such as `Updated: 1 completed, 1 in_progress. Plan 3/11 done; next: 2.1 Title`, followed by the next step's `how:` and `done when:` lines when it has them (`no step ready; 2 blocked: 3.1, 4` when only blocked steps remain), and with the tree when Claude does not hold the current plan. A failure is a result that starts with `Error:`. The plan is sent to Claude at the start of a turn only when it differs from the last text Claude received in full (a tool result, an earlier turn, an approval or an edit note), so an unchanged plan costs nothing. After a compaction the next turn sends it again, so ids stay in sync. `/clear` resets the plan.

### TaskCreate, TaskUpdate and TodoWrite mirroring

When the session offers `TaskCreate`, `TaskUpdate` or `TodoWrite`, successful main-session calls are mirrored into the tree as top-level nodes and count as having a plan. The plan tool stays the preferred path. In Claude Code 2.1.289, `TodoWrite` does not exist and `TaskCreate` and `TaskUpdate` are not offered by default, so the plan tool is the only default path.

A mirrored call the plugin cannot apply is dropped: the plan stays as it was, the detail goes to the debug log, and one toast per session says "Plan not updated" with a fixed reason (a limit was hit, or the tool response was not recognised). The toast never repeats the task text. A call that fails on one attempt and fits on a retry shows no toast, and a `/clear` re-arms the toast.

### Enforcement

Until the current task has a plan, these main-session tools are denied: Edit, Write, NotebookEdit, MultiEdit, Bash, Monitor, PowerShell, Agent, Workflow, CronCreate, CronDelete, EnterWorktree, ExitWorktree and RemoteTrigger. The denial tells Claude the exact `set` call to make.

These are never blocked: the plan tool, read-only tools (Read, Grep, Glob, LSP, WebFetch, WebSearch, ToolSearch, TaskGet, ListMcpResourcesTool, ReadMcpResourceTool, Skill), AskUserQuestion, and any call made inside a subagent. A prompt that only reads files or answers a question is never blocked.

A task starts at each typed prompt. A background-agent completion (`<task-notification>`) continues the current task. A task counts as planned when the plan has unfinished nodes, or after any successful plan tool call or mirrored task call.

Enforcement fails open. It allows every call when:

- the `enforce` option is `false`, or `/todo off` was run for the session;
- the plan tool did not register, or was not offered to the model;
- the gate throws an error;
- 3 calls were denied in one turn without a plan call (the gate pauses for the rest of that turn and shows a toast).

## Configuration

Options are set at install (`--config`), in settings, or per run:

| Option | Type | Default | Effect |
|---|---|---|---|
| `enforce` | boolean | `true` | Block state-changing tools until a plan exists. |
| `webViewer` | boolean | `true` | Write each session's plan to `~/.claude/todo-list` so the `/todo web` viewer can show it. |
| `approval` | boolean | `true` | Claude waits for you to approve its plan in the workflow builder before it changes anything. |
| `openBuilder` | boolean | `true` | Open the workflow builder in your browser when a plan needs your approval. |
| `autoOpenPane` | boolean | `false` | Open the plan pane in the terminal at session start. |

```
claude --plugin-dir .claude/skills/todo-list \
  --settings '{"pluginConfigs":{"todo-list":{"options":{"enforce":false}}}}'
```

The viewer's Settings page overrides every option except `webViewer`, and adds the approval rule (see Workflow builder). Its values are kept in `settings.json` in the viewer folder and are read only while `webViewer` is on. When that file turns approval or enforcement off, or loosens the approval rule, a toast says so in each session it reaches.

## How it works: hooks

The plugin registers 27 hooks in `.claude/skills/todo-list/hooks/register.tsx`. Two of them decide anything: the catch-all `tool.call` hook (the gate) and the `tool.call` hook for the plan tool (it answers calls to that one tool). Hooks pass the host's event or result through unchanged except where the last column says otherwise. A hook that throws is caught and logged to the debug log, and the call proceeds as if the plugin were not there.

<details>
<summary>All 27 hooks</summary>

| Hook | What it does | What it decides, and when | What it changes |
|---|---|---|---|
| `session.start` | Reads the settings file, registers the plan tool and the `/todo` command, writes the first session snapshot, and when `autoOpenPane` is on and the terminal is interactive, arms the first-prompt pane open and opens the pane. | Nothing. | Registers the plan tool and `/todo`; opens the pane; invalidates the cached `tool.describe` answer. |
| `command.run` (`todo`) | Runs `/todo` and its subcommands. | Which subcommand to run, from the typed arguments. | Opens or resizes the pane, clears the plan, flips the session enforcement or approval switch, approves the plan. |
| `classic.SessionStart` | Records the session title for the web viewer. | Nothing. Observe-only. | Passes the event on unchanged. |
| `classic.UserPromptSubmit` | Records the session title for the web viewer when it changes. | Nothing. Observe-only. | Passes the event on unchanged. |
| `tool.describe` | For the plan tool only, marks it as not deferred so the model sees it on the first turn. | Nothing; other tools pass through. | Sets `isDeferred: false` on the plan tool's description. |
| `classic.PermissionRequest` | Records "waiting for permission" for the tool. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `classic.PermissionDenied` | Ends the denied call's activity and clears the permission label. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `classic.SubagentStart` | Records that a subagent started. | Nothing. Observe-only. | Passes the event on unchanged. Updates the subagent count. |
| `classic.SubagentStop` | Records that a subagent stopped. | Nothing. Observe-only. | Passes the event on unchanged. Updates the subagent count. |
| `classic.StopFailure` | Records that the turn ended in an error. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `classic.Notification` | Writes the notification type to the debug log. | Nothing. Observe-only. | Passes the event on unchanged. |
| `classic.PreCompact` | Marks "Compacting" for the main session when a compaction starts. A subagent's compaction is ignored. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `classic.PostCompact` | Clears "Compacting" when the compaction ends. A subagent's compaction is ignored. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `session.compact` | Forgets which plan the model last received, so the next turn resends it. A subagent's compaction, a `precompute` and a skipped compaction are ignored. | Nothing. Observe-only. | Passes the event and its result on unchanged. |
| `turn.complete` | Records how the turn ended (answer, interrupted, error). When the main turn ends with a plan waiting for approval, proposes `/todo approve` as the prompt box's dim suggestion. | Nothing. | Passes the event on unchanged. Updates activity; may set the prompt suggestion. |
| `session.end` | On `/clear`, resets the activity state. | Nothing. Observe-only. | Passes the event on unchanged. |
| `tool.call` (catch-all) | For a main-loop call other than the plan tool, runs the gate, then records "Running <tool>" (or "Waiting for your answer" for `AskUserQuestion`). Subagent calls and plan tool calls pass through. | Denies a state-changing main-loop tool (see Enforcement for the list) when the task has no plan and enforcement is on. Allows everything else. Fails open: guard failure, plan tool not registered or not offered, enforcement off, or 3 denies in the turn. | A denied call returns a fixed deny message instead of running. For all other calls the event goes on unchanged. Updates activity. |
| `tool.call` (`mcp__todo-list__plan`) | Answers every call to the plan tool: applies the op to the plan and returns the plan text, or an `Error:` text for a bad op. | Why the mod needs this hook: the API serves a plugin's own registered tool only from a `tool.call` hook, and no other hook or the core serves it. What it decides: nothing is refused; it always answers calls to this one tool. When: on every call to `mcp__todo-list__plan`. A subagent's call gets an error text and changes nothing. | Returns the plan text as the tool result and updates the plan and the status line. Never calls `next`. |
| `classic.PostToolUse` | After a call finishes, ends its "Running" state. After a main-loop `TaskCreate`, `TaskUpdate` or `TodoWrite`, mirrors the call into the plan. | Nothing. A response in a shape the plugin does not know is logged and skipped. | Passes the event on unchanged. Adds, updates or removes plan nodes; updates activity. |
| `classic.PostToolUseFailure` | After a failed call, ends its "Running" state. | Nothing. Observe-only. | Passes the event on unchanged. Updates activity. |
| `prompt.compose` | Checks whether the plan tool is in the request's tool list and records it. | Whether to add the instruction: only when the plan tool is offered. | Adds one system prompt section (`todo-list:plan`) that asks Claude to plan first. Adds nothing when the tool is not offered. |
| `prompt.submit` | On the first prompt of a session, opens the pane if it is not placed. | Nothing. | Passes the event on unchanged. May open the pane. |
| `turn.start` | Re-reads the settings file, resets the per-turn deny count, records "Working", and sends the current plan to the model when it changed. | Whether to send the plan: only when the plan has nodes and differs from what the model last received. | Appends the current plan as one user-role row the model reads (the person does not see it as typed). Updates task state and activity. Passes the event on unchanged. |
| `ui.render` (`Pane`, `todo`) | Draws the plan tree. If the terminal size, placement or plan height changed, re-opens the pane so the host resizes it. | Nothing. | Returns the pane contents. May close and reopen the pane. |
| `ui.key` (`Prompt`: `return`) | Enter on an empty prompt while a plan waits approves it, as `/todo approve` does. | Takes the key only then; any other Enter (text in the box, a modifier, a rebound submit, no plan waiting, a failed read) passes on. | Approves the plan; shows a toast. |
| `prompt.autocomplete` | Adds typeahead rows for `/todo` arguments: subcommands, short forms, and the values of `approval`. | Which rows to offer, from the text before the cursor. Any draft that is not a `/todo` line passes on before any state is read. | Puts its rows before the rows beneath. |
| `prompt.suggest` | While a plan waits for approval, turns Claude Code's own next-prompt guess into `/todo approve`. | Only the engine's own suggestion, only while a plan waits. Other plugins' proposals pass untouched. | Replaces the suggested text. |

Observe-only hooks: `classic.SessionStart`, `classic.UserPromptSubmit`, `classic.PermissionRequest`, `classic.PermissionDenied`, `classic.SubagentStart`, `classic.SubagentStop`, `classic.StopFailure`, `classic.Notification`, `classic.PreCompact`, `classic.PostCompact`, `session.compact`, `classic.PostToolUse`, `classic.PostToolUseFailure`, `session.end`. They update the plugin's own activity state and pass the host's event through unchanged. `classic.PostToolUse` also copies a finished `TaskCreate`, `TaskUpdate` or `TodoWrite` into the plan; it never changes the tool's result.

</details>

## Data and privacy

- The plugin makes no network calls.
- Persisted data: the web viewer snapshots described above (one JSON file per session, plus `viewer.json` while the viewer runs) and `settings.json` once you change a setting in the viewer. All live in the viewer folder. The `webViewer` option turns snapshots off.
- The plan, activity and enforcement switch live in session state. `/clear` resets them.
- The plugin reads no credentials or tokens. It reads `CLAUDE_CONFIG_DIR` and `HOME` to find the snapshot folder, and runs `node` (or `bun`) for the viewer and `open` or `xdg-open` for the browser, only when you run `/todo web`.
- The plan tool is registered locally through `$.tool.register` and appears as an MCP tool named `mcp__todo-list__plan`. It is answered by the plugin's own hook, not by a separate server.

The plugin sends the current plan to the model at the start of each turn as a user-role row, and the plan tool's name and the planning instruction as part of the system prompt. That is how Claude sees the plan.

## Requirements

- Claude Code 2.1.289, the version the API types were taken from.
- The terminal surface. The pane and toast need it.
- Node.js 18 or newer for the web viewer.

## Development

```
npm install
npm run check
```

`npm run check` runs `validate` (`claude plugin validate`), `typecheck` (`tsc -p tsconfig.json`), `test` (`claude plugin test`) and `test:viewer` (`node --test` on the viewer's `*.test.mjs`). Validate and test need the `claude` CLI and run locally only; CI runs typecheck.

- Mod path: `.claude/skills/todo-list/` (manifest `.claude-plugin/plugin.json`, hooks in `hooks/`, state contract in `types/index.d.ts`). The marketplace manifest is `.claude-plugin/marketplace.json`. Bump the version in `plugin.json` for releases.
- Hot reload: saving a file in the mod reloads the module in a running session. The plan survives because state lives in `$.state` atoms and not in module variables.
- Under the RTK shell hook, run the check as `rtk proxy npm run check`.

## Known limitations

- Third-party MCP tools are not gated, because the API gives no read-only flag before a call runs.
- All of Bash is gated, including read-only commands such as `ls`.
- An inbox file over 2 MiB is not read. The viewer stops writing at 1 MiB, so its own file stays well under that and a bigger one is not its own. The skip is logged once each time the file grows past the cap.
- Notification types other than `permission_prompt` are not mapped to an activity.
- A subagent's permission prompt shows as the main session waiting for permission.
- Dialogs cover the pane.
- Plan approval keeps a cooperative Claude waiting for you. It is not a security boundary against a model working against you: approvals and edits reach the plugin through a file in `~/.claude/todo-list` that the session's own shell can write, and the gate fails open after 3 denies in a turn.
- The address in the pane footer is the port of the last viewer start this session made (Open, Copy, `/todo web` or the builder opening on its own). If another session restarts the viewer on another port, the footer shows the old port until the next start, because the mod has no signal for a running server's port; a start that fails clears it.
- The viewer's login cookie is sent to every service on `127.0.0.1`, because cookies are not scoped by port. The viewer assumes a single-user machine whose local services you trust.

## Star history

<a href="https://star-history.com/#0xnicholasy/claude-mod-todo-list&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=0xnicholasy/claude-mod-todo-list&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=0xnicholasy/claude-mod-todo-list&type=Date" />
    <img alt="Star history chart" src="https://api.star-history.com/svg?repos=0xnicholasy/claude-mod-todo-list&type=Date" />
  </picture>
</a>

## License

MIT. See [LICENSE](LICENSE).
