import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { allSessionDirs, isDir, readBackupManifest, readJson } from './core.js'

// DSH deleteSession deletes a whole tree. Use the same stored + live headers as
// the registry, not delegationDepth, titles, or the currently visible sidebar.
function plan(headers, selected) {
  const children = new Map()
  const parents = new Map()
  for (const { id, parentSession, origin } of headers) {
    if (!parentSession || (origin !== 'subagent' && origin !== 'side')) continue
    if (!children.has(parentSession)) children.set(parentSession, new Set())
    children.get(parentSession).add(id)
    parents.set(id, parentSession)
  }
  const groups = []
  const seen = new Set()
  for (const id of selected.keys()) {
    if (selected.has(parents.get(id))) continue
    const group = [id]
    for (const member of group) {
      if (seen.has(member)) throw new Error('会话关系异常，已停止删除。')
      seen.add(member)
      group.push(...(children.get(member) || []))
    }
    groups.push(group)
  }
  if ([...selected.keys()].some(id => !seen.has(id))) throw new Error('会话关系存在循环，已停止删除。')
  return groups
}

function copySession(source, target) {
  // session.lock is a process lease, not history. Never expose a partial copy
  // to the restore operation, even when the disk fills up mid-copy.
  const staging = path.join(path.dirname(target), '..', 'staging', path.basename(target))
  fs.cpSync(source, staging, {
    recursive: true, force: false, errorOnExist: true, preserveTimestamps: true,
    filter(file) {
      if (file === path.join(source, 'session.lock')) return false
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('会话目录含链接，不能安全备份。')
      return true
    },
  })
  fs.renameSync(staging, target)
}

export async function deleteWithRegistry({ host, picked, byId, backupSessions, protectedIds }) {
  const { registry, persistence, sessions, release } = host
  const selected = new Map(picked.map(s => [s.id, s]))
  const snapshots = new Map((await persistence.list()).map(s => [s.header.id, s]))
  const headers = [...snapshots.values(), ...sessions.list()].map(s => s.header)
  const moved = [], failed = [], warnings = []
  for (const group of plan(headers, selected)) {
    const root = group[0]
    const members = group.filter(id => selected.has(id))
    let reason = 'PRECHECK_FAILED'
    let attempted = false
    try {
      for (const id of group) {
        const s = byId.get(id)
        if (!selected.has(id) || protectedIds().has(id)) {
          reason = 'DEPENDENT_SESSION'
          throw new Error('关联对话未选中、已上锁或受保护，请检查后一起选择：' + (s?.title || id))
        }
        const location = snapshots.get(id)?.location
        if (location?.kind !== 'jsonl' || path.relative(s.dir, path.dirname(location.path)) !== '') {
          throw new Error('无法核对宿主的会话存储位置，未删除：' + s.title)
        }
      }
      const header = snapshots.get(root)?.header
      if (header?.origin === 'subagent' && headers.some(h => h.id === header.parentSession)) {
        reason = 'DEPENDENT_SESSION'
        throw new Error('请同时选中子代理的主对话：' + (byId.get(header.parentSession)?.title || header.parentSession))
      }
      const allowed = new Set(group)
      // A delayed close may release its lease shortly after the stop request.
      // Re-snapshot and re-backup on every retry, never reuse a stale copy.
      const waits = [0, 120, 400, 1000]
      for (const wait of waits) {
        if (wait) await delay(wait)
        reason = 'RELEASE_FAILED'
        await release(group)
        const stored = await persistence.list()
        const current = [...stored, ...sessions.list()]
        if (current.some(({ header: h }) => allowed.has(h.parentSession) &&
          (h.origin === 'side' || h.origin === 'subagent') && !allowed.has(h.id))) {
          throw new Error('关联对话已变化，请刷新后重新选择。')
        }
        const revisions = new Map(stored.map(s => [s.header.id, s]))
        for (const id of group) {
          const previous = snapshots.get(id), now = revisions.get(id)
          if (!now || now.header.createdAt !== previous.header.createdAt || now.location?.path !== previous.location.path || protectedIds().has(id)) {
            throw new Error('会话位置、身份或保护状态已变化，请重新选择。')
          }
        }
        reason = 'BACKUP_FAILED'
        for (const id of group) {
          const target = path.join(backupSessions, id)
          // A reservation failure happens before any deletion. Only discard
          // our own previous copy with its source still present and verified.
          if (wait) {
            if (path.dirname(target) !== backupSessions || !isDir(selected.get(id).dir)) throw new Error('原会话已变化，停止重试。')
            fs.rmSync(target, { recursive: true })
          }
          copySession(selected.get(id).dir, target)
        }
        reason = 'DELETE_FAILED'
        attempted = true
        try {
          const deleted = new Set(await registry.deleteSession(root))
          if (group.some(id => !deleted.has(id) || fs.existsSync(selected.get(id).dir))) {
            throw new Error('宿主未完整删除该组对话。')
          }
          break
        } catch (e) {
          if (e?.name !== 'SessionAlreadyOwnedError') throw e
          if (wait === waits.at(-1)) {
            reason = 'WRITER_HELD'
            throw new Error('仍有写入者占用该会话。请关闭其他占用它的 DSH 实例后重试。')
          }
        }
      }
      moved.push(...members)
    } catch (err) {
      // The host can fail after deleting some children. Preserve their copies
      // and notify the sidebar only for records that really disappeared.
      for (const id of members) {
        const s = selected.get(id)
        const copy = path.join(backupSessions, id)
        if (attempted && !fs.existsSync(s.dir) && isDir(copy)) {
          moved.push(id)
          warnings.push(s.title + '：记录已删除，宿主未确认索引更新：' + err.message)
        } else {
          failed.push({ id, title: s.title, reason, message: err.message })
          if (isDir(copy)) {
            try { fs.renameSync(copy, path.join(backupSessions, '..', 'staging', id)) }
            catch (e) { warnings.push(e.message) }
          }
        }
      }
    }
  }
  return { moved: moved.map(id => ({ id, title: selected.get(id).title })), failed, warnings }
}

