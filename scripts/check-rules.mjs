#!/usr/bin/env node
// Enforces the shared claude-mods rules for this mod repo. Run: npm run lint:rules
// Canonical copy: claude-mods/template/scripts/check-rules.mjs. Edit it there and copy it to every mod.
//
//   --update-baseline   lower the ratchet counts in package.json "codeRules.baseline" to what is found. It never raises
//                       a count or adds a file: raising one is a hand edit to package.json, so it shows in review.
//   --lock-vendor       record the sha256 of every file under vendor/ in package.json "codeRules.vendorSha256"
//
// Rules:
//   no-emoji           no emoji in code files (emoji-presentation characters; text symbols such as ▶ and ♥ stay allowed)
//   any-unknown        every `any` / `unknown` type has a comment on its line or the line above (ratchet)
//   no-suppression     no comment that switches off a TypeScript or ESLint check (ts ignore/nocheck/expect-error, eslint disable)
//   module-state       no module-level mutable state in hooks/: a top-level let/var, or a top-level const array, object,
//                      Map or Set that the module mutates (push, set, add, delete, index assignment...) (ratchet)
//   logic-tested       every module under hooks/ that declares a function, other than register.tsx, has a test beside it
//   vendor-lock        vendored API declarations match their recorded sha256 (copied, never edited)
//   scaffold           manifest, hooks.json, state contract, package scripts, tsconfig, .gitignore and CI match the claude-mods scaffold

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import ts from 'typescript'

const root = process.cwd()
const args = new Set(process.argv.slice(2))
const failures = []
const fail = (rule, where, message) => failures.push(`${rule}: ${where}: ${message}`)

const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))
const config = pkg.codeRules ?? {}
const baseline = config.baseline ?? {}

const skillDirs = existsSync(path.join(root, '.claude/skills'))
  ? readdirSync(path.join(root, '.claude/skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  : []
if (skillDirs.length !== 1) {
  console.error(`scaffold: expected exactly one mod folder under .claude/skills/, found ${skillDirs.length}`)
  process.exit(1)
}
const mod = skillDirs[0]
const modDir = `.claude/skills/${mod}`

const gitFiles = (...extra) =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', ...extra], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f && existsSync(path.join(root, f)))
const files = gitFiles().filter((f) => !f.startsWith('vendor/') && !f.startsWith('node_modules/'))

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|html|sh)$/
const TS = /\.(ts|tsx|mts|cts)$/
const codeFiles = files.filter((f) => CODE.test(f))
const tsFiles = files.filter((f) => TS.test(f))
const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line

// no-emoji: Emoji_Presentation code points, or any character forced into emoji style by U+FE0F.
const EMOJI = /\p{Emoji_Presentation}|\u{FE0F}/u
// no-suppression: the pattern is assembled from parts so this file does not match itself.
const SUPPRESS = new RegExp('@' + 'ts-(ignore|nocheck|expect-error)|' + 'eslint' + '-disable')
for (const f of codeFiles) {
  read(f).split('\n').forEach((line, i) => {
    const e = line.match(EMOJI)
    if (e) fail('no-emoji', `${f}:${i + 1}`, `emoji ${JSON.stringify(e[0])} in code; use plain text`)
    const s = line.match(SUPPRESS)
    if (s) fail('no-suppression', `${f}:${i + 1}`, `"${s[0]}" switches off a check; fix the type or the code instead`)
  })
}

// Lines a comment touches, read from the comment ranges around every syntax node (so `//` inside a string does not count).
function commentLines(sf) {
  const lines = new Set()
  const add = (ranges) => {
    for (const r of ranges ?? []) for (let l = lineOf(sf, r.pos); l <= lineOf(sf, r.end); l++) lines.add(l)
  }
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(sf.text, node.pos))
    add(ts.getTrailingCommentRanges(sf.text, node.end))
    ts.forEachChild(node, visit)
  }
  visit(sf)
  add(ts.getLeadingCommentRanges(sf.text, sf.endOfFileToken.pos))
  return lines
}

