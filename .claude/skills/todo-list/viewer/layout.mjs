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

const stepSize = (node, measure) => {
  const inner = MAX_BOX_WIDTH - PAD_X_LEFT - PAD_X_RIGHT
  const titleLines = wrapText(node.title, inner, measure)
  const sub = subTextOf(node)
  const subLines = sub === '' ? [] : wrapText(sub, inner, measure)
  const ownerLabel = ownerLabelOf(node)
  const widest = Math.max(...[...titleLines, ...subLines].map(line => measure(line)))
  const w = Math.min(MAX_BOX_WIDTH, Math.max(MIN_BOX_WIDTH, Math.ceil(widest) + PAD_X_LEFT + PAD_X_RIGHT))
  const h = (titleLines.length + subLines.length) * LINE_HEIGHT + PAD_Y * 2 + (subLines.length > 0 ? 3 : 0) + (ownerLabel === '' ? 0 : OWNER_ROW)

  return { w, h, titleLines, subLines, ownerLabel }
}

// Siblings by explicit `order` when the nodes carry one, else in the order given. Stable.
const byOrder = list => {
  const keyed = list.map((node, at) => ({ node, at }))
  keyed.sort((a, b) => (Number.isFinite(a.node.order) && Number.isFinite(b.node.order) ? a.node.order - b.node.order : 0) || a.at - b.at)

  return keyed.map(item => item.node)
}

export const ROOT_KEY = ''

