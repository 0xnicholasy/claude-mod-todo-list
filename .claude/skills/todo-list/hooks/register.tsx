import { atom, read, update } from 'claude-code'
import type { CommandPresentation, EngineInterface, Register, RenderSurface } from 'claude-code'
import type { ActivityPhase, ActivityState, Plan, PlanToolState, SnapshotState, TaskState } from '../types'
import { emptyActivity, reduceActivity } from './activity'
import type { ActivityEvent } from './activity'
import { needsRefit } from './fit'
import type { PaneFit } from './fit'
import { AUTO_APPROVED_TEXT, DEFAULT_APPROVAL_RULE, approvalOf, approvalRequired, approvalWaitText, approvedPromptText, approvePlan, awaitingApproval, commit } from './approval'
import type { ApproveResult } from './approval'
import { ackText, applyBatch, changesCut, editNote, emptyAck, MAX_INBOX_FILE_BYTES, messageText, parseAck, parseInbox, pickNew, withResult } from './edits'
import type { AckResult, BatchOutcome, InboxBatch } from './edits'
import type { GateDecision, GateInput, GateTransition } from './gate'
import { FILE_WRITER_TOOLS, INSTRUCTION_ID, INSTRUCTION_TEXT, onNewPrompt, onPlanTouched, planContext, SHELL_TOOLS, transition } from './gate'
import { DROPPED_NOT_MIRRORED, DROPPED_UNRECOGNISED, ingestTaskCreate, ingestTaskUpdate, ingestTodoWrite } from './ingest'
import type { IngestResult } from './ingest'
import { emptyPlan } from './plan'
import type { PlanApplied } from './plan-tool'
import {
  applyPlanOp,
  formatForModel,
  parsePlanInput,
  PLAN_INPUT_SCHEMA,
  PLAN_TOOL_DESCRIPTION,
  PLAN_TOOL_SHORT_NAME,
  touchesPlan,
} from './plan-tool'
import { taskCreateFrom, taskUpdateFailed, taskUpdateFrom, todosFrom } from './post-tool'
import { fingerprint, needsTree, shouldSendPlan } from './known'
import { clean } from './sanitize'
import { BAND_SHOWN_TEXT, bandLineBudget, bandVisible, bottomBorder, CLOSE_GLYPH, CLOSE_LABEL, FRAME_COLUMNS, FRAME_ROWS, parsePosition, sideLines, switchActions, TOP_BORDER_RIGHT, topBorderLeft } from './position'
import { effectiveSettings, guardsWeakened, parseSettingsFile, settingsFilePath, weakenedText } from './settings-file'
import type { EffectiveSettings, SettingsOverlay } from './settings-file'
import { ackPath, browserOpener, inboxPath, nameOf, snapshotDir, snapshotPath, toSnapshot, toTombstone, viewerAnswer } from './snapshot'
import type { ViewerAnswer } from './snapshot'
import type { SnapshotInput } from './snapshot'
import { APPROVE_SUGGESTION, approvesOnEnter, ARGUMENT_HINT, isPlainSubmit, isTodoDraft, parseTodoArgs, todoCompletions, USAGE } from './commands'
import { APPROVE_ENTER, APPROVE_HOTKEY, APPROVE_LABEL, COPIED_TEXT, copyFailedText, COPY_COMMAND, COPY_HOTKEY, COPY_LABEL, FOCUSED_TEXT, FOOTER_ROWS, footerModel, footerRowsFor, GAP, NOT_OPENED_TEXT, OPEN_COMMAND, OPEN_HOTKEY, OPEN_LABEL, portOf, WEB_PREFIX } from './viewer-link'
import { buildTree, DEFAULT_ACCENT, DEFAULT_WIDTH, paneRows, statusLine } from './tree'

// D4: the registered name is `mcp__<plugin>__<name>`, confirmed by the T01 spike (Q1).
const PLAN_TOOL_FULL_NAME = `mcp__todo-list__${PLAN_TOOL_SHORT_NAME}`
const PANE = 'todo'
const PANE_ROWS = 20
const PANE_COLUMNS = 56
const DOCK_TIP = ' Tip: the fullscreen layout docks this pane beside the transcript.'
const DOCK_MIN_COLUMNS = 110
// The host drops $.ui.log text over 4096 characters (T01 extra findings).
const LOG_LIMIT = 4000
const ASK_TOOL = 'AskUserQuestion'
const POLL_MS = 1000
// A tick claims the inbox for at most this long: a tick that died leaves no stuck claim.
const BUSY_LEASE_MS = 10000
// The poll timer is started again by a turn or a tool call when no tick ran for this long.
const TIMER_STALE_MS = 5000
// The viewer server starts detached and answers within a few seconds; the call is bounded at 10 s.
const VIEWER_TIMEOUT_MS = 10000
const ENV_TIMEOUT_MS = 3000
const NO_NODE_TEXT = 'Node.js was not found on PATH; install Node 18+ to use /todo web.'
const NOT_OWNER_TEXT =
  'Error: the plan is owned by the main session. Subagents cannot change it; report your progress in your result instead.'

const EMPTY_TASK: TaskState = { open: false, planned: false, denies: 0 }
const plan = atom({ plugin: 'todo-list', key: 'plan' } as const, emptyPlan())
const task = atom({ plugin: 'todo-list', key: 'task' } as const, EMPTY_TASK)
const activity = atom({ plugin: 'todo-list', key: 'activity' } as const, emptyActivity(0))
// D8: the session half of the enforcement switch; `/todo on|off` flips it. The other half is the
// plugin option `enforce`.
const enforceSession = atom({ plugin: 'todo-list', key: 'enforceSession' } as const, true as boolean)
// The session half of the approval switch; `/todo approval on|off` flips it. The other half is the
// plugin option `approval`.
const approvalSession = atom({ plugin: 'todo-list', key: 'approvalSession' } as const, true as boolean)
// Whether a person is at the session (session.start's isInteractive). Assumed true until session.start
// says otherwise, so a /clear (which resets the atoms and fires no session.start) never lifts the gate
// of an interactive session; a headless run never clears. The default stays true: the wrong guess for a
// headless run is a blocked tool call the person can lift with /todo approval off, while the wrong guess
// for an interactive session would drop its approval gate. session.start sets it first, in its own guard.
const interactive = atom({ plugin: 'todo-list', key: 'interactive' } as const, true as boolean)
// The plugin options the deep helpers need. Set at session.start and every turn.start (after a /clear
// the atoms are back to these defaults, which are the options' own defaults).
const settings = atom({ plugin: 'todo-list', key: 'settings' } as const, {
  approval: true,
  openBuilder: true,
  webViewer: true,
  enforce: true,
  approvalRule: DEFAULT_APPROVAL_RULE,
  autoOpenPane: false,
  panelPosition: 'auto',
} as EffectiveSettings)
// The overrides read from <config>/todo-list/settings.json (kept apart from `settings` so syncSettings
// cannot clobber them) and where that file is; `path` stays null until resolved.
const settingsFile = atom({ plugin: 'todo-list', key: 'settingsFile' } as const, { path: null, values: {} } as { path: string | null; values: SettingsOverlay })
// The user's edit channel: the last batch applied (so a reload does not replay it), the results the
// ack file reports, whether the poll timer was started, and a claim so two ticks never apply at once.
// `started` is the time of the last tick (0: never), `busy` the time a tick claimed the inbox (0: free;
// a claim older than BUSY_LEASE_MS is void), `pendingAck` the ack text not yet written to disk,
// `oversizeLogged` whether an inbox file over the size cap was already logged (once, not every poll).
const inbox = atom({ plugin: 'todo-list', key: 'inbox' } as const, {
  lastAppliedSeq: 0,
  lastAck: null,
  results: [],
  started: 0,
  busy: 0,
  pendingAck: null,
  oversizeLogged: false,
} as {
  lastAppliedSeq: number
  lastAck: { seq: number; ok: boolean; error?: string; warning?: string } | null
  results: AckResult[]
  started: number
  busy: number
  pendingAck: string | null
  oversizeLogged: boolean
})
// Whether the builder was opened for a draft this session.
const builderOpened = atom({ plugin: 'todo-list', key: 'builderOpened' } as const, false as boolean)
// Whether the dropped-mirror toast has shown this session. Claimed with a compare-and-set update so
// only one of several concurrent drops toasts. The host resets atoms on /clear (T01 Q7), and the
// session.end clear path resets it too.
const dropShown = atom({ plugin: 'todo-list', key: 'dropShown' } as const, false as boolean)
const planTool = atom({ plugin: 'todo-list', key: 'planTool' } as const, {
  name: null,
  offered: false,
} as PlanToolState)
// Fingerprint of the last plan text the model received in full (a plan tool result, the per-prompt note,
// an approval or edit note), or null when it holds none: a new session, a cleared plan or a compaction.
// The plan is resent only when the current text differs.
const sentPlan = atom({ plugin: 'todo-list', key: 'sentPlan' } as const, null as string | null)

// Where and as whom this session writes its plan for the web viewer. `dir` stays null when the
// webViewer option is off or the environment names no directory, and nothing is written then.
// `lastText` is the last record written, without its updatedAt, so a redraw that changed nothing
// writes nothing. Set at session.start, and again at the first prompt after a /clear.
const snapshot = atom({ plugin: 'todo-list', key: 'snapshot' } as const, {
  dir: null,
  sessionId: null,
  cwd: '',
  startedAt: 0,
  lastText: '',
  ended: false,
  accent: DEFAULT_ACCENT,
  name: '',
} as SnapshotState)

// What the pane was last re-opened for; null until the first re-open. Written only from refitPane
// (state writes are refused while a render draws).
const paneFit = atom({ plugin: 'todo-list', key: 'paneFit' } as const, null as PaneFit | null)
// The port the last viewer start answered with; null before any, and after a start that failed. The pane
// draws it; a login code is never kept. Another session may restart the viewer on another port, and the
// mod has no signal for that, so the address is only as fresh as the last Open, Copy or /todo web.
const viewerAddress = atom({ plugin: 'todo-list', key: 'viewerAddress' } as const, null as { port: number } | null)

// Whether the first prompt may still open the pane: 'armed' at an eligible session.start, 'done'
// once the first prompt has had its one chance. Never re-armed, so a pane the person closes stays
// closed. A /clear resets it to 'idle' and no session.start follows, so a cleared session does not re-open.
const firstPromptOpen = atom({ plugin: 'todo-list', key: 'firstPromptOpen' } as const, 'idle' as 'idle' | 'armed' | 'done')

// Whether this plugin's row of the AbovePrompt band shows the plan (panelPosition "bottom"). Set by /todo,
// by the session-start open and by a switch of the position; the frame's × clears it.
const bandShown = atom({ plugin: 'todo-list', key: 'bandShown' } as const, false as boolean)

type Settings = EffectiveSettings

