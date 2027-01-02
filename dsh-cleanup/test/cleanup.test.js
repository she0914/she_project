/**
 * 阶段 1 验收测试：全部在假 DSH_HOME 上跑，绝不碰真实数据。
 * 运行：node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPaths } from '../lib/paths.js'
import { createCleanupService, CleanupRefusal, } from '../lib/ops.js'
import { createLockStore } from '../lib/locks.js'
import { createScanner } from '../lib/scanner.js'
import { buildLiveCorpus, dirSize, listSessions, mb, scanAttachments } from '../lib/core.js'
import { buildFixture, fixtureHost, DIGEST, PROTECTED_ID } from './fixture.js'
import { readJson, registryIds } from '../lib/core.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CASES = path.join(HERE, '..', '_test', 'cases')

function makeCase(name, { emptyCorpus = false, locks, onSessionsRemoved } = {}) {
  const meta = buildFixture(path.join(CASES, name), { emptyCorpus })
  const paths = createPaths(meta.dshHome)
  const host = fixtureHost(meta)
  const service = createCleanupService({
    dshHome: meta.dshHome,
    paths,
    protectedSessionIds: [PROTECTED_ID],
    getHost: () => host,
    locks: locks === undefined ? createLockStore({ file: paths.locksFile }) : locks,
    onSessionsRemoved,
  })
  return { meta, service, paths, host }
}

const byId = (res, id) => res.data.items.find((x) => x.id === id)

test('标题提取：provider 优先 / projcache 优先 / user-message 兜底 / 空对话', async () => {
  const { meta, service } = makeCase('titles')
  const res = await service.sessions()
  assert.equal(res.ok, true)
  assert.equal(res.data.total, 5)

  assert.equal(byId(res, meta.ids.alpha).title, '模型生成的正式标题')
  assert.equal(byId(res, meta.ids.beta).title, '缓存里的标题B')
  assert.equal(byId(res, meta.ids.gamma).title, '第一条用户消息就是标题')
  assert.equal(byId(res, meta.ids.delta).title, '(无标题)')
  assert.equal(byId(res, meta.ids.delta).hasLog, false)
  assert.equal(byId(res, meta.ids.protected).title, '我的第一次 DSH 对话')

  // 保护标记与归档标记
  assert.equal(byId(res, meta.ids.protected).protected, true)
  assert.equal(byId(res, meta.ids.gamma).archived, true)
  assert.equal(byId(res, meta.ids.beta).newest, true)
})

test('孤儿判定：严格 sha256 匹配、硬链接不重复计数、tmp 不参与', async () => {
  const { meta, service } = makeCase('orphans')
  const res = await service.orphans()
  assert.equal(res.ok, true)
  assert.equal(res.data.scanned, true)

  // 4 个真实文件（含 1 个"新鲜"文件），另加 1 条 files/ 硬链接引用
  assert.equal(res.data.totalItems, meta.expected.orphanCount)
  assert.equal(res.data.totalBytes, meta.expected.orphanBytes)
  assert.equal(res.data.items.length, meta.expected.orphanEntries)

  const subs = res.data.items.map((x) => x.sub).sort()
  assert.deepEqual(subs, ['file-objects', 'files', 'objects', 'objects', 'request-images'])

  const fileLink = res.data.items.find((x) => x.sub === 'files')
  assert.equal(fileLink.bytes, 0, 'files/ 硬链接不应重复计入体积')
  assert.equal(fileLink.linked, true)

  const fresh = res.data.items.find((x) => x.relPath.includes(DIGEST.freshObject))
  assert.equal(fresh.fresh, true)
  const tmp = res.data.items.find((x) => x.relPath.startsWith('tmp/'))
  assert.equal(tmp, undefined, 'tmp/ 绝不出现在孤儿列表里')

  // 与底层算法直接对账
  const att = scanAttachments(createPaths(meta.dshHome), buildLiveCorpus(createPaths(meta.dshHome)))
  assert.equal(att.orphanCount, meta.expected.orphanCount)
  assert.equal(att.orphanBytes, meta.expected.orphanBytes)
})

test('备份后由宿主删除对话及置顶、工作区记录；受保护会话被跳过', async () => {
  const notified = []
  const { meta, service, host, paths } = makeCase('delete', { onSessionsRemoved: (id) => { notified.push(id) } })
  host.update(g => { g.pinnedSessionIds = [meta.ids.alpha] })

  const res = await service.deleteSessions(
    [meta.ids.alpha, meta.ids.beta, meta.ids.protected],
  )
  assert.equal(res.ok, true)
  assert.equal(res.data.moved.length, 2)
  assert.equal(res.data.skipped.length, 1)
  assert.equal(res.data.skipped[0].reason, 'PROTECTED')
  assert.deepEqual(notified.slice().sort(), [meta.ids.alpha, meta.ids.beta].sort(), '只有真正移入备份的会话才通知前端')

  assert.deepEqual(host.calls, [meta.ids.alpha, meta.ids.beta])

  // 目录已搬走
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), false)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), false)
  // 受保护会话还在
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.protected)), true)

  // 备份结构
  const backupName = path.basename(res.data.backupDir)
  assert.equal(fs.existsSync(path.join(res.data.backupDir, 'sessions', meta.ids.alpha)), true)
  assert.equal(fs.existsSync(path.join(res.data.backupDir, 'workspace.json.bak')), true)
  const manifest = JSON.parse(fs.readFileSync(path.join(res.data.backupDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.kind, 'sessions')
  assert.equal(manifest.items.length, 2)

  assert.equal(registryIds(paths).includes(meta.ids.alpha), false)
  assert.deepEqual(readJson(paths.workspaceJson).global.pinnedSessionIds, [])
  assert.deepEqual(readJson(paths.workspaceJson).global.archivedSessionIds, [meta.ids.gamma])
  assert.equal(fixtureHost(meta).persistence.stat(meta.ids.alpha), undefined)

  // 还原闭环
  const restored = await service.restoreBackup(backupName)
  assert.equal(restored.ok, true)
  assert.equal(restored.data.restored.length, 2)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), true)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), true)
  assert.ok(registryIds(paths).includes(meta.ids.alpha))
  assert.deepEqual(readJson(paths.workspaceJson).global.pinnedSessionIds, [meta.ids.alpha])
})

test('面板删除无需确认词：只传 ids 就直接备份并删除', async () => {
  const { meta, service, host } = makeCase('direct-delete')
  const res = await service.deleteSessions([meta.ids.alpha])
  assert.equal(res.ok, true)
  assert.deepEqual(res.data.moved.map((x) => x.id), [meta.ids.alpha])
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), false)
  assert.equal(fs.existsSync(path.join(res.data.backupDir, 'sessions', meta.ids.alpha)), true, '仍先移入备份')
  assert.deepEqual(host.calls, [meta.ids.alpha])
})

test('已归档的会话也从归档和侧栏移除', async () => {
  const { meta, service, host, paths } = makeCase('already-archived')
  assert.equal(byId(await service.sessions(), meta.ids.gamma).archived, true)
  const res = await service.deleteSessions([meta.ids.gamma])
  assert.equal(res.ok, true)
  assert.deepEqual(host.calls, [meta.ids.gamma])
  assert.deepEqual(readJson(paths.workspaceJson).global.archivedSessionIds, [])
  assert.ok(!registryIds(paths).includes(meta.ids.gamma))
  assert.equal(fs.existsSync(path.join(meta.paths.bucketB, meta.ids.gamma)), false)
})

test('宿主缺少删除能力时不降级到归档或直接修改名单', async () => {
  const { meta, paths } = makeCase('no-registry')
  const service = createCleanupService({ dshHome: meta.dshHome, paths })
  const before = readJson(paths.workspaceJson)
  assert.equal((await service.deleteSessions([meta.ids.alpha])).code, 'DELETE_UNAVAILABLE')
  assert.deepEqual(readJson(paths.workspaceJson), before)
  assert.ok(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)))
})

test('备份写入失败时不删除也不发布残缺备份', async t => {
  const { meta, service, host } = makeCase('copy-failure')
  t.mock.method(fs, 'cpSync', () => { throw new Error('disk full') })
  const result = await service.deleteSessions([meta.ids.alpha])
  assert.equal(result.data.failed[0].reason, 'BACKUP_FAILED')
  assert.deepEqual(host.calls, [])
  assert.ok(host.persistence.stat(meta.ids.alpha))
  assert.equal((await service.backups()).data.items.filter(b => b.restorable).length, 1)
})

test('部分失败只通知已删除的成员；失败项不能还原覆盖原记录', async () => {
  const seen = []
  const { meta, service, host } = makeCase('partial', { onSessionsRemoved: id => seen.push(id) })
  const { alpha, beta } = meta.ids
  const original = host.registry.deleteSession
  host.registry.deleteSession = async id => {
    if (id === beta) throw new Error('locked by another process')
    return original(id)
  }
  const result = await service.deleteSessions([alpha, beta])
  assert.deepEqual(seen, [alpha])
  assert.equal(result.data.failed[0].id, beta)
  assert.ok(host.persistence.stat(beta))
  assert.deepEqual(fs.readdirSync(path.join(result.data.backupDir, 'sessions')), [alpha])
})

test('修复旧索引需要备份凭据，不碰仍在线、已还原和无来源的幽灵项', async () => {
  const seen = []
  const { meta, paths, service, host } = makeCase('reconcile', { onSessionsRemoved: id => seen.push(id) })
  const { alpha, gamma } = meta.ids
  const dir = path.join(paths.backupsDir, 'session-cleanup-legacy')
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
  fs.renameSync(path.join(meta.paths.bucketB, gamma), path.join(dir, 'sessions', gamma))
  fs.mkdirSync(path.join(dir, 'sessions', alpha))
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ kind: 'sessions', dshHome: meta.dshHome, moved: [gamma, alpha] }))
  host.live.set(gamma, { header: { id: gamma } })
  await service.repairSidebar()
  assert.deepEqual(seen, [])
  host.live.clear()
  await service.repairSidebar()
  await service.repairSidebar()
  assert.deepEqual(seen, [gamma])
  assert.ok(!registryIds(paths).includes(gamma))
  assert.ok(registryIds(paths).includes(alpha))
  assert.ok(registryIds(paths).includes('session-ghost-0000'))
  assert.deepEqual(readJson(paths.workspaceJson).global.archivedSessionIds, [])
  assert.ok(fs.existsSync(path.join(dir, 'sessions', gamma)))
})

test('最近 5 分钟限制已移除：刚刚写过的对话也能直接删除', async () => {
  const { meta, service } = makeCase('recent-restriction-removed')
  const log = fs.readdirSync(path.join(meta.paths.bucketA, meta.ids.beta))[0]
  fs.utimesSync(path.join(meta.paths.bucketA, meta.ids.beta, log), new Date(), new Date())

  const beta = byId(await service.sessions(), meta.ids.beta)
  assert.equal(beta.newest, true)
  assert.equal(Object.prototype.hasOwnProperty.call(beta, 'recent'), false, '不再下发 recent 限制字段')

  const res = await service.deleteSessions([meta.ids.beta])
  assert.equal(res.ok, true)
  assert.deepEqual(res.data.moved.map((x) => x.id), [meta.ids.beta])
  assert.equal(res.data.skipped.length, 0)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), false)
  assert.equal(fs.existsSync(path.join(res.data.backupDir, 'sessions', meta.ids.beta)), true)
})

test('运行中会话强制停止，未选择的任务不被打断', async () => {
  const notified = []
  const { meta, service, host } = makeCase('active', { onSessionsRemoved: (id) => { notified.push(id) } })
  host.active.add(meta.ids.alpha)
  host.active.add(meta.ids.beta)
  host.live.set(meta.ids.alpha, { header: { id: meta.ids.alpha } })
  const res = await service.deleteSessions([meta.ids.alpha])
  assert.equal(res.ok, true)
  assert.deepEqual([...host.active], [meta.ids.beta])
  assert.deepEqual(host.calls, [meta.ids.alpha])
  assert.deepEqual(notified, [meta.ids.alpha])
})

test('延迟关闭后重试并使用最后写入的备份，失败尝试不产生重复副本', async () => {
  const { meta, service, host } = makeCase('delayed-writer')
  const original = host.registry.deleteSession
  let tries = 0
  host.registry.deleteSession = async id => {
    if (++tries > 1) return original(id)
    fs.writeFileSync(path.join(meta.paths.bucketA, id, 'final.txt'), 'drained')
    throw Object.assign(new Error('busy'), { name: 'SessionAlreadyOwnedError' })
  }
  const result = await service.deleteSessions([meta.ids.alpha])
  assert.equal(tries, 2)
  assert.equal(fs.readFileSync(path.join(result.data.backupDir, 'sessions', meta.ids.alpha, 'final.txt'), 'utf8'), 'drained')
  assert.deepEqual(fs.readdirSync(path.join(result.data.backupDir, 'staging')), [])
})

test('外部持续占用时不伪报成功，不更改工作区和原始会话', async () => {
  const { meta, service, paths, host } = makeCase('external-writer')
  const before = readJson(paths.workspaceJson)
  host.registry.deleteSession = async () => { throw Object.assign(new Error('busy'), { name: 'SessionAlreadyOwnedError' }) }
  const result = await service.deleteSessions([meta.ids.alpha])
  assert.equal(result.ok, false)
  assert.equal(result.data.failed[0].reason, 'WRITER_HELD')
  assert.deepEqual(readJson(paths.workspaceJson), before)
  assert.ok(host.persistence.stat(meta.ids.alpha))
})

test('关联子对话必须同时选中且未锁；全组备份后只调用一次宿主删除，通知异常不丢后续通知', async () => {
  const notified = []
  const { meta, service, paths, host } = makeCase('subtree', {
    onSessionsRemoved: (id) => {
      notified.push(id)
      if (notified.length === 1) throw new Error('listener down')
    },
  })

  const { alpha, beta, gamma } = meta.ids
  host.lineage.set(beta, { origin: 'subagent', parentSession: alpha })
  host.active.add(alpha)
  host.active.add(beta)
  host.lineage.set(gamma, { origin: 'rewind', parentSession: alpha })
  assert.equal((await service.deleteSessions([alpha])).data.failed[0].reason, 'DEPENDENT_SESSION')
  await service.setLock(beta, true)
  assert.equal((await service.deleteSessions([alpha, beta])).ok, false)
  assert.deepEqual([...host.active], [alpha, beta])
  assert.deepEqual(host.calls, [])
  await service.setLock(beta, false)
  const original = host.registry.deleteSession
  host.registry.deleteSession = id => {
    const backup = fs.readdirSync(paths.backupsDir).find(name => fs.existsSync(path.join(paths.backupsDir, name, 'sessions', alpha)))
    assert.ok(fs.existsSync(path.join(paths.backupsDir, backup, 'sessions', beta, 'session.v4.jsonl.zstd')))
    return original(id)
  }
  const res = await service.deleteSessions([beta, alpha])
  assert.equal(res.ok, true)
  assert.deepEqual(host.calls, [alpha])
  assert.ok(host.persistence.stat(gamma))
  assert.deepEqual(res.data.moved.map((x) => x.id).sort(), [meta.ids.alpha, meta.ids.beta].sort())
  assert.deepEqual(notified.slice().sort(), [meta.ids.alpha, meta.ids.beta].sort(), '即使第一个通知抛错，后面的会话仍会收到通知')
  assert.equal(fs.existsSync(path.join(paths.sessionsRoot, '--C-dsh--', meta.ids.alpha)), false)
  assert.equal(fs.existsSync(path.join(paths.sessionsRoot, '--C-dsh--', meta.ids.beta)), false)
})

test('清孤儿：选 files/ 自动带上 file-objects 本体；新鲜文件跳过；tmp 不动', async () => {
  const { meta, service } = makeCase('clean-orphans')
  const rel = 'files/dd/' + DIGEST.orphanFile
  const res = await service.cleanOrphans([rel])
  assert.equal(res.ok, true)
  assert.equal(res.data.moved.length, 2, 'files/ 与 file-objects 本体都要搬')

  assert.equal(fs.existsSync(meta.attachments.fileLink), false)
  assert.equal(fs.existsSync(meta.attachments.fileObj), false)
  assert.equal(fs.existsSync(path.join(meta.paths.v1, 'tmp', 'upload-in-progress.bin')), true, 'tmp 绝不能被碰')
  assert.equal(fs.existsSync(meta.attachments.freshObj), true, '新鲜文件必须保留')
  assert.equal(res.data.freedBytes, 4096)

  const manifestPath = path.join(res.data.backupDir, 'manifest.txt')
  assert.equal(fs.existsSync(manifestPath), true)
  assert.match(fs.readFileSync(manifestPath, 'utf8'), /files\/dd\//)

  const backupName = path.basename(res.data.backupDir)
  const restored = await service.restoreBackup(backupName)
  assert.equal(restored.ok, true)
  assert.equal(fs.existsSync(meta.attachments.fileLink), true)
  assert.equal(fs.existsSync(meta.attachments.fileObj), true)
})

test('新鲜文件被单独选中时也会被跳过', async () => {
  const { meta, service } = makeCase('clean-fresh')
  const rel = 'objects/ab/' + DIGEST.freshObject
  const res = await service.cleanOrphans([rel])
  assert.equal(res.ok, false)
  assert.equal(res.code, 'NOTHING_TO_DO')
  assert.equal(res.data.skipped[0].reason, 'FRESH')
  assert.equal(fs.existsSync(meta.attachments.freshObj), true)
})

test('没有语料时拒绝清理孤儿（不猜、不乱删）', async () => {
  const { meta, service } = makeCase('no-corpus', { emptyCorpus: true })
  void meta
  await assert.rejects(
    () => service.cleanOrphans(['objects/aa/x']),
    (e) => e instanceof CleanupRefusal && e.code === 'NO_CORPUS',
  )
})

test('非法路径与非法备份名被拒绝', async () => {
  const { service } = makeCase('traversal')
  // 清单里没有的路径一律当成"不是孤儿"，不会去拼路径
  const traversal = await service.cleanOrphans(['../storages/workspace.json'])
  assert.equal(traversal.ok, false)
  assert.equal(traversal.code, 'NOTHING_TO_DO')
  await assert.rejects(
    () => service.restoreBackup('..'),
    (e) => e instanceof CleanupRefusal && e.code === 'BAD_BACKUP_NAME',
  )
  await assert.rejects(
    () => service.deleteBackups(['..\\..']),
    (e) => e instanceof CleanupRefusal && e.code === 'BAD_BACKUP_NAME',
  )
})

test('永久删除备份：只传备份名就直接执行，只删备份、不碰会话', async () => {
  const { meta, service } = makeCase('delete-backup')
  const name = 'session-cleanup-2026-01-01T00-00-00'
  const res = await service.deleteBackups([name])
  assert.equal(res.ok, true)
  assert.equal(res.data.removed.length, 1)
  assert.equal(fs.existsSync(path.join(meta.paths.backups, name)), false)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.alpha)), true)
})

test('永久删除备份：嵌套的只读附件对象也能一并销毁', async () => {
  const { meta, service } = makeCase('delete-backup-readonly')
  const name = 'orphan-attachments-2026-01-01T00-00-00'
  const dir = path.join(meta.paths.backups, name)
  const nested = path.join(dir, 'attachments', 'objects', 'bb')
  fs.mkdirSync(nested, { recursive: true })
  const objectFile = path.join(nested, DIGEST.orphanObject)
  fs.writeFileSync(objectFile, 'readonly-object')
  fs.chmodSync(objectFile, 0o444)
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{}')

  const res = await service.deleteBackups([name])
  assert.equal(res.ok, true)
  assert.deepEqual(res.data.removed, [name])
  assert.equal(fs.existsSync(dir), false)
  assert.equal(fs.existsSync(path.join(meta.paths.backups, 'session-cleanup-2026-01-01T00-00-00')), true, '其他备份不受影响')
})

test('体检数字自洽', async () => {
  const { meta, service } = makeCase('health')
  const res = await service.health()
  assert.equal(res.ok, true)
  assert.equal(res.data.sessionCount, 5)
  const expectedSessionBytes = listSessions(createPaths(meta.dshHome)).reduce((s, x) => s + x.size, 0)
  assert.equal(res.data.sessionBytes, expectedSessionBytes)
  assert.equal(res.data.attachments.orphanCount, meta.expected.orphanCount)
  assert.equal(res.data.attachments.orphanBytes, meta.expected.orphanBytes)
  assert.equal(res.data.backups.count, 2)
  assert.equal(res.data.backups.bytes, meta.expected.backupsBytes)
  assert.equal(res.data.reclaimableBytes, meta.expected.backupsBytes + meta.expected.orphanBytes)
  assert.equal(res.data.ghosts.count, 1)
  assert.deepEqual(res.data.strays.ids, [], '夹具里没有游离会话')
  assert.deepEqual(res.data.protected.present, [PROTECTED_ID])
})

test('worker 扫描与同步扫描结果一致', async () => {
  const { meta } = makeCase('worker')
  const scanner = createScanner({ dshHome: meta.dshHome })
  try {
    const worker = await scanner.scan('health')
    const paths = createPaths(meta.dshHome)
    const corpus = buildLiveCorpus(paths)
    const inline = scanAttachments(paths, corpus)
    assert.equal(worker.sessions.length, 5)
    assert.deepEqual(worker.attachmentScan.orphans.map((o) => o.path).sort(), inline.orphans.map((o) => o.path).sort())
    assert.equal(worker.attachmentScan.orphanBytes, inline.orphanBytes)
    assert.equal(worker.dirCount, 5)
  } finally {
    await scanner.dispose()
  }
})

test('真实数据只读体检：不产生任何写入', { skip: !process.env.DSH_TEST_READONLY_HOME }, async () => {
  const realHome = process.env.DSH_TEST_READONLY_HOME
  if (!realHome || !fs.existsSync(path.join(realHome, 'sessions'))) {
    return
  }
  const before = fs.statSync(path.join(realHome, 'storages', 'workspace.json')).mtimeMs
  const service = createCleanupService({
    dshHome: realHome,
    paths: createPaths(realHome),
    protectedSessionIds: [PROTECTED_ID],
  })
  const health = await service.health()
  assert.equal(health.ok, true)
  assert.ok(health.data.sessionCount > 0)
  const after = fs.statSync(path.join(realHome, 'storages', 'workspace.json')).mtimeMs
  assert.equal(after, before, '体检不允许改动真实 workspace.json')
})

test('与 CLI --health 的数字对账（需要先跑 test/build-parity.js 和 CLI）', async (t) => {
  const file = path.join(CASES, 'parity', 'cli-health.txt')
  if (!fs.existsSync(file)) {
    t.skip('还没有 cli-health.txt')
    return
  }
  const metaPath = path.join(CASES, 'parity', 'meta.json')
  const dshHome = JSON.parse(fs.readFileSync(metaPath, 'utf8')).dshHome
  const service = createCleanupService({
    dshHome,
    paths: createPaths(dshHome),
    protectedSessionIds: [PROTECTED_ID],
  })
  const health = await service.health()
  const text = fs.readFileSync(file, 'utf8')

  const sessions = text.match(/【对话】共\s*(\d+)\s*个，合计\s*([0-9.]+ [A-Z]?B)/)
  const orphans = text.match(/孤儿附件\s+(\d+)\s*个，([0-9.]+ [A-Z]?B)/)
  const backups = text.match(/备份占用\s+(\d+)\s*个，([0-9.]+ [A-Z]?B)/)
  assert.ok(sessions, 'CLI 输出里找不到对话行')
  assert.ok(orphans, 'CLI 输出里找不到孤儿附件行')
  assert.ok(backups, 'CLI 输出里找不到备份行')

  assert.equal(Number(sessions[1]), health.data.sessionCount)
  assert.equal(sessions[2], mb(health.data.sessionBytes))
  assert.equal(Number(orphans[1]), health.data.attachments.orphanCount)
  assert.equal(orphans[2], mb(health.data.attachments.orphanBytes))
  assert.equal(Number(backups[1]), health.data.backups.count)
  assert.equal(backups[2], mb(health.data.backups.bytes))
})

/* ---------------- 运行时锁名单（面板点击上锁 / 解锁直接生效） ---------------- */

