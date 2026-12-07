import type { PromptAutocompleteInput, PromptAutocompleteSuggestion } from 'claude-code'
import { ACCENT_NAMES } from './accent'

// The `/todo` subcommands, in the order the typeahead and the usage text list them. One table feeds
// the parser, the usage line, the argument hint and the autocomplete rows, so they cannot drift.
// `clear`, `off` and the approval switch get no short form: a slip there drops the plan or a guard.
export type SubcommandName = 'approve' | 'web' | 'copy' | 'approval' | 'clear' | 'color' | 'off' | 'on'
type Subcommand = {
  name: SubcommandName
  description: string
  aliases: readonly string[]
  // The argument's shape for the hint and the usage line; absent when it takes none.
  args?: string
  // The values the second word completes to.
  values?: readonly string[]
}

export const SUBCOMMANDS: readonly Subcommand[] = [
  { name: 'approve', description: 'Approve the plan so Claude starts', aliases: ['a', 'y', 'yes', 'ok'] },
  { name: 'web', description: 'Open the workflow builder in your browser', aliases: ['w'] },
  { name: 'copy', description: 'Copy a one-time login link to the web viewer', aliases: ['c'] },
  { name: 'approval', description: 'Turn the approval wait on or off for this session', aliases: [], args: 'on|off', values: ['on', 'off'] },
  { name: 'clear', description: 'Empty the plan', aliases: [] },
  { name: 'color', description: 'Set the accent color, saved for every session', aliases: ['colour'], args: '<name|#hex|reset>', values: [...ACCENT_NAMES, 'reset'] },
  { name: 'off', description: 'Turn plan enforcement off for this session', aliases: [] },
  { name: 'on', description: 'Turn plan enforcement back on', aliases: [] },
]

// The text proposed as the dim suggestion while a plan waits.
export const APPROVE_SUGGESTION = '/todo approve'

// Enter on an empty prompt approves a waiting plan. Only a plain Enter that would submit the draft
// counts: one with a modifier, or one bound to something else (a rebound submit, a newline), passes on,
// and so does any Enter while the box holds text.
export type PromptKey = { key: string; ctrl?: true; shift?: true; meta?: true; action?: string }
export const isPlainSubmit = (key: PromptKey): boolean =>
  key.key === 'return' && key.ctrl === undefined && key.shift === undefined && key.meta === undefined && key.action === 'chat:submit'
export const approvesOnEnter = (key: PromptKey, draft: string, pending: boolean): boolean =>
  pending && isPlainSubmit(key) && draft.trim() === ''

const form = (sub: Subcommand): string => (sub.args === undefined ? sub.name : `${sub.name} ${sub.args}`)
const short = (sub: Subcommand): string => (sub.aliases[0] === undefined ? '' : ` (or ${sub.aliases[0]})`)

export const USAGE = `Usage: /todo (opens the pane) | ${SUBCOMMANDS.map(sub => `/todo ${form(sub)}${short(sub)}`).join(' | ')}`
export const ARGUMENT_HINT = SUBCOMMANDS.map(sub => `${form(sub)}${sub.aliases[0] === undefined ? '' : ` (${sub.aliases[0]})`}`).join(' | ')

// What `/todo <args>` asks for. `rest` keeps the typed case (a hex color); the word is matched in
// lower case. `unknown` is any word the table does not name, or extra words after one that takes none.
export type TodoAction = { kind: 'pane' } | { kind: 'unknown' } | { kind: SubcommandName; rest: string }

const lookup = (word: string): Subcommand | undefined =>
  SUBCOMMANDS.find(sub => sub.name === word || sub.aliases.includes(word))

export const parseTodoArgs = (args: string): TodoAction => {
  const raw = args.trim()
  if (raw === '') return { kind: 'pane' }
  const space = raw.search(/\s/)
  const word = (space === -1 ? raw : raw.slice(0, space)).toLowerCase()
  const rest = space === -1 ? '' : raw.slice(space).trim()
  const sub = lookup(word)
  if (sub === undefined || (sub.args === undefined && rest !== '')) return { kind: 'unknown' }

  return { kind: sub.name, rest }
}

// Whether the draft is a `/todo` line with an argument started: the cheap test the autocomplete hook
// runs on every keystroke before it reads any state.
const TODO_LINE = /^\s*\/todo\s/i
export const isTodoDraft = (text: string): boolean => TODO_LINE.test(text)

const FIRST_WORD = /^\s*\/todo\s+(\S*)$/i
const SECOND_WORD = /^\s*\/todo\s+(\S+)\s+(\S*)$/i
// The prefix of `/todo` typed as the command itself, long enough to mean it.
const COMMAND_MIN = 3

// The typeahead rows for the token at the cursor. A taken row replaces the token and is asked again,
// so a word typed in full that needs nothing after it gets no row. A short form matches only whole.
// A subcommand with an argument is written with a trailing space, so its values are offered next.
// While a plan waits, the command itself typed as `/to` also offers the whole approve line.
export const todoCompletions = (
  input: Pick<PromptAutocompleteInput, 'text' | 'cursor' | 'token' | 'start'>,
  pending: boolean,
): PromptAutocompleteSuggestion[] => {
  const before = input.text.slice(0, input.cursor)
  const token = input.token.toLowerCase()
  if (pending && input.start === before.search(/\S/) && token.length >= COMMAND_MIN && token.startsWith('/') && '/todo'.startsWith(token)) {
    return [{ text: APPROVE_SUGGESTION, description: 'Approve the plan so Claude starts' }]
  }
  const first = FIRST_WORD.exec(before)
  if (first !== null) {
    return SUBCOMMANDS.filter(sub => {
      if (sub.name === token) return sub.args !== undefined
      return sub.name.startsWith(token) || sub.aliases.includes(token)
    }).map(sub => ({
      text: sub.args === undefined ? sub.name : `${sub.name} `,
      label: form(sub),
      description: `${sub.description}${short(sub)}`,
    }))
  }
  const second = SECOND_WORD.exec(before)
  if (second === null) return []
  const values = lookup((second[1] ?? '').toLowerCase())?.values ?? []

  return values.filter(value => value.toLowerCase().startsWith(token) && value.toLowerCase() !== token).map(value => ({ text: value }))
}