const parse = (f) =>
  ts.createSourceFile(f, read(f), ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

// any-unknown: uncommented `any` / `unknown` types, per file.
const anyUnknown = {}
for (const f of tsFiles) {
  const sf = parse(f)
  const commented = commentLines(sf)
  const hits = []
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.UnknownKeyword) {
      const line = lineOf(sf, node.getStart(sf))
      if (!commented.has(line) && !commented.has(line - 1)) hits.push(`${f}:${line + 1} ${node.getText(sf)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (hits.length) anyUnknown[f] = hits
}

// module-state: top-level let/var, or a top-level const holding an array, object, Map, Set, WeakMap or WeakSet that the
// module mutates. A constant lookup table is fine; a cache it pushes to is state.
const MUTATING_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'add', 'set', 'delete', 'clear'])
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array'])
const unwrap = (e) => (e && (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e)) ? unwrap(e.expression) : e)
const isContainer = (e, sf) =>
  !!e && (ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e) ||
    (ts.isNewExpression(e) && COLLECTIONS.has(e.expression.getText(sf))) ||
    (ts.isCallExpression(e) && /^Object\.(create|fromEntries|assign)$/.test(e.expression.getText(sf))))
const baseName = (e) => {
  let x = e
  while (x && (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isNonNullExpression(x) || ts.isParenthesizedExpression(x))) x = x.expression
  return x && ts.isIdentifier(x) ? x.text : undefined
}
const ASSIGNMENTS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken])
function mutatedNames(sf) {
  const names = new Set()
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATING_METHODS.has(node.expression.name.text)) {
      const n = baseName(node.expression.expression)
      if (n) names.add(n)
    } else if (ts.isBinaryExpression(node) && ASSIGNMENTS.has(node.operatorToken.kind) && !ts.isIdentifier(node.left)) {
      const n = baseName(node.left)
      if (n) names.add(n)
    } else if (ts.isDeleteExpression(node) || ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && !ts.isIdentifier(node.operand))) {
      const n = baseName(ts.isDeleteExpression(node) ? node.expression : node.operand)
      if (n) names.add(n)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}
const moduleState = {}
const isTest = (x) => /\.test\.[cm]?[jt]sx?$/.test(x)
const hookSources = tsFiles.filter((x) => x.startsWith(`${modDir}/hooks/`) && !isTest(x) && !x.endsWith('.d.ts'))
for (const f of hookSources) {
  const sf = parse(f)
  const mutated = mutatedNames(sf)
  const hits = []
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0
    for (const d of st.declarationList.declarations) {
      const where = `${f}:${lineOf(sf, d.getStart(sf)) + 1} ${d.name.getText(sf)}`
      if (!isConst) hits.push(where)
      else if (ts.isIdentifier(d.name) && mutated.has(d.name.text) && isContainer(unwrap(d.initializer), sf)) hits.push(where)
    }
  }
  if (hits.length) moduleState[f] = hits
}

// Ratchets: a count above the baseline fails, and so does one below it, so the baseline only tightens.
function ratchet(rule, found, base, advice) {
  for (const f of [...new Set([...Object.keys(found), ...Object.keys(base)])].sort()) {
    const have = found[f]?.length ?? 0
    const allowed = base[f] ?? 0
    if (have > allowed) fail(rule, f, `${have} found, baseline allows ${allowed}. ${advice}\n    ${found[f].join('\n    ')}`)
    else if (have < allowed) fail(rule, f, `${have} found, below the baseline of ${allowed}: run \`npm run lint:rules -- --update-baseline\` to tighten it`)
  }
}
const counts = (found) => Object.fromEntries(Object.entries(found).sort().map(([f, h]) => [f, h.length]))

