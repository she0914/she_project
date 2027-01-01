/**
 * Host 入口的结构测试：不装进 DSH，也能验证工具/路由的接线与安全门。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildFixture, fixtureHost, PROTECTED_ID } from './fixture.js'
import { apply, name as pluginName, VERSION } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CASES = path.join(HERE, '..', '_test', 'cases')

/** 造一个最小 ctx：记录注入、工具、路由。 */
function makeCtx(meta) {
  const host = meta && fixtureHost(meta)
  const tools = []
  const routes = []
  const injected = []
  const events = []
  const ctx = {
    effect(fn) { const off = fn(); return typeof off === 'function' ? off : () => {} },
    get(key) { return host && ({ workspaceRegistry: host.registry, sessionPersistence: host.persistence, sessions: host.sessions })[key] },
    parallel(event, { sessionIds }) {
      assert.equal(event, 'workspace/session-stop')
      return host.release(sessionIds)
    },
    emit(...args) { events.push(args) },
    inject(deps, cb) {
      injected.push(deps)
      if (deps.includes('tools')) {
        cb({
          effect(fn) { const off = fn(); return typeof off === 'function' ? off : () => {} },
          tools: { register(tool) { tools.push(tool); return () => {} } },
        })
      }
      if (deps.includes('webServer')) {
        cb({
          effect(fn) { const off = fn(); return typeof off === 'function' ? off : () => {} },
          webServer: {
            register(route) { routes.push(route); return () => {} },
          },
        })
      }
    },
  }
  return { ctx, tools, routes, injected, events }
}

function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.headers = headers
  if (body !== null) req.push(typeof body === 'string' ? body : JSON.stringify(body))
  req.push(null)
  return req
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null },
    end(chunk) { if (chunk) this.body += chunk },
  }
}

function findRoute(routes, p) {
  const route = routes.find((r) => r.path === p)
  assert.ok(route, '缺少路由 ' + p)
  return route
}

test('apply() 注册两个工具与全部路由', async () => {
  assert.equal(pluginName, 'dsh-cleanup')
  assert.equal(VERSION, '0.4.0')
  const meta = buildFixture(path.join(CASES, 'host-mount'))
  const { ctx, tools, routes, injected } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })

  assert.deepEqual(tools.map((t) => t.name).sort(), ['cleanup_apply', 'cleanup_inspect'])
  assert.ok(injected.some((d) => d.includes('tools')))
  assert.ok(injected.some((d) => d.includes('webServer')))

  const paths = routes.map((r) => r.path).sort()
  assert.deepEqual(paths, [
    '/dsh-cleanup/api/backups',
    '/dsh-cleanup/api/clean-orphans',
    '/dsh-cleanup/api/delete-backups',
    '/dsh-cleanup/api/delete-sessions',
    '/dsh-cleanup/api/health',
    '/dsh-cleanup/api/meta',
    '/dsh-cleanup/api/orphans',
    '/dsh-cleanup/api/restore-backup',
    '/dsh-cleanup/api/sessions',
    '/dsh-cleanup/api/set-lock',
  ])
})

test('cleanup_apply 不带 confirm 时拒绝', async () => {
  const meta = buildFixture(path.join(CASES, 'host-confirm'))
  const { ctx, tools } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const tool = tools.find((t) => t.name === 'cleanup_apply')

  const res = await tool.execute({ action: 'delete_sessions', confirm: false, ids: [meta.ids.alpha] })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'NEED_USER_APPROVAL')
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), true)
})

test('cleanup_apply 缺少 ids 时拒绝', async () => {
  const meta = buildFixture(path.join(CASES, 'host-no-ids'))
  const { ctx, tools } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const tool = tools.find((t) => t.name === 'cleanup_apply')
  const res = await tool.execute({ action: 'delete_sessions', confirm: true })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'NO_IDS')
})

