import { expect, test } from 'claude-code/testing'
import { APPROVE_CHORD, APPROVE_SUGGESTION, ARGUMENT_HINT, isTodoDraft, parseTodoArgs, todoCompletions, USAGE } from './commands'

// The box as the person left it, the cursor at the end and the token the last run of non-spaces.
const box = (text: string): { text: string; cursor: number; token: string; start: number } => {
  const start = text.search(/\S+$/)

  return { text, cursor: text.length, token: start === -1 ? '' : text.slice(start), start: Math.max(start, 0) }
}
const texts = (text: string, pending = false): string[] => todoCompletions(box(text), pending).map(row => row.text)

test('parseTodoArgs reads full names and short forms, in any case', () => {
  expect(parseTodoArgs('')).toEqual({ kind: 'pane' })
  expect(parseTodoArgs('  ')).toEqual({ kind: 'pane' })
  for (const word of ['approve', 'a', 'A', 'y', 'yes', 'ok', ' OK ']) expect(parseTodoArgs(word)).toEqual({ kind: 'approve', rest: '' })
  expect(parseTodoArgs('w')).toEqual({ kind: 'web', rest: '' })
  expect(parseTodoArgs('approval OFF')).toEqual({ kind: 'approval', rest: 'OFF' })
  expect(parseTodoArgs('colour #AABBCC')).toEqual({ kind: 'color', rest: '#AABBCC' })
  expect(parseTodoArgs('clear')).toEqual({ kind: 'clear', rest: '' })
})

test('parseTodoArgs gives no short form to the commands that drop a plan or a guard', () => {
  for (const word of ['c', 'cl', 'o', 'of', 'ap', 'approva']) expect(parseTodoArgs(word)).toEqual({ kind: 'unknown' })
})

test('parseTodoArgs refuses extra words after a subcommand that takes none', () => {
  expect(parseTodoArgs('clear now')).toEqual({ kind: 'unknown' })
  expect(parseTodoArgs('a b')).toEqual({ kind: 'unknown' })
  expect(parseTodoArgs('add write docs')).toEqual({ kind: 'unknown' })
})

test('the usage line and the argument hint name every subcommand and the main short forms', () => {
  for (const name of ['approve (or a)', 'web (or w)', 'approval on|off', '/todo clear', '/todo off', '/todo on', 'color <name|#hex|reset>']) expect(USAGE).toContain(name)
  expect(ARGUMENT_HINT.startsWith('approve (a) | web (w) | approval on|off')).toBe(true)
})

test('isTodoDraft needs the command and a space after it', () => {
  expect(isTodoDraft('/todo a')).toBe(true)
  expect(isTodoDraft('  /TODO ')).toBe(true)
  expect(isTodoDraft('/todo')).toBe(false)
  expect(isTodoDraft('/todos x')).toBe(false)
  expect(isTodoDraft('please /todo a')).toBe(false)
})

test('the first word completes by name prefix and by short form', () => {
  expect(texts('/todo a')).toEqual(['approve', 'approval '])
  expect(texts('/todo y')).toEqual(['approve'])
  expect(texts('/todo ok')).toEqual(['approve'])
  expect(texts('/todo o')).toEqual(['off', 'on'])
  expect(texts('/todo C')).toEqual(['clear', 'color '])
  expect(texts('/todo x')).toEqual([])
})

test('a word typed in full that takes no argument gets no row, one that takes an argument gets a space', () => {
  expect(texts('/todo approve')).toEqual([])
  expect(texts('/todo on')).toEqual([])
  expect(texts('/todo approval')).toEqual(['approval '])
  const row = todoCompletions(box('/todo appr'), false)[1]
  expect(row).toEqual({ text: 'approval ', label: 'approval on|off', description: 'Turn the approval wait on or off for this session' })
  expect(todoCompletions(box('/todo ap'), false)[0]?.description).toBe('Approve the plan so Claude starts (or a)')
})

test('the second word completes the values of approval and color', () => {
  expect(texts('/todo approval o')).toEqual(['on', 'off'])
  expect(texts('/todo approval of')).toEqual(['off'])
  expect(texts('/todo approval off')).toEqual([])
  expect(texts('/todo color re')).toEqual(['red', 'redBright', 'reset'])
  expect(texts('/todo colour cl')).toEqual(['claude'])
  expect(texts('/todo color gr')).toEqual(['green', 'gray', 'greenBright', 'grayBright'])
  expect(texts('/todo approve x')).toEqual([])
  expect(texts('/todo approval on x')).toEqual([])
})

test('the command typed as /to offers the approve line only while a plan waits', () => {
  expect(texts('/to', true)).toEqual([APPROVE_SUGGESTION])
  expect(texts('/todo', true)).toEqual([APPROVE_SUGGESTION])
  expect(texts('/to', false)).toEqual([])
  expect(texts('/t', true)).toEqual([])
  expect(texts('/tools', true)).toEqual([])
  expect(texts('fix /to', true)).toEqual([])
})

test('only the text before the cursor is read', () => {
  const text = '/todo ap and more'
  expect(todoCompletions({ text, cursor: 8, token: 'ap', start: 6 }, false).map(row => row.text)).toEqual(['approve', 'approval '])
})

test('the approve chord is the literal register.tsx names in its ui.key matcher', () => {
  expect(APPROVE_CHORD).toBe('ctrl+x a')
  expect(APPROVE_SUGGESTION).toBe('/todo approve')
})