export const layoutPlan = (rawNodes, measure) => {
  const nodes = rawNodes.slice(0, MAX_NODES)
  const empty = { width: 0, height: 0, boxes: [], edges: [], bars: [], gaps: [], kids: {} }
  if (nodes.length === 0) return empty
  const byId = new Map(nodes.map(node => [node.id, node]))
  const kids = new Map()
  const roots = []
  for (const node of nodes) {
    const parent = node.parentId !== null && node.parentId !== node.id && byId.has(node.parentId) ? node.parentId : null
    if (parent === null) roots.push(node)
    else kids.set(parent, [...(kids.get(parent) ?? []), node])
  }

  // Pass one: the size of every block, children first. `seen` stops a parent cycle.
  const sizes = new Map()
  const seen = new Set()
  const sizeOf = node => {
    seen.add(node.id)
    const children = (kids.get(node.id) ?? []).filter(child => !seen.has(child.id))
    if (children.length === 0) {
      const size = { kind: 'step', children: [], ...stepSize(node, measure) }
      sizes.set(node.id, size)

      return size
    }
    const sized = children.map(sizeOf)
    const parallel = node.parallel === true
    const headerWidth = Math.min(measure(node.title) + GROUP_PAD * 2 + GROUP_GLYPH_W, MAX_BOX_WIDTH * 2)
    let w
    let h
    if (parallel) {
      w = sized.reduce((sum, c) => sum + c.w, 0) + GAP_X * (sized.length - 1) + GROUP_PAD * 2
      h = GROUP_HEADER + GROUP_PAD + BAR_HEIGHT + BAR_GAP + Math.max(...sized.map(c => c.h)) + BAR_GAP + BAR_HEIGHT + GROUP_PAD
    } else {
      w = Math.max(...sized.map(c => c.w)) + GROUP_PAD * 2
      h = GROUP_HEADER + GROUP_PAD + sized.reduce((sum, c) => sum + c.h, 0) + GAP_Y * (sized.length - 1) + GROUP_PAD
    }
    const size = { kind: 'group', parallel, children: children.map(c => c.id), w: Math.max(w, headerWidth), h }
    sizes.set(node.id, size)

    return size
  }
  const rootNodes = byOrder(roots)
  for (const [parent, list] of kids) kids.set(parent, byOrder(list))
  if (rootNodes.length === 0) return empty
  for (const root of rootNodes) sizeOf(root)

  // Pass two: positions. `cx` is the block's horizontal centre.
  const boxes = []
  const edges = []
  const bars = []
  const gaps = []
  // Sequential siblings: slot i is the line between child i-1 and child i (before the first, after the
  // last). `top` is where the first child starts. The line is as wide as the wider neighbour, plus a margin.
  const sequenceGaps = (parentId, children, cx, top) => {
    let at = top
    const spans = children.map(child => {
      const span = { y0: at, y1: at + sizes.get(child.id).h, w: sizes.get(child.id).w }
      at = span.y1 + GAP_Y

      return span
    })
    for (let index = 0; index <= children.length; index += 1) {
      const above = spans[index - 1]
      const below = spans[index]
      const w = Math.max(above?.w ?? 0, below?.w ?? 0) + 16
      const y = above === undefined ? below.y0 - GAP_Y / 2 : below === undefined ? above.y1 + GAP_Y / 2 : (above.y1 + below.y0) / 2
      gaps.push({ parentId, index, kind: 'h', x: cx - w / 2, y, length: w })
    }
  }
  const place = (node, cx, y) => {
    const size = sizes.get(node.id)
    const x = cx - size.w / 2
    if (size.kind === 'step') {
      boxes.push({
        id: node.id,
        x,
        y,
        w: size.w,
        h: size.h,
        kind: 'step',
        titleLines: size.titleLines,
        subLines: size.subLines,
        ownerLabel: size.ownerLabel,
      })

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
    if (size.parallel) {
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
        place(child, mid, rowY)
        edges.push({ from: `${node.id}:fork`, to: child.id, points: [[mid, forkY + BAR_HEIGHT], [mid, rowY]] })
        edges.push({ from: child.id, to: `${node.id}:join`, points: [[mid, rowY + sizes.get(child.id).h], [mid, joinY]] })
        left += w + GAP_X
      }
      slotX.forEach((x, index) => gaps.push({ parentId: node.id, index, kind: 'v', x, y: rowY, length: rowH }))

      return
    }
    let cursor = y + GROUP_HEADER + GROUP_PAD
    let previous = null
    sequenceGaps(node.id, children, cx, cursor)
    for (const child of children) {
      if (previous !== null) edges.push({ from: previous.id, to: child.id, points: [[cx, previous.bottom], [cx, cursor]] })
      place(child, cx, cursor)
      previous = { id: child.id, bottom: cursor + sizes.get(child.id).h }
      cursor += sizes.get(child.id).h + GAP_Y
    }
  }

  const widest = Math.max(...rootNodes.map(root => sizes.get(root.id).w))
  const cx = MARGIN + widest / 2
  let cursor = MARGIN
  sequenceGaps(null, rootNodes, cx, cursor)
  let previous = null
  for (const root of rootNodes) {
    if (previous !== null) edges.push({ from: previous.id, to: root.id, points: [[cx, previous.bottom], [cx, cursor]] })
    place(root, cx, cursor)
    previous = { id: root.id, bottom: cursor + sizes.get(root.id).h }
    cursor += sizes.get(root.id).h + GAP_Y
  }

  const order = { [ROOT_KEY]: rootNodes.map(root => root.id) }
  for (const [parent, list] of kids) order[parent] = list.map(child => child.id)

  return { width: widest + MARGIN * 2, height: cursor - GAP_Y + MARGIN, boxes, edges, bars, gaps, kids: order }
}

// What one wheel event does on a canvas. A pinch (the browser sets ctrlKey) or a vertical wheel zooms;
// a sideways turn pans left or right: a horizontal wheel or trackpad swipe, or Shift with a plain wheel
// (macOS turns that into deltaX already, other systems keep it in deltaY). A pan in line or page units
// (Firefox with a mouse) is scaled to pixels; zoom keeps the raw delta, as before.
// { kind: 'zoom', factor }, { kind: 'pan', dx } or { kind: 'none' } for an empty event.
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
