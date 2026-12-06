// Pure helpers for naming and colouring sessions in the page. No DOM; the page imports this file.

// FNV-1a, 32 bit, over the UTF-16 code units of the id.
const hashOf = text => {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return hash >>> 0
}

const hslToHex = (hue, saturation, lightness) => {
  const s = saturation / 100
  const l = lightness / 100
  const a = s * Math.min(l, 1 - l)
  const channel = n => {
    const k = (n + hue / 30) % 12
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))

    return Math.round(value * 255).toString(16).padStart(2, '0')
  }

  return `#${channel(0)}${channel(8)}${channel(4)}`
}

// A stable colour per session id, as #rrggbb. The hash picks a step of golden-angle size around the
// wheel, so ids that hash close together still land far apart. Saturation and lightness are fixed
// so the colour reads as a stripe or dot on a light and on a dark background.
// Muted tones, none between violet and magenta (hue 255-335), which look loud on the dark canvas.
// [hue, light saturation, light lightness, dark saturation, dark lightness]: light reads on white, dark on #0e0e10.
const TONES = [
  [14, 52, 42, 46, 66],
  [30, 62, 38, 50, 64],
  [44, 66, 36, 48, 62],
  [70, 46, 34, 38, 62],
  [100, 36, 36, 36, 64],
  [140, 42, 33, 38, 63],
  [172, 55, 30, 42, 62],
  [190, 62, 32, 46, 64],
  [204, 58, 40, 50, 68],
  [216, 42, 44, 46, 70],
  [226, 24, 44, 28, 68],
  [348, 48, 46, 46, 70],
]

export const SESSION_PALETTE = TONES.map(([hue, lightSat, lightL, darkSat, darkL]) => ({
  light: hslToHex(hue, lightSat, lightL),
  dark: hslToHex(hue, darkSat, darkL),
}))

export const sessionColor = (sessionId, dark = false) => {
  const tone = SESSION_PALETTE[hashOf(String(sessionId)) % SESSION_PALETTE.length]

  return dark ? tone.dark : tone.light
}

export const shortId = sessionId => String(sessionId).slice(0, 8)

const text = value => (typeof value === 'string' ? value.trim() : '')

// The name the person sees for a session: its title, else its project folder, else the short id.
export const sessionLabel = session => text(session?.name) || text(session?.project) || shortId(session?.sessionId ?? '')

// The address of one session in the page. Never carries the login `?c=` code.
export const sessionLink = (origin, sessionId) => `${origin}/#${encodeURIComponent(sessionId)}`

export const resumeCommand = sessionId => `claude --resume ${sessionId}`
