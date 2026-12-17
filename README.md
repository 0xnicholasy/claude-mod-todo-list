<div align="center">
  <img src=".claude/skills/todo-list/.claude-plugin/icon.png" alt="Todo List icon" width="120" height="120">
  <h1>Todo List for Claude Code</h1>
  <p>Claude's task plan as a live flowchart you review and approve, plus a terminal pane and the status line.</p>

  [![CI](https://github.com/0xnicholasy/claude-mod-todo-list/actions/workflows/ci.yml/badge.svg)](https://github.com/0xnicholasy/claude-mod-todo-list/actions/workflows/ci.yml) ![Version](https://img.shields.io/github/package-json/v/0xnicholasy/claude-mod-todo-list?filename=.claude%2Fskills%2Ftodo-list%2F.claude-plugin%2Fplugin.json&label=version) [![License](https://img.shields.io/github/license/0xnicholasy/claude-mod-todo-list)](LICENSE) [![Stars](https://img.shields.io/github/stars/0xnicholasy/claude-mod-todo-list?style=flat)](https://github.com/0xnicholasy/claude-mod-todo-list/stargazers)

  <a href="#installation">Install</a> · <a href="#usage">Usage</a> · <a href="#configuration">Configuration</a> · <a href="docs/reference.md">Reference</a>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/viewer-dark.png">
  <img src="docs/viewer-light.png" alt="The web viewer: live sessions on the left, and the selected plan as a flowchart with done, running, parallel and blocked steps">
</picture>

## Features

- **Plan tool.** Claude writes its plan as a tree through `mcp__todo-list__plan`, with parallel groups.
- **Web viewer.** `/todo web` shows each live session's plan as a flowchart that updates as Claude works.
- **Workflow builder.** Edit the plan on the canvas and approve it. Plans start at once; only complicated plans wait for you.
- **Chain view.** A feature planned with `/ultraplan` shows its whole todo chain, with status and PRs.
- **Pane and status line.** The plan tree and live activity in your terminal.
- **Plan first.** Edit, Write, Bash and other state-changing tools wait until a plan exists.

## Installation

```
/plugin marketplace add 0xnicholasy/claude-mod-todo-list
/plugin install todo-list@claude-mod-todo-list
```

Update (then restart):

```
claude plugin marketplace update claude-mod-todo-list
claude plugin update todo-list@claude-mod-todo-list
```

Run from a checkout instead:

```
git clone https://github.com/0xnicholasy/claude-mod-todo-list.git
cd claude-mod-todo-list
claude --plugin-dir .claude/skills/todo-list
```

## Usage

Claude makes the plan on its own. When a plan waits for approval, press Enter on an empty prompt.

| Command | Effect |
|---|---|
| `/todo` | Open the pane. |
| `/todo web` | Open the web viewer. |
| `/todo copy` | Copy a one-time login link to the viewer. |
| `/todo approve` | Approve the plan so Claude starts. |
| `/todo approval on\|off` | Turn the approval wait on or off. |
| `/todo clear` | Empty the plan. |
| `/todo off` / `on` | Turn plan enforcement off or on. |

Short forms: `/todo a`, `/todo w`, `/todo c`.

## Configuration

| Option | Default | Effect |
|---|---|---|
| `enforce` | `true` | Block state-changing tools until a plan exists. |
| `webViewer` | `true` | Write plan snapshots for the web viewer. |
| `approval` | `true` | Claude waits for your approval only when its plan is complicated; small plans start at once. |
| `openBuilder` | `true` | Open the builder when a plan needs approval. |
| `autoOpenPane` | `false` | Open the pane at session start. |
| `panelPosition` | `auto` | `auto`: Claude Code seats the pane. `bottom`: always show the plan above the prompt. |

Set them at install (`--config enforce=false`) or on the viewer's Settings page.

## Requirements

- Claude Code 2.1.337
- Node.js 18+ for the web viewer

## Development

```
npm install
npm run check
```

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
