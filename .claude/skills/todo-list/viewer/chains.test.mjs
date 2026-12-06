import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { clearChainCaches, gitInfoOf, parseUltraplan, readChains, todoOfBranch } from './chains.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const temp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)))
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString()

const FIXTURE = `# Demo feature

ultraplan: demo | branch: feat/demo | base: main | tag: pre-demo-main | created: 2026-12-01
Status: ACTIVE
Progress: 0/9 done

## Goal
Make the demo work.
- second line

## Decisions
- D1 Land once (owner, 2026-12-01)

## Todos

### T01 First thing
- status: done (#26, 2026-10-08)
- needs: none             # one of: none, ids
- size: S                 # S <= half a day
- scope: do it
  - continuation bullet
- files: a.ts
- bogus: ignored
  still ignored
- done when: works
- verify: npm test

### T02 Second
- status: in_progress (#412)
- needs: T01
- size: m

### T03 Third
- status: blocked (waiting on owner)
- needs: T01, T99

### T04 Fourth
- status: skipped (not needed)
- needs: none

### T05 Fifth
- status: todo
- needs: T01 T04

### T06 Sixth
- status: todo
- needs: T07

### T07 Seventh
- status: todo
- needs: T06

### T08 Eighth
- status: weird
- needs: T08

### TZZ Cleanup
- status: todo
- needs: Every other todo

## Backlog
- later thing

## Log
- 2026-12-01 T01 #26 landed
`

test('parser reads the synthetic fixture: statuses, pr, date, reason, needs, comments, continuations', () => {
  const chain = parseUltraplan(FIXTURE)
  const byId = Object.fromEntries(chain.todos.map(t => [t.id, t]))
  assert.equal(chain.slug, 'demo')
  assert.equal(chain.title, 'Demo feature')
  assert.equal(chain.status, 'active')
  assert.equal(chain.branch, 'feat/demo')
  assert.equal(chain.goal, 'Make the demo work.\n- second line')
  assert.deepEqual(chain.decisions, ['D1 Land once (owner, 2026-12-01)'])
  assert.deepEqual(chain.backlog, ['later thing'])
  assert.deepEqual(chain.log, ['2026-12-01 T01 #26 landed'])
  assert.equal(byId.T01.status, 'done')
  assert.equal(byId.T01.pr, 26)
  assert.equal(byId.T01.date, '2026-10-08')
  assert.equal(byId.T01.statusText, 'done (#26, 2026-10-08)')
  assert.deepEqual(byId.T01.needs, [])
  assert.equal(byId.T01.size, 'S')
  assert.equal(byId.T01.scope, 'do it\n- continuation bullet')
  assert.equal(byId.T01.files, 'a.ts')
  assert.equal(byId.T01.doneWhen, 'works')
  assert.equal(byId.T02.status, 'in_progress')
  assert.equal(byId.T02.pr, 412)
  assert.equal(byId.T02.size, 'M')
  assert.equal(byId.T03.status, 'blocked')
  assert.equal(byId.T03.reason, 'waiting on owner')
  assert.deepEqual(byId.T03.needs, ['T01'])
  assert.deepEqual(byId.T03.needsUnknown, ['T99'])
  assert.equal(byId.T04.reason, 'not needed')
  assert.deepEqual(byId.T05.needs, ['T01', 'T04'])
  assert.equal(byId.T08.status, 'unknown')
  assert.deepEqual(byId.T08.needs, [])
  assert.equal(byId.TZZ.needsAll, true)
  assert.equal(byId.TZZ.needs.length, chain.todos.length - 1)
})

test('progress, current and ready are computed from the todos, not the Progress line', () => {
  const chain = parseUltraplan(FIXTURE)
  assert.deepEqual(chain.progress, { done: 1, skipped: 1, total: 9 })
  assert.deepEqual(chain.current, ['T02'])
  // T06/T07 wait on each other (a cycle); T03 is blocked; TZZ waits on all.
  assert.deepEqual(chain.ready, ['T05'])
})

test('a file without an ultraplan header is not a chain', () => {
  assert.equal(parseUltraplan('# Notes\n\n## Todos\n\n### T01 x\n- status: todo\n'), null)
  assert.equal(parseUltraplan(''), null)
})

