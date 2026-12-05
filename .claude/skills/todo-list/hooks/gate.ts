import type { Plan, TaskState } from '../types'
import { approvalWaitText } from './approval'
import { hasUnfinished } from './plan'

export type { Plan, TaskState }

// D6: main-loop tools that change state. Everything else is allowed, including third-party MCP tools.
export const BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'Edit',
  'Write',
  'NotebookEdit',
  'Bash',
  'Agent',
  'Workflow',
  'CronCreate',
  'CronDelete',
  'EnterWorktree',
  'ExitWorktree',
  'RemoteTrigger',
])

// While a plan waits for the user's approval only these run (an allowlist, so a tool added later is
// denied by default): the plan tool, read-only tools, questions, and the task mirrors (whose owner rules
// still apply). Everything else is denied, MCP tools and subagents' calls included.
export const APPROVAL_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'WebFetch',
  'WebSearch',
  'ToolSearch',
  'AskUserQuestion',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'ExitPlanMode',
  'EnterPlanMode',
])

// Tools that write the file named by their path argument: refused when that path is inside the builder's folder.
export const FILE_WRITER_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'NotebookEdit', 'MultiEdit'])

// Tools that run a shell command: refused when the command names the builder's folder.
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Monitor'])

// The default builder folder as a shell command spells it (~/.claude/todo-list, $HOME/.claude/todo-list).
// The mod's own source lives under .claude/skills/todo-list, which this does not match.
export const BUILDER_DIR_MARKER = '.claude/todo-list'

export const BUILDER_FILES_TEXT = "The workflow builder's files are written only by the builder and this mod."

// Resolves "." and ".." segments of an absolute path and drops a trailing slash. Lowercased, because
// the default macOS file system ignores case. A relative path is returned lowercased as given.
export const normalizePath = (path: string): string => {
  const lower = path.trim().toLowerCase()
  if (!lower.startsWith('/')) return lower
  const out: string[] = []
  for (const part of lower.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }

  return `/${out.join('/')}`
}

// True when a call would write the builder's inbox, ack, snapshot or address files. `builderDir` is
// the folder that holds them (the parent of the sessions folder), when known. File tools are judged
// by their target path; shell tools by whether the command names that folder. This guards against
// mistakes, not a determined process: a shell command can build the path at run time.
// `realPath` is where `filePath` lands once symbolic links are followed (the caller resolves it; this
// file does no I/O), and `builderRealDir` is the same for the builder folder. A file tool is held when
// either spelling of the target is inside either spelling of the folder.
export const touchesBuilderFiles = (
  tool: string,
  target: { filePath?: string; command?: string; realPath?: string },
  builderDir?: string,
  builderRealDir?: string,
): boolean => {
  const dirs = [builderDir, builderRealDir]
    .filter((d): d is string => d !== undefined && d !== '')
    .map(normalizePath)
  if (FILE_WRITER_TOOLS.has(tool) && target.filePath !== undefined) {
    const paths = [target.filePath, target.realPath].filter((p): p is string => p !== undefined).map(normalizePath)
    for (const path of paths) {
      if (dirs.some(dir => path === dir || path.startsWith(`${dir}/`))) return true
      if (path.includes(`/${BUILDER_DIR_MARKER}/`) || path.endsWith(`/${BUILDER_DIR_MARKER}`)) return true
    }

    return false
  }
  if (SHELL_TOOLS.has(tool) && target.command !== undefined) {
    const command = target.command.toLowerCase()
    if (dirs.some(dir => command.includes(dir))) return true

    return command.includes(BUILDER_DIR_MARKER)
  }

  return false
}

export const MAX_DENIES = 3

export const APPROVAL_DENY_TEXT = approvalWaitText(true)

export type GateInput = {
  tool: string
  agentId?: string
  isPlanTool: boolean
  planToolName: string
  enforceConfig: boolean
  enforceSession: boolean
  toolRegistered: boolean
  toolOffered: boolean
  planned: boolean
  denies: number
  // True while approval is required and the plan is a draft. Absent counts as false.
  approvalPending?: boolean
  // What a writer call targets: the file path of a file tool, the command of a shell tool.
  target?: { filePath?: string; command?: string; realPath?: string }
  // The folder holding the builder's files, when the session knows it.
  builderDir?: string
  builderRealDir?: string
  // The wait text to give (it names the builder only when the web viewer is on).
  approvalText?: string
}

export type GateDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; message: string; approval?: true; files?: true }
  | { kind: 'pause'; toast: string }

export const PAUSE_TOAST = 'Plan enforcement paused for this turn'