test('cleanup_apply 仍保留 confirm:true 布尔同意门；同意后可直接删除最近活跃对话', async () => {
  const meta = buildFixture(path.join(CASES, 'host-tool-approved'))
  const { ctx, tools, events } = makeCtx(meta)
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const tool = tools.find((t) => t.name === 'cleanup_apply')
  const inspect = tools.find((t) => t.name === 'cleanup_inspect')
  const log = fs.readdirSync(path.join(meta.paths.bucketA, meta.ids.beta))[0]
  fs.utimesSync(path.join(meta.paths.bucketA, meta.ids.beta, log), new Date(), new Date())

  const listed = await inspect.execute({ action: 'sessions' })
  assert.equal(listed.ok, true)
  assert.equal(Object.prototype.hasOwnProperty.call(listed.data.items.find((s) => s.id === meta.ids.beta), 'recent'), false)

  const res = await tool.execute({ action: 'delete_sessions', confirm: true, ids: [meta.ids.beta] })
  assert.equal(res.ok, true)
  assert.deepEqual(res.data.moved.map((x) => x.id), [meta.ids.beta])
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), false)
  assert.equal(fs.existsSync(path.join(res.data.backupDir, 'sessions', meta.ids.beta)), true)
  assert.deepEqual(events, [['api-session/removed', meta.ids.beta]], 'Agent 工具删除成功后也要通知前端移除失效会话')
})

test('cleanup_apply 没有 delete_backups 动作（只给面板）', async () => {
  const meta = buildFixture(path.join(CASES, 'host-no-delete-backups'))
  const { ctx, tools } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const tool = tools.find((t) => t.name === 'cleanup_apply')
  assert.deepEqual(tool.parameters.properties.action.enum, ['delete_sessions', 'clean_orphans', 'restore_backup'])
})

test('cleanup_inspect 只读并且真的不改数据', async () => {
  const meta = buildFixture(path.join(CASES, 'host-inspect'))
  const { ctx, tools } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const tool = tools.find((t) => t.name === 'cleanup_inspect')
  const before = fs.readFileSync(path.join(meta.paths.storages, 'workspace.json'), 'utf8')

  const health = await tool.execute({ action: 'health' })
  assert.equal(health.ok, true)
  assert.equal(health.data.sessionCount, 5)

  const sessions = await tool.execute({ action: 'sessions', limit: 2 })
  assert.equal(sessions.ok, true)
  assert.equal(sessions.data.returned, 2)

  const orphans = await tool.execute({ action: 'orphans' })
  assert.equal(orphans.data.scanned, true)

  const backups = await tool.execute({ action: 'backups' })
  assert.equal(backups.data.total, 2)

  assert.equal(fs.readFileSync(path.join(meta.paths.storages, 'workspace.json'), 'utf8'), before)
})

test('HTTP：GET health 正常；POST 缺自定义头被拒 403', async () => {
  const meta = buildFixture(path.join(CASES, 'host-http'))
  const { ctx, routes } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })

  let res = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/health').handler(makeReq(), res)
  assert.equal(res.status, 200)
  const health = JSON.parse(res.body)
  assert.equal(health.ok, true)
  assert.equal(health.data.sessionCount, 5)

  res = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/delete-sessions').handler(
    makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ids: [meta.ids.alpha] } }),
    res,
  )
  assert.equal(res.status, 403)
})

test('HTTP：只传 ids 就直接删除最近活跃的对话并移入备份，还原同样直接执行', async () => {
  const meta = buildFixture(path.join(CASES, 'host-http-direct'))
  const { ctx, routes, events } = makeCtx(meta)
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const log = fs.readdirSync(path.join(meta.paths.bucketA, meta.ids.beta))[0]
  fs.utimesSync(path.join(meta.paths.bucketA, meta.ids.beta, log), new Date(), new Date())

  const res = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/delete-sessions').handler(
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-cleanup': '1' },
      body: { ids: [meta.ids.beta] },
    }),
    res,
  )
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.data.moved.map((x) => x.id), [meta.ids.beta])
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), false)
  assert.deepEqual(events, [['api-session/removed', meta.ids.beta]], '面板删除成功后 Host 必须推送 api-session/removed，前端会话 store 才会立刻删掉这一行')

  const name = payload.data.backupDir.split(/[\\/]/).pop()
  assert.equal(fs.existsSync(path.join(meta.paths.backups, name, 'sessions', meta.ids.beta)), true)
  const restoreRes = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/restore-backup').handler(
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-cleanup': '1' },
      body: { name },
    }),
    restoreRes,
  )
  assert.equal(restoreRes.status, 200)
  assert.equal(JSON.parse(restoreRes.body).ok, true)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), true)
  assert.deepEqual(events, [['api-session/removed', meta.ids.beta]], '还原不会额外发送 removed 事件；由 Client 主动 refresh 取回摘要')
})

