// Ultraplan chain discovery for the web viewer: parses docs/<slug>/TODO.md files (from the working
// tree and from git refs) into a read-only todo chain. Runs in the viewer server process only. All text
// from TODO.md is untrusted: it is clipped here and the page renders it with textContent.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const DEFAULT_MAX_BYTES = 512 * 1024
const MAX_FOLDERS = 30
const MAX_CHAINS = 20
const MAX_TODOS = 150
// Needs links across every chain of one answer. Real plans have a few hundred; the rest is dropped, flagged `truncated`.
const MAX_EDGES = 4000
const MAX_DECISIONS = 40
const MAX_BACKLOG = 60
const MAX_LOG = 150
const MAX_CAT_FILE = 20
const MAX_SESSIONS = 100
const WALK_LEVELS = 40
const GIT_TIMEOUT_MS = 2000
const GIT_MAX_BUFFER = 1024 * 1024
const REFS_TTL_MS = 5000
const MAX_BLOB_CACHE = 100
const MAX_MISS_CACHE = 5000
const MAX_REFS_CACHE = 20

const clip = (value, max) => String(value ?? '').replaceAll('\0', '').slice(0, max)
const KEYS = ['status', 'needs', 'size', 'scope', 'files', 'done when', 'verify']
const STATUS_WORD = /^(todo|in_progress|in progress|done|blocked|skipped)\b/i
// TODO.md comes from branches anyone with push access writes. Every pattern below runs in linear time
// on one long line (no two adjacent quantifiers that can match the same characters), and lines are
// cut to MAX_LINE first, so a crafted file cannot stall the viewer's event loop.
const MAX_LINE = 4000
const FIELD_LINE = /^-\s+([A-Za-z][\w -]{0,40}?)\s*:\s?(.*)$/
// A template comment is whitespace, '#', whitespace. "(#412)" has no space after '#', so it survives.
const stripComment = text => {
  const at = text.search(/\s#\s/)

  return (at === -1 ? text : text.slice(0, at)).trim()
}

const parseStatus = raw => {
  const text = raw.trim()
  const word = STATUS_WORD.exec(text)
  if (word === null) return { status: 'unknown', pr: null, date: null, reason: null }
  const status = word[1].toLowerCase().replace(' ', '_')
  // From the first '(' to the last ')' after it, or to the end when it is never closed.
  const rest = text.slice(word[0].length)
  const open = rest.indexOf('(')
  const close = rest.lastIndexOf(')')
  const inner = open === -1 ? '' : rest.slice(open + 1, close > open ? close : rest.length)
  const pr = /#(\d+)/.exec(inner)
  const date = /\d{4}-\d{2}-\d{2}/.exec(inner)

  return {
    status,
    pr: pr === null ? null : Number(pr[1]),
    date: date === null ? null : date[0],
    reason: (status === 'blocked' || status === 'skipped') && inner.trim() !== '' ? clip(inner.trim(), 300) : null,
  }
}

const resolveNeeds = (raw, selfId, ids) => {
  // "T01 (after review), T02": a parenthesised remark names no todo.
  const text = raw.replace(/\([^()]*\)/g, ' ').split('(')[0].trim()
  const out = { needs: [], needsAll: false, needsUnknown: [] }
  if (/^(none|-|)$/i.test(text)) return out
  if (/^(every other|all)\b/i.test(text)) return { ...out, needsAll: true, needs: ids.filter(id => id !== selfId) }
  const byLower = new Map(ids.map(id => [id.toLowerCase(), id]))
  for (const token of text.split(/[,\s]+/)) {
    const word = /[A-Za-z0-9](?:.*[A-Za-z0-9])?/s.exec(token)?.[0] ?? ''
    if (word === '') continue
    const id = byLower.get(word.toLowerCase())
    if (id === undefined) {
      if (out.needsUnknown.length < 20 && !out.needsUnknown.includes(clip(word, 40))) out.needsUnknown.push(clip(word, 40))
    } else if (id !== selfId && !out.needs.includes(id)) out.needs.push(id)
  }

  return out
}

// Pure: text of a TODO.md -> the chain without source, updatedAt, sessionTodo and todoSessions. Null when
// there is no `ultraplan:` header line (the file is some other doc).
export const parseUltraplan = text => {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line))
  let title = ''
  let header = null
  let statusText = ''
  let section = ''
  const goal = []
  const decisions = []
  const backlog = []
  const log = []
  const raw = []
  let todo = null
  let field = null // the field key a continuation line belongs to; '' = ignored key

  for (const line of lines) {
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading !== null && heading[1].length <= 2) {
      if (heading[1].length === 1) {
        if (title === '') title = heading[2].trim()
        continue
      }
      section = heading[2].trim().toLowerCase()
      todo = null
      field = null
      continue
    }
    if (section === '') {
      if (header === null && /^ultraplan:/i.test(line)) {
        header = Object.create(null)
        for (const part of line.split('|')) {
          const at = part.indexOf(':')
          if (at !== -1) header[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim()
        }
      } else if (statusText === '' && /^status:/i.test(line)) statusText = line.slice(line.indexOf(':') + 1).trim()
      continue
    }
    if (section === 'goal') goal.push(line)
    else if (section === 'decisions' || section === 'backlog' || section === 'log') {
      const item = /^\s*-\s(.*)$/.exec(line)?.[1].trim() ?? ''
      const list = section === 'decisions' ? decisions : section === 'backlog' ? backlog : log
      const max = section === 'decisions' ? MAX_DECISIONS : section === 'backlog' ? MAX_BACKLOG : MAX_LOG
      if (item !== '' && list.length < max) list.push(clip(item, 400))
    } else if (section === 'todos') {
      const head = /^###\s+(\S+)\s*(.*)$/.exec(line)
      if (head !== null) {
        field = null
        todo = null
        if (raw.length < MAX_TODOS && !raw.some(item => item.id === clip(head[1], 40))) {
          todo = { id: clip(head[1], 40), title: clip(head[2].trim(), 200), fields: {} }
          raw.push(todo)
        }
        continue
      }
      if (todo === null) continue
      const key = FIELD_LINE.exec(line)
      if (key !== null) {
        const name = key[1].toLowerCase()
        if (KEYS.includes(name)) {
          field = name
          if (todo.fields[name] === undefined) todo.fields[name] = [stripComment(key[2])]
        } else field = ''
      } else if (field && line.trim() !== '') todo.fields[field]?.push(line.replace(/^\s+/, ''))
    }
  }
  if (header === null) return null

  const ids = raw.map(item => item.id)
  const todos = raw.map(item => {
    const f = item.fields
    const join = name => clip((f[name] ?? []).join('\n').trim(), 2000)
    const statusRaw = (f.status ?? [''])[0]

    return {
      id: item.id,
      title: item.title,
      ...parseStatus(statusRaw),
      statusText: clip(statusRaw, 200),
      // A needs list can continue on indented lines ("- needs:" then "  - T01" bullets).
      ...resolveNeeds((f.needs ?? ['none']).map(stripComment).join(' '), item.id, ids),
      size: clip(((f.size ?? [''])[0].split(/\s+/)[0] ?? '').toUpperCase(), 8),
      scope: join('scope'),
      files: join('files'),
      doneWhen: join('done when'),
      verify: join('verify'),
    }
  })

  const settled = new Set(todos.filter(t => t.status === 'done' || t.status === 'skipped').map(t => t.id))
  const statusWord = statusText.trim().toUpperCase()

  return {
    slug: clip(header.ultraplan ?? '', 64),
    title: clip(title, 200),
    branch: clip(header.branch ?? '', 200),
    base: clip(header.base ?? '', 200),
    tag: clip(header.tag ?? '', 200),
    created: clip(header.created ?? '', 40),
    status: statusWord.startsWith('ACTIVE') ? 'active' : statusWord.startsWith('COMPLETE') ? 'complete' : 'unknown',
    statusText: clip(statusText, 200),
    goal: clip(goal.join('\n').trim(), 2000),
    decisions,
    todos,
    backlog,
    log,
    progress: {
      done: todos.filter(t => t.status === 'done').length,
      skipped: todos.filter(t => t.status === 'skipped').length,
      total: todos.length,
    },
    current: todos.filter(t => t.status === 'in_progress').map(t => t.id),
    ready: todos.filter(t => t.status === 'todo' && t.needs.every(id => settled.has(id))).map(t => t.id),
  }
}