// Follows the gate algorithm in docs/plan-tree/plan.md. `planToolName` is the full registered
// plan-tool name, used only in the deny text.
export const decideGate = (input: GateInput): GateDecision => {
  // The builder's files are never written by a tool call, approved or not, main loop or subagent.
  if (input.target !== undefined && touchesBuilderFiles(input.tool, input.target, input.builderDir, input.builderRealDir)) {
    return { kind: 'deny', message: BUILDER_FILES_TEXT, files: true }
  }
  // The approval wait comes first and has no pause: only a guard failure, an unregistered or
  // unoffered plan tool lets a call through, never a count of denies. It binds subagents too.
  if (input.approvalPending === true && input.toolRegistered && input.toolOffered) {
    if (input.isPlanTool || APPROVAL_ALLOWED_TOOLS.has(input.tool)) return { kind: 'allow' }

    return { kind: 'deny', message: input.approvalText ?? APPROVAL_DENY_TEXT, approval: true }
  }
  if (input.agentId !== undefined && input.agentId !== '') return { kind: 'allow' }
  if (!BLOCKED_TOOLS.has(input.tool) || input.isPlanTool) return { kind: 'allow' }
  if (!input.enforceConfig || !input.enforceSession || !input.toolRegistered || !input.toolOffered) {
    return { kind: 'allow' }
  }
  if (input.planned) return { kind: 'allow' }
  if (input.denies >= MAX_DENIES) return { kind: 'pause', toast: PAUSE_TOAST }

  return { kind: 'deny', message: denyText(input.tool, input.planToolName) }
}

export type GateTransition = {
  next: TaskState
  decision: GateDecision
  toast: 'deny' | 'pause' | null
}

// The decision plus the deny count that follows it, as one pure step. A deny and the first pause
// each add one to `denies`; the deny toast shows on the first deny and the pause toast once, because
// the pausing call moves `denies` past MAX_DENIES. Allows and later pauses return `cur` itself.
export function transition(cur: TaskState, input: Omit<GateInput, 'planned' | 'denies'>): GateTransition {
  const decision = decideGate({ ...input, planned: cur.planned, denies: cur.denies })
  if (decision.kind === 'deny') {
    return { next: { ...cur, denies: cur.denies + 1 }, decision, toast: cur.denies === 0 ? 'deny' : null }
  }
  if (decision.kind === 'pause' && cur.denies === MAX_DENIES) {
    return { next: { ...cur, denies: cur.denies + 1 }, decision, toast: 'pause' }
  }

  return { next: cur, decision, toast: null }
}

// D7 as revised: empty text and background-agent completions are continuations and change nothing.
export const onNewPrompt = (task: TaskState, plan: Plan, text: string): TaskState => {
  if (text.trim() === '' || text.startsWith('<task-notification>')) return task

  return { open: true, planned: hasUnfinished(plan), denies: 0 }
}

export const onPlanTouched = (task: TaskState): TaskState => ({ ...task, planned: true })

export const INSTRUCTION_ID = 'todo-list:plan'

export const INSTRUCTION_TEXT = (toolName: string): string =>
  `Plan tree: before using any tool other than read-only ones, create a plan with the ${toolName} tool (op "set"). ` +
  'Before creating the plan, find steps that do not conflict (different files, independent research, separate subagents) and put them under one parent with "parallel": true, then run them concurrently (for example several Agent calls in one message). Outside a parallel group keep exactly one leaf in_progress. Mark each leaf completed immediately when it is done. ' +
  'Use blocked or skipped with a note when a leaf cannot or need not be done. ' +
  'When a requirement is unclear, ask with AskUserQuestion and mark the affected node blocked with the question as the note. ' +
  'Pure Q&A needs no plan. ' +
  `If the tool is not loaded, load it first with ToolSearch (query "select:${toolName}").`

// Sent with each new prompt (D12). `format` renders the tree; without it the ids and statuses are listed.
// Returns undefined for an empty plan.
export const planContext = (
  plan: Plan,
  toolName: string,
  format?: (plan: Plan) => string,
): string | undefined => {
  if (plan.nodes.length === 0) return undefined
  const body = format !== undefined ? format(plan) : plan.nodes.map(n => `${n.id} ${n.status}`).join(', ')

  return `Current plan (update it with ${toolName}):\n${body}`
}

export const denyText = (tool: string, toolName: string): string =>
  `Blocked ${tool}: there is no plan for this task yet. ` +
  `Call ${toolName} with {"op":"set","title":"<task>","nodes":[{"title":"<step>"}]} first, then retry ${tool}. ` +
  `If the tool is not loaded, load it first with ToolSearch (query "select:${toolName}").`