// Only repair confirmed moves made by this plugin. Missing headers alone can
// also mean a different backend, a pending write, or a disconnected volume.
export async function reconcileBackups(paths, host, protectedIds, notify) {
  if (!isDir(paths.backupsDir) || !isDir(paths.sessionsRoot)) return
  const ws = readJson(paths.workspaceJson)
  const accounts = Object.entries(ws?.tables?.workspaces || {})
  const refs = new Set([...(ws?.global?.archivedSessionIds || []), ...(ws?.global?.pinnedSessionIds || []),
    ...accounts.flatMap(([, record]) => record.sessionIds || [])])
  for (const { id } of allSessionDirs(paths)) refs.delete(id)
  if (!refs.size) return
  const { registry, persistence, sessions } = host
  for (const name of fs.readdirSync(paths.backupsDir)) {
    if (!name.startsWith('session-cleanup-')) continue
    const dir = path.join(paths.backupsDir, name)
    const manifest = readBackupManifest(dir)
    if (manifest?.kind !== 'sessions' || !Array.isArray(manifest.moved) || manifest.dshHome !== paths.dshHome) continue
    for (const id of manifest.moved) {
      if (!refs.has(id) || protectedIds().has(id) || path.basename(id) !== id || !isDir(path.join(dir, 'sessions', id))) continue
      if (await persistence.stat(id) || sessions.get(id)) continue
      for (const [key, record] of accounts) {
        if (record.sessionIds?.includes(id)) await registry.get(key)?.detachSession(id)
      }
      await registry.unpinSession(id)
      await registry.unarchiveSession(id)
      refs.delete(id)
      await notify?.(id)
    }
  }
}