// Records the effective settings (plugin options overlaid by the settings file) where the helpers
// that only get `$` can read them. Writes only on a change, so the hooks that call it on every tool
// call cost two reads.
async function syncSettings($: EngineInterface, wanted: Settings): Promise<void> {
  const [cur, file] = await Promise.all([read($, settings), read($, settingsFile)])
  const eff = effectiveSettings(wanted, file.values)
  // Field by field, so a malformed stored atom throws here and the guard logs it.
  const same =
    cur.approval === eff.approval &&
    cur.openBuilder === eff.openBuilder &&
    cur.webViewer === eff.webViewer &&
    cur.enforce === eff.enforce &&
    cur.autoOpenPane === eff.autoOpenPane &&
    cur.panelPosition === eff.panelPosition &&
    JSON.stringify(cur.approvalRule) === JSON.stringify(eff.approvalRule)
  if (same) return
  await update($, settings, () => eff)
  if (cur.panelPosition !== eff.panelPosition) await switchPosition($, eff.panelPosition)
}

// The position changed mid-session (the settings file is re-read at each turn): move the plan to the new seat.
// The settings atom already holds the new position, so openPane draws by it.
async function switchPosition($: EngineInterface, mode: Settings['panelPosition']): Promise<void> {
  const [shown, panes] = await Promise.all([read($, bandShown), $.ui.panes()])
  const act = switchActions({ mode, bandShown: shown, paneOpen: panes.some(pane => pane.id === PANE) })
  if (act.closePane) await $.ui.close({ id: PANE })
  if (act.bandShown !== undefined) await update($, bandShown, () => act.bandShown === true)
  if (act.openPane) {
    await openPane($)
    // The host places a pane at any width only when the open answers the person's input. This open does not
    // when it comes from a plan tool call, so arm the next prompt to open it again if it is still unplaced.
    if (!(await $.ui.panes()).some(pane => pane.id === PANE && pane.isPlaced)) await update($, firstPromptOpen, () => 'armed')
  }
}

// Reads <config>/todo-list/settings.json into the overlay atom. A missing file means no overrides; a
// read failure keeps the last overlay and logs to debug. Called at session start, at each prompt and
// before a plan change decides approval, not on every tool call. Read only while the web viewer is on:
// the page is the only place to see and change the file, and the gate that keeps Claude's tools out of
// the viewer folder knows that folder only from the snapshot dir. A read that newly turns approval or
// enforcement off, or loosens the approval rule, shows a toast, so a changed file never weakens a guard silently.
async function loadSettingsFile($: EngineInterface, webViewer: boolean): Promise<void> {
  if (!webViewer) return
  try {
    const before = await read($, settingsFile)
    let path = before.path
    if (path === null) {
      const dir = snapshotDir(await envOf($, 'CLAUDE_CONFIG_DIR'), await envOf($, 'HOME'))
      if (dir === undefined) return
      path = settingsFilePath(dir)
    }
    const values = (await $.fs.exists(path)) ? parseSettingsFile(await $.fs.read(path)) : {}
    const wasPath = path
    await update($, settingsFile, cur => (cur.path === wasPath && JSON.stringify(cur.values) === JSON.stringify(values) ? cur : { path: wasPath, values }))
    const weakened = guardsWeakened(before.values, values)
    if (weakened.length > 0) $.ui.toast(weakenedText(weakened))
  } catch (error) {
    $.ui.log(`todo-list: settings file read failed ${String(error)}`, { to: 'debug' })
  }
}

// The task tools whose successful main-loop calls are mirrored into the plan.
const MIRRORED_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite'])

// Runs a hook body and returns its fallback on any throw. Top-level function declaration because
// `$` is passed to it (plugin validate rule).
async function guard<T>(
  $: EngineInterface,
  name: string,
  fallback: T | (() => T),
  body: () => Promise<T> | T,
): Promise<T> {
  try {
    return await body()
  } catch (error) {
    try {
      $.ui.log(`todo-list: ${name} threw ${String(error)}`, { to: 'debug' })
    } catch {
      // Logging must never throw out of a hook.
    }
    return typeof fallback === 'function' ? (fallback as () => T)() : fallback
  }
}

// Matches the plan tool by its literal name as well as the stored one. The atoms reset on
// /clear (T01 Q7) while the registration persists (Q1), so the stored name alone would stop
// matching after a /clear. The literal is safe: D4 fixes the name and Q1 confirmed it.
function isPlanTool(tool: string, stored: string | null): boolean {
  return tool === PLAN_TOOL_FULL_NAME || (stored !== null && tool === stored)
}

async function refreshStatus($: EngineInterface): Promise<void> {
  const [p, a] = await Promise.all([read($, plan), read($, activity)])
  $.ui.status(statusLine(p, a))
  // Fire and forget: the status line never waits on the disk. The verify loop in writeSnapshot keeps
  // overlapping writes in order.
  void publishSnapshot($)
}

// Runs `printenv <name>`; a failed run or an unset variable gives ''.
async function envOf($: EngineInterface, name: string): Promise<string> {
  const { exitCode, stdout } = await $.process.run(['printenv', name], { timeoutMs: ENV_TIMEOUT_MS })

  return exitCode === 0 ? stdout.replace(/[\r\n]+$/, '').trim() : ''
}

// Fills the snapshot atom from the session and the environment. `enabled` is the webViewer option:
// off keeps `dir` null, so nothing is ever written.
async function resolveSnapshot($: EngineInterface, cwd: string, enabled: boolean, accent: string): Promise<void> {
  const [sessionId, startedAt] = await Promise.all([$.session.id(), $.clock.now()])
  const dir = enabled ? snapshotDir(await envOf($, 'CLAUDE_CONFIG_DIR'), await envOf($, 'HOME')) : undefined
  // The folder holds the person's plans and the inbox, its parent viewer.json and settings.json: owner
  // only. `mkdir -m` sets the mode of the last folder only, so the parent is tightened too, also when an
  // older version created it 0755. A failure is ignored (the write creates the folder).
  if (dir !== undefined) {
    const parent = dir.replace(/\/+$/, '').replace(/\/[^/]*$/, '')
    await $.process.run(['mkdir', '-m', '700', '-p', dir], { timeoutMs: ENV_TIMEOUT_MS }).catch(() => undefined)
    if (parent !== '') await $.process.run(['chmod', '700', parent], { timeoutMs: ENV_TIMEOUT_MS }).catch(() => undefined)
  }
  // The title survives a re-resolve of the same session (the classic SessionStart may land first);
  // a new session id after /clear starts without one.
  await update($, snapshot, cur => ({
    dir: dir ?? null,
    sessionId,
    cwd,
    startedAt,
    lastText: '',
    ended: false,
    accent,
    // An atom stored by an older version has no name.
    name: cur.sessionId === null || cur.sessionId === sessionId ? (cur.name ?? '') : '',
  }))
}

// Remembers the session title the host reports and rewrites the snapshot when it changed. An empty
// or missing title keeps the one already known.
async function noteSessionTitle($: EngineInterface, title: string | undefined): Promise<void> {
  const name = nameOf(title ?? '')
  if (name === '') return
  let changed = false
  await update($, snapshot, cur => {
    changed = (cur.name ?? '') !== name

    return changed ? { ...cur, name } : cur
  })
  if (changed) await publishSnapshot($)
}

// The plan, activity and identity of this session as the snapshot module wants them.
async function snapshotInput($: EngineInterface, snap: SnapshotState, updatedAt: number): Promise<SnapshotInput> {
  const [p, a, ib, cfg, person] = await Promise.all([
    read($, plan),
    read($, activity),
    read($, inbox),
    read($, settings),
    read($, interactive),
  ])

  return {
    sessionId: snap.sessionId ?? '',
    cwd: snap.cwd,
    name: snap.name ?? '',
    startedAt: snap.startedAt,
    updatedAt,
    accent: snap.accent,
    plan: p,
    activity: a,
    approvalRequired: await approvalIsRequired($),
    // Edits are accepted only from a live, interactive session whose viewer option is on.
    canEdit: !snap.ended && person && cfg.webViewer,
    settings: { approval: cfg.approval, enforce: cfg.enforce, openBuilder: cfg.openBuilder, autoOpenPane: cfg.autoOpenPane, panelPosition: cfg.panelPosition },
    lastAck: ib.lastAck,
  }
}

// Whether the user's approval gates Claude now: the option, the session switch and a person at the session.
async function approvalIsRequired($: EngineInterface): Promise<boolean> {
  const [cfg, session, person] = await Promise.all([read($, settings), read($, approvalSession), read($, interactive)])

  return approvalRequired({ config: cfg.approval, session, interactive: person })
}

// What the snapshot file should hold right now, read from the atoms: `sig` is the record with
// updatedAt 0 (what decides "changed"), `body` the record with the time. Once `ended` is set in the
// atom this is always the tombstone, so a late publish can never put a live record back.
async function wantedSnapshot($: EngineInterface): Promise<{ path: string; sig: string; body: string } | undefined> {
  const snap = await read($, snapshot)
  if (snap.dir === null || snap.sessionId === null) return undefined
  const path = snapshotPath(snap.dir, snap.sessionId)
  if (path === undefined) return undefined
  const make = snap.ended ? toTombstone : toSnapshot
  const sig = JSON.stringify(make(await snapshotInput($, snap, 0)))
  const body = JSON.stringify(make(await snapshotInput($, snap, await $.clock.now())))

  return { path, sig, body }
}

const MAX_WRITE_ROUNDS = 3

// Writes the wanted record, then checks the atoms again: if they moved while the write was in
// flight (or another writer's older write landed after ours) it writes again, up to three rounds.
// Every writer verifies after its own write, so the last write to land is always followed by a
// check that converges on the latest state. `lastText` holds the record actually written last.
async function writeSnapshot($: EngineInterface): Promise<void> {
  for (let round = 0; round < MAX_WRITE_ROUNDS; round += 1) {
    const want = await wantedSnapshot($)
    if (want === undefined) return
    if (round === 0 && want.sig === (await read($, snapshot)).lastText) return
    await $.fs.write(want.path, want.body)
    await update($, snapshot, cur => ({ ...cur, lastText: want.sig }))
    const after = await wantedSnapshot($)
    if (after === undefined || after.sig === want.sig) return
  }
}

// Writes this session's record for the web viewer when it changed. Fails open: a write error is
// logged to debug and never reaches the status line or the plan.
async function publishSnapshot($: EngineInterface): Promise<void> {
  await guard($, 'snapshot', undefined, () => writeSnapshot($))
}

// Marks this session ended, once, and writes the tombstone. The flag is set first, so any publish
// still in flight writes the tombstone too.
async function endSnapshot($: EngineInterface): Promise<void> {
  await guard($, 'snapshot end', undefined, async () => {
    let claimed = false
    await update($, snapshot, cur => {
      claimed = !cur.ended && cur.dir !== null && cur.sessionId !== null

      return claimed ? { ...cur, ended: true } : cur
    })
    if (claimed) await writeSnapshot($)
  })
}

