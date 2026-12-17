// Where the plan shows: the Plan pane, which the host seats (docked on the right in a wide fullscreen terminal,
// otherwise above the prompt), or this plugin's row of the AbovePrompt band, which sits above the prompt at every
// width. The host offers no way to force the dock, so there is no "right" position. Pure logic only.

export type PanelPosition = 'auto' | 'bottom'

export const PANEL_POSITIONS: readonly PanelPosition[] = ['auto', 'bottom']

// A stored value outside the two counts as unset (auto).
export const parsePosition = (value: unknown): PanelPosition => (value === 'bottom' ? 'bottom' : 'auto')

// True for exactly the two valid strings, for a settings file that must tell "unset" from "auto".
export const isPosition = (value: unknown): value is PanelPosition => value === 'auto' || value === 'bottom'

// The band draws the plan only in bottom mode, once shown, and never over a survey.
export const bandVisible = (input: { mode: PanelPosition; shown: boolean; hasSurvey: boolean }): boolean =>
  input.mode === 'bottom' && input.shown && !input.hasSurvey

// Tree lines the band can draw: the rows it may take less the footer and the frame's two border rows, never under 1.
export const bandLineBudget = (input: { bodyRows: number | undefined; maxRows: number; footerRows: number; frameRows: number }): number =>
  Math.max(1, (input.bodyRows ?? input.maxRows) - input.footerRows - input.frameRows)

// What to do when the effective position changed mid-session (the settings file is re-read at each turn).
// To bottom: an open pane closes and the band shows. To auto: a shown band hides and the pane opens.
// A change to bottom with no pane open leaves the band as it is: the person has not asked for the plan yet.
export type SwitchActions = { closePane: boolean; openPane: boolean; bandShown: boolean | undefined }

export const switchActions = (input: { mode: PanelPosition; bandShown: boolean; paneOpen: boolean }): SwitchActions => {
  if (input.mode === 'bottom') return input.paneOpen ? { closePane: true, openPane: false, bandShown: true } : { closePane: false, openPane: false, bandShown: undefined }

  return input.bandShown ? { closePane: false, openPane: true, bandShown: false } : { closePane: false, openPane: false, bandShown: undefined }
}

export const BAND_SHOWN_TEXT = 'Plan shown above the prompt.'
// The frame's close mark on the top border, and the label that names its Button.
export const CLOSE_GLYPH = '×'
export const CLOSE_LABEL = 'Close'
// The frame takes 2 rows (top and bottom border) and 4 columns (border and one cell of padding on each side).
export const FRAME_ROWS = 2
export const FRAME_COLUMNS = 4
