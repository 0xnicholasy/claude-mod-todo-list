// Model-supplied text goes through clean() before it reaches state or the terminal.
// Control characters (including ESC, so an escape sequence cannot reach the terminal)
// become spaces; bidi and zero-width characters are dropped.
// Zero-width, bidi, soft-hyphen, word-joiner and tag characters: dropped, so a title cannot hide text.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu

export const clean = (s: string): string =>
  s
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim()

// Like clean, but keeps line breaks (at most one blank line in a row) for multi-line text such as
// a step's how-to.
export const cleanBlock = (s: string): string =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