const readSmall = file => {
  try {
    return fs.readFileSync(file, 'utf8').slice(0, 4096)
  } catch {
    return null
  }
}

const realOf = file => {
  try {
    return fs.realpathSync(file)
  } catch {
    return null
  }
}

// fs only: the working-tree root above `cwd`, its git dir, the common git dir and the HEAD branch.
export const gitInfoOf = cwd => {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null
  let dir = realOf(cwd)
  for (let level = 0; dir !== null && level < WALK_LEVELS; level++) {
    const dotGit = path.join(dir, '.git')
    let stat = null
    try {
      stat = fs.lstatSync(dotGit)
    } catch {
      stat = null
    }
    if (stat !== null) {
      let gitDir = null
      if (stat.isDirectory()) gitDir = dotGit
      else if (stat.isFile()) {
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dotGit) ?? '')
        if (match !== null) gitDir = path.resolve(dir, match[1])
      }
      if (gitDir === null) return null
      const commonRaw = readSmall(path.join(gitDir, 'commondir'))?.trim()
      const commonDir = realOf(commonRaw ? path.resolve(gitDir, commonRaw) : gitDir)
      if (commonDir === null) return null
      const head = /^ref:\s*refs\/heads\/(\S+)\s*$/m.exec(readSmall(path.join(gitDir, 'HEAD')) ?? '')

      return { root: dir, gitDir, commonDir, branch: head === null ? null : clip(head[1], 200) }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }

  return null
}