test('上锁：直接生效、要存在、落盘持久；上锁后删除会被跳过，解锁后恢复可删', async () => {
  const { meta, service, paths } = makeCase('locks')
  await assert.rejects(() => service.setLock('session-nope-0000', true), (e) => e.code === 'NOT_FOUND')

  const res = await service.setLock(meta.ids.beta, true)
  assert.equal(res.ok, true)
  assert.deepEqual([...res.data.lockedSessionIds], [meta.ids.beta])
  assert.equal(fs.existsSync(paths.locksFile), true, '锁名单应当落盘')

  const sessions = await service.sessions()
  assert.equal(byId(sessions, meta.ids.beta).locked, true)
  assert.equal(byId(sessions, meta.ids.beta).protected, false, '上锁不等于内置保护')
  const health = await service.health()
  assert.deepEqual([...health.data.locks.ids], [meta.ids.beta])

  // 上锁后再删：被跳过，目录还在
  const del = await service.deleteSessions([meta.ids.beta])
  assert.equal(del.ok, false)
  assert.equal(del.code, 'NOTHING_TO_DO')
  assert.equal(del.data.skipped[0].reason, 'PROTECTED')
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), true)

  // 另一条路：cleanup_apply 的 Action 也一样被拦（同一条服务方法）
  const off = await service.setLock(meta.ids.beta, false)
  assert.equal(off.ok, true)
  assert.deepEqual([...off.data.lockedSessionIds], [])
  const del2 = await service.deleteSessions([meta.ids.beta])
  assert.equal(del2.ok, true)
  assert.equal(fs.existsSync(path.join(meta.paths.bucketA, meta.ids.beta)), false)
})

test('解锁：内置保护名单不能上锁也不能解锁；锁文件坏了按"没锁"处理', async () => {
  const { meta, service, paths } = makeCase('locks-baseline')
  await assert.rejects(
    () => service.setLock(PROTECTED_ID, true),
    (e) => e.code === 'PROTECTED_BASELINE',
  )
  await assert.rejects(
    () => service.setLock(PROTECTED_ID, false),
    (e) => e.code === 'PROTECTED_BASELINE',
  )

  fs.mkdirSync(path.dirname(paths.locksFile), { recursive: true })
  fs.writeFileSync(paths.locksFile, '{ 这不是 JSON')
  assert.deepEqual(createLockStore({ file: paths.locksFile }).list(), [])
  const res = await service.sessions()
  assert.equal(res.ok, true, '锁文件坏掉不能让列表打不开')
  assert.equal(res.data.items.every((s) => s.locked === false), true)

  // 坏文件会被下一次写覆盖
  const fixed = await service.setLock(meta.ids.alpha, true)
  assert.deepEqual([...fixed.data.lockedSessionIds], [meta.ids.alpha])
  assert.deepEqual([...createLockStore({ file: paths.locksFile }).list()], [meta.ids.alpha])
})
