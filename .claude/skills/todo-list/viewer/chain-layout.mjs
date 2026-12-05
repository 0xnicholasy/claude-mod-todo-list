// Pure left-to-right layout of an ultraplan todo chain. No DOM: the browser passes a text measurer, the tests a fake one.
// A todo sits in the column after the deepest todo it needs. An edge that would close a cycle is left out of the
// layering and still returned, flagged `back`.
import { truncate, wrapText } from './layout.mjs'

export const BOX_WIDTH = 220
export const PAD_X = 14
export const CHAIN_PAD = 10
export const LINE_HEIGHT = 18
export const COL_GAP = 72
export const ROW_GAP = 16
export const MARGIN = 32
export const TITLE_LINES = 2
const MAX_TODOS = 300

const titleLinesOf = (title, measure) => {
  const inner = BOX_WIDTH - PAD_X * 2
  const lines = wrapText(title, inner, measure)
  if (lines.length <= TITLE_LINES) return lines

  return [...lines.slice(0, TITLE_LINES - 1), truncate(lines.slice(TITLE_LINES - 1).join(' '), inner, measure)]
}

// Box rows: id line, title lines, status line.
const heightOf = lineCount => CHAIN_PAD * 2 + LINE_HEIGHT * (lineCount + 2)

export const layoutChain = (rawTodos, measure) => {
  const todos = rawTodos.slice(0, MAX_TODOS)
  if (todos.length === 0) return { boxes: [], edges: [], width: 0, height: 0, columns: 0 }
  const ids = new Set(todos.map(todo => todo.id))
  const needsOf = new Map(todos.map(todo => [todo.id, [...new Set((todo.needs ?? []).filter(id => ids.has(id) && id !== todo.id))]]))
  const everyone = new Set(todos.filter(todo => todo.needsAll === true).map(todo => todo.id))

  // Column = longest path over the needs of the todos that are not needsAll. DFS marks a need that is on the
  // stack as a back edge; `state` 1 is on the stack, 2 is done.
  const column = new Map()
  const state = new Map()
  const back = new Set()
  const visit = root => {
    const stack = [{ id: root, at: 0 }]
    state.set(root, 1)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const needs = everyone.has(top.id) ? [] : needsOf.get(top.id)
      if (top.at < needs.length) {
        const need = needs[top.at]
        top.at += 1
        // A needsAll todo waits for everything, so a todo that needs it closes a cycle.
        if (state.get(need) === 1 || everyone.has(need)) back.add(`${need}>${top.id}`)
        else if (state.get(need) === undefined) {
          state.set(need, 1)
          stack.push({ id: need, at: 0 })
        }
        continue
      }
      let col = 0
      for (const need of needs) if (!back.has(`${need}>${top.id}`) && column.has(need)) col = Math.max(col, column.get(need) + 1)
      column.set(top.id, col)
      state.set(top.id, 2)
      stack.pop()
    }
  }
  for (const todo of todos) if (state.get(todo.id) === undefined) visit(todo.id)
  // needsAll todos land after everything else.
  const others = todos.filter(todo => !everyone.has(todo.id))
  const last = others.length === 0 ? 0 : Math.max(...others.map(todo => column.get(todo.id))) + 1
  for (const id of everyone) column.set(id, last)
  const columns = Math.max(...column.values()) + 1

  const sized = new Map(
    todos.map(todo => {
      const lines = titleLinesOf(todo.title ?? '', measure)

      return [todo.id, { lines, h: heightOf(lines.length) }]
    }),
  )
  const lists = Array.from({ length: columns }, () => [])
  for (const todo of todos) lists[column.get(todo.id)].push(todo.id)

  // Layered predecessors, for the barycenter pass.
  const before = new Map(todos.map(todo => [todo.id, []]))
  for (const todo of todos) {
    const needs = everyone.has(todo.id) ? others.map(other => other.id) : needsOf.get(todo.id)
    for (const need of needs) if (need !== todo.id && !back.has(`${need}>${todo.id}`) && column.get(need) < column.get(todo.id)) before.get(todo.id).push(need)
  }

  const centers = new Map()
  const stack = list => {
    let y = 0
    for (const id of list) {
      centers.set(id, y + sized.get(id).h / 2)
      y += sized.get(id).h + ROW_GAP
    }
  }
  lists.forEach(stack)
  // One pass left to right: sort a column by the mean centre of its predecessors; ties keep file order.
  for (let index = 1; index < columns; index += 1) {
    const keyed = lists[index].map((id, at) => {
      const preds = before.get(id)
      const mean = preds.length === 0 ? centers.get(id) : preds.reduce((sum, p) => sum + centers.get(p), 0) / preds.length

      return { id, at, mean }
    })
    keyed.sort((a, b) => a.mean - b.mean || a.at - b.at)
    lists[index] = keyed.map(item => item.id)
    stack(lists[index])
  }

  const heights = lists.map(list => list.reduce((sum, id) => sum + sized.get(id).h, 0) + ROW_GAP * Math.max(0, list.length - 1))
  const tallest = Math.max(...heights)
  const boxes = []
  const at = new Map()
  lists.forEach((list, col) => {
    let y = MARGIN + (tallest - heights[col]) / 2
    const x = MARGIN + col * (BOX_WIDTH + COL_GAP)
    for (const id of list) {
      const { lines, h } = sized.get(id)
      const box = { id, x, y, w: BOX_WIDTH, h, lines }
      boxes.push(box)
      at.set(id, box)
      y += h + ROW_GAP
    }
  })

  // Edges run from the right side of a need to the left side of the todo. A needsAll todo takes an edge only from
  // the todos nothing else needs, so the last column does not grow a line from every box.
  const needed = new Set(todos.filter(todo => !everyone.has(todo.id)).flatMap(todo => needsOf.get(todo.id)))
  const edges = []
  const addEdge = (from, to) => {
    const a = at.get(from)
    const b = at.get(to)
    const y1 = a.y + a.h / 2
    const y2 = b.y + b.h / 2
    const x1 = a.x + a.w
    const x2 = b.x
    const sameColumn = a.x === b.x
    const mid = sameColumn ? x1 + COL_GAP / 2 : x2 - COL_GAP / 2
    const points = sameColumn ? [[x1, y1], [mid, y1], [mid, y2], [b.x + b.w, y2]] : [[x1, y1], [mid, y1], [mid, y2], [x2, y2]]
    edges.push(back.has(`${from}>${to}`) ? { from, to, points, back: true } : { from, to, points })
  }
  for (const todo of todos) {
    if (everyone.has(todo.id)) {
      for (const other of others) if (other.id !== todo.id && !needed.has(other.id)) addEdge(other.id, todo.id)
      continue
    }
    for (const need of needsOf.get(todo.id)) addEdge(need, todo.id)
  }

  return { boxes, edges, width: MARGIN * 2 + columns * BOX_WIDTH + (columns - 1) * COL_GAP, height: MARGIN * 2 + tallest, columns }
}