if (args.has('--update-baseline')) {
  // Lower-only: a file keeps min(found, allowed); a file missing from the baseline stays at 0, so new violations still fail below.
  for (const [rule, found] of [['any-unknown', anyUnknown], ['module-state', moduleState]]) {
    const base = baseline[rule] ?? {}
    baseline[rule] = Object.fromEntries(Object.entries(counts(found)).filter(([f]) => base[f]).map(([f, n]) => [f, Math.min(n, base[f])]))
  }
  config.baseline = baseline
}
ratchet('any-unknown', anyUnknown, baseline['any-unknown'] ?? {}, 'Add a comment on the line, or the line above, saying why the type cannot be narrower; or narrow it.')
ratchet('module-state', moduleState, baseline['module-state'] ?? {}, `Keep state in $.state atoms declared in ${modDir}/types/index.d.ts, not in module variables.`)

// logic-tested: modules under hooks/ that declare a function need a test beside them. register.tsx only wires hooks.
const FUNCTION_KINDS = new Set([ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.Constructor, ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor])
for (const f of hookSources.filter((x) => x !== `${modDir}/hooks/register.tsx`)) {
  let hasFunction = false
  const visit = (node) => {
    if (FUNCTION_KINDS.has(node.kind)) hasFunction = true
    else ts.forEachChild(node, visit)
  }
  visit(parse(f))
  const stem = f.replace(/\.[cm]?tsx?$/, '')
  if (hasFunction && !['.test.ts', '.test.tsx'].some((ext) => files.includes(stem + ext))) {
    fail('logic-tested', f, `declares functions but has no ${path.basename(stem)}.test.ts beside it`)
  }
}

// vendor-lock
const vendorFiles = existsSync(path.join(root, 'vendor')) ? gitFiles('vendor').sort() : []
const sha = (rel) => createHash('sha256').update(readFileSync(path.join(root, rel))).digest('hex')
if (args.has('--lock-vendor')) {
  config.vendorSha256 = Object.fromEntries(vendorFiles.map((f) => [f, sha(f)]))
} else {
  const locked = config.vendorSha256 ?? {}
  for (const f of new Set([...vendorFiles, ...Object.keys(locked)])) {
    if (!locked[f]) fail('vendor-lock', f, 'not in codeRules.vendorSha256; lock a newly vendored file with `npm run lint:rules -- --lock-vendor`')
    else if (!vendorFiles.includes(f)) fail('vendor-lock', f, 'locked in codeRules.vendorSha256 but missing')
    else if (sha(f) !== locked[f]) {
      fail('vendor-lock', f, 'changed since it was locked. Vendored declarations are copied, never edited: regenerate vendor/claude-code/claude-code.d.ts by loading the plugin-authoring skill (its first line names the Claude Code version), then run `npm run lint:rules -- --lock-vendor`')
    }
  }
}