// Starts the viewer server if it is not running and returns its address, or the reason it could not.
// `node` first, `bun` when node cannot start; a server that starts and fails is reported, not retried.
async function ensureViewer($: EngineInterface, dir: string, focus?: string): Promise<ViewerAnswer | { error: string }> {
  const script = `${$.plugin.root}/viewer/server.mjs`
  for (const runtime of ['node', 'bun']) {
    let result: { exitCode: number; stdout: string; stderr: string }
    try {
      result = await $.process.run([runtime, script, '--ensure', '--dir', dir, ...(focus === undefined ? [] : ['--focus', focus])], { timeoutMs: VIEWER_TIMEOUT_MS })
    } catch (error) {
      // The run rejects when the command cannot start (not installed) and when it overran the timeout.
      // Only the first falls through to the next runtime.
      if (/time(d)? ?out/i.test(String(error))) return { error: `The viewer did not start within ${VIEWER_TIMEOUT_MS / 1000} seconds.` }
      continue
    }
    const answer = viewerAnswer(result.stdout)
    if (result.exitCode === 0 && answer !== undefined) return answer
    const reason = clean(result.stderr).slice(0, 200)

    return { error: `The viewer did not start${reason === '' ? '' : `: ${reason}`}` }
  }

  return { error: NO_NODE_TEXT }
}

// ensureViewer for the session's snapshot folder, and the port it answered with is kept for the pane.
// With `focus`, a viewer page that is already open is switched to this session instead (the answer is
// then { focused: true } and carries no login link).
async function startViewer($: EngineInterface, focus = false): Promise<ViewerAnswer | { error: string }> {
  const snap = await read($, snapshot)
  const known = snap.dir
  const dir = known ?? snapshotDir(await envOf($, 'CLAUDE_CONFIG_DIR'), await envOf($, 'HOME'))
  if (dir === undefined) return { error: 'Could not find the home directory for the viewer.' }
  const started = await ensureViewer($, dir, focus && snap.sessionId !== null ? snap.sessionId : undefined)
  // Every ensure answers with the live port; one that failed leaves no known viewer to draw.
  const port = 'url' in started ? portOf(started.url) : 'focused' in started ? started.port : undefined
  await update($, viewerAddress, cur => (port === undefined ? null : cur?.port === port ? cur : { port }))

  return started
}

// Starts the viewer and opens it in the default browser. `url` is set when the server is up, and
// `opened` when the browser opener also succeeded.
async function launchViewer($: EngineInterface, enabled: boolean): Promise<{ text: string; url?: string; opened: boolean; focused?: boolean }> {
  if (!enabled) return { text: 'The web viewer is off. Turn on the webViewer option to use /todo web.', opened: false }
  const started = await startViewer($, true)
  if ('error' in started) return { text: started.error, opened: false }
  if ('focused' in started) return { text: FOCUSED_TEXT, opened: true, focused: true }
  const opener = browserOpener((await $.process.run(['uname', '-s'], { timeoutMs: ENV_TIMEOUT_MS }).catch(() => undefined))?.stdout ?? '')
  if (opener === undefined) return { text: `Plan viewer: ${started.url} (open it in your browser)`, url: started.url, opened: false }
  const ran = await $.process.run([opener, started.url], { timeoutMs: ENV_TIMEOUT_MS }).catch(() => undefined)
  const opened = ran?.exitCode === 0

  return {
    text: opened ? `Plan viewer: ${started.url}` : `Plan viewer: ${started.url} (open it in your browser)`,
    url: started.url,
    opened,
  }
}

// The pane's Open button: what `/todo web` does. The browser opening is the success signal, so only a
// failure is toasted. A server that started without a browser gets a hint, never the login URL:
// a toast is seen by whoever looks at the terminal, and the code in it would be live for 2 minutes.
async function pressOpen($: EngineInterface): Promise<void> {
  const out = await launchViewer($, (await read($, settings)).webViewer)
  if (out.focused === true) return void $.ui.toast(out.text)
  if (out.opened) return
  $.ui.toast(out.url === undefined ? out.text : NOT_OPENED_TEXT)
}

// The pane's Copy button: a fresh one-time login link on the clipboard, without opening the browser.
async function pressCopy($: EngineInterface, surface: RenderSurface): Promise<void> {
  const started = await startViewer($)
  if ('error' in started) return void $.ui.toast(started.error)
  if (!('url' in started)) return
  const copied = await $.ui.copy({ text: started.url, surface })
  $.ui.toast(copied.isCopied ? COPIED_TEXT : copyFailedText(copied.reason))
}

// `/todo web`.
async function openWebViewer($: EngineInterface, enabled: boolean): Promise<string> {
  return (await launchViewer($, enabled)).text
}

// `/todo copy`: the Copy button from the prompt, answering in the command's own reply.
async function copyViewerLink($: EngineInterface, enabled: boolean): Promise<string> {
  if (!enabled) return 'The web viewer is off. Turn on the webViewer option to use /todo copy.'
  const started = await startViewer($)
  if ('error' in started) return started.error
  if (!('url' in started)) return NOT_OPENED_TEXT
  const copied = await $.ui.copy({ text: started.url, surface: 'terminal' })

  return copied.isCopied ? COPIED_TEXT : copyFailedText(copied.reason)
}

// Feeds one event to the activity reducer and redraws the status line. Top-level function
// declaration because `$` is passed to it (plugin validate rule).
async function applyActivity($: EngineInterface, event: ActivityEvent): Promise<void> {
  const now = await $.clock.now()
  await update($, activity, cur => reduceActivity(cur, event, now))
  await refreshStatus($)
}

// Ends the permission label only when it belongs to `tool`. The check runs inside the update so a
// concurrent permissionAsk for another call cannot slip between a read and the write. A call denied by
// a rule (no dialog) must not clear the live dialog of a different call.
async function endPermissionFor($: EngineInterface, tool: string): Promise<void> {
  const now = await $.clock.now()
  const name = clean(tool) || 'tool'
  await update($, activity, cur =>
    cur.phase === 'permission' && cur.tool !== name ? cur : reduceActivity(cur, { type: 'permissionEnd' }, now),
  )
  await refreshStatus($)
}

// A debug line must never stop what follows it (a toast, a gate decision), so a throwing log is swallowed.
function debugLog($: EngineInterface, text: string): void {
  try {
    $.ui.log(text.slice(0, LOG_LIMIT), { to: 'debug' })
  } catch {
    // Logging must never throw out of a hook.
  }
}

// Inline the pane is as tall as the tree wants (a short plan wastes no rows); docked it is
// PANE_COLUMNS wide. Both are requests: the host decides the placement and may keep a size
// the person dragged.
//
// `rows` only counts when the pane opens: one already open keeps the size it opened at (the
// session-start open sees an empty plan, so 6 rows). `resize` closes it first so the person's
// `/todo` re-opens at the height the plan wants now.
async function openPane($: EngineInterface, resize = false): Promise<void> {
  // In bottom mode the plan is never shown in a Pane: the band draws it.
  if ((await read($, settings)).panelPosition === 'bottom') return
  const [p, a] = await Promise.all([read($, plan), read($, activity)])
  // The width is the one asked for below; the footer is not drawn in a subagent view, which this pane never is.
  // A pane opens without the keyboard, so it is sized for the unfocused footer, the wider of the two.
  const view = await approvalView($)
  const footerRows = footerRowsFor({ webViewer: (await read($, settings)).webViewer, pending: view.pending && !view.empty, agentView: false, port: null, width: PANE_COLUMNS, bodyRows: 0, focused: false })
  const rows = paneRows(p, a, footerRows)
  if (resize && (await $.ui.panes()).some(pane => pane.id === PANE)) await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: 'Plan', rows, columns: PANE_COLUMNS })
}

// Re-opens the listed pane so the host sizes it for the terminal and plan as they are now.
// The fit is recorded first: the re-open redraws the pane, and that render must find the same
// fit and stop. A pane the person closed is not listed and is left closed.
async function refitPane($: EngineInterface, fit: PaneFit): Promise<void> {
  // A refit racing a switch to bottom must not reopen the pane next to the band.
  if ((await read($, settings)).panelPosition === 'bottom') return
  if (!(await $.ui.panes()).some(pane => pane.id === PANE)) return
  await update($, paneFit, () => fit)
  await $.ui.close({ id: PANE })
  const opened = await $.ui.open({ id: PANE, title: 'Plan', rows: fit.wantRows, columns: PANE_COLUMNS })
  // The fit stays recorded, so a render that finds it unchanged does not try again.
  if (!opened.isPlaced) $.ui.log(`todo-list: refit open not placed: ${opened.reason}`.slice(0, LOG_LIMIT), { to: 'debug' })
}

async function runTodoCommand(
  $: EngineInterface,
  args: string,
  presentation: CommandPresentation,
  webViewer: boolean,
): Promise<{ text: string }> {
  const action = parseTodoArgs(args)
  if (action.kind === 'web') return { text: await openWebViewer($, webViewer) }
  if (action.kind === 'copy') return { text: await copyViewerLink($, webViewer) }
  if (action.kind === 'approve') return { text: await approveFromTerminal($) }
  if (action.kind === 'approval') {
    const value = action.rest.toLowerCase()
    const on = (await read($, approvalSession)) && (await read($, settings)).approval
    if (value !== 'on' && value !== 'off') return { text: `Plan approval is ${on ? 'on' : 'off'}. ${USAGE}` }
    await update($, approvalSession, () => value === 'on')
    await refreshStatus($)
    if (value === 'on' && !(await read($, settings)).approval) return { text: 'Approval is off in the plugin options or the viewer settings, so plan approval stays off.' }

    return { text: value === 'on' ? 'Plan approval is on.' : 'Plan approval is off for this session.' }
  }
  if (action.kind === 'pane') {
    if ((await read($, settings)).panelPosition === 'bottom') {
      if ((await $.ui.panes()).some(pane => pane.id === PANE)) await $.ui.close({ id: PANE })
      await update($, bandShown, () => true)

      return { text: BAND_SHOWN_TEXT }
    }
    await openPane($, true)
    const tip = !presentation.isFullscreen && presentation.columns >= DOCK_MIN_COLUMNS ? DOCK_TIP : ''

    return { text: `Plan pane opened.${tip}` }
  }
  if (action.kind === 'off' || action.kind === 'on') {
    await update($, enforceSession, () => action.kind === 'on')

    return { text: action.kind === 'on' ? 'Plan enforcement is on.' : 'Plan enforcement is off for this session.' }
  }
  if (action.kind !== 'clear') return { text: USAGE }
  // The ids already issued stay recorded, and the clear counts as a replacement of the plan for batches
  // the builder wrote before it.
  await commitPlan($, 'user', await $.clock.now(), cur => ({ plan: { ...emptyPlan(), issued: cur.issued, structureRev: (cur.rev ?? 0) + 1 } }))
  await update($, task, () => EMPTY_TASK)
  await update($, sentPlan, () => null)
  await refreshStatus($)

  return { text: 'Plan cleared.' }
}

// A toast failure must never change the deny/allow outcome of the gate. Answers whether it was shown.
function safeToast($: EngineInterface, text: string): boolean {
  try {
    $.ui.toast(text)

    return true
  } catch (error) {
    debugLog($, `todo-list: toast threw ${String(error)}`)

    return false
  }
}

