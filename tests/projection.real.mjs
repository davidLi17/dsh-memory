import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import { executeHostTool, installHostExecutor } from './host-execution.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-projection-real-'))
const root = path.join(tmp, 'project')
await fs.mkdir(path.join(root, '.git'), { recursive: true })
process.env.DSH_MEMORY_USER_DIR = path.join(tmp, 'user')
process.env.DSH_MEMORY_PROJECT_DIR = root
const plugin = await import('../lib/index.js')
const contexts = []
after(async () => { for (const ctx of contexts) await ctx.fiber.dispose(); await fs.rm(tmp, { recursive: true, force: true }) })
async function setup(nativeDirectory = false) {
  const ctx = new Context(); contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRegistry)
  await installHostExecutor(ctx)
  if (nativeDirectory) {
    const { default: LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
    const { default: WorkingDirectory } = await import('@deepseek-ai/dsh-working-directory')
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
  }
  const owner = await ctx.plugin(plugin)
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
  const call = (name, args, agent) => executeHostTool(ctx, { name, arguments: args, callId: `test-${name}`, signal: new AbortController().signal, agent })
  const save = await call('memory_save', { scope: 'project', title: 'Deep memory marker', content: 'Touch gated.', path: 'deep' })
  assert.equal(save.value.saved, true)
  const prompt = async s => JSON.stringify((await ctx.systemPrompt.assemble({ agent: { ctx, session: s, inject() {} }, signal: new AbortController().signal })).sections)
  return { ctx, owner, session, prompt, call }
}
const append = (session, name, args) => session.append('tool/call', { turn: 1, step: 1, callId: 'touch-call', name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
const key = 'dsh-memory:touched-dirs'

test('real Session JSON events activate touches, preserve isolation, replay, and owner disposal', async () => {
  const { ctx, owner, session, prompt } = await setup()
  assert.doesNotMatch(await prompt(session), /Deep memory marker/)
  const touch = append(session, 'read', { file_path: 'deep/file.ts' })
  assert.match(await prompt(session), /Deep memory marker/)
  const other = ctx.sessions.create(undefined, { meta: { cwd: root } })
  assert.doesNotMatch(await prompt(other), /Deep memory marker/)
  const checkpoint = ctx.sessionProjections.checkpoint(session)
  assert.equal(checkpoint[key].ver, 4)
  assert.deepEqual(checkpoint[key].val, ['deep/file.ts'])
  const resumed = ctx.sessions.create(undefined, { meta: { cwd: root }, seed: [{ ...touch, seq: 0 }] })
  assert.match(await prompt(resumed), /Deep memory marker/)
  await owner.dispose()
  // The registry retains released checkpoint cells, but registration ownership must end.
  const released = typeof ctx.sessionProjections.stateOf === 'function'
    ? ctx.sessionProjections.stateOf(session, key)
    : ctx.sessionProjections.snapshot(session).values[key]
  assert.equal(released, undefined)
  assert.doesNotMatch(await prompt(session), /Deep memory marker/)
})

test('real committed directory changes, not failed cd requests, control touch replay', async () => {
  const { ctx, session, prompt } = await setup()
  append(session, 'working_directory', { cd: 'deep' }) // request only, no successful commit
  append(session, 'grep', { path: 'other' })
  assert.doesNotMatch(await prompt(session), /Deep memory marker/)
  session.append('working-directory/change', { cwd: path.join(root, 'deep') })
  append(session, 'read', { file_path: 'file.ts' })
  session.append('working-directory/change', { cwd: root })
  assert.match(await prompt(session), /Deep memory marker/)
  const before = ctx.sessionProjections.checkpoint(session)[key].val
  append(session, 'read', '{malformed')
  append(session, 'read', 'null')
  append(session, 'read', '[]')
  assert.deepEqual(ctx.sessionProjections.checkpoint(session)[key].val, before)
})

test('real rejected registration degrades and never reads a conflicting owner', async () => {
  const { ctx, owner, session, prompt } = await setup()
  await owner.dispose()
  await ctx.sessionProjections.register({ key, stateVersion: 999, stateSchema: { parse: x => x }, schema: { parse: x => x }, init: () => ['deep/file.ts'], apply: s => s })
  await ctx.plugin(plugin)
  assert.doesNotMatch(await prompt(session), /Deep memory marker/)
})

// The source-host gate pins the unpublished rc.2 graph before enabling this API test.
if (process.env.DSH_MEMORY_SOURCE_HOST === '0.2.2-rc.2') test('rc2 actual batch append folds committed cwd before each touch and rejects invalid batch atomically', async () => {
  const { ctx, session, prompt } = await setup()
  const events = session.append([
    ['working-directory/change', { cwd: path.join(root, 'deep') }],
    ['tool/call', { turn: 1, step: 1, callId: 'batch-read', name: 'read', arguments: JSON.stringify({ file_path: 'inside.ts' }) }],
    ['working-directory/change', { cwd: root }],
    ['tool/call', { turn: 1, step: 1, callId: 'batch-read2', name: 'read', arguments: JSON.stringify({ file_path: 'outside.ts' }) }],
  ])
  assert.equal(events.length, 4)
  assert.match(await prompt(session), /Deep memory marker/)
  assert.deepEqual(ctx.sessionProjections.checkpoint(session)[key].val, [{ cd: path.join(root, 'deep') }, 'inside.ts', { cd: root }, 'outside.ts'])
  const other = ctx.sessions.create(undefined, { meta: { cwd: root } })
  assert.doesNotMatch(await prompt(other), /Deep memory marker/)
  const before = session.seq
  assert.throws(() => session.append([
    ['working-directory/change', { cwd: path.join(root, 'deep')}],
    ['tool/call', undefined],
  ]))
  assert.equal(session.seq, before)
  assert.deepEqual(ctx.sessionProjections.checkpoint(session)[key].val, [{ cd: path.join(root, 'deep') }, 'inside.ts', { cd: root }, 'outside.ts'])
})

// The official CLI dependency graph selects the active ground-truth writer.
const movementHost = process.env.DSH_MEMORY_MOVE_HOST
if (movementHost === '0.2.2-rc.5' || movementHost === '0.2.3-alpha.2') test('native scoped Directory moves replay without resurrecting retired directory changes', async () => {
  const { ctx, session, prompt, call } = await setup(true)
  const deep = path.join(root, 'deep')
  const retired = path.join(root, 'retired')
  await fs.mkdir(deep, { recursive: true })
  await fs.mkdir(retired, { recursive: true })
  assert.equal((await call('memory_save', { scope: 'project', title: 'Retired-only marker', content: 'Must not activate on alpha.', path: 'retired' })).value.saved, true)
  const isAlpha = movementHost === '0.2.3-alpha.2'
  const eventType = isAlpha ? 'workspace-root/change' : 'working-directory/change'
  // A cold log may contain older directory events before any current move.
  session.append('working-directory/change', { cwd: retired })
  append(session, 'read', { file_path: 'relative.ts' })
  session.append('working-directory/change', { cwd: root })
  assert.equal(ctx.workingDirectory.get(session), root)
  if (isAlpha) assert.doesNotMatch(await prompt(session), /Retired-only marker/)
  else assert.match(await prompt(session), /Retired-only marker/)
  assert.doesNotMatch(await prompt(session), /Deep memory marker/)
  const agent = { ctx, session, inject() {} }
  assert.equal(await ctx.workingDirectory.set(agent, 'deep'), deep)
  assert.equal(session.snapshotEvents().filter(event => event.type === eventType).at(-1)?.data.cwd, deep)
  append(session, 'read', { file_path: 'relative.ts' })
  await assert.rejects(() => ctx.workingDirectory.set(agent, 'missing-directory'))
  assert.equal(await ctx.workingDirectory.set(agent, root), root)
  const before = await prompt(session)
  assert.match(before, /Deep memory marker/)
  if (isAlpha) assert.doesNotMatch(before, /Retired-only marker/)
  const resumed = ctx.sessions.create(undefined, { meta: { cwd: root }, seed: session.snapshotEvents() })
  assert.match(await prompt(resumed), /Deep memory marker/)
  if (isAlpha) assert.doesNotMatch(await prompt(resumed), /Retired-only marker/)
  const other = ctx.sessions.create(undefined, { meta: { cwd: root } })
  assert.doesNotMatch(await prompt(other), /Deep memory marker|Retired-only marker/)

  // Disable the fixture's explicit override before testing natural project
  // resolution. Both live native Sessions still retain their original headers.
  const override = process.env.DSH_MEMORY_PROJECT_DIR
  delete process.env.DSH_MEMORY_PROJECT_DIR
  try {
    const separateRoot = path.join(tmp, 'independent-project')
    await fs.mkdir(path.join(separateRoot, '.git'), { recursive: true })
    const separate = ctx.sessions.create(undefined, { meta: { cwd: separateRoot } })
    const separateAgent = { ctx, session: separate, inject() {} }
    const separateSave = await call('memory_save', { scope: 'project', title: 'Other workspace marker', content: 'Other-project only.' }, separateAgent)
    assert.equal(separateSave.value.saved, true)
    assert.ok(separateSave.value.file.startsWith(separateRoot + path.sep))
    assert.match(await prompt(separate), /Other workspace marker/)
    assert.doesNotMatch(await prompt(separate), /Deep memory marker|Retired-only marker/)
    assert.doesNotMatch(await prompt(resumed), /Other workspace marker/)
  } finally {
    if (override !== undefined) process.env.DSH_MEMORY_PROJECT_DIR = override
  }
})
