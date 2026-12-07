// Pure flowchart layout for a plan. No DOM: the browser passes a text measurer, the tests a fake one.
// Roots run top to bottom. A node with children is a group container holding them; the children of
// a parallel group sit side by side between a fork bar and a join bar, otherwise they run top to bottom.

export const MAX_BOX_WIDTH = 256
export const MIN_BOX_WIDTH = 200
export const LINE_HEIGHT = 18
export const MARGIN = 32
export const PAD_X_LEFT = 36
export const PAD_X_RIGHT = 24
export const PAD_Y = 12
export const GROUP_PAD = 16
export const GROUP_HEADER = 34
export const GAP_Y = 32
export const GAP_X = 20
export const BAR_HEIGHT = 3
export const BAR_GAP = 18
export const OWNER_ROW = 24
export const OWNER_LABEL_FONT = 11
// Room the status glyph takes in a group header, left of its title.
export const GROUP_GLYPH_W = 22
const MAX_NODES = 60
const ELLIPSIS = '…'

// Greedy word wrap to `maxWidth`; a word wider than the line is cut by characters.
export const wrapText = (text, maxWidth, measure) => {
  const lines = []
  let line = ''
  const push = piece => {
    let rest = piece
    while (measure(rest) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1
      while (cut > 1 && measure(rest.slice(0, cut)) > maxWidth) cut -= 1
      lines.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    line = rest
  }
  for (const word of String(text).split(/\s+/).filter(w => w !== '')) {
    const joined = line === '' ? word : `${line} ${word}`
    if (line === '' || measure(joined) <= maxWidth) {
      if (line === '' && measure(word) > maxWidth) push(word)
      else line = joined
    } else {
      lines.push(line)
      line = ''
      if (measure(word) > maxWidth) push(word)
      else line = word
    }
  }
  if (line !== '') lines.push(line)

  return lines.length === 0 ? [''] : lines
}

// One line cut to `maxWidth` with an ellipsis.
export const truncate = (text, maxWidth, measure) => {
  if (measure(text) <= maxWidth) return text
  let cut = text.length
  while (cut > 0 && measure(`${text.slice(0, cut)}${ELLIPSIS}`) > maxWidth) cut -= 1

  return `${text.slice(0, cut)}${ELLIPSIS}`
}

// The lines a step shows under its title: the live form while it runs, the note when it is blocked or skipped.
// The label a step shows for who does it; Claude's own steps carry none.
export const ownerLabelOf = node => (node.owner === 'user' ? 'You' : node.owner === 'both' ? 'You + Claude' : '')

export const subTextOf = node => {
  if (node.status === 'in_progress' && node.activeForm) return node.activeForm
  if ((node.status === 'blocked' || node.status === 'skipped') && node.note) return node.note

  return ''
}

// A long sequence wraps into side-by-side columns, read top to bottom, then on to the top of the next
// column. COL_GAP is the gutter the connector between two columns climbs through; CHANNEL is the extra
// room above and below the columns of a wrapped sequence, where that connector turns.
export const COL_GAP = 64
export const CHANNEL = 16
const CORNER = 10
// How many column heights are tried between one column and the narrowest wrap, and how much better a
// wrap must fit than one with fewer columns to be chosen over it.
const LIMIT_STEPS = 48
const BETTER = 1.03

const stepSize = (node, measure) => {
  const inner = MAX_BOX_WIDTH - PAD_X_LEFT - PAD_X_RIGHT
  const titleLines = wrapText(node.title, inner, measure)
  const sub = subTextOf(node)
  const subLines = sub === '' ? [] : wrapText(sub, inner, measure)
  const ownerLabel = ownerLabelOf(node)
  const widthOf = lines => Math.min(MAX_BOX_WIDTH, Math.max(MIN_BOX_WIDTH, Math.ceil(Math.max(...lines.map(line => measure(line)))) + PAD_X_LEFT + PAD_X_RIGHT))
  const titleH = titleLines.length * LINE_HEIGHT + PAD_Y * 2 + (ownerLabel === '' ? 0 : OWNER_ROW)
  const h = titleH + subLines.length * LINE_HEIGHT + (subLines.length > 0 ? 3 : 0)

  // The stable size leaves out the status line (active form, note), so a step that starts or blocks
  // does not move the column breaks.
  return { w: widthOf([...titleLines, ...subLines]), h, stableW: widthOf(titleLines), stableH: titleH, titleLines, subLines, ownerLabel }
}

const byOrder = list => {
  const keyed = list.map((node, at) => ({ node, at }))
  keyed.sort((a, b) => (Number.isFinite(a.node.order) && Number.isFinite(b.node.order) ? a.node.order - b.node.order : 0) || a.at - b.at)

  return keyed.map(item => item.node)
}

export const ROOT_KEY = ''

// Greedy: fill a column until the next item would pass `limit`. An item taller than the limit gets a
// column of its own.
const splitColumns = (heights, limit) => {
  const columns = [[]]
  let used = 0
  heights.forEach((h, index) => {
    const column = columns[columns.length - 1]
    if (column.length > 0 && used + GAP_Y + h > limit) {
      columns.push([index])
      used = h
    } else {
      used = column.length === 0 ? h : used + GAP_Y + h
      column.push(index)
    }
  })

  return columns
}

// Sizes every node for one column-height limit. `fixed` reuses the breaks of an earlier pass.
const sizeTree = (rootNodes, kids, stepOf, limit, stable, fixed) => {
  const sizes = new Map()
  const breaks = new Map()
  const seen = new Set()
  const flowOf = (key, sized, room) => {
    const columns = fixed?.get(key) ?? splitColumns(sized.map(s => s.h), room)
    breaks.set(key, columns)
    const widths = columns.map(column => Math.max(...column.map(index => sized[index].w)))
    const heights = columns.map(column => column.reduce((sum, index) => sum + sized[index].h, 0) + GAP_Y * (column.length - 1))

    return {
      columns,
      widths,
      w: widths.reduce((sum, w) => sum + w, 0) + COL_GAP * (columns.length - 1),
      h: Math.max(...heights) + (columns.length > 1 ? CHANNEL * 2 : 0),
    }
  }
  const sizeOf = (node, room) => {
    seen.add(node.id)
    const children = (kids.get(node.id) ?? []).filter(child => !seen.has(child.id))
    if (children.length === 0) {
      const step = stepOf(node)
      const size = { kind: 'step', children: [], ...step, w: stable ? step.stableW : step.w, h: stable ? step.stableH : step.h }
      sizes.set(node.id, size)

      return size
    }
    const parallel = node.parallel === true
    const headerWidth = Math.min(stepOf.measure(node.title) + GROUP_PAD * 2 + GROUP_GLYPH_W, MAX_BOX_WIDTH * 2)
    let size
    if (parallel) {
      const sized = children.map(child => sizeOf(child, room - GROUP_HEADER - GROUP_PAD * 2 - (BAR_HEIGHT + BAR_GAP) * 2))
      const w = sized.reduce((sum, c) => sum + c.w, 0) + GAP_X * (sized.length - 1) + GROUP_PAD * 2
      const h = GROUP_HEADER + GROUP_PAD + BAR_HEIGHT + BAR_GAP + Math.max(...sized.map(c => c.h)) + BAR_GAP + BAR_HEIGHT + GROUP_PAD
      size = { kind: 'group', parallel, children: children.map(c => c.id), w: Math.max(w, headerWidth), h }
    } else {
      const inner = room - GROUP_HEADER - GROUP_PAD * 2
      const flow = flowOf(node.id, children.map(child => sizeOf(child, inner)), inner)
      size = { kind: 'group', parallel, children: children.map(c => c.id), flow, w: Math.max(flow.w + GROUP_PAD * 2, headerWidth), h: GROUP_HEADER + GROUP_PAD + flow.h + GROUP_PAD }
    }
    sizes.set(node.id, size)

    return size
  }
  const room = limit - MARGIN * 2
  const flow = flowOf(ROOT_KEY, rootNodes.map(root => sizeOf(root, room)), room)

  return { sizes, breaks, flow, width: flow.w + MARGIN * 2, height: flow.h + MARGIN * 2 }
}

// The column height that lets the plan fit `room` (screen px) at the largest scale, capped at 1x. Ties
// go to fewer columns, so a plan that already fits, or a narrow canvas, stays one column.
const chooseLimit = (rootNodes, kids, stepOf, room) => {
  if (room === undefined || room === null || !(room.width > 0) || !(room.height > 0)) return Infinity
  const score = tree => Math.min(1, room.width / tree.width, room.height / tree.height)
  const single = sizeTree(rootNodes, kids, stepOf, Infinity, true, null)
  let best = { limit: Infinity, score: score(single) }
  if (best.score >= 1) return Infinity
  const top = single.height
  const floor = Math.max(...[...single.sizes.values()].filter(size => size.kind === 'step').map(size => size.h)) + MARGIN * 2
  for (let step = 1; step <= LIMIT_STEPS; step += 1) {
    const limit = top - ((top - floor) * step) / LIMIT_STEPS
    const value = score(sizeTree(rootNodes, kids, stepOf, limit, true, null))
    if (value > best.score * BETTER) best = { limit, score: value }
  }

  return best.limit
}

// `room` is the canvas the plan is fitted to, {width, height} in screen px. Without it the plan is one column.
export const layoutPlan = (rawNodes, measure, room) => {
  const nodes = rawNodes.slice(0, MAX_NODES)
  const empty = { width: 0, height: 0, boxes: [], edges: [], bars: [], gaps: [], kids: {}, breaks: '' }
  if (nodes.length === 0) return empty
  const byId = new Map(nodes.map(node => [node.id, node]))
  const kids = new Map()
  const roots = []
  for (const node of nodes) {
    const parent = node.parentId !== null && node.parentId !== node.id && byId.has(node.parentId) ? node.parentId : null
    if (parent === null) roots.push(node)
    else kids.set(parent, [...(kids.get(parent) ?? []), node])
  }
  const rootNodes = byOrder(roots)
  for (const [parent, list] of kids) kids.set(parent, byOrder(list))
  if (rootNodes.length === 0) return empty

  const stepCache = new Map()
  const stepOf = node => {
    if (!stepCache.has(node.id)) stepCache.set(node.id, stepSize(node, measure))

    return stepCache.get(node.id)
  }
  stepOf.measure = measure
  const limit = chooseLimit(rootNodes, kids, stepOf, room)
  const stableTree = sizeTree(rootNodes, kids, stepOf, limit, true, null)
  const tree = sizeTree(rootNodes, kids, stepOf, limit, false, stableTree.breaks)
  const { sizes } = tree

  const boxes = []
  const edges = []
  const bars = []
  const gaps = []
  // Lays a sequence out in its columns inside [left, left + innerW], from `top`.
  const placeFlow = (parentId, children, flow, left, top, innerW) => {
    const colTop = top + (flow.columns.length > 1 ? CHANNEL : 0)
    const slots = []
    let x = left + (innerW - flow.w) / 2
    flow.columns.forEach((column, c) => {
      const cx = x + flow.widths[c] / 2
      // The steps of a column share one width, so its edges line up.
      const stepW = Math.max(0, ...column.map(index => sizes.get(children[index].id)).filter(size => size.kind === 'step').map(size => size.w))
      let cursor = colTop
      column.forEach((index, row) => {
        const size = sizes.get(children[index].id)
        const w = size.kind === 'step' ? stepW : size.w
        slots.push({ index, row, cx, y: cursor, w, h: size.h, right: x + flow.widths[c], last: row === column.length - 1 })
        cursor += size.h + GAP_Y
      })
      x += flow.widths[c] + COL_GAP
    })
    slots.forEach((slot, at) => {
      const above = slot.row === 0 ? undefined : slots[at - 1]
      const w = Math.max(above?.w ?? 0, slot.w) + 16
      const y = above === undefined ? slot.y - GAP_Y / 2 : (above.y + above.h + slot.y) / 2
      gaps.push({ parentId, index: slot.index, kind: 'h', x: slot.cx - w / 2, y, length: w })
      if (slot.last) gaps.push({ parentId, index: slot.index + 1, kind: 'h', x: slot.cx - (slot.w + 16) / 2, y: slot.y + slot.h + GAP_Y / 2, length: slot.w + 16 })
    })
    slots.forEach((slot, at) => {
      const previous = slots[at - 1]
      const child = children[slot.index]
      if (previous !== undefined) {
        const bottom = previous.y + previous.h
        if (slot.row > 0) edges.push({ from: children[previous.index].id, to: child.id, points: [[slot.cx, bottom], [slot.cx, slot.y]] })
        else {
          // Down out of the column's last step, across into the gutter, up it, and down into the next column.
          const low = bottom + GAP_Y / 2
          const high = slot.y - GAP_Y / 2
          const gutter = previous.right + COL_GAP / 2
          edges.push({
            from: children[previous.index].id,
            to: child.id,
            points: [[previous.cx, bottom], [previous.cx, low], [gutter, low], [gutter, high], [slot.cx, high], [slot.cx, slot.y]],
          })
        }
      }
      place(child, slot.cx - slot.w / 2, slot.y, slot.w)
    })
  }
  const place = (node, x, y, width) => {
    const size = sizes.get(node.id)
    if (size.kind === 'step') {
      boxes.push({ id: node.id, x, y, w: width ?? size.w, h: size.h, kind: 'step', titleLines: size.titleLines, subLines: size.subLines, ownerLabel: size.ownerLabel })

      return
    }
    boxes.push({
      id: node.id,
      x,
      y,
      w: size.w,
      h: size.h,
      kind: 'group',
      titleLines: [truncate(node.title, size.w - GROUP_PAD * 2 - GROUP_GLYPH_W, measure)],
      subLines: [],
      ownerLabel: ownerLabelOf(node),
    })
    const children = size.children.map(id => byId.get(id))
    if (!size.parallel) {
      placeFlow(node.id, children, size.flow, x + GROUP_PAD, y + GROUP_HEADER + GROUP_PAD, size.w - GROUP_PAD * 2)

      return
    }
    const cx = x + size.w / 2
    const forkY = y + GROUP_HEADER + GROUP_PAD
    const rowY = forkY + BAR_HEIGHT + BAR_GAP
    const rowH = Math.max(...children.map(c => sizes.get(c.id).h))
    const joinY = rowY + rowH + BAR_GAP
    const total = children.reduce((sum, c) => sum + sizes.get(c.id).w, 0) + GAP_X * (children.length - 1)
    let left = cx - total / 2
    bars.push({ x: left, y: forkY, w: total, kind: 'fork' })
    bars.push({ x: left, y: joinY, w: total, kind: 'join' })
    const slotX = [left - GAP_X / 2]
    for (const child of children) {
      const w = sizes.get(child.id).w
      slotX.push(left + w + GAP_X / 2)
      const mid = left + w / 2
      place(child, left, rowY)
      edges.push({ from: `${node.id}:fork`, to: child.id, points: [[mid, forkY + BAR_HEIGHT], [mid, rowY]] })
      edges.push({ from: child.id, to: `${node.id}:join`, points: [[mid, rowY + sizes.get(child.id).h], [mid, joinY]] })
      left += w + GAP_X
    }
    slotX.forEach((sx, index) => gaps.push({ parentId: node.id, index, kind: 'v', x: sx, y: rowY, length: rowH }))
  }

  placeFlow(null, rootNodes, tree.flow, MARGIN, MARGIN, tree.flow.w)

  const order = { [ROOT_KEY]: rootNodes.map(root => root.id) }
  for (const [parent, list] of kids) order[parent] = list.map(child => child.id)
  const breaks = [...tree.breaks]
    .filter(([, columns]) => columns.length > 1)
    .map(([key, columns]) => `${key}:${columns.map(column => column.length).join(',')}`)
    .join(';')

  return { width: tree.width, height: tree.height, boxes, edges, bars, gaps, kids: order, breaks }
}

// Every node in reading order: a group, then its children, depth first.
export const planOrder = layout => {
  const out = []
  const seen = new Set()
  const walk = id => {
    if (seen.has(id)) return
    seen.add(id)
    out.push(id)
    for (const child of layout.kids[id] ?? []) walk(child)
  }
  for (const root of layout.kids[ROOT_KEY] ?? []) walk(root)

  return out
}

// An SVG path through `points` with each bend rounded off by up to `radius`.
export const edgePath = (points, radius = CORNER) => {
  if (points.length === 0) return ''
  const parts = [`M${points[0][0]} ${points[0][1]}`]
  for (let at = 1; at < points.length - 1; at += 1) {
    const [px, py] = points[at - 1]
    const [x, y] = points[at]
    const [nx, ny] = points[at + 1]
    const inLen = Math.hypot(x - px, y - py)
    const outLen = Math.hypot(nx - x, ny - y)
    const r = Math.min(radius, inLen / 2, outLen / 2)
    if (r <= 0) {
      parts.push(`L${x} ${y}`)
      continue
    }
    parts.push(`L${x - ((x - px) / inLen) * r} ${y - ((y - py) / inLen) * r}`, `Q${x} ${y} ${x + ((nx - x) / outLen) * r} ${y + ((ny - y) / outLen) * r}`)
  }
  if (points.length > 1) parts.push(`L${points[points.length - 1][0]} ${points[points.length - 1][1]}`)

  return parts.join(' ')
}

const WHEEL_LINE_PX = 16
const WHEEL_PAGE_PX = 400
export const wheelAction = ({ deltaX, deltaY, deltaMode, shiftKey, ctrlKey }) => {
  if (deltaX === 0 && deltaY === 0) return { kind: 'none' }
  if (ctrlKey) return { kind: 'zoom', factor: Math.exp(-deltaY * 0.01) }
  const scale = deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? WHEEL_PAGE_PX : 1
  if (shiftKey && deltaX === 0) return { kind: 'pan', dx: -deltaY * scale }
  if (shiftKey || Math.abs(deltaX) > Math.abs(deltaY)) return { kind: 'pan', dx: -deltaX * scale }

  return { kind: 'zoom', factor: Math.exp(-deltaY * 0.0015) }
}

export const DROP_REACH = 44

const segmentDistance = (gap, px, py) => {
  if (gap.kind === 'h') return Math.hypot(px < gap.x ? gap.x - px : px > gap.x + gap.length ? px - gap.x - gap.length : 0, py - gap.y)

  return Math.hypot(px - gap.x, py < gap.y ? gap.y - py : py > gap.y + gap.length ? py - gap.y - gap.length : 0)
}

// Where dropping the step `dragId` at layout point (px, py) would put it: the nearest sibling gap within
// DROP_REACH, never inside the dragged step's own subtree. `nodes` give the parent links. Null when no
// gap is near. { gap, parentId, slot } where slot counts siblings before the dragged one is taken out.
export const dropTargetAt = (layout, nodes, dragId, px, py) => {
  const parents = new Map(nodes.map(node => [node.id, node.parentId ?? null]))
  const inside = id => {
    for (let cursor = id, hops = 0; cursor !== null && cursor !== undefined && hops <= nodes.length; hops += 1) {
      if (cursor === dragId) return true
      cursor = parents.get(cursor)
    }

    return false
  }
  let best = null
  for (const gap of layout.gaps) {
    if (gap.parentId !== null && inside(gap.parentId)) continue
    const distance = segmentDistance(gap, px, py)
    if (distance > DROP_REACH) continue
    // A gap in a nested group wins a near tie over one of its outer groups.
    const depth = gap.parentId === null ? 0 : 1
    if (best === null || distance - depth * 6 < best.score) best = { gap, score: distance - depth * 6 }
  }

  return best === null ? null : { gap: best.gap, parentId: best.gap.parentId, slot: best.gap.index }
}
