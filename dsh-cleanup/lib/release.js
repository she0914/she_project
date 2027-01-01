// DSH 0.4.0-rc.1 Web retains the Agent but not the public AgentHandle.
// Its workspace/session-stop listener cancels a turn without closing the writer.
// Use the *one* Cordis composite for this agent, which runs the same teardown
// as AgentHandle.dispose (cancel → idle → close writer → detach registries).
// Isolate the version-specific lookup here. Never dispose a shared fiber, call
// rawDispose, tamper with the writer tracker, or unlink a lease file.
function scopedTeardown(agent) {
  const fiber = agent.ctx?.fiber?.parent?.fiber
  if (!fiber?.getEffects || !fiber._disposables?.[Symbol.iterator]) return
  const label = `agentLoop.scope(${agent.id})`
  const metas = fiber.getEffects().filter(meta => meta.label === label)
  if (metas.length !== 1) return
  const matches = [...fiber._disposables].filter(dispose => typeof dispose === 'function' &&
    Object.getOwnPropertySymbols(dispose).some(key => dispose[key] === metas[0]))
  if (matches.length === 1) return matches[0]
}

export async function releaseSelected(ctx, ids, timeout = 15000) {
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const owners = new Map(ids.map(id => [id, agents?.get(id)]))
  let expired = false
  const stop = async () => {
    // Ask the owners first (jobs, schedules, subagents and pending turns).
    // A listener may already have disposed some or all of the selected set.
    await ctx.parallel('workspace/session-stop', { sessionIds: ids.slice() })
    for (const id of ids.slice().reverse()) {
      if (expired) return
      const agent = agents?.get(id)
      if (agent && agent !== owners.get(id)) throw new Error('对话已被重新打开，请重新选择。')
      if (!agent || agent.id !== id || agent.session !== sessions.get(id)) continue
      const dispose = scopedTeardown(agent)
      if (dispose) await dispose()
      else {
        if (agent.status === 'running') agent.cancel({ kind: 'user' })
        await agent.whenIdle()
        if (sessions.get(id) === agent.session) await sessions.flush(agent.session)
      }
    }
  }
  let timer
  try {
    await Promise.race([stop(), new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true
        reject(new Error('停止超时，原会话仍保留。请稍后重试。'))
      }, timeout)
    })])
  } finally { clearTimeout(timer) }
}
