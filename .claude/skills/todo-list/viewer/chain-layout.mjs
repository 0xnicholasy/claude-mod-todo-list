// Pure top-to-bottom layout of an ultraplan todo chain. No DOM: the browser passes a text measurer, the tests a fake one.
// A todo sits in the rank below the deepest todo it needs. An edge that would close a cycle is left out of the
// layering and still returned, flagged `back`.
import { truncate, wrapText } from './layout.mjs'

export const BOX_WIDTH = 220
export const PAD_X = 14
export const CHAIN_PAD = 10
export const LINE_HEIGHT = 18
// Ranks run top to bottom: a todo sits below everything it needs. RANK_GAP is the space between ranks,
// BOX_GAP the space between todos side by side in one rank.
export const RANK_GAP = 56
export const BOX_GAP = 24
export const MARGIN = 32
export const TITLE_LINES = 2
const MAX_TODOS = 300
// Back edges between ranks run along lanes right of the widest rank; MARGIN leaves room for all of them.
const LANE_GAP = 8
const LANE_STEP = 6
const MAX_LANES = 4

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
  if (todos.length === 0) return { boxes: [], edges: [], width: 0, height: 0, ranks: 0 }
  const ids = new Set(todos.map(todo => todo.id))
  const needsOf = new Map(todos.map(todo => [todo.id, [...new Set((todo.needs ?? []).filter(id => ids.has(id) && id !== todo.id))]]))
  const everyone = new Set(todos.filter(todo => todo.needsAll === true).map(todo => todo.id))

  const rank = new Map()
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
        if (state.get(need) === 1 || everyone.has(need)) back.add(`${need}>${top.id}`)
        else if (state.get(need) === undefined) {
          state.set(need, 1)
          stack.push({ id: need, at: 0 })
        }
        continue
      }
      let level = 0
      for (const need of needs) if (!back.has(`${need}>${top.id}`) && rank.has(need)) level = Math.max(level, rank.get(need) + 1)
      rank.set(top.id, level)
      state.set(top.id, 2)
      stack.pop()
    }
  }
  for (const todo of todos) if (state.get(todo.id) === undefined) visit(todo.id)
  const others = todos.filter(todo => !everyone.has(todo.id))
  const last = others.length === 0 ? 0 : Math.max(...others.map(todo => rank.get(todo.id))) + 1
  for (const id of everyone) rank.set(id, last)
  const ranks = Math.max(...rank.values()) + 1

  const sized = new Map(
    todos.map(todo => {
      const lines = titleLinesOf(todo.title ?? '', measure)

      return [todo.id, { lines, h: heightOf(lines.length) }]
    }),
  )
  const lists = Array.from({ length: ranks }, () => [])
  for (const todo of todos) lists[rank.get(todo.id)].push(todo.id)

  const before = new Map(todos.map(todo => [todo.id, []]))
  for (const todo of todos) {
    const needs = everyone.has(todo.id) ? others.map(other => other.id) : needsOf.get(todo.id)
    for (const need of needs) if (need !== todo.id && !back.has(`${need}>${todo.id}`) && rank.get(need) < rank.get(todo.id)) before.get(todo.id).push(need)
  }

  // Order each rank under the todos it needs: by the mean centre of its needs, measured from the
  // middle of each rank, since every rank is centred on the widest one.
  const widthOf = list => list.length * BOX_WIDTH + BOX_GAP * Math.max(0, list.length - 1)
  const centers = new Map()
  const spread = list => {
    let x = -widthOf(list) / 2
    for (const id of list) {
      centers.set(id, x + BOX_WIDTH / 2)
      x += BOX_WIDTH + BOX_GAP
    }
  }
  lists.forEach(spread)
  for (let index = 1; index < ranks; index += 1) {
    const keyed = lists[index].map((id, at) => {
      const preds = before.get(id)
      const mean = preds.length === 0 ? centers.get(id) : preds.reduce((sum, p) => sum + centers.get(p), 0) / preds.length

      return { id, at, mean }
    })
    keyed.sort((a, b) => a.mean - b.mean || a.at - b.at)
    lists[index] = keyed.map(item => item.id)
    spread(lists[index])
  }

  const widest = Math.max(...lists.map(widthOf))
  const boxes = []
  const at = new Map()
  const rowBottom = []
  let y = MARGIN
  lists.forEach((list, level) => {
    let x = MARGIN + (widest - widthOf(list)) / 2
    let tallest = 0
    for (const id of list) {
      const { lines, h } = sized.get(id)
      const box = { id, x, y, w: BOX_WIDTH, h, lines }
      boxes.push(box)
      at.set(id, box)
      x += BOX_WIDTH + BOX_GAP
      tallest = Math.max(tallest, h)
    }
    rowBottom.push(y + tallest)
    y += tallest + RANK_GAP
  })

  // An edge leaves the bottom centre of a todo and enters the top centre of the one that needs it.
  // Between todos of one rank (a cycle) it dips below the rank and comes back up into the bottom. A back edge between
  // ranks drops into the gap under its source, runs along a lane right of the widest rank and enters the target from
  // the gap above it, so it crosses no box.
  const needed = new Set(todos.filter(todo => !everyone.has(todo.id)).flatMap(todo => needsOf.get(todo.id)))
  const edges = []
  let lanes = 0
  const addEdge = (from, to) => {
    const a = at.get(from)
    const b = at.get(to)
    const x1 = a.x + a.w / 2
    const x2 = b.x + b.w / 2
    const y1 = a.y + a.h
    const sameRank = rank.get(from) === rank.get(to)
    const mid = sameRank ? rowBottom[rank.get(from)] + RANK_GAP / 2 : b.y - RANK_GAP / 2
    const isBack = back.has(`${from}>${to}`)
    if (isBack && !sameRank) {
      const lane = MARGIN + widest + LANE_GAP + LANE_STEP * (lanes % MAX_LANES)
      lanes += 1
      const down = rowBottom[rank.get(from)] + RANK_GAP / 2
      edges.push({ from, to, points: [[x1, y1], [x1, down], [lane, down], [lane, mid], [x2, mid], [x2, b.y]], back: true })

      return
    }
    const points = [[x1, y1], [x1, mid], [x2, mid], [x2, sameRank ? b.y + b.h : b.y]]
    edges.push(isBack ? { from, to, points, back: true } : { from, to, points })
  }
  for (const todo of todos) {
    if (everyone.has(todo.id)) {
      for (const other of others) if (other.id !== todo.id && !needed.has(other.id)) addEdge(other.id, todo.id)
      continue
    }
    for (const need of needsOf.get(todo.id)) addEdge(need, todo.id)
  }

  return { boxes, edges, width: MARGIN * 2 + widest, height: y - RANK_GAP + MARGIN, ranks }
}
