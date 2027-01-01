import fs from 'node:fs'
import path from 'node:path'

// Empty session directories may still be owned; an empty backup may carry
// recovery state. Do not descend into installations, profiles or user skills.
const reserved = new Set(['sessions', 'backups', 'profiles', 'storages', 'skills', 'dsh-runtimes', 'dsh-cleanup'])
const structural = new Set(['attachments', 'attachments/v1', 'attachments/v1/tmp', 'attachments/v1/objects',
  'attachments/v1/files', 'attachments/v1/file-objects', 'attachments/v1/request-images', 'cache'])

export function idle(ctx) {
  try {
    const agents = ctx.get('agents').list()
    const jobs = ctx.get('jobs')
    if (agents.some(a => a.status !== 'idle')) return false
    // list() only sees unowned work. Check each owner as well.
    return [undefined, ...agents.map(a => a.id)].every(id =>
      jobs.list(id).every(j => ['completed', 'failed', 'killed'].includes(j.status)))
  } catch { return false }
}

export async function pruneEmpty(home, canRun) {
  const root = path.resolve(home)
  let removed = 0
  if (path.basename(root).toLowerCase() !== '.dsh' || !canRun()) return removed
  function local(dir) {
    const stat = fs.lstatSync(dir)
    return stat.isDirectory() && !stat.isSymbolicLink() && path.relative(dir, fs.realpathSync.native(dir)) === ''
  }
  async function visit(dir, rel) {
    if (!canRun()) return
    try {
      if (!local(dir)) return
      const entries = await fs.promises.readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const name = entry.name.toLowerCase()
        if (name === 'node_modules' || name === '.git' || (!rel && reserved.has(name))) continue
        if (!canRun()) return
        await visit(path.join(dir, entry.name), rel ? rel + '/' + name : name)
      }
      if (!rel || structural.has(rel) || !canRun() || !local(dir)) return
      // Non-recursive rmdir is the final atomic emptiness check. Never unlink
      // files, even if another writer creates one during traversal.
      if (!fs.readdirSync(dir).length) { fs.rmdirSync(dir); removed++ }
    } catch { /* Inaccessible, removed, in use or no longer empty: leave it. */ }
  }
  await visit(root, '')
  return removed
}

export function onStartup(ctx, home, busy, delayMs = 8000) {
  let closed = false, running
  const timer = setTimeout(() => {
    const canRun = () => !closed && !busy() && idle(ctx)
    running = pruneEmpty(home, canRun).then(count => {
      if (count) console.info('[dsh-cleanup] 启动清理空文件夹：', count)
    }).catch(e => console.warn('[dsh-cleanup] 启动清理失败：', e.message))
  }, delayMs)
  timer.unref?.()
  return () => { closed = true; clearTimeout(timer); return running }
}