// `feat/<slug>-<id>` or a worktree folder `<slug>-<id>` maps to todo <id> of the chain, never by title.
export const todoOfBranch = (chain, branch, rootName) => {
  const candidates = []
  if (typeof branch === 'string') candidates.push(branch.toLowerCase())
  if (typeof rootName === 'string') candidates.push(rootName.toLowerCase())
  for (const todo of chain.todos) {
    const suffix = `${chain.slug}-${todo.id.toLowerCase()}`
    if (candidates.some(name => name === `feat/${suffix}` || name === suffix)) return todo.id
  }

  return null
}

const defaultRun = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        // The repo is untrusted: a partial clone's config can make cat-file lazily fetch a missing object
        // through a repo-configured core.sshCommand. Refuse every transport and keep git from spawning
        // anything else it does not need.
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_PAGER: 'cat',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    )
  })

// Caps keep the long-lived viewer process from growing with every commit it sees.
const blobCache = new Map()
// Blobs with no plan at that path, kept apart so a crowd of misses cannot evict found chains or one another.
const missCache = new Map()
const refsCache = new Map()
// Tests reset the caches to see a ref change at once; the server lives with the 5 s refs TTL.
export const clearChainCaches = () => {
  blobCache.clear()
  missCache.clear()
  refsCache.clear()
}
const remember = (map, key, value, cap) => {
  map.delete(key)
  map.set(key, value)
  while (map.size > cap) map.delete(map.keys().next().value)
}

const workingTreeChains = (info, maxBytes) => {
  const docs = path.join(info.root, 'docs')
  const docsReal = realOf(docs)
  if (docsReal === null) return []
  const rootReal = realOf(info.root)
  let names = []
  try {
    names = fs
      .readdirSync(docs)
      .filter(name => SLUG.test(name))
      .sort()
      .slice(0, MAX_FOLDERS)
  } catch {
    return []
  }
  const found = []
  for (const slug of names) {
    const file = path.join(docs, slug, 'TODO.md')
    try {
      const real = realOf(file)
      if (real === null || rootReal === null || !real.startsWith(rootReal + path.sep)) continue
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > maxBytes) continue
      const chain = parseUltraplan(fs.readFileSync(file, 'utf8'))
      if (chain === null) continue
      found.push({ ...chain, slug, source: { kind: 'file', label: `docs/${slug}/TODO.md` }, updatedAt: Math.round(stat.mtimeMs) })
    } catch {
      continue
    }
  }

  return found
}

const refsOf = async (root, run) => {
  const hit = refsCache.get(root)
  if (hit !== undefined && Date.now() - hit.at < REFS_TTL_MS) return hit.refs
  let refs = []
  try {
    const out = await run('git', [
      '-C',
      root,
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(committerdate:unix)',
      'refs/remotes/origin/feat',
      'refs/heads/feat',
    ])
    refs = out
      .split('\n')
      .map(line => line.split('\t'))
      .map(([name, oid, time]) => {
        const match = /^refs\/(remotes\/origin|heads)\/feat\/([^/]+)$/.exec(name ?? '')

        return match !== null && SLUG.test(match[2]) && /^[0-9a-f]{40,64}$/.test(oid ?? '')
          ? { slug: match[2], oid, remote: match[1] !== 'heads', label: `${match[1] === 'heads' ? '' : 'origin/'}feat/${match[2]}`, time: Number(time) * 1000 || 0 }
          : null
      })
      .filter(ref => ref !== null)
  } catch {
    refs = []
  }
  remember(refsCache, root, { at: Date.now(), refs }, MAX_REFS_CACHE)

  return refs
}

