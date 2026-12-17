// Every atom is declared inline: `claude plugin validate` refuses a PluginState
// entry that points at an alias. The named types below are for use in code.
export type PlanStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'skipped'
export type PlanSource = 'plan' | 'todo' | 'task'
export type PlanOwner = 'claude' | 'user' | 'both'
export type PlanActor = 'claude' | 'user'
export type ApprovalState = 'none' | 'draft' | 'approved'
export type PlanApproval = { state: ApprovalState; approvedRev: number; approvedAt: number; auto?: boolean }
export type PlanNode = {
  id: string
  parentId: string | null
  title: string
  activeForm?: string
  status: PlanStatus
  note?: string
  parallel?: boolean
  detail?: string
  doneWhen?: string
  owner?: PlanOwner
  editedBy?: PlanActor
  order?: number
  addedAfterApproval?: boolean
  source: PlanSource
  externalId?: string
  updatedAt: number
}
// `order` is the position among siblings (absent: the last number of the id). `rev` counts applied
// changes by anyone; `approval` is the state of the user's sign-off ('none' while the plan is empty).
// `issued` remembers the last child number handed out per parent ('' is the top level), so a
// removed id is never reused.
export type Plan = {
  title: string
  nodes: PlanNode[]
  issued: Array<{ parent: string; last: number }>
  rev: number
  approval: PlanApproval
  structureRev?: number
  lastClaudeRev?: number
  userEdited?: boolean
}
export type TaskState = { open: boolean; planned: boolean; denies: number }
export type ActivityPhase =
  | 'idle'
  | 'working'
  | 'tool'
  | 'permission'
  | 'question'
  | 'compacting'
  | 'interrupted'
  | 'error'
export type ActivityState = {
  phase: ActivityPhase
  tool?: string
  detail?: string
  resume?: ActivityPhase
  subagents: string[]
  running: Array<{ id: string; tool: string }>
  since: number
}
export type PlanToolState = { name: string | null; offered: boolean }
// What the web viewer snapshot writer needs: where to write (null until session.start resolves it
// or when the environment gives no directory), the session id, `accent` (always the default accent), and `lastText`, the last record written without its updatedAt,
// so an unchanged plan is not written again.
export type SnapshotState = {
  dir: string | null
  sessionId: string | null
  cwd: string
  startedAt: number
  lastText: string
  ended: boolean
  accent: string
  // The session's title from the SessionStart and UserPromptSubmit hook inputs; '' until one names it.
  name: string
}

declare module 'claude-code' {
  interface PluginState {
    'todo-list': {
      plan: {
        title: string
        nodes: Array<{
          id: string
          parentId: string | null
          title: string
          activeForm?: string
          status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'skipped'
          note?: string
          parallel?: boolean
          detail?: string
          doneWhen?: string
          owner?: 'claude' | 'user' | 'both'
          editedBy?: 'claude' | 'user'
          order?: number
          addedAfterApproval?: boolean
          source: 'plan' | 'todo' | 'task'
          externalId?: string
          updatedAt: number
        }>
        issued: Array<{ parent: string; last: number }>
        rev: number
        approval: { state: 'none' | 'draft' | 'approved'; approvedRev: number; approvedAt: number; auto?: boolean }
        structureRev?: number
        lastClaudeRev?: number
        userEdited?: boolean
      }
      task: { open: boolean; planned: boolean; denies: number }
      activity: {
        phase: 'idle' | 'working' | 'tool' | 'permission' | 'question' | 'compacting' | 'interrupted' | 'error'
        tool?: string
        detail?: string
        resume?: 'idle' | 'working' | 'tool' | 'permission' | 'question' | 'compacting' | 'interrupted' | 'error'
        subagents: string[]
        running: Array<{ id: string; tool: string }>
        since: number
      }
      enforceSession: boolean
      approvalSession: boolean
      interactive: boolean
      // Whether this plugin's row of the AbovePrompt band shows the plan (panelPosition "bottom").
      bandShown: boolean
      settings: {
        approval: boolean
        openBuilder: boolean
        webViewer: boolean
        enforce: boolean
        approvalRule: { minSteps: number; nested: boolean; parallel: boolean; userSteps: boolean }
        autoOpenPane: boolean
        panelPosition: 'auto' | 'bottom'
      }
      // Overrides read from <config>/todo-list/settings.json, and the file's path (null until resolved).
      settingsFile: {
        path: string | null
        values: {
          approval?: boolean
          approvalRule?: { minSteps: number; nested: boolean; parallel: boolean; userSteps: boolean }
          enforce?: boolean
          openBuilder?: boolean
          autoOpenPane?: boolean
          panelPosition?: 'auto' | 'bottom'
        }
      }
      // The port of the last viewer launch this session (never a login code); null before any.
      viewerAddress: { port: number } | null
      inbox: {
        lastAppliedSeq: number
        lastAck: { seq: number; ok: boolean; error?: string; warning?: string } | null
        results: Array<{ seq: number; ok: boolean; error?: string; warning?: string }>
        started: number
        busy: number
        pendingAck: string | null
        oversizeLogged: boolean
      }
      builderOpened: boolean
      dropShown: boolean
      firstPromptOpen: 'idle' | 'armed' | 'done'
      planTool: { name: string | null; offered: boolean }
      sentPlan: string | null
      snapshot: {
        dir: string | null
        sessionId: string | null
        cwd: string
        startedAt: number
        lastText: string
        ended: boolean
        accent: string
        name: string
      }
      paneFit: { columns: number; rows: number; placement: string; wantRows: number } | null
    }
  }
}
