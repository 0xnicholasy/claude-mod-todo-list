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