// The gate (D8). Runs for main-loop calls other than the plan tool, inside guard(): any throw,
// including one from the state, allows the call; a toast failure is caught and does not. `denies` counts blocked calls in this turn
// (turn.start resets it); after MAX_DENIES the gate pauses, and the pause toast shows once
// because the pausing call moves `denies` past MAX_DENIES.
// What the gate needs of a call. `input` is the whole tool.call event, whose keys are the tool's arguments.
type GateCall = { tool: string; agentId?: string; input: unknown }

// The string argument `key` of a tool call, if it has one.
// unknown: the event is loose tool input; only a string-typed field is taken from it.
function stringArg(input: unknown, key: string): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value: unknown = (input as Record<string, unknown>)[key]

  return typeof value === 'string' ? value : undefined
}

// What a writer call targets, for the builder-file check: a file tool's path, a shell tool's command.
// unknown: see stringArg.
function writerTarget(tool: string, input: unknown): { filePath?: string; command?: string } | undefined {
  if (FILE_WRITER_TOOLS.has(tool)) {
    const filePath = stringArg(input, 'file_path') ?? stringArg(input, 'notebook_path')
    return filePath !== undefined ? { filePath } : undefined
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = stringArg(input, 'command')
    return command !== undefined ? { command } : undefined
  }

  return undefined
}

// The folder holding the builder's files: the parent of the sessions folder.
const builderDirOf = (sessionsDir: string | null): string | undefined =>
  sessionsDir === null ? undefined : sessionsDir.replace(/\/sessions\/?$/, '')

// Where `path` lands once symbolic links are followed, walked one component at a time the way the
// system does it: each existing component is replaced by where it leads before the next one, so a
// ".." after a link goes up from the link's target, not from its spelling. A component that does not
// exist yet (a Write may name a new file or folder) is kept as written. A relative path starts at
// the session's working directory. undefined when the walk cannot run; the textual check in gate.ts
// still applies then.
const MAX_PATH_PARTS = 64

async function realPathOf($: EngineInterface, path: string): Promise<string | undefined> {
  const start = path.startsWith('/') ? '/' : await $.session.cwd().catch(() => undefined)
  if (start === undefined || !start.startsWith('/')) return undefined
  const parts = path.split('/').filter(part => part !== '' && part !== '.')
  if (parts.length > MAX_PATH_PARTS) return undefined
  const join = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`)
  const parentOf = (dir: string): string => (dir.lastIndexOf('/') <= 0 ? '/' : dir.slice(0, dir.lastIndexOf('/')))
  const startStat = await $.fs.stat(start, { resolve: true }).catch(() => undefined)
  let current = (startStat?.realPath ?? start).replace(/(.)\/$/, '$1')
  for (const part of parts) {
    if (part === '..') {
      current = parentOf(current)
      continue
    }
    // Every component is looked up, even below a missing one: a ".." can climb back into folders that exist.
    const next = join(current, part)
    const stat = await $.fs.stat(next, { resolve: true }).catch(() => undefined)
    current = (stat?.realPath ?? next).replace(/(.)\/$/, '$1')
  }

  return current
}

// Whether Claude must wait for the user's approval now, and whether the plan is empty, read together.
async function approvalView($: EngineInterface): Promise<{ pending: boolean; empty: boolean }> {
  const [p, required] = await Promise.all([read($, plan), approvalIsRequired($)])

  return { pending: awaitingApproval(p, required), empty: p.nodes.length === 0 }
}

// How many times a decision is redone because the approval state moved under it.
const MAX_GATE_REDOS = 2

async function runGate($: EngineInterface, call: GateCall): Promise<GateDecision> {
  const { tool } = call
  const [stored, session, taskNow, cfg, snap] = await Promise.all([read($, planTool), read($, enforceSession), read($, task), read($, settings), read($, snapshot)])
  const writer = writerTarget(tool, call.input)
  const builderDir = builderDirOf(snap.dir)
  // A file tool may name a symbolic link into the builder folder: resolve both ends here (gate.ts does no I/O).
  const realPath = writer?.filePath !== undefined ? await realPathOf($, writer.filePath) : undefined
  const builderRealDir = realPath !== undefined && builderDir !== undefined ? await realPathOf($, builderDir) : undefined
  const target = writer !== undefined ? { ...writer, ...(realPath !== undefined ? { realPath } : {}) } : undefined
  const inputFor = (view: { pending: boolean; empty: boolean }): Omit<GateInput, 'planned' | 'denies'> => ({
    approvalPending: view.pending,
    approvalText: approvalWaitText(cfg.webViewer, view.empty),
    ...(target !== undefined ? { target } : {}),
    ...(builderDir !== undefined ? { builderDir } : {}),
    ...(builderRealDir !== undefined ? { builderRealDir } : {}),
    ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
    tool,
    isPlanTool: isPlanTool(tool, stored.name),
    planToolName: stored.name ?? PLAN_TOOL_FULL_NAME,
    enforceConfig: cfg.enforce,
    enforceSession: session,
    toolRegistered: stored.name !== null,
    toolOffered: stored.offered,
  })
  // The approval state comes from the plan atom, not the task atom the decision is written to, so it
  // is read last, right before the decision, and once more after it: a plan call that made a draft in
  // between would otherwise let this call run under the earlier approval. A decision is final when the
  // second read agrees with the first (or after MAX_GATE_REDOS redos); a change after that orders this
  // call before the plan call.
  let view = await approvalView($)
  let input = inputFor(view)
  let out: GateTransition | undefined
  for (let attempt = 0; ; attempt += 1) {
    // Fast path: within a turn `planned` only goes false to true, so a snapshot that allows with no
    // denies counted is final and needs no write. Any other snapshot goes through the transition.
    const early = transition({ ...taskNow, denies: 0 }, input)
    // The cast keeps `out` typed as unset-or-set: the reducer below assigns it from a closure.
    out = undefined as GateTransition | undefined
    if (early.decision.kind !== 'allow') {
      // The decision and the deny count come from one transition on the value the write is checked
      // against. `update` reruns the reducer when its write misses ifVersion, so `out` is reassigned on
      // every attempt and only the attempt that landed is acted on. Toasts fire after update resolves.
      await update($, task, cur => {
        out = transition(cur, input)

        return out.next
      })
      if (out === undefined) {
        debugLog($, `todo-list: gate reducer did not run, allowing ${tool}`)

        return { kind: 'allow' }
      }
    }
    const after = await approvalView($)
    if (after.pending === view.pending || attempt >= MAX_GATE_REDOS) break
    view = after
    input = inputFor(view)
  }
  if (out === undefined) return { kind: 'allow' }
  if (out.toast === 'deny') {
    const waiting = out.decision.kind === 'deny' && out.decision.approval === true
    const files = out.decision.kind === 'deny' && out.decision.files === true
    safeToast(
      $,
      files
        ? `Blocked ${tool}: the workflow builder's files are not for tools to write.`
        : waiting
          ? view.empty
            ? `Blocked ${tool}: the plan is empty and waits for you. /todo clear drops it.`
            : `Blocked ${tool}: waiting for your approval of the plan. ${cfg.webViewer ? '/todo web opens it.' : '/todo approve approves it.'}`
          : `Blocked ${tool}: no plan yet. /todo off turns this off.`,
    )
  }
  else if (out.toast === 'pause' && out.decision.kind === 'pause') safeToast($, out.decision.toast)

  return out.decision
}

// Tells the person once per session that a task call was not mirrored. The reason is one of the
// fixed DROPPED_* strings. Must run after the mirror's own update() has resolved, never inside a
// reducer. `update` reruns the reducer when its write misses ifVersion, so `won` is reassigned on
// every attempt and only the attempt that flipped false to true toasts. A claim whose toast failed is released.
async function reportDrop($: EngineInterface, reason: string): Promise<void> {
  let won = false
  await update($, dropShown, cur => {
    won = !cur

    return true
  })
  // A toast that did not show gives the claim back, so the next drop can still tell the person.
  if (won && !safeToast($, `Plan not updated: ${reason}`)) await update($, dropShown, () => false)
}

// A tool response the narrowing does not know: logged with detail, and reported once.
async function dropUnrecognised($: EngineInterface, name: string): Promise<void> {
  debugLog($, `todo-list: ${name} response not recognised, not mirrored`)
  await reportDrop($, DROPPED_UNRECOGNISED)
}

// ---- approval and the user's edits -----------------------------------------------------------

// Applies `apply` to the plan atom as `actor` and records the change (rev, approval). `update`
// reruns the reducer when its write misses ifVersion, so every attempt assigns the whole outcome.
async function commitPlan(
  $: EngineInterface,
  actor: 'claude' | 'user',
  now: number,
  apply: (cur: Plan) => { plan: Plan } | { error: string },
): Promise<{ error: string } | { prev: Plan; next: Plan }> {
  let out = { error: 'Error: plan unchanged.' } as { error: string } | { prev: Plan; next: Plan }
  const rule = (await read($, settings)).approvalRule
  await update($, plan, (cur: Plan) => {
    const result = apply(cur)
    if ('error' in result) {
      out = result

      return cur
    }
    const next = commit(cur, result.plan, actor, now, rule)
    out = { prev: cur, next }

    return next
  })

  return out
}

// Text for the model and the ui when the plan ends a change as a draft that waits for the user.
function isNewDraft(prev: Plan, next: Plan): boolean {
  return approvalOf(next).state === 'draft' && approvalOf(prev).state !== 'draft'
}

// The first time per session a draft needs the user (approval required, option on), opens the
// builder in the browser and shows the address. The claim is a compare-and-set, so concurrent
// drafts open it once; one that could not open it gives the claim back.
async function maybeOpenBuilder($: EngineInterface): Promise<void> {
  const cfg = await read($, settings)
  if (!cfg.openBuilder || !cfg.webViewer || !(await approvalIsRequired($))) return
  let won = false
  await update($, builderOpened, cur => {
    won = !cur

    return true
  })
  if (!won) return
  const out = await launchViewer($, cfg.webViewer)
  if (out.focused === true) {
    safeToast($, 'Plan ready for your review in your open viewer tab.')

    return
  }
  if (out.url === undefined) {
    await update($, builderOpened, () => false)
    safeToast($, out.text)

    return
  }
  safeToast($, `Plan ready for your review: ${out.url}`)
}

