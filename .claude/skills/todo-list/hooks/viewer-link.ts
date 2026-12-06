// The web viewer footer of the Plan pane, one row: `Web 127.0.0.1:<port>  <Open>  <Copy link>`.
// A Button hotkey presses only while the pane holds focus (ctrl+x tab, a click), never from the
// composer, so the prompt gets its own keys: the unbound chords `ctrl+x w` and `ctrl+x c`, taken by
// a `ui.key` hook. The footer always names the key that works from where the keyboard is, and
// footerModel sizes the row for the form in use:
// - focused: `w: Open  c: Copy link`;
// - unfocused: `ctrl+x w: Open  ctrl+x c: Copy link`.
// Both forms are plain buttons, so a click presses them too.
// Pure logic only: the pane never draws a login URL (`?c=<code>` works once and for 120 seconds), so it keeps
// just the port of the last launch. The address is plain text, not a Link: a terminal without OSC 8
// draws a Link's URL after its text, which would push the footer onto a second row.

// Rows the footer takes from the pane body.
export const FOOTER_ROWS = 1

export const OPEN_HOTKEY = 'w'
export const OPEN_LABEL = 'Open'
export const COPY_HOTKEY = 'c'
export const COPY_LABEL = 'Copy link'
// The prompt chords: `ctrl+x` starts bound chords, so a chord ending in an unbound letter reaches a
// `ui.key` hook spelled whole and never types into the prompt.
export const OPEN_CHORD = `ctrl+x ${OPEN_HOTKEY}`
export const COPY_CHORD = `ctrl+x ${COPY_HOTKEY}`
export const PROMPT_CHORDS = [OPEN_CHORD, COPY_CHORD] as const
export type ViewerAction = 'open' | 'copy'
export const chordAction = (key: string): ViewerAction | undefined =>
  key === OPEN_CHORD ? 'open' : key === COPY_CHORD ? 'copy' : undefined
// The key a footer button names: the hotkey inside the focused pane, the chord from the prompt.
export const keyLabel = (hotkey: string, focused: boolean): string => (focused ? hotkey : `ctrl+x ${hotkey}`)
export const COPIED_TEXT = 'Login link copied; it works once, within 2 minutes.'
// The keys work only while the pane has focus and Copy is dropped on a narrow pane, so the text names the
// command that always works.
export const NOT_OPENED_TEXT = 'The viewer is running, but the browser did not open. Run /todo web for the login link.'

// The toast for a copy that did not take, by `UiCopyResult.reason`.
// Keyed by plain string: `$.ui.copy` answers with more reasons than `UiCopyResult` lists (`unanswered`),
// and a reason added later still gets a sentence.
const COPY_FAILURES: Readonly<Record<string, string>> = {
  'no-clipboard': 'this terminal has no clipboard tool.',
  'no-surface': 'nothing is drawing this session.',
  unanswered: 'the terminal did not answer.',
  refused: 'the copy was refused.',
}
export const copyFailedText = (reason: string): string => `Could not copy the login link: ${COPY_FAILURES[reason] ?? 'it did not take.'}`

export const WEB_PREFIX = 'Web '
export const GAP = '  '
// Narrowest address worth drawing; under this the buttons keep the row alone.
const MIN_ADDRESS = 6
// Under this body height the footer would leave the tree too few rows for the current step.
const MIN_BODY_ROWS = 3

// A plain Button with a hotkey draws as `<hotkey>: <label>` (ButtonProps.plain in the vendored d.ts).
// Focused: the plain button draws `w: Open`. Unfocused: the bordered button draws `[ Open ]`.
// `<key>: <label>`, as a plain button draws it.
const plainWidth = (key: string, label: string): number => key.length + 2 + label.length
const openWidth = (focused: boolean): number => plainWidth(keyLabel(OPEN_HOTKEY, focused), OPEN_LABEL)
const copyWidth = (focused: boolean): number => GAP.length + plainWidth(keyLabel(COPY_HOTKEY, focused), COPY_LABEL)

// The port of a login URL as `viewerUrl` accepts it, else undefined.
export const portOf = (url: string): number | undefined => {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/\?c=[A-Za-z0-9_-]{20,128}$/.exec(url)
  const port = match?.[1] === undefined ? NaN : Number(match[1])

  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

// What the footer draws, left to right: the prefix, the address and a gap when there is one, Open,
// then a gap and Copy when `showCopy`. The parts always fit `width`, so the footer stays one row.
export type FooterModel = { address: string | undefined; showCopy: boolean }

// Null when the footer is not drawn: the option is off, the pane shows a subagent's view, the body
// is too short to spare a row, or the pane is too narrow for Open.
export const footerModel = (input: {
  webViewer: boolean
  agentView: boolean
  port: number | null
  width: number
  bodyRows: number
  focused: boolean
}): FooterModel | null => {
  if (!input.webViewer || input.agentView) return null
  if (input.bodyRows > 0 && input.bodyRows < MIN_BODY_ROWS) return null
  const base = WEB_PREFIX.length + openWidth(input.focused)
  if (input.width < base) return null
  if (input.port === null) return { address: undefined, showCopy: false }
  const showCopy = input.width >= base + copyWidth(input.focused)
  const room = input.width - base - (showCopy ? copyWidth(input.focused) : 0) - GAP.length
  const full = `127.0.0.1:${input.port}`
  const address = room >= full.length ? full : room >= MIN_ADDRESS ? `${full.slice(0, room - 1)}…` : undefined

  return { address, showCopy }
}

// The rows to ask the host for on top of the tree: the footer's, but only when it will be drawn, so a
// pane that draws no footer is not left with a blank row.
export const footerRowsFor = (input: Parameters<typeof footerModel>[0]): number => (footerModel(input) === null ? 0 : FOOTER_ROWS)
