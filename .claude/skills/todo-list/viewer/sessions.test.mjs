import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  defaultSession,
  listedSessions,
  resumeCommand,
  SESSION_PALETTE,
  sessionColor,
  sessionLabel,
  sessionLink,
  shortId,
} from './sessions.mjs'

test('sessionColor is deterministic and a #rrggbb string', () => {
  assert.equal(sessionColor('abc123'), sessionColor('abc123'))
  assert.match(sessionColor('abc123'), /^#[0-9a-f]{6}$/)
  assert.match(sessionColor(''), /^#[0-9a-f]{6}$/)
  assert.equal(sessionColor('abc123', true), sessionColor('abc123', true))
})

const hueOf = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b)
  const delta = max - Math.min(r, g, b)
  if (delta === 0) return 0
  const hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4

  return (hue * 60 + 360) % 360
}

const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255

    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })

  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)

  return (hi + 0.05) / (lo + 0.05)
}

// A small palette collides by design; the session name and short id still tell sessions apart.
test('every colour comes from the palette and the ids use a spread of it', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `id-${i}`)
  for (const dark of [false, true]) {
    const allowed = new Set(SESSION_PALETTE.map(tone => (dark ? tone.dark : tone.light)))
    const used = new Set(ids.map(id => sessionColor(id, dark)))
    for (const colour of used) assert.ok(allowed.has(colour), `${colour} is not in the palette`)
    assert.ok(used.size >= 10, `only ${used.size} palette entries used`)
  }
})

test('no palette colour is purple, violet or magenta', () => {
  for (const tone of SESSION_PALETTE) {
    for (const colour of [tone.light, tone.dark]) {
      const hue = hueOf(colour)
      assert.ok(hue < 255 || hue > 335, `${colour} has hue ${hue}`)
    }
  }
})

test('dark variants read on the dark canvas and light variants on white', () => {
  for (const tone of SESSION_PALETTE) {
    assert.ok(contrast(tone.dark, '#0e0e10') >= 4.5, `${tone.dark} contrast ${contrast(tone.dark, '#0e0e10')}`)
    assert.ok(contrast(tone.light, '#ffffff') >= 3, `${tone.light} contrast ${contrast(tone.light, '#ffffff')}`)
  }
})

test('shortId is the first 8 characters', () => {
  assert.equal(shortId('0123456789abcdef'), '01234567')
  assert.equal(shortId('abc'), 'abc')
})

test('sessionLabel prefers the name, then the project, then the short id', () => {
  assert.equal(sessionLabel({ sessionId: '0123456789', name: 'Fix login', project: 'app' }), 'Fix login')
  assert.equal(sessionLabel({ sessionId: '0123456789', name: '', project: 'app' }), 'app')
  assert.equal(sessionLabel({ sessionId: '0123456789', name: '  ', project: '' }), '01234567')
  assert.equal(sessionLabel({ sessionId: '0123456789' }), '01234567')
})

test('sessionLink encodes the id and never carries a login code', () => {
  assert.equal(sessionLink('http://127.0.0.1:5000', 'a b/c'), 'http://127.0.0.1:5000/#a%20b%2Fc')
  assert.ok(!sessionLink('http://127.0.0.1:5000', 'abc').includes('?c='))
})

test('resumeCommand names the session id', () => {
  assert.equal(resumeCommand('abc-123'), 'claude --resume abc-123')
})

const fleet = [
  { sessionId: 'live-1', state: 'live' },
  { sessionId: 'live-2', state: 'live' },
  { sessionId: 'quiet', state: 'inactive' },
  { sessionId: 'done', state: 'ended' },
]
const ids = list => list.map(session => session.sessionId)

test('listedSessions hides inactive and ended sessions until asked', () => {
  const { shown, hidden, more } = listedSessions(fleet, false, '')
  assert.deepEqual(ids(shown), ['live-1', 'live-2'])
  assert.equal(hidden, 2)
  assert.equal(more, 2)
  const all = listedSessions(fleet, true, '')
  assert.deepEqual(ids(all.shown), ['live-1', 'live-2', 'quiet', 'done'])
  assert.equal(all.hidden, 2)
  assert.equal(all.more, 0)
})

test('listedSessions keeps the open session listed even when it is not live', () => {
  const open = listedSessions(fleet, false, 'done')
  assert.deepEqual(ids(open.shown), ['live-1', 'live-2', 'done'])
  assert.equal(open.hidden, 2)
  assert.equal(open.more, 1)
})

test('listedSessions with nothing live shows nothing and counts the rest', () => {
  const quiet = fleet.filter(session => session.state !== 'live')
  assert.deepEqual(listedSessions(quiet, false, ''), { shown: [], hidden: 2, more: 2 })
  assert.deepEqual(listedSessions([], false, ''), { shown: [], hidden: 0, more: 0 })
})

test('defaultSession is the first live session, never an inactive or ended one', () => {
  assert.equal(defaultSession(fleet)?.sessionId, 'live-1')
  assert.equal(defaultSession(fleet.slice(2)), undefined)
  assert.equal(defaultSession([]), undefined)
})
