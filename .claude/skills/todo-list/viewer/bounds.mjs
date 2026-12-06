// Keeps the drawing inside the canvas. `view` is {x, y, k}, `content` the layout size, `area` the usable
// rectangle in screen px: `width` wide from `left` (default 0), vertically from `top` to `bottom` (the
// composer reserve and the padding are already taken off by the caller).
const clampAxis = (pos, size, start, end) => {
  const room = end - start
  // Smaller than the room: centred, so there is nothing to pan. Larger: an edge may reach the area edge
  // but never come inside it, so every part stays reachable.
  if (size <= room) return start + (room - size) / 2

  return Math.min(start, Math.max(end - size, pos))
}

export const clampView = (view, content, area) => {
  const left = area.left ?? 0

  return {
    ...view,
    x: clampAxis(view.x, content.width * view.k, left, left + area.width),
    y: clampAxis(view.y, content.height * view.k, area.top, area.bottom),
  }
}