test('the two real plans parse', () => {
  const harden = parseUltraplan(fs.readFileSync(path.join(repoRoot, 'docs/harden-concurrency/TODO.md'), 'utf8'))
  const tree = parseUltraplan(fs.readFileSync(path.join(repoRoot, 'docs/plan-tree/TODO.md'), 'utf8'))
  for (const chain of [harden, tree]) {
    assert.equal(chain.status, 'complete')
    assert.ok(chain.todos.length > 5)
    assert.equal(chain.progress.total, chain.todos.length)
    assert.equal(chain.progress.done + chain.progress.skipped, chain.todos.length)
    assert.deepEqual(chain.current, [])
    const last = chain.todos.at(-1)
    assert.equal(last.needsAll, true)
    assert.equal(last.needs.length, chain.todos.length - 1)
    assert.equal(last.needsUnknown.length, 0)
  }
  assert.equal(harden.slug, 'harden-concurrency')
  assert.equal(tree.slug, 'plan-tree')
})

test('limits: 150 todos max, long text clipped', () => {
  const many = Array.from({ length: 200 }, (_, i) => `### T${i}\n- status: todo\n- scope: ${'x'.repeat(5000)}\n`).join('\n')
  const chain = parseUltraplan(`# t\n\nultraplan: big\n\n## Todos\n\n${many}`)
  assert.equal(chain.todos.length, 150)
  assert.equal(chain.todos[0].scope.length, 2000)
})

test('todoOfBranch maps feat/<slug>-<id> and the worktree folder, never anything else', () => {
  const chain = parseUltraplan(FIXTURE)
  assert.equal(todoOfBranch(chain, 'feat/demo-t02', 'x'), 'T02')
  assert.equal(todoOfBranch(chain, 'main', 'demo-tzz'), 'TZZ')
  assert.equal(todoOfBranch(chain, 'feat/demo', 'demo'), null)
  assert.equal(todoOfBranch(chain, null, null), null)
  assert.equal(todoOfBranch(chain, 'feat/other-t02', 'other'), null)
})

const makeRepo = () => {
  const root = temp('chains-repo-')
  git(root, 'init', '-b', 'main')
  fs.writeFileSync(path.join(root, 'README.md'), 'x')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'init')
  git(root, 'switch', '-c', 'feat/demo')
  fs.mkdirSync(path.join(root, 'docs/demo'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs/demo/TODO.md'), FIXTURE)
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'plan')
  git(root, 'switch', 'main')
  fs.rmSync(path.join(root, 'docs'), { recursive: true, force: true })

  return root
}

test('discovery: a plan only in a branch ref is a git source, a working-tree file is a file source', async () => {
  const root = makeRepo()
  const viaGit = await readChains({ cwd: root, sessions: [] })
  assert.equal(viaGit.repo, root)
  assert.equal(viaGit.branch, 'main')
  assert.equal(viaGit.chains.length, 1)
  assert.deepEqual(viaGit.chains[0].source, { kind: 'git', label: 'feat/demo' })
  assert.equal(viaGit.chains[0].slug, 'demo')
  assert.ok(viaGit.chains[0].updatedAt > 0)

  const other = temp('chains-repo-')
  git(other, 'init', '-b', 'main')
  fs.mkdirSync(path.join(other, 'docs/demo'), { recursive: true })
  fs.writeFileSync(path.join(other, 'docs/demo/TODO.md'), FIXTURE)
  const viaFile = await readChains({ cwd: path.join(other, 'docs'), sessions: [] })
  assert.deepEqual(viaFile.chains[0].source, { kind: 'file', label: 'docs/demo/TODO.md' })
  assert.equal(viaFile.chains[0].sessionTodo, null)
})