// A model-visible user-role row (the person did not type it): how a mid-turn edit or message reaches Claude.
async function appendNote($: EngineInterface, text: string): Promise<void> {
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

// The turn is not running: a prompt from the plugin starts one at once.
const IDLE_PHASES: readonly ActivityPhase[] = ['idle', 'interrupted', 'error']
async function isIdle($: EngineInterface): Promise<boolean> {
  return IDLE_PHASES.includes((await read($, activity)).phase)
}

// Hands text to Claude: as a new prompt when the session is idle, else as a note it reads before its
// next step. The plugin's own turn.start does not fire for its prompt, so `text` carries the plan and the
// activity is moved to a started turn here. A prompt the host refuses falls back to a note; the answer is
// then a warning for the ack file, otherwise undefined.
async function tellClaude($: EngineInterface, text: string): Promise<string | undefined> {
  if (await isIdle($)) {
    let submitted = false
    let failure = ''
    try {
      await $.prompt.submit({ text })
      submitted = true
    } catch (error) {
      failure = clean(String(error)).slice(0, 160)
      debugLog($, `todo-list: prompt submit failed ${failure}`)
    }
    if (submitted) {
      await guard($, 'turn start after submit', undefined, () => applyActivity($, { type: 'turnStart' }))

      return undefined
    }
    await appendNote($, text)

    return `Claude could not be started from here (${failure}); the text was added to the conversation and is read at the next prompt.`
  }
  await appendNote($, text)

  return undefined
}

// The plan text for a note to the model, or '' when the model already holds this exact plan (or there is
// none), with the fingerprint to record once the text was delivered (markSent). Recording before delivery
// would leave the model believed to hold a plan it never got.
type PlanContext = { text: string; print: string | null }
async function planContextText($: EngineInterface): Promise<PlanContext> {
  const name = (await read($, planTool)).name ?? PLAN_TOOL_FULL_NAME
  const current = await read($, plan)
  const text = planContext(current, name, formatForModel)
  if (text === undefined) return { text: '', print: null }
  const print = fingerprint(formatForModel(current))
  if (!shouldSendPlan(print, await read($, sentPlan))) return { text: '', print: null }

  return { text, print }
}

async function markSent($: EngineInterface, print: string | null): Promise<void> {
  if (print !== null) await update($, sentPlan, () => print)
}

// The user approved: Claude starts, at once when idle, else it reads the note.
async function startAfterApproval($: EngineInterface, rev: number): Promise<string | undefined> {
  const ctx = await planContextText($)
  const warning = await tellClaude($, approvedPromptText(rev, ctx.text))
  await markSent($, ctx.print)

  return warning
}

// Proposes `/todo approve` as the prompt box's dim suggestion when the plan waits for the user. The box
// takes none while the turn still runs, so a refused proposal is tried once more a moment later.
const SUGGEST_RETRY_MS = 500
async function proposeApprove($: EngineInterface, retry = true): Promise<void> {
  const view = await approvalView($)
  if (!view.pending || view.empty) return
  $.clock.after(1, () =>
    void guard($, 'approve suggest', undefined, async () => {
      const shown = await $.prompt.suggest({ text: APPROVE_SUGGESTION })
      if (!shown.isShown && retry) $.clock.after(SUGGEST_RETRY_MS, () => void guard($, 'approve suggest retry', undefined, () => proposeApprove($, false)))
    }),
  )
}

// `/todo approve`: approves the revision the plan has now.
async function approveFromTerminal($: EngineInterface): Promise<string> {
  const now = await $.clock.now()
  let res = { error: 'plan unchanged' } as ApproveResult
  await update($, plan, (cur: Plan) => {
    res = approvePlan(cur, cur.rev, now)

    return 'error' in res ? cur : res.plan
  })
  if ('error' in res) return res.error
  if (!res.changed) return 'The plan is already approved.'
  await refreshStatus($)
  // A prompt cannot be submitted from inside the command hook (the host refuses it: it would wait on
  // the turn the hook holds), so it goes from a timer, one event later.
  const rev = res.plan.rev
  $.clock.after(1, () => void guard($, 'approve start', undefined, () => startAfterApproval($, rev)))

  return `Plan approved (rev ${rev}).`
}

// Reads the ack file written before a reload, so batches already applied are not applied again.
async function seedInbox($: EngineInterface): Promise<void> {
  const snap = await read($, snapshot)
  if (snap.dir === null || snap.sessionId === null) return
  const path = ackPath(snap.dir, snap.sessionId)
  if (path === undefined || !(await $.fs.exists(path))) return
  const ack = parseAck(String(await $.fs.read(path)))
  const last = ack.results.at(-1)
  await update($, inbox, cur => ({
    ...cur,
    lastAppliedSeq: Math.max(cur.lastAppliedSeq, ack.seq),
    results: ack.results,
    lastAck: last === undefined ? cur.lastAck : { seq: last.seq, ok: last.ok, ...(last.error !== undefined ? { error: last.error } : {}) },
  }))
}

// Writes the ack text still waiting for the disk. A failed write leaves it pending, and every tick tries again.
async function flushAck($: EngineInterface, dir: string, sessionId: string): Promise<void> {
  const pending = (await read($, inbox)).pendingAck
  if (pending === null) return
  const path = ackPath(dir, sessionId)
  if (path === undefined) return
  try {
    await $.fs.write(path, pending)
  } catch (error) {
    debugLog($, `todo-list: ack write failed, will retry ${String(error)}`)

    return
  }
  await update($, inbox, cur => (cur.pendingAck === pending ? { ...cur, pendingAck: null } : cur))
}

// Records the result of a batch in the atom (with the ack text it makes pending) and tries to write it.
async function recordAck($: EngineInterface, dir: string, sessionId: string, result: AckResult): Promise<void> {
  await update($, inbox, cur => {
    const ack = withResult({ seq: cur.lastAppliedSeq, results: cur.results }, result)

    return { ...cur, lastAppliedSeq: ack.seq, lastAck: result, results: ack.results, pendingAck: ackText(ack) }
  })
  await flushAck($, dir, sessionId)
}

// Applies one inbox batch, answers it in the ack file and tells Claude what changed. The sequence is
// claimed before anything else, so a reload never applies a batch twice; the ack is written before Claude
// is told anything (a prompt can last a whole turn) and written again when Claude could not be reached.
async function applyInboxBatch($: EngineInterface, dir: string, sessionId: string, batch: InboxBatch): Promise<void> {
  const now = await $.clock.now()
  let outcome = { ok: false, error: 'plan unchanged' } as BatchOutcome
  let before = emptyPlan()
  await update($, plan, (cur: Plan) => {
    before = cur
    outcome = applyBatch(cur, batch, now)

    return outcome.ok ? outcome.plan : cur
  })
  await update($, inbox, cur => ({ ...cur, lastAppliedSeq: Math.max(cur.lastAppliedSeq, batch.seq) }))
  const result: AckResult = outcome.ok ? { seq: batch.seq, ok: true } : { seq: batch.seq, ok: false, error: outcome.error }
  await recordAck($, dir, sessionId, result)
  if (!outcome.ok) {
    await refreshStatus($)

    return
  }
  const done = outcome
  if (done.plan !== before) await update($, task, onPlanTouched)
  await refreshStatus($)
  const warnings: string[] = []
  if (done.changes.length > 0) {
    // The tree rides the note only when the model needs it: it was not holding the plan before the edit, or
    // the edit renumbered, added, removed or moved steps, changed a how, done-when or note text or a long title, moved the current step, or the change list is cut.
    const known = await read($, sentPlan)
    const sendTree = known !== fingerprint(formatForModel(before)) || needsTree(before, done.plan) || changesCut(done.changes)
    await appendNote($, editNote(done.changes, sendTree ? formatForModel(done.plan) : ''))
    await update($, sentPlan, () => fingerprint(formatForModel(done.plan)))
  }
  if (done.approved !== null) {
    const warning = await startAfterApproval($, done.approved.rev)
    if (warning !== undefined) warnings.push(warning)
  }
  for (const text of done.messages) {
    const ctx = await planContextText($)
    const warning = await tellClaude($, messageText(text, ctx.text))
    await markSent($, ctx.print)
    if (warning !== undefined) warnings.push(warning)
  }
  if (warnings.length > 0) await recordAck($, dir, sessionId, { ...result, warning: warnings[0] })
}

// One poll of the inbox file: applies every batch above the last applied one, oldest first.
async function drainInbox($: EngineInterface): Promise<void> {
  const snap = await read($, snapshot)
  if (snap.dir === null || snap.sessionId === null || snap.ended) return
  await flushAck($, snap.dir, snap.sessionId)
  const path = inboxPath(snap.dir, snap.sessionId)
  if (path === undefined || !(await $.fs.exists(path))) return
  // The viewer stops appending near MAX_INBOX_FILE_BYTES; a bigger file is not the viewer's, and reading it
  // every poll would cost memory and time. A failed stat reads the file as before.
  const size = (await $.fs.stat(path).catch(() => undefined))?.size
  if (size !== undefined && size > MAX_INBOX_FILE_BYTES) {
    let first = false
    await update($, inbox, cur => {
      first = !cur.oversizeLogged

      return first ? { ...cur, oversizeLogged: true } : cur
    })
    if (first) debugLog($, `todo-list: inbox file is ${size} bytes, over ${MAX_INBOX_FILE_BYTES}; not read`)

    return
  }
  if ((await read($, inbox)).oversizeLogged) await update($, inbox, cur => ({ ...cur, oversizeLogged: false }))
  const batches = pickNew(parseInbox(String(await $.fs.read(path))), (await read($, inbox)).lastAppliedSeq)
  for (const batch of batches) await applyInboxBatch($, snap.dir, snap.sessionId, batch)
}

// The timer body. A claim in the atom keeps ticks from overlapping and lapses after BUSY_LEASE_MS, so a
// tick that never finished cannot stall the inbox for good; a failure is logged, never thrown.
async function pollInbox($: EngineInterface): Promise<void> {
  const now = Math.max(await $.clock.now(), 1)
  let claimed = false
  await update($, inbox, cur => {
    claimed = cur.busy === 0 || now - cur.busy > BUSY_LEASE_MS

    return claimed ? { ...cur, busy: now, started: now } : { ...cur, started: now }
  })
  if (!claimed) return
  try {
    await guard($, 'inbox', undefined, () => drainInbox($))
  } finally {
    await update($, inbox, cur => ({ ...cur, busy: 0 })).catch(() => undefined)
  }
}

// Starts the inbox poll when the viewer is on and no tick ran lately (never, or TIMER_STALE_MS ago: the
// timer is gone). turn.start and tool.call call it, so a timer that died restarts. A /clear resets the
// atom while the old timer keeps running, so a second one may start; two ticks never apply at once (the
// claim) and a batch never applies twice (lastAppliedSeq), so that is harmless.
async function startInboxPolling($: EngineInterface): Promise<void> {
  if (!(await read($, settings)).webViewer) return
  const now = Math.max(await $.clock.now(), 1)
  let won = false
  await update($, inbox, cur => {
    won = cur.started === 0 || now - cur.started > TIMER_STALE_MS

    return won ? { ...cur, started: now } : cur
  })
  if (won) $.clock.every(POLL_MS, () => void pollInbox($))
}

// Answers a call to the plan tool with the text the model reads. The plan tool's tool.call hook
// answers itself and never calls next(e) (T01 Q1/Q3): a result from the hook reaches the model
// verbatim, and an error is result text starting "Error:".
async function answerPlanCall($: EngineInterface, input: unknown, agentId: string | undefined): Promise<string> {
  // Only the main loop owns the plan; a subagent's call changes nothing.
  if (agentId !== undefined) return NOT_OWNER_TEXT
  const parsed = parsePlanInput(input)
  if ('error' in parsed) return parsed.error
  const now = await $.clock.now()
  let applied = { error: 'Error: plan unchanged.' } as PlanApplied
  const known = await read($, sentPlan)
  const committed = await commitPlan($, 'claude', now, cur => {
    // An update answers with a short line only when the model holds the plan it changes.
    applied = applyPlanOp(cur, parsed.parsed, now, known === null || known !== fingerprint(formatForModel(cur)))

    return 'error' in applied ? applied : { plan: applied.plan }
  })
  if ('error' in applied) return applied.error
  if (touchesPlan(parsed.parsed)) await update($, task, onPlanTouched)
  await refreshStatus($)
  if ('error' in committed) return committed.error
  // The model now holds this plan: it got the tree, or made the update itself. `show` with an id is one step only.
  if (!(parsed.parsed.op === 'show' && parsed.parsed.id !== undefined)) {
    await update($, sentPlan, () => fingerprint(formatForModel(committed.next)))
  }
  const needsUser = await approvalIsRequired($)
  if (needsUser && isNewDraft(committed.prev, committed.next)) void guard($, 'open builder', undefined, () => maybeOpenBuilder($))

  if (awaitingApproval(committed.next, needsUser)) {
    return `${applied.text}\n\n${approvalWaitText((await read($, settings)).webViewer, committed.next.nodes.length === 0)}`
  }
  // A plan the rule approved says so: the model starts without waiting.
  if (needsUser && approvalOf(committed.next).auto === true && !approvalOf(committed.prev).auto) return `${applied.text}\n\n${AUTO_APPROVED_TEXT}`

  return applied.text
}

// Mirrors a successful TaskCreate/TaskUpdate/TodoWrite call into the plan (D10). The call has
// already run; a rejected mapping (a limit, say) leaves the plan alone and is only logged. An
// ignored call (a TaskUpdate for an id the plan does not hold) is also only logged: it changes
// nothing, so it neither counts as having a plan nor redraws the status line.
async function mirror($: EngineInterface, name: string, apply: (cur: Plan, now: number) => IngestResult): Promise<void> {
  const now = await $.clock.now()
  // `update` runs the reducer again when its write misses ifVersion, so every attempt assigns the
  // whole outcome: a result from an earlier attempt must not outlive a retry that differs.
  let outcome = { kind: 'failed', text: 'plan unchanged' } as { kind: 'ok' | 'failed' | 'ignored'; text: string }
  let notes: string[] = []
  const committed = await commitPlan($, 'claude', now, cur => {
    notes = []
    const out = apply(cur, now)
    if ('error' in out) {
      outcome = { kind: 'failed', text: out.error }

      return out
    }
    if ('ignored' in out) {
      outcome = { kind: 'ignored', text: out.ignored }

      return { error: out.ignored }
    }
    outcome = { kind: 'ok', text: '' }
    notes = out.notes ?? []

    return out
  })
  if (outcome.kind === 'failed') {
    debugLog($, `todo-list: ${name} not mirrored: ${outcome.text}`)
    await reportDrop($, DROPPED_NOT_MIRRORED)

    return
  }
  if (outcome.kind === 'ignored') {
    debugLog($, `todo-list: ${name} ignored: ${outcome.text}`)

    return
  }
  await update($, task, onPlanTouched)
  await refreshStatus($)
  // Something Claude asked for was not applied (a step the user owns): it is told, in the conversation.
  for (const note of notes) await appendNote($, note)
  if (!('error' in committed) && isNewDraft(committed.prev, committed.next) && (await approvalIsRequired($))) {
    void guard($, 'open builder', undefined, () => maybeOpenBuilder($))
  }
}

// The call id as the activity reducer should see it: a blank id is absent, so the name fallback applies.
const presentId = (id: string | undefined): string | undefined => (id !== undefined && id.trim() !== '' ? id : undefined)

// Ends the activity a finished call started, by its tool_use_id so a parallel batch keeps the calls
// still running. A subagent's call never started one; it only clears a permission label (its own
// ask may be the one shown) and leaves a main-loop tool phase alone. The plan tool never showed as
// Running.
async function endTool(
  $: EngineInterface,
  tool: string,
  toolUseId: string | undefined,
  agentId: string | undefined,
): Promise<void> {
  if (isPlanTool(tool, (await read($, planTool)).name)) return
  if (agentId !== undefined) {
    // Only redraws when a permission label is up, so an ordinary subagent call stays silent.
    if ((await read($, activity)).phase === 'permission') await applyActivity($, { type: 'permissionEnd' })

    return
  }
  const id = presentId(toolUseId)
  await applyActivity($, tool === ASK_TOOL ? { type: 'questionClose' } : { type: 'toolEnd', tool, ...(id !== undefined ? { id } : {}) })
}

// A call finished: ends its activity, then mirrors a main-loop TaskCreate, TaskUpdate or TodoWrite
// into the plan (D10). The hook only runs for a call that succeeded; a response in a shape the
// narrowing does not know is logged and skipped. `input` and `response` are `unknown` because the
// host types tool_input and tool_response that way; post-tool.ts narrows them.
async function afterTool(
  $: EngineInterface,
  tool: string,
  toolUseId: string | undefined,
  input: unknown,
  response: unknown,
  agentId: string | undefined,
): Promise<void> {
  await endTool($, tool, toolUseId, agentId)
  if (agentId !== undefined) return
  if (tool === 'TaskCreate') {
    const created = taskCreateFrom(input, response)
    if (created === null) return dropUnrecognised($, 'TaskCreate')
    await mirror($, 'TaskCreate', (cur, now) => ingestTaskCreate(cur, created, now))
  } else if (tool === 'TaskUpdate') {
    // The tool said the update failed: nothing to mirror and nothing to report.
    if (taskUpdateFailed(response)) return debugLog($, 'todo-list: TaskUpdate reported failure, not mirrored')
    const updated = taskUpdateFrom(input, response)
    if (updated === null) return dropUnrecognised($, 'TaskUpdate')
    await mirror($, 'TaskUpdate', (cur, now) => ingestTaskUpdate(cur, updated, now))
  } else if (tool === 'TodoWrite') {
    const todos = todosFrom(input, response)
    if (todos === null) return dropUnrecognised($, 'TodoWrite')
    await mirror($, 'TodoWrite', (cur, now) => ingestTodoWrite(cur, todos, now))
  }
}

// What the plan view draws, shared by the Pane and the AbovePrompt band: the plan and activity, and the footer
// (approve, web viewer) sized to the width. `bodyRows` 0 means unknown.
async function planParts(
  $: EngineInterface,
  input: { width: number; bodyRows: number; focused: boolean; agentView: boolean; webViewer: boolean },
) {
  const [p, a, address, view] = await Promise.all([read($, plan), read($, activity), read($, viewerAddress), approvalView($)])
  const pending = view.pending && !view.empty
  const footer = footerModel({ webViewer: input.webViewer, pending, agentView: input.agentView, port: address?.port ?? null, width: input.width, bodyRows: input.bodyRows, focused: input.focused })

  return { p, a, footer, footerRows: footer === null ? 0 : FOOTER_ROWS }
}

// The tree lines and the footer row, for any surface that draws the plan. `e` is the render event of that surface.
function planTree(
  $: EngineInterface,
  e: Parameters<EngineInterface['ui']['resolve']>[0],
  input: { p: Plan; a: ActivityState; maxLines: number; width: number; footer: ReturnType<typeof footerModel>; focused: boolean },
) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const { p, a, maxLines, width, footer, focused } = input
  const accent = DEFAULT_ACCENT
  const openPress = (): void => void guard($, 'viewer open', undefined, () => pressOpen($))
  const copyPress = (press: { surface: RenderSurface }): void =>
    void guard($, 'viewer copy', undefined, () => pressCopy($, press.surface))
  // The press re-checks that the plan still waits, as the Enter hook does: a footer drawn before
  // approval was turned off, or before the plan was approved elsewhere, must not approve.
  const approvePress = (): void =>
    void guard($, 'pane approve', undefined, async () => {
      const view = await approvalView($)
      if (!view.pending || view.empty) return void safeToast($, 'No plan is waiting for approval.')
      safeToast($, await approveFromTerminal($))
    })

  return (
    <Box flexDirection="column">
      {buildTree(p, a, { maxLines, width, accent }).map((line, i) => (
        <Text key={`line-${i}`} wrap="truncate-end">
          {line.segments.length === 1 && line.text === ''
            ? ' '
            : line.segments.map((s, k) => (
                <Text
                  key={`seg-${k}`}
                  color={s.color}
                  bold={s.bold}
                  dimColor={s.dim}
                  strikethrough={s.strikethrough}
                >
                  {s.text}
                </Text>
              ))}
        </Text>
      ))}
      {footer !== null && (
        // footerModel sized these parts to the width, so the row never wraps.
        <Box key="viewer-footer">
          {footer.approve &&
            (focused ? (
              <Button key="viewer-approve" hotkey={APPROVE_HOTKEY} plain label={APPROVE_LABEL} onPress={approvePress} />
            ) : (
              <Button key="viewer-approve" plain label={APPROVE_LABEL} onPress={approvePress}>
                <Text color={accent}>{APPROVE_ENTER}</Text>
                <Text>{`: ${APPROVE_LABEL}`}</Text>
              </Button>
            ))}
          {footer.approve && footer.web && <Text>{GAP}</Text>}
          {footer.web && <Text dimColor>{WEB_PREFIX}</Text>}
          {footer.web && footer.address !== undefined && <Text>{footer.address + GAP}</Text>}
          {footer.web && (focused ? (
            <Button key="viewer-open" hotkey={OPEN_HOTKEY} plain label={OPEN_LABEL} onPress={openPress} />
          ) : (
            <Button key="viewer-open" plain label={OPEN_LABEL} onPress={openPress}>
              <Text color={accent}>{OPEN_COMMAND}</Text>
              <Text>{`: ${OPEN_LABEL}`}</Text>
            </Button>
          ))}
          {footer.showCopy && <Text>{GAP}</Text>}
          {footer.showCopy &&
            (focused ? (
              <Button key="viewer-copy" hotkey={COPY_HOTKEY} plain label={COPY_LABEL} onPress={copyPress} />
            ) : (
              <Button key="viewer-copy" plain label={COPY_LABEL} onPress={copyPress}>
                <Text color={accent}>{COPY_COMMAND}</Text>
                <Text>{`: ${COPY_LABEL}`}</Text>
              </Button>
            ))}
        </Box>
      )}
    </Box>
  )
}