// scaffold
const S = 'scaffold'
const json = (rel) => {
  try {
    return JSON.parse(read(rel))
  } catch (e) {
    fail(S, rel, `missing or not JSON (${e.message})`)
    return undefined
  }
}
const manifestPath = `${modDir}/.claude-plugin/plugin.json`
const manifest = json(manifestPath)
if (manifest) {
  if (manifest.name !== mod) fail(S, manifestPath, `name "${manifest.name}" must equal the folder name "${mod}"`)
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(manifest.version ?? '')) fail(S, manifestPath, 'version must be semver')
  if (!manifest.description) fail(S, manifestPath, 'description is required')
  if (manifest.types !== './types/index.d.ts') fail(S, manifestPath, 'types must be "./types/index.d.ts"')
}
const hooksJson = json(`${modDir}/hooks/hooks.json`)
if (hooksJson && JSON.stringify(hooksJson) !== JSON.stringify({ modules: ['./register.tsx'] })) {
  fail(S, `${modDir}/hooks/hooks.json`, 'must be { "modules": ["./register.tsx"] }')
}
const registerPath = `${modDir}/hooks/register.tsx`
if (!existsSync(path.join(root, registerPath)) || !/export\s+const\s+register\s*:\s*Register\b/.test(read(registerPath))) {
  fail(S, registerPath, 'must exist and `export const register: Register`')
}
const contractPath = `${modDir}/types/index.d.ts`
const contract = existsSync(path.join(root, contractPath)) ? read(contractPath) : ''
if (!/declare module 'claude-code'/.test(contract) || !new RegExp(`interface PluginState\\s*\\{[\\s\\S]*'${mod}'\\s*:`).test(contract)) {
  fail(S, contractPath, `must declare module 'claude-code' { interface PluginState { '${mod}': { ... } } }`)
}
const wantScripts = {
  typecheck: 'tsc -p tsconfig.json',
  validate: `claude plugin validate ${modDir}`,
  test: `claude plugin test ${modDir}`,
  'lint:rules': 'node scripts/check-rules.mjs',
}
if (pkg.private !== true) fail(S, 'package.json', '"private": true is required')
if (!pkg.devDependencies?.typescript) fail(S, 'package.json', 'devDependency typescript is required')
for (const [k, v] of Object.entries(wantScripts)) {
  if (pkg.scripts?.[k] !== v) fail(S, 'package.json', `script "${k}" must be "${v}"`)
}
for (const step of ['validate', 'typecheck', 'test', 'lint:rules']) {
  if (!new RegExp(`npm run ${step}(\\s|$)`).test(pkg.scripts?.check ?? '')) fail(S, 'package.json', `script "check" must run "npm run ${step}"`)
}
const tsconfig = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
if (tsconfig.error) {
  fail(S, 'tsconfig.json', ts.flattenDiagnosticMessageText(tsconfig.error.messageText, '\n'))
} else {
  const co = tsconfig.config.compilerOptions ?? {}
  const want = {
    target: 'es2023', module: 'esnext', moduleResolution: 'bundler', strict: true, noImplicitAny: true,
    noUncheckedIndexedAccess: true, noEmit: true, skipLibCheck: true, jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment',
  }
  for (const [k, v] of Object.entries(want)) {
    if (String(co[k]).toLowerCase() !== String(v).toLowerCase()) fail(S, 'tsconfig.json', `compilerOptions.${k} must be ${JSON.stringify(v)}`)
  }
  if (!(co.lib ?? []).map((x) => x.toLowerCase()).includes('es2023')) fail(S, 'tsconfig.json', 'compilerOptions.lib must include "es2023"')
  if (!Array.isArray(co.types) || co.types.length) fail(S, 'tsconfig.json', 'compilerOptions.types must be []')
  const include = tsconfig.config.include ?? []
  for (const i of ['vendor/claude-code/claude-code.d.ts', `${modDir}/hooks/**/*`, `${modDir}/types/**/*`, `${modDir}/**/*.test.ts`]) {
    if (!include.includes(i)) fail(S, 'tsconfig.json', `include must list "${i}"`)
  }
}
const gitignore = existsSync(path.join(root, '.gitignore')) ? read('.gitignore').split('\n').map((l) => l.trim()) : []
for (const line of ['node_modules/', '.claude/worktrees/', `${modDir}/.claude-plugin/types/`, '*.log']) {
  if (!gitignore.includes(line)) fail(S, '.gitignore', `must list "${line}"`)
}
const ciPath = '.github/workflows/ci.yml'
const ci = existsSync(path.join(root, ciPath)) ? read(ciPath) : ''
if (!ci) fail(S, ciPath, 'missing')
for (const needle of ['pull_request:', "branches: [main, 'feat/**']", 'actions/checkout@v4', 'actions/setup-node@v4', 'node-version: 22', 'npm ci', 'npm run typecheck', 'npm run lint:rules']) {
  if (ci && !ci.includes(needle)) fail(S, ciPath, `must contain "${needle}"`)
}
for (const doc of ['CLAUDE.md', 'README.md']) {
  if (!existsSync(path.join(root, doc))) fail(S, doc, 'missing')
}

if (args.has('--update-baseline') || args.has('--lock-vendor')) {
  pkg.codeRules = config
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  console.log('package.json codeRules updated')
}
if (failures.length) {
  console.error(failures.join('\n'))
  console.error(`\n${failures.length} rule failure(s). The rules are listed at the top of scripts/check-rules.mjs.`)
  process.exit(1)
}
console.log(`check-rules: ${mod} passes (${codeFiles.length} code files, ${tsFiles.length} TypeScript files)`)