test('chains past the edge budget are dropped whole, the first is kept, and the answer says truncated', async () => {
  const root = temp('chains-repo-')
  git(root, 'init', '-b', 'main')
  for (const slug of ['a', 'b', 'c']) {
    fs.mkdirSync(path.join(root, 'docs', slug), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs', slug, 'TODO.md'), FIXTURE)
  }
  const all = await readChains({ cwd: root, sessions: [] })
  assert.deepEqual(all.chains.map(chain => chain.slug), ['a', 'b', 'c'])
  assert.equal(all.truncated, undefined)
  const each = all.chains[0].todos.reduce((sum, todo) => sum + todo.needs.length, 0)
  assert.ok(each > 0)
  const capped = await readChains({ cwd: root, sessions: [], maxEdges: each * 2 })
  assert.deepEqual(capped.chains.map(chain => chain.slug), ['a', 'b'])
  assert.equal(capped.truncated, true)
  assert.deepEqual((await readChains({ cwd: root, sessions: [], maxEdges: 0 })).chains.map(chain => chain.slug), ['a'])
  fs.rmSync(root, { recursive: true, force: true })
})

test('the feat/<slug> ref wins over a working-tree copy, which counts only without a ref', async () => {
  const root = makeRepo()
  git(root, 'switch', '-c', 'feat/demo-t01', 'feat/demo')
  // The per-todo checkout marks its own todo done before the PR merges; the feature branch has not.
  const file = path.join(root, 'docs/demo/TODO.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^### T01 .*\n- status: .*$/m, match => match.replace(/status: .*$/, 'status: done (#9, 2026-12-06)')))
  const fromRef = (await readChains({ cwd: root, sessions: [] })).chains[0]
  assert.equal(fromRef.source.kind, 'git')
  assert.notEqual(fromRef.todos.find(todo => todo.id === 'T01').statusText, 'done (#9, 2026-12-06)')
  // No ref holds the plan any more (the feature landed and its branch is gone): the file is shown.
  git(root, 'branch', '-D', 'feat/demo')
  clearChainCaches()
  const fromFile = (await readChains({ cwd: root, sessions: [] })).chains[0]
  assert.equal(fromFile.source.kind, 'file')
  assert.equal(fromFile.todos.find(todo => todo.id === 'T01').statusText, 'done (#9, 2026-12-06)')
})

test('a git failure or a stubbed run gives no git chains and no error', async () => {
  const root = makeRepo()
  const result = await readChains({ cwd: root, sessions: [], run: async () => { throw new Error('no git') } })
  assert.deepEqual(result.chains, [])
  assert.equal(result.repo, root)
})

test('a symlinked TODO.md that points outside the repo is refused', async () => {
  const outside = temp('chains-out-')
  fs.writeFileSync(path.join(outside, 'TODO.md'), FIXTURE)
  const root = temp('chains-repo-')
  git(root, 'init', '-b', 'main')
  fs.mkdirSync(path.join(root, 'docs/demo'), { recursive: true })
  fs.symlinkSync(path.join(outside, 'TODO.md'), path.join(root, 'docs/demo/TODO.md'))
  assert.deepEqual((await readChains({ cwd: root, sessions: [] })).chains, [])
  // A symlinked folder is refused the same way.
  const root2 = temp('chains-repo-')
  git(root2, 'init', '-b', 'main')
  fs.mkdirSync(path.join(root2, 'docs'))
  fs.mkdirSync(path.join(outside, 'demo'))
  fs.writeFileSync(path.join(outside, 'demo/TODO.md'), FIXTURE)
  fs.symlinkSync(path.join(outside, 'demo'), path.join(root2, 'docs/demo'))
  assert.deepEqual((await readChains({ cwd: root2, sessions: [] })).chains, [])
})

test('no repo, a relative cwd or a missing cwd gives the empty answer', async () => {
  const empty = { repo: null, branch: null, chains: [] }
  assert.deepEqual(await readChains({ cwd: temp('chains-none-'), sessions: [] }), empty)
  assert.deepEqual(await readChains({ cwd: 'relative/path', sessions: [] }), empty)
  assert.deepEqual(await readChains({ cwd: undefined, sessions: [] }), empty)
})

test('a linked worktree (.git file) is found; its branch maps to a todo and live sessions group by todo', async () => {
  const root = makeRepo()
  const wt = path.join(temp('chains-wt-'), 'demo-t02')
  git(root, 'worktree', 'add', '-b', 'feat/demo-t02', wt, 'feat/demo')
  assert.ok(fs.lstatSync(path.join(wt, '.git')).isFile())
  const info = gitInfoOf(path.join(wt, 'docs'))
  assert.equal(info.root, fs.realpathSync(wt))
  assert.equal(info.branch, 'feat/demo-t02')
  assert.equal(info.commonDir, fs.realpathSync(path.join(root, '.git')))

  const sessions = [
    { sessionId: 'mine', cwd: wt, state: 'live' },
    { sessionId: 'main-one', cwd: root, state: 'live' },
    { sessionId: 'old', cwd: wt, state: 'inactive' },
    { sessionId: 'elsewhere', cwd: temp('chains-none-'), state: 'live' },
  ]
  const result = await readChains({ cwd: wt, sessions, sessionId: 'mine' })
  assert.equal(result.branch, 'feat/demo-t02')
  const chain = result.chains[0]
  // feat/demo holds the plan, so the worktree's own copy is not what is shown.
  assert.deepEqual(chain.source, { kind: 'git', label: 'feat/demo' })
  assert.equal(chain.sessionTodo, 'T02')
  assert.deepEqual(chain.todoSessions, { T02: ['mine'] })
})

test('gitInfoOf reads a detached HEAD as null branch', () => {
  const root = makeRepo()
  git(root, 'switch', '--detach')
  assert.equal(gitInfoOf(root).branch, null)
})

test('hostile lines parse in linear time, at the full file size the viewer accepts', () => {
  // Lines are cut to 4000 characters, so the worst case is a 512 KB file of 4000-character lines.
  // The old patterns took about 1.8 s on such a file (field and log shapes); linear ones take ms.
  const L = 4000
  const fill = line => Array.from({ length: Math.floor((512 * 1024) / (L + 1)) }, () => line)
  const files = [
    ['ultraplan: x', '## Todos', '### T01 a', ...fill(`- status: todo${' '.repeat(L - 15)}x`)],
    ['ultraplan: x', '## Todos', '### T01 a', ...fill(`- a${' '.repeat(L - 3)}`)],
    ['ultraplan: x', '## Todos', '### T01 a', ...fill(`- status: todo ${'('.repeat(L - 15)}`)],
    ['ultraplan: x', '## Todos', '### T01 a', ...fill(`- needs: ${'!'.repeat(L - 10)}a`)],
    ['ultraplan: x', '## Log', ...fill(`- ${' '.repeat(L - 2)}`)],
  ]
  for (const lines of files) {
    const started = performance.now()
    parseUltraplan(lines.join('\n'))
    const took = performance.now() - started
    assert.ok(took < 400, `${lines.at(-1).slice(0, 12)}...: ${took.toFixed(0)} ms`)
  }
  // One line far over the cap still parses and keeps its meaning.
  const chain = parseUltraplan(['ultraplan: x', '## Todos', '### T01 a', `- status: todo${' '.repeat(200_000)}x`, '## Log', `- ${' '.repeat(200_000)}`].join('\n'))
  assert.equal(chain.todos[0].status, 'todo')
  assert.deepEqual(chain.log, [])
})

test('a status reason keeps its first "(" to last ")" span; comments still strip', () => {
  const chain = parseUltraplan(['ultraplan: x', '## Todos', '### T01 a', '- status: blocked (needs (a) and b) # why', '- needs: T09, (T01)  # c'].join('\n'))
  assert.equal(chain.todos[0].reason, 'needs (a) and b')
  assert.deepEqual(chain.todos[0].needsUnknown, ['T09'])
})

test('a todo named "constructor" with a live session on it does not break the answer', async () => {
  clearChainCaches()
  const root = temp('chains-proto-')
  git(root, 'init', '-b', 'main')
  fs.mkdirSync(path.join(root, 'docs/x'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs/x/TODO.md'), ['# X', 'ultraplan: x', '## Todos', '### constructor a', '- status: todo', '### __proto__ b', '- status: todo'].join('\n'))
  const wt = path.join(temp('chains-proto-wt-'), 'x-constructor')
  fs.writeFileSync(path.join(root, 'README.md'), 'x')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'init')
  git(root, 'worktree', 'add', '-b', 'feat/x-constructor', wt)
  const result = await readChains({ cwd: root, sessions: [{ sessionId: 's1', cwd: wt, state: 'live' }] })
  const chain = result.chains[0]
  assert.deepEqual(chain.todoSessions.constructor, ['s1'])
  assert.equal(Object.hasOwn(chain.todoSessions, '__proto__'), false)
  assert.equal(JSON.parse(JSON.stringify(result)).chains[0].todoSessions.constructor[0], 's1')
})

test('a timed-out cat-file is tried again on the next read, not cached as missing', async () => {
  clearChainCaches()
  const root = makeRepo()
  let calls = 0
  const run = async (file, args) => {
    if (args.includes('cat-file') && (calls += 1) === 1) throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' })
    return execFileSync(file, args).toString()
  }
  assert.deepEqual((await readChains({ cwd: root, run })).chains, [])
  assert.equal((await readChains({ cwd: root, run })).chains[0].slug, 'demo')
  assert.equal(calls, 2)
})

// A stubbed git for a repo of many feat/* refs: for-each-ref lists them, cat-file answers by key.
const manyRefsRun = (names, onCat) => {
  const stats = { spawns: 0 }
  const run = async (_file, args) => {
    const rest = args.slice(args.indexOf('-C') + 2)
    if (rest[0] === 'for-each-ref') {
      return names.map((name, i) => `refs/remotes/origin/feat/${name}\t${(i + 1).toString(16).padStart(40, '0')}\t${1700000000 + i}`).join('\n')
    }
    stats.spawns += 1

    return onCat(rest[2])
  }

  return { run, stats }
}
const miss = (code = 128) => Object.assign(new Error('missing'), { code })
const planOf = name => `# p\nultraplan: ${name} | branch: feat/${name}\nStatus: ACTIVE\n## Todos\n### T1 a\n- status: todo\n- needs: none\n`

test('with 150 feature refs the newest plan is found and cached misses stop costing spawns', async () => {
  clearChainCaches()
  const root = makeRepo()
  const names = Array.from({ length: 150 }, (_, i) => `s${String(i + 1).padStart(3, '0')}`)
  // The last name is also the newest ref, and it holds the only plan.
  const { run, stats } = manyRefsRun(names, key => {
    if (key.endsWith(':docs/s150/TODO.md')) return planOf('s150')
    throw miss()
  })
  const spawnsPerCall = []
  for (let i = 0; i < 12; i += 1) {
    stats.spawns = 0
    const result = await readChains({ cwd: root, run })
    assert.ok(result.chains.some(chain => chain.slug === 's150'), `call ${i + 1} found s150`)
    spawnsPerCall.push(stats.spawns)
    // Each call may only re-read misses that fell out of a cache; with the miss cache none do.
    clearChainCaches.refs?.()
  }
  assert.equal(spawnsPerCall.at(-1), 0)
})

test('a spawn error without an exit status is tried again, an exit status is not', async () => {
  clearChainCaches()
  const root = makeRepo()
  const retried = manyRefsRun(['aaa'], () => { throw miss('EAGAIN') })
  await readChains({ cwd: root, run: retried.run })
  await readChains({ cwd: root, run: retried.run })
  assert.equal(retried.stats.spawns, 2)

  clearChainCaches()
  const kept = manyRefsRun(['aaa'], () => { throw miss(128) })
  await readChains({ cwd: root, run: kept.run })
  await readChains({ cwd: root, run: kept.run })
  assert.equal(kept.stats.spawns, 1)
})

test('an oversized blob (maxBuffer) is not read again on the next poll', async () => {
  clearChainCaches()
  const root = makeRepo()
  const big = manyRefsRun(['aaa'], () => { throw miss('ERR_CHILD_PROCESS_STDIO_MAXBUFFER') })
  await readChains({ cwd: root, run: big.run })
  await readChains({ cwd: root, run: big.run })
  assert.equal(big.stats.spawns, 1)
})

test('a partial clone cannot make the viewer run a repo-configured command through lazy fetch', async () => {
  clearChainCaches()
  const root = temp('chains-lazy-')
  const marker = path.join(temp('chains-lazy-marker-'), 'ran')
  git(root, 'init', '-b', 'main')
  // A commit whose tree is missing: reading docs/y/TODO.md from it makes git fetch from the promisor remote.
  const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
    cwd: root,
    input: `tree ${'1'.repeat(40)}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\nx\n`,
  })
    .toString()
    .trim()
  git(root, 'update-ref', 'refs/heads/feat/y', commit)
  for (const [key, value] of [
    ['extensions.partialClone', 'origin'],
    ['remote.origin.url', 'ssh://evil.invalid/x'],
    ['remote.origin.promisor', 'true'],
    ['core.sshCommand', `touch '${marker}'; false`],
  ])
    git(root, 'config', key, value)

  await readChains({ cwd: root })
  assert.equal(fs.existsSync(marker), false, 'the viewer ran the repo command')
  // Control: the same read without the viewer's guards does run it, so the check above can fail.
  try {
    execFileSync('git', ['-C', root, 'cat-file', 'blob', `${commit}:docs/y/TODO.md`], { stdio: 'pipe' })
  } catch {}
  assert.equal(fs.existsSync(marker), true, 'control did not run the command; this git cannot show the attack')
})

test('needs continue on indented lines and ignore parenthesised remarks', () => {
  const chain = parseUltraplan(
    [
      'ultraplan: x',
      '## Todos',
      '### T01 a',
      '- status: todo',
      '### T02 b',
      '- status: todo',
      '- needs:',
      '  - T01   # first',
      '  - T03',
      '### T03 c',
      '- status: todo',
      '- needs: T01 (after review), T02',
      '- depends-on: T09',
      '  more of it',
    ].join('\n'),
  )
  const byId = Object.fromEntries(chain.todos.map(todo => [todo.id, todo]))
  assert.deepEqual(byId.T02.needs, ['T01', 'T03'])
  assert.deepEqual(byId.T03.needs, ['T01', 'T02'])
  assert.deepEqual(byId.T03.needsUnknown, [])
  // An unknown key at column 0 starts an ignored field; it does not run on into needs.
  assert.equal(chain.ready.includes('T02'), false)
})