export const register: Register = (on, options) => {
  // A missing value counts as on (D8).
  // A missing value counts as on: the web viewer writes snapshots unless turned off.
  const webViewer = options.webViewer !== false
  // The pane opens unasked only when this is true; `/todo` always opens it.
  const autoOpenPaneOption = options.autoOpenPane === true
  // auto: the host seats the pane; bottom: the plan shows in the AbovePrompt band. Any other value counts as auto.
  const panelPositionOption = parsePosition(options.panelPosition)
  // Both default to on: a missing value counts as on.
  const approvalConfig = options.approval !== false
  const openBuilderConfig = options.openBuilder !== false
  const current: Settings = {
    approval: approvalConfig,
    openBuilder: openBuilderConfig,
    webViewer,
    enforce: options.enforce !== false,
    approvalRule: DEFAULT_APPROVAL_RULE,
    autoOpenPane: autoOpenPaneOption,
    panelPosition: panelPositionOption,
  }

  on('session.start', async ($, e, next) => {
    // Its own guard and first: a failing syncSettings must not leave a headless run on the interactive default.
    await guard($, 'interactive', undefined, () => update($, interactive, () => e.isInteractive))
    await loadSettingsFile($, webViewer)
    await guard($, 'settings', undefined, () => syncSettings($, current))
    await guard($, 'session.start', undefined, async () => {
      try {
        const registered = await $.tool.register({
          name: PLAN_TOOL_SHORT_NAME,
          description: PLAN_TOOL_DESCRIPTION,
          inputSchema: PLAN_INPUT_SCHEMA,
        })
        await update($, planTool, cur => ({ ...cur, name: registered.tool }))
        // The describe answer is cached per session: after a hot reload it may have been computed
        // before this module's pin existed, which leaves the tool deferred behind ToolSearch.
        try {
          $.ui.invalidate('tool.describe')
        } catch (error) {
          $.ui.log(`todo-list: tool.describe invalidate failed ${String(error)}`, { to: 'debug' })
        }
      } catch (error) {
        // The name stays null: the gate and the instruction both fail open without the tool.
        $.ui.log(`todo-list: plan tool registration failed ${String(error)}`, { to: 'debug' })
      }
      await $.command.register({
        name: 'todo',
        description: 'Show the plan pane, open the workflow builder (/todo web), approve the plan, clear it, or turn plan enforcement or approval off or on',
        argumentHint: ARGUMENT_HINT,
      })
      // The pane opens unasked only when the autoOpenPane option is on, on the terminal under a
      // person at the prompt. The host leaves an unasked open undrawn below 110 columns, so the
      // first prompt (an open the person asked for, placed at any width) opens it again if it is
      // still unplaced.
      if ((await read($, settings)).autoOpenPane && e.isInteractive && e.surface === 'terminal') {
        // The band has no width floor, so bottom mode shows it at once and arms no first-prompt open.
        if ((await read($, settings)).panelPosition === 'bottom') {
          await update($, bandShown, () => true)
        } else {
          await update($, firstPromptOpen, () => 'armed')
          await openPane($)
        }
      }
    })
    await guard($, 'snapshot start', undefined, async () => {
      await resolveSnapshot($, e.cwd, webViewer, DEFAULT_ACCENT)
      await seedInbox($)
      await startInboxPolling($)
      await publishSnapshot($)
    })

    return next(e)
  })

  on('command.run', { command: 'todo' }, async ($, e) => {
    await guard($, 'settings', undefined, () => syncSettings($, current))

    return guard($, 'command.run', { text: 'Todo command failed.' }, () => runTodoCommand($, e.args, e.presentation, webViewer))
  })

  // Without the pin the tool is deferred behind ToolSearch and the model does not see it on
  // turn one (T01 Q2).
  on('tool.describe', async ($, e, next) => {
    const stored = await guard($, 'tool.describe', null as string | null, async () => (await read($, planTool)).name)
    if (!isPlanTool(e.tool, stored)) return next(e)

    return { ...e, isDeferred: false }
  })

  // Session activity (T09). Observe-only hooks: each records an event and returns the event it was
  // given, unchanged; a guard failure never blocks or alters the call. The tool.call and
  // PostToolUse hooks below record tool start and end.
  //
  // The permission signal. Recorded before next: the chain may wait on the dialog itself.
  // Repeating permissionAsk is idempotent in the reducer.
  // The session title rides on SessionStart and UserPromptSubmit. Both calls hand the event on
  // unchanged; a failure here never alters or blocks them.
  on('classic.SessionStart', async ($, e, next) => {
    await guard($, 'SessionStart title', undefined, () => noteSessionTitle($, e.session_title))

    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    await guard($, 'UserPromptSubmit title', undefined, () => noteSessionTitle($, e.session_title))

    return next(e)
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    await guard($, 'PermissionRequest', undefined, () => applyActivity($, { type: 'permissionAsk', tool: e.tool_name }))

    return next(e)
  })

  // A denied permission never reaches PostToolUse, so this ends the call's activity and clears the
  // permission label that would otherwise stay up for the rest of the turn.
  on('classic.PermissionDenied', async ($, e, next) => {
    await guard($, 'PermissionDenied', undefined, async () => {
      await endTool($, e.tool_name, e.tool_use_id, e.agent_id)
      if (e.agent_id === undefined) await endPermissionFor($, e.tool_name)
    })

    return next(e)
  })

  on('classic.SubagentStart', async ($, e, next) => {
    await guard($, 'SubagentStart', undefined, () => applyActivity($, { type: 'subagentStart', id: e.agent_id }))

    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    await guard($, 'SubagentStop', undefined, () => applyActivity($, { type: 'subagentStop', id: e.agent_id }))

    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    await guard($, 'StopFailure', undefined, () =>
      applyActivity($, { type: 'stopFailure', detail: e.error_details ?? e.error }),
    )

    return next(e)
  })

  // Only the notification type is logged for now (spike: only permission_prompt observed).
  on('classic.Notification', async ($, e, next) => {
    await guard($, 'Notification', undefined, () => {
      debugLog($, `todo-list: notification ${clean(e.notification_type)}`)
    })

    return next(e)
  })

  // A subagent's compaction carries agent_id and is not shown.
  on('classic.PreCompact', async ($, e, next) => {
    if (e.agent_id === undefined) await guard($, 'compact start', undefined, () => applyActivity($, { type: 'compactStart' }))

    return next(e)
  })

  on('classic.PostCompact', async ($, e, next) => {
    if (e.agent_id === undefined) await guard($, 'compact end', undefined, () => applyActivity($, { type: 'compactEnd' }))

    return next(e)
  })

  // Observe only: after a compaction the model may no longer hold the plan, so the next prompt resends it.
  // A subagent's compaction (agentId set) leaves the main conversation alone.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    // A precompute installs nothing and a skip leaves the conversation as it is; the model still holds the plan.
    const compacted = e.trigger !== 'precompute' && !('skip' in result)
    if (e.agentId === undefined && compacted) await guard($, 'compact resend', undefined, () => update($, sentPlan, () => null))

    return result
  })

  // The subagent's turn.complete carries agentId; the reducer ignores it (T01 Q7).
  on('turn.complete', async ($, e, next) => {
    await guard($, 'turn.complete', undefined, () =>
      applyActivity($, { type: 'turnComplete', reason: e.reason, agentId: e.agentId }),
    )
    // The same suggestion when the engine's own are off. The box takes none while the turn runs, so it
    // is proposed one event later, as approveFromTerminal starts the work.
    if (e.agentId === undefined) await guard($, 'approve suggestion', undefined, () => proposeApprove($))

    return next(e)
  })

  // The Plan pane outlasts /clear on the host, but atoms reset, so the band's shown flag and the
  // settings (the position) are put back after the swap to match.
  on('session.load', async ($, e, next) => {
    const wasShown = await guard($, 'session.load', false, () => read($, bandShown))
    const result = await next(e)
    if (wasShown) {
      await guard($, 'session.load restore', undefined, async () => {
        await loadSettingsFile($, webViewer)
        await syncSettings($, current)
        await update($, bandShown, () => true)
      })
    }

    return result
  })

  on('session.end', async ($, e, next) => {
    await endSnapshot($)
    if (e.reason === 'clear') {
      await guard($, 'session.end', undefined, () => applyActivity($, { type: 'sessionClear' }))
      await guard($, 'session.end', undefined, () => update($, dropShown, () => false))
    }

    return next(e)
  })

  // The gate and the start of the activity. The catch-all form is used because the registered name
  // is known only after session.start.
  //
  // The host refuses two tool.call hooks without a matcher, so this is the only one. It passes
  // every call on with next(e) except a gate deny. Subagent calls and the plan tool go straight to
  // next(e): the plan tool is answered by the matcher hook below, which is registered after this
  // one so that this one sees the call first. Other main-loop calls run the gate and, once
  // allowed, record Running (or Waiting for your answer). The end of the call is recorded by
  // classic.PostToolUse and classic.PostToolUseFailure.
  on('tool.call', async ($, e, next) => {
    await guard($, 'settings', undefined, () => syncSettings($, current))
    // Not awaited: the call must not wait on the timer check.
    void guard($, 'inbox timer', undefined, () => startInboxPolling($))
    const kind = await guard($, 'tool.call', 'skip' as 'skip' | 'sub' | 'tool' | 'question', async () => {
      if (e.agentId !== undefined) return 'sub'
      if (isPlanTool(e.tool, (await read($, planTool)).name)) return 'skip'

      return e.tool === ASK_TOOL ? 'question' : 'tool'
    })
    if (kind === 'skip') return next(e)
    // A guard failure allows the call.
    const gated = await guard($, 'gate', { kind: 'allow' } as GateDecision, () =>
      runGate($, { tool: e.tool, ...(e.agentId !== undefined ? { agentId: e.agentId } : {}), input: e }),
    )
    // A subagent is held only by the approval wait and the builder-file rule, and records no activity.
    if (kind === 'sub') return gated.kind === 'deny' && (gated.approval === true || gated.files === true) ? { deny: gated.message } : next(e)
    // The wait and builder-file texts come from the decision. The no-plan text below is gate.ts's
    // denyText without the tool name (the hook must return a fixed string); register.test.ts checks the
    // two stay in step.
    if (gated.kind === 'deny' && (gated.approval === true || gated.files === true)) return { deny: gated.message }
    if (gated.kind === 'deny') {
      return { deny: 'Blocked: there is no plan for this task yet. Call mcp__todo-list__plan with {"op":"set","title":"<task>","nodes":[{"title":"<step>"}]} first, then retry the tool. If the tool is not loaded, load it first with ToolSearch (query "select:mcp__todo-list__plan").' }
    }
    // A denied call never shows as Running.
    // AskUserQuestion only opens the question phase; it has no running entry to end.
    const id = presentId(e.tool_use_id)
    const open: ActivityEvent =
      kind === 'question' ? { type: 'questionOpen' } : { type: 'toolStart', tool: e.tool, ...(id !== undefined ? { id } : {}) }
    await guard($, 'tool start', undefined, () => applyActivity($, open))

    return next(e)
  })

  // The plan tool. The API serves a plugin's own tool only from a tool.call hook, so this one answers
  // every call to it and never reads `next`. The model reads the returned text as the tool result.
  on('tool.call', { tool: 'mcp__todo-list__plan' }, async ($, e) => {
    // The rule may have changed in the viewer since the last prompt; read it before the change decides approval.
    await loadSettingsFile($, webViewer)
    await guard($, 'settings', undefined, () => syncSettings($, current))
    const text = await guard($, 'plan tool', 'Error: the plan tool failed. Try again.', () =>
      answerPlanCall($, e, e.agentId),
    )

    return { result: text }
  })

  // The end of a call, and D10: mirror TaskCreate, TaskUpdate and TodoWrite into the tree. The hook
  // runs after the tool succeeded and changes nothing in what the model sees.
  on('classic.PostToolUse', async ($, e, next) => {
    // A mirrored task call can change the plan, so the rule it is judged by is read fresh, like a plan
    // tool call. Other calls skip the read.
    if (e.agent_id === undefined && MIRRORED_TOOLS.has(e.tool_name)) await loadSettingsFile($, webViewer)
    await guard($, 'settings', undefined, () => syncSettings($, current))
    await guard($, 'PostToolUse', undefined, () =>
      afterTool($, e.tool_name, e.tool_use_id, e.tool_input, e.tool_response, e.agent_id),
    )

    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    await guard($, 'PostToolUseFailure', undefined, () => endTool($, e.tool_name, e.tool_use_id, e.agent_id))

    return next(e)
  })

  // The instruction is added only when the plan tool is in the request's tool list. The pin
  // (tool.describe above) always applies to a registered plan tool, so membership in e.tools
  // means the tool is loaded. The name found here also repairs planTool after a /clear.
  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)

    return guard($, 'prompt.compose', result, async () => {
      const stored = (await read($, planTool)).name
      const found = [stored, PLAN_TOOL_FULL_NAME].find(n => n !== null && e.tools.includes(n)) ?? null
      await update($, planTool, cur => ({ name: found ?? cur.name, offered: found !== null }))
      if (found === null) return result

      return {
        sections: [
          ...result.sections.filter(s => s.id !== INSTRUCTION_ID),
          { id: INSTRUCTION_ID, text: INSTRUCTION_TEXT(found), scope: 'session' as const },
        ],
      }
    })
  })

  on('prompt.submit', async ($, e, next) => {
    // A position switch made between prompts is applied here, where an open counts as asked.
    await guard($, 'settings file', undefined, () => loadSettingsFile($, webViewer))
    await guard($, 'settings', undefined, () => syncSettings($, current))
    await guard($, 'first prompt open', undefined, async () => {
      if ((await read($, firstPromptOpen)) !== 'armed') return
      await update($, firstPromptOpen, () => 'done')
      if (!(await $.ui.panes()).some(pane => pane.id === PANE && pane.isPlaced)) await openPane($)
    })

    return next(e)
  })

  // turn.start fires once per prompt of the main loop and not for subagents (T01 Q7).
  on('turn.start', async ($, e, next) => {
    await loadSettingsFile($, webViewer)
    await guard($, 'settings', undefined, () => syncSettings($, current))
    // A /clear resets the atoms under a new session id and fires no session.start, so a prompt that
    // finds another session id than the stored one resolves the snapshot again.
    await guard($, 'snapshot resume', undefined, async () => {
      if (!webViewer) return
      if ((await read($, snapshot)).sessionId !== (await $.session.id())) {
        await update($, sentPlan, () => null)
        await resolveSnapshot($, await $.session.cwd(), webViewer, DEFAULT_ACCENT)
        await seedInbox($)
      }
      await startInboxPolling($)
    })
    await guard($, 'turn.start', undefined, async () => {
      const current = await read($, plan)
      await update($, task, t => onNewPrompt(t, current, e.text))
    })
    await guard($, 'turn.start activity', undefined, () => applyActivity($, { type: 'turnStart' }))
    // D12: the plan rides a new prompt as a user-role row the model reads (the person does not see it as
    // typed) when it differs from what the model last received, so ids resync after a compaction.
    await guard($, 'plan context', undefined, async () => {
      const ctx = await planContextText($)
      if (ctx.text === '') return
      await appendNote($, ctx.text)
      await markSent($, ctx.print)
    })

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) =>
    guard(
      $,
      'ui.render',
      () => {
        const { Text } = $.ui.resolve(e)
        return <Text>Plan failed to draw.</Text>
      },
      async () => {
        // The engine clips the body to scroll.bodyRows, so the tree must fit that and not the
        // whole terminal, or the bottom (usually the current step) is cut off silently.
        const bodyRows = e.props.scroll?.bodyRows ?? 0
        // bodyColumns is the room inside the pane frame; the viewport is the whole terminal.
        const width = e.props.bodyColumns > 0 ? e.props.bodyColumns : DEFAULT_WIDTH
        // Hotkeys press only while the pane holds focus; from the prompt `/todo w` and `/todo c` do.
        // The footer names whichever works where the keyboard is.
        const focused = e.props.isFocused
        const { p, a, footer, footerRows } = await planParts($, { width, bodyRows, focused, agentView: e.props.view?.agentId !== undefined, webViewer })
        // The footer's row comes out of the tree's budget, never out of the current step.
        const maxLines = Math.max(1, (bodyRows > 0 ? bodyRows : Math.max(6, (e.viewport?.rows ?? PANE_ROWS) - 4)) - footerRows)
        // The host keeps the size a pane opened at, and a change of height alone does not redraw
        // it. A render that sees another terminal size, placement or plan height re-opens it.
        // Fired and not awaited: the re-open closes the instance being drawn. Main view only.
        if (e.viewport !== undefined && e.props.view?.agentId === undefined) {
          const fit: PaneFit = {
            columns: e.viewport.columns,
            rows: e.viewport.rows,
            placement: e.props.placement,
            wantRows: paneRows(p, a, footerRows),
          }
          const prev = await read($, paneFit)
          if (needsRefit(prev, fit)) {
            void guard($, 'refit pane', undefined, () => refitPane($, fit))
          }
        }

        return planTree($, e, { p, a, maxLines, width, footer, focused })
      },
    ),
  )

  // bottom mode: the plan is this plugin's row of the AbovePrompt band, above the prompt at every width and in
  // both layouts. Any other state (auto mode, hidden, a survey) leaves the band to the rows beneath.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const mode = await guard($, 'band mode', 'auto' as const, async () => ((await read($, settings)).panelPosition))
    const shown = mode === 'bottom' && (await guard($, 'band shown', false, () => read($, bandShown)))
    if (!bandVisible({ mode, shown, hasSurvey: e.props.hasSurvey })) return next(e)

    return guard(
      $,
      'ui.render band',
      () => next(e),
      async () => {
        const { Box, Text, Button } = $.ui.resolve(e)
        // The frame imitates the inline pane: a dim round border and one cell of padding each side. It is drawn
        // by hand, all in the flow, because an absolute Box takes no pointer and the band clips it, so a × placed
        // on the border could not be clicked. The tree takes what is left inside it.
        const frameWidth = e.props.bodyColumns > 0 ? e.props.bodyColumns : DEFAULT_WIDTH
        const width = Math.max(1, frameWidth - FRAME_COLUMNS)
        const { p, a, footer, footerRows } = await planParts($, { width, bodyRows: e.props.scroll?.bodyRows ?? 0, focused: false, agentView: e.props.view?.agentId !== undefined, webViewer })
        const maxLines = bandLineBudget({ bodyRows: e.props.scroll?.bodyRows, maxRows: e.props.maxRows, footerRows, frameRows: FRAME_ROWS })
        // The side columns need one cell per body row: the tree lines planTree draws, and the footer row.
        const bodyLines = buildTree(p, a, { maxLines, width, accent: DEFAULT_ACCENT }).length + footerRows
        const closePress = (): void => void guard($, 'band close', undefined, () => update($, bandShown, () => false))

        return (
          <Box flexDirection="column">
            <Box key="band-top">
              <Text dimColor>{topBorderLeft(frameWidth)}</Text>
              <Button key="band-close-button" plain label={CLOSE_LABEL} onPress={closePress}>
                <Text dimColor>{CLOSE_GLYPH}</Text>
              </Button>
              <Text dimColor>{TOP_BORDER_RIGHT}</Text>
            </Box>
            <Box key="band-body">
              <Box key="band-left" flexDirection="column">
                {sideLines(bodyLines, 'left').map((text, i) => (
                  <Text key={`left-${i}`} dimColor>{text}</Text>
                ))}
              </Box>
              <Box key="band-tree" width={width} flexDirection="column">
                {planTree($, e, { p, a, maxLines, width, footer, focused: false })}
              </Box>
              <Box key="band-right" flexDirection="column">
                {sideLines(bodyLines, 'right').map((text, i) => (
                  <Text key={`right-${i}`} dimColor>{text}</Text>
                ))}
              </Box>
            </Box>
            <Text dimColor>{bottomBorder(frameWidth)}</Text>
          </Box>
        )
      },
    )
  })

  // Enter on an empty prompt approves a waiting plan, as `/todo approve` does. Every other Enter goes
  // on untouched. A matched key holds the prompt until the hook settles (50 ms at most, after which the
  // key goes on), so the draft is read first: an Enter with text, the usual case, goes on after that one
  // read. Only an empty Enter reads the plan, and the approval runs unawaited. A hook that throws lets
  // the key go on. `$.prompt.read` never rejects; another plugin's prompt.read hook could still make a
  // draft read as empty, which is accepted here.
  on('ui.key', { component: 'Prompt', key: 'return' }, async ($, e, next) => {
    if (!isPlainSubmit(e)) return next(e)
    const take = await guard($, 'enter approve', false, async () => {
      if (!approvesOnEnter(e, (await $.prompt.read()).text, true)) return false
      const view = await approvalView($)

      return view.pending && !view.empty
    })
    if (!take) return next(e)
    void guard($, 'enter approve', undefined, async () => {
      safeToast($, await approveFromTerminal($))
    })

    return {}
  })

  // Typeahead rows for `/todo` arguments: subcommands and their short forms, then `approval` values. It runs on every keystroke, so any other draft passes on before a state read.
  on('prompt.autocomplete', async ($, e, next) => {
    if (!isTodoDraft(e.text) && !e.text.trimStart().startsWith('/to')) return next(e)

    // The rows beneath are kept whatever happens here: only the state read and the plugin's own rows
    // are guarded, so a failure drops this plugin's rows and nothing else.
    const beneath = await next(e)
    const mine = await guard($, 'prompt.autocomplete', [], async () => {
      const view = await approvalView($)

      return todoCompletions(e, view.pending && !view.empty)
    })

    return { suggestions: [...mine, ...beneath.suggestions] }
  })

  // While the plan waits for approval, the engine's own guess at the next prompt becomes
  // `/todo approve`: Tab takes it, Enter runs it. Other plugins' proposals pass untouched.
  on('prompt.suggest', async ($, e, next) => {
    if (e.origin.kind !== 'suggestion') return next(e)
    const view = await guard($, 'prompt.suggest', { pending: false, empty: true }, () => approvalView($))

    return view.pending && !view.empty ? next({ ...e, text: APPROVE_SUGGESTION }) : next(e)
  })
}
