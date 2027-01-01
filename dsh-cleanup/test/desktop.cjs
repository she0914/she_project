const { createRequire } = require('node:module')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const runtime = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const load = name => runtime('@deepseek-ai/' + name)
const { Context } = load('cordis')
const cleanup = require('../index.js')
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cleanup-host-test-'))
const home = path.join(tmp, '.dsh')
fs.mkdirSync(home)
process.env.DSH_HOME = home
const id = 'session-test-0001'
const root = path.join(home, 'sessions')
const wsPath = path.join(home, 'storages', 'workspace.json')
async function run(test, expectRepair = false) {
  const ctx = new Context()
  const fibers = []
  async function use(plugin, config) {
    const fiber = ctx.plugin(plugin.default || plugin, config)
    fibers.push(fiber)
    await fiber
  }
  try {
    await use(load('dsh-storage'))
    await use(load('dsh-storage-json'), { root: path.dirname(wsPath) })
    await use(load('dsh-storage-domain'), { backend: 'json' })
    await use(load('dsh-session-store'))
    await use(load('dsh-session-persistence-jsonl'), { root })
    await use(load('dsh-workspace'))
    for (const name of ['session-data-persisted','session-projection','agent','system-prompt','llm']) await use(load('dsh-' + name))
    const tools = new Map()
    await use(load('dsh-tools'), {})
    await use(load('dsh-tool-registry-native'), {})
    const register = ctx.tools.register
    ctx.tools.register = function(tool, ...args) { tools.set(tool.name, tool); return register.call(this,tool,...args) }
    await use(load('dsh-agent-loop'), {})
    await use(load('dsh-jobs-local'), {})
    let timer
    const repaired = expectRepair && new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('No repair notification')), 5000)
      ctx.on('api-session/removed', removed => { if (removed === id) resolve() })
    })
    await use(cleanup, { dshHome: home })
    if (repaired) await repaired.finally(() => clearTimeout(timer))
    const reg = ctx.get('workspaceRegistry'), persistence = ctx.get('sessionPersistence')
    assert.ok(reg && persistence && tools.has('cleanup_apply'), 'Host not ready: ' + fibers.map(f => f.state))
    await test(reg, persistence, args => tools.get('cleanup_apply').execute({ ...args, confirm: true }), ctx)
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose()
  }
}
async function main() {
  console.log('Isolated DSH_HOME:', home)
  let backup
  await run(async (reg, p, execute, ctx) => {
    const w = await reg.create(home)
    const h = await ctx.agents.create({ sessionId: id, meta: { cwd: home } })
    h.agent.session.append('session/title', { title:'Synthetic', source:{kind:'fallback'} })
    await ctx.sessions.flush(h.agent.session)
    assert.equal(h.agent.status, 'idle')
    await assert.rejects(p.reserveDeletion(id), { name: 'SessionAlreadyOwnedError' })
    const unselected = await ctx.agents.create({ sessionId: 'session-other', meta: { cwd: home } })
    await w.attachSession(id)
    await reg.pinSession(id)
    assert.ok(w.sessionIds.includes(id))
    const self = await ctx.agents.withInitiator(h.agent, () => execute({ action: 'delete_sessions', ids: [id] }))
    assert.equal(self.code, 'SELF_DELETE')
    const result = await execute({ action: 'delete_sessions', ids: [id] })
    assert.ok(result.ok, JSON.stringify(result))
    backup = path.basename(result.data.backupDir)
    assert.equal(await p.stat(id), undefined)
    assert.equal(ctx.agents.get(id), undefined)
    assert.equal(ctx.sessions.get(id), undefined)
    assert.equal(ctx.agents.get('session-other'), unselected.agent)
    assert.ok(!w.sessionIds.includes(id))
    assert.ok(!fs.readFileSync(wsPath, 'utf8').includes(id))
    console.log('PASS native deletion: history, workspace, pins and archive')
    const runningId = 'session-running'
    const { agent } = await ctx.agents.create({ sessionId: runningId, agentOptions: { provider: 'offline', model: 'fixture' }, meta: { cwd: home } })
    const started = Promise.withResolvers()
    let aborted = false
    agent.ctx.on('agent/pre-step', async ({ signal }) => {
      started.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      aborted = true
      throw signal.reason
    })
    agent.followup({ role:'user', source:{kind:'user'}, content:[{type:'text',text:'fixture'}] })
    let timer
    try {
      await Promise.race([started.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('turn did not start: ' + JSON.stringify(agent.session.snapshotEvents().at(-1)))), 3000) })])
    } finally { clearTimeout(timer) }
    await ctx.sessions.flush(agent.session)
    await w.attachSession(runningId)
    assert.equal(agent.status, 'running')
    const forced = await execute({ action: 'delete_sessions', ids: [runningId] })
    assert.ok(forced.ok, JSON.stringify(forced))
    assert.ok(aborted)
    assert.equal(ctx.agents.get(runningId), undefined)
    assert.equal(await p.stat(runningId), undefined)
    assert.ok(!w.sessionIds.includes(runningId))
    assert.equal(ctx.agents.get('session-other'), unselected.agent)
    const restored = await execute({ action: 'restore_backup', name: path.basename(forced.data.backupDir) })
    assert.ok(restored.ok && !restored.data.warnings.length, JSON.stringify(restored))
    const resumed = await ctx.agents.resume({ resumeSessionId: runningId })
    assert.equal(resumed.agent.status, 'idle')
    assert.ok(resumed.agent.session.snapshotEvents().some(e => e.type === 'turn/end'))
    await resumed.dispose()
    console.log('PASS running turn aborted, closed, removed, restored and reopened; neighbor unaffected')
  })
  await run(async (reg, p, execute) => {
    assert.equal(await p.stat(id), undefined)
    assert.ok(!reg.resolveBySession(id))
    const result = await execute({ action: 'restore_backup', name: backup })
    assert.ok(result.ok && !result.data.warnings.length, JSON.stringify(result))
    assert.ok((await p.stat(id))?.header.id === id)
    assert.ok(reg.resolveBySession(id)?.sessionIds.includes(id))
    assert.ok(JSON.parse(fs.readFileSync(wsPath)).global.pinnedSessionIds.includes(id))
    console.log('PASS native cold reload and restore')
    await reg.archiveSession(id)
    const location = (await p.stat(id)).location.path
    const dir = path.join(home, 'backups', 'session-cleanup-legacy')
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
    assert.ok(location.startsWith(root + path.sep))
    fs.renameSync(path.dirname(location), path.join(dir, 'sessions', id))
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ kind: 'sessions', dshHome: home, moved: [id] }))
  })
  await run(async (reg, p) => {
    assert.equal(await p.stat(id), undefined)
    assert.ok(!fs.readFileSync(wsPath, 'utf8').includes(id))
    assert.ok(fs.existsSync(path.join(home, 'backups', 'session-cleanup-legacy', 'sessions', id)))
    console.log('PASS native legacy repair without moving the backup')
    const empty = path.join(home, 'cache', 'empty', 'child')
    fs.mkdirSync(empty, { recursive: true })
    await new Promise(resolve => setTimeout(resolve, 8500))
    assert.ok(!fs.existsSync(empty))
    assert.ok(fs.existsSync(root))
    console.log('PASS idle startup cleanup with native jobs and agents')
  }, true)
}
main().finally(() => fs.rmSync(tmp, { recursive: true, force: true }))
  .catch(error => { console.error(error); process.exitCode = 1 })