test('HTTP：孤儿附件清理和永久删除备份无需确认字段，分别移动与销毁', async () => {
  const meta = buildFixture(path.join(CASES, 'host-http-clean-delete'))
  const { ctx, routes } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const post = (body) => makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-cleanup': '1' },
    body,
  })

  const rel = 'files/dd/' + meta.digests.orphanFile
  const cleanRes = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/clean-orphans').handler(post({ paths: [rel] }), cleanRes)
  assert.equal(cleanRes.status, 200)
  const cleaned = JSON.parse(cleanRes.body)
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.data.moved.length, 2, 'files/ 与同摘要本体一起移入备份')
  assert.equal(fs.existsSync(meta.attachments.fileLink), false)
  assert.equal(fs.existsSync(meta.attachments.fileObj), false)
  assert.equal(fs.existsSync(meta.attachments.freshObj), true, '30 分钟内改动的附件仍受保护')

  const backupName = 'session-cleanup-2026-01-01T00-00-00'
  const deleteRes = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/delete-backups').handler(post({ names: [backupName] }), deleteRes)
  assert.equal(deleteRes.status, 200)
  const deleted = JSON.parse(deleteRes.body)
  assert.equal(deleted.ok, true)
  assert.deepEqual(deleted.data.removed, [backupName])
  assert.equal(fs.existsSync(path.join(meta.paths.backups, backupName)), false)
  assert.equal(fs.existsSync(meta.paths.bucketA), true, '只动备份，不碰真实会话')
})

test('HTTP：/set-lock 仍需自定义头与 JSON；上锁和解锁直接生效，保护规则不变', async () => {
  const meta = buildFixture(path.join(CASES, 'host-lock'))
  const { ctx, routes } = makeCtx(meta)
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const route = findRoute(routes, '/dsh-cleanup/api/set-lock')
  const post = (body, headers = {}) => makeReq({
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json', 'x-dsh-cleanup': '1' }, headers),
    body,
  })

  // 缺自定义头 → 403（CSRF 闸门）
  let res = makeRes()
  await route.handler(post({ id: meta.ids.alpha, locked: true }, { 'x-dsh-cleanup': undefined }), res)
  assert.equal(res.status, 403)

  // 自定义头还在，但不是 JSON → 仍被 403 拦下，锁名单没动
  res = makeRes()
  await route.handler(post({ id: meta.ids.alpha, locked: true }, { 'content-type': 'text/plain' }), res)
  assert.equal(res.status, 403)

  // 上锁直接成功（无确认字段）
  res = makeRes()
  await route.handler(post({ id: meta.ids.alpha, locked: true }), res)
  assert.equal(res.status, 200)
  const locked = JSON.parse(res.body)
  assert.equal(locked.ok, true)
  assert.equal(locked.data.locked, true)
  assert.deepEqual(locked.data.lockedSessionIds, [meta.ids.alpha])

  // 上锁的对话删不掉（请求成功但跳过，目录还在）
  const del = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/delete-sessions').handler(
    post({ ids: [meta.ids.alpha] }),
    del,
  )
  assert.equal(del.status, 200)
  assert.equal(JSON.parse(del.body).code, 'NOTHING_TO_DO')
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), true)

  // 解锁也直接生效；解锁后可以删
  res = makeRes()
  await route.handler(post({ id: meta.ids.alpha, locked: false }), res)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body).data.lockedSessionIds, [])
  const del2 = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/delete-sessions').handler(post({ ids: [meta.ids.alpha] }), del2)
  assert.equal(JSON.parse(del2.body).ok, true)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), false)

  // 内置保护的对话：面板不能加锁也不能解锁
  res = makeRes()
  await route.handler(post({ id: PROTECTED_ID, locked: false }), res)
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).code, 'PROTECTED_BASELINE')

  // /meta 能读到锁名单；版本已切换，且不再下发 recentSessionMinutes
  res = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/meta').handler(makeReq(), res)
  const metaPayload = JSON.parse(res.body).data
  assert.deepEqual(metaPayload.lockedIds, [])
  assert.equal(metaPayload.version, '0.4.0')
  assert.equal(metaPayload.freshMinutes, 30)
  assert.equal(Object.prototype.hasOwnProperty.call(metaPayload, 'recentSessionMinutes'), false)
})

test('HTTP：GET 端点不接受 POST，方法不匹配返回 405', async () => {
  const meta = buildFixture(path.join(CASES, 'host-405'))
  const { ctx, routes } = makeCtx()
  apply(ctx, { dshHome: meta.dshHome, protectedSessionIds: [PROTECTED_ID] })
  const res = makeRes()
  await findRoute(routes, '/dsh-cleanup/api/health').handler(makeReq({ method: 'POST' }), res)
  assert.equal(res.status, 405)
})