const gitChains = async (info, skip, run, maxBytes) => {
  const refs = await refsOf(info.root, run)
  const bySlug = new Map()
  for (const ref of refs) {
    if (skip.has(ref.slug)) continue
    const list = bySlug.get(ref.slug) ?? []
    list.push(ref)
    bySlug.set(ref.slug, list)
  }
  // Remote first. Slugs that extend another slug are likely per-todo branches, so they go last and
  // cannot starve real features of the cat-file budget. Within each group the newest ref comes first, so
  // a recent feature is read before the budget runs out on old ones.
  const slugs = [...bySlug.keys()]
  const isChild = slug => slugs.some(other => other !== slug && slug.startsWith(`${other}-`))
  const newest = new Map(slugs.map(slug => [slug, Math.max(...bySlug.get(slug).map(ref => ref.time))]))
  slugs.sort((a, b) => Number(isChild(a)) - Number(isChild(b)) || newest.get(b) - newest.get(a) || (a < b ? -1 : 1))
  let spawns = 0
  const found = []
  for (const slug of slugs) {
    const candidates = bySlug.get(slug).sort((a, b) => Number(b.remote) - Number(a.remote))
    for (const ref of candidates) {
      const key = `${ref.oid}:docs/${slug}/TODO.md`
      // The caches hold the parsed chain (blobCache) or a miss (missCache: no plan at that path), never the
      // raw text: the key names an immutable blob, so the parse is done once, and the caches stay small.
      let chain = missCache.has(key) ? null : blobCache.get(key)
      // A hit renews its place, so a live chain is not the oldest entry when the cache fills.
      if (chain) remember(blobCache, key, chain, MAX_BLOB_CACHE)
      if (chain === undefined) {
        if (spawns >= MAX_CAT_FILE) break
        spawns += 1
        let text = null
        let lasting = true
        try {
          text = await run('git', ['-C', info.root, 'cat-file', 'blob', key])
        } catch (error) {
          // Lasting answers: git exited with a status (a missing path is 128) or the blob is over the buffer
          // (it would be re-read every poll). A timeout, a killed git or a spawn error (EMFILE, EAGAIN) is
          // tried again.
          lasting = typeof error?.code === 'number' || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        }
        chain = text === null || text.length > maxBytes ? null : parseUltraplan(text)
        if (lasting) {
          if (chain === null) remember(missCache, key, true, MAX_MISS_CACHE)
          else remember(blobCache, key, chain, MAX_BLOB_CACHE)
        }
      }
      if (chain === null) continue
      found.push({ ...chain, slug, source: { kind: 'git', label: ref.label }, updatedAt: ref.time })
      break
    }
  }

  return found
}

const ORDER = { active: 0, unknown: 1, complete: 2 }

// Reads every ultraplan chain the session's repo holds and maps live sessions onto todos. Never throws
// for a bad cwd or a missing git binary; those give an empty answer or fewer chains.
export const readChains = async ({ cwd, sessions = [], run = defaultRun, maxBytes = DEFAULT_MAX_BYTES, maxEdges = MAX_EDGES } = {}) => {
  const info = gitInfoOf(cwd)
  if (info === null) return { repo: null, branch: null, chains: [] }
  // The feature branch is the source of truth (the ultraplan /implement skill reads TODO.md from
  // origin/feat/<slug>): a per-todo checkout holds a copy that is stale for every other todo. The
  // working-tree file counts only when no feat/<slug> ref holds the plan, e.g. once it has landed.
  const fromGit = await gitChains(info, new Set(), run, maxBytes)
  const inGit = new Set(fromGit.map(chain => chain.slug))
  const files = workingTreeChains(info, maxBytes).filter(chain => !inGit.has(chain.slug))
  const ordered = [...fromGit, ...files].sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  // Whole chains are kept in order until the edge budget is spent; the first one is always kept.
  const chains = []
  let edges = 0
  for (const chain of ordered.slice(0, MAX_CHAINS)) {
    edges += chain.todos.reduce((sum, todo) => sum + todo.needs.length, 0)
    if (chains.length > 0 && edges > maxEdges) break
    chains.push(chain)
  }
  const truncated = chains.length < ordered.length

  const rootName = path.basename(info.root)
  const infos = new Map()
  const live = []
  for (const session of sessions.slice(0, MAX_SESSIONS)) {
    if (session?.state !== 'live' || typeof session.sessionId !== 'string') continue
    if (!infos.has(session.cwd)) infos.set(session.cwd, gitInfoOf(session.cwd))
    const other = infos.get(session.cwd)
    if (other !== null && other.commonDir === info.commonDir) live.push({ id: session.sessionId, branch: other.branch, rootName: path.basename(other.root) })
  }
  for (const chain of chains) {
    chain.sessionTodo = todoOfBranch(chain, info.branch, rootName)
    // Todo ids come from the file, so they are grouped in a Map: a plain object would answer
    // "constructor" from its prototype. fromEntries makes own properties only.
    const byTodo = new Map()
    for (const entry of live) {
      const id = todoOfBranch(chain, entry.branch, entry.rootName)
      if (id !== null) byTodo.set(id, [...(byTodo.get(id) ?? []), entry.id])
    }
    chain.todoSessions = Object.fromEntries(byTodo)
  }

  return { repo: info.root, branch: info.branch, chains, ...(truncated ? { truncated: true } : {}) }
}
