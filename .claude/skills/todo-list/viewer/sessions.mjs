// Pure helpers for naming and colouring sessions in the page. No DOM; the page imports this file.

const GOLDEN_ANGLE = 137.50776405003785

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
export const sessionColor = sessionId => hslToHex(((hashOf(String(sessionId)) % 4096) * GOLDEN_ANGLE) % 360, 65, 52)

export const shortId = sessionId => String(sessionId).slice(0, 8)

const text = value => (typeof value === 'string' ? value.trim() : '')

// The name the person sees for a session: its title, else its project folder, else the short id.
export const sessionLabel = session => text(session?.name) || text(session?.project) || shortId(session?.sessionId ?? '')

// The address of one session in the page. Never carries the login `?c=` code.
export const sessionLink = (origin, sessionId) => `${origin}/#${encodeURIComponent(sessionId)}`

export const resumeCommand = sessionId => `claude --resume ${sessionId}`
