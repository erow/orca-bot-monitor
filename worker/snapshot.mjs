// Reads Orca's orchestration.db (read-only) and turns it into what the panel draws:
// nodes (bots, coordinators, workers), edges (who sent whom what), chains (one bot request's
// hops, or one Run's mail) and tasks (with their current Dispatch).
// Every query is a SELECT on a connection opened read-only; nothing here writes.
import { DatabaseSync } from 'node:sqlite'

// Counts in the map and the table come from these rows, so the limits sit well above a week's
// traffic; when one is hit the panel says so.
const MAX_MESSAGES = 5000
const MAX_BOT_REQUESTS = 2000
const MAX_DISPATCHES = 1500
const MAX_TASKS_ACTIVE = 150
const MAX_TASKS_SETTLED = 60
const MAX_CHAINS = 40
const MAX_RUN_CHAINS = 20
const MAX_CHAIN_HOPS = 60
// What is sent to the panel (an answer may be at most 1 MiB): newest messages first.
const MAX_ANSWER_BYTES = 900_000
const MAX_SHIPPED_EVENTS = 900
const MAX_SHIPPED_BODIES = 200
const MAX_SHIPPED_VIOLATIONS = 100
const BODY_CLIP = 500
const RECENT_MS = 90_000

// ---------------------------------------------------------------- database

export class OrcaDb {
  constructor(path) {
    this.path = path
    this.db = null
    this.columnCache = new Map()
  }

  open() {
    if (!this.db) {
      this.db = new DatabaseSync(this.path, { readOnly: true })
      this.db.exec('PRAGMA busy_timeout = 2000')
      this.db.exec('PRAGMA query_only = 1')
      this.columnCache.clear()
    }
    return this.db
  }

  close() {
    try {
      this.db?.close()
    } catch {
      // already closed
    }
    this.db = null
    this.columnCache.clear()
  }

  /** Columns a table has in this database (schemas differ across Orca versions). */
  columns(table) {
    const cached = this.columnCache.get(table)
    if (cached) return cached
    let names = new Set()
    try {
      names = new Set(this.open().prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name))
    } catch {
      // table missing
    }
    // Not cached when empty: Orca may create the table later.
    if (names.size) this.columnCache.set(table, names)
    return names
  }

  has(table) {
    return this.columns(table).size > 0
  }

  /** `col` when the table has it, else `NULL AS col`, so one query fits every schema. */
  pick(table, cols) {
    const have = this.columns(table)
    return cols.map((c) => (have.has(c) ? c : `NULL AS ${c}`)).join(', ')
  }

  all(sql, ...params) {
    return this.open().prepare(sql).all(...params)
  }

  /** Runs `query` with the ids in chunks (SQLite caps bound parameters). */
  byIds(ids, query) {
    const unique = [...new Set(ids.filter(Boolean))]
    const rows = []
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400)
      rows.push(...query(chunk.map(() => '?').join(','), chunk))
    }
    return rows
  }
}

// ---------------------------------------------------------------- helpers

/** SQLite `datetime('now')` text is UTC without a zone; make it ISO so the panel can parse it. */
export function isoOf(value) {
  if (!value) return null
  const text = String(value)
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(text)) return text
  return `${text.replace(' ', 'T')}Z`
}

function msOf(value) {
  const iso = isoOf(value)
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : 0
}

function clip(text, n = BODY_CLIP) {
  if (text == null) return null
  const s = String(text)
  return s.length > n ? `${s.slice(0, n)}…` : s
}

function firstLine(text, n = 80) {
  if (!text) return ''
  return clip(String(text).split('\n').find((line) => line.trim()) ?? '', n)
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function short(id) {
  if (!id) return '?'
  const s = String(id)
  return s.length > 10 ? `${s.slice(0, 8)}…` : s
}

/** Parses the watch rules setting: `A -> B` or `A -> B : question,handoff`, one per line. */
export function parseRules(text) {
  const rules = []
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    const m = line.match(/^(.+?)\s*(?:->|→)\s*(.+?)(?:\s*[:：]\s*(.+))?$/)
    if (!m) continue
    const types = m[3]
      ? m[3]
          .split(/[,，\s]+/)
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      : null
    rules.push({ from: m[1].trim().toLowerCase(), to: m[2].trim().toLowerCase(), types, text: line })
  }
  return rules
}

/**
 * `*` is any bot. It leaves out workers, Orca's own notices and a bot's chats writing to each
 * other: otherwise `* -> A` would fire on every worker report A gets. `worker` is any worker.
 */
function sideMatches(pattern, node) {
  if (pattern === '*') return node.kind === 'bot'
  if (pattern === 'worker') return node.kind === 'worker'
  return pattern === String(node.label).toLowerCase()
}

export function matchRule(rules, from, to, type) {
  const self = from.key === to.key
  return (
    rules.find(
      (r) =>
        !(self && (r.from === '*' || r.to === '*')) &&
        sideMatches(r.from, from) &&
        sideMatches(r.to, to) &&
        (!r.types || r.types.includes(String(type).toLowerCase()))
    ) ?? null
  )
}

/** Rule lines that can never fire: unreadable ones, and names no bot has (usually a typo). */
export function lintRules(text, botNames) {
  const problems = []
  const known = new Set(botNames.map((n) => String(n).toLowerCase()))
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    const [rule] = parseRules(line)
    if (!rule) {
      problems.push(`规则「${line}」看不懂，没有生效。写法：A -> B 或 A -> B : question,handoff`)
      continue
    }
    if (!known.size) continue
    for (const side of [rule.from, rule.to]) {
      if (side === '*' || known.has(side) || /^(worker|coordinator|chat|终端|@)/.test(side)) continue
      problems.push(`规则「${line}」里的「${side}」不是现有 bot 的名字，可能写错了`)
    }
  }
  return problems
}

// ---------------------------------------------------------------- snapshot

/**
 * @param {OrcaDb} db
 * @param {{ bots: any[], chats: Map<string, any>, byId: Map<string,string>, error: string|null }} directory
 * @param {{ windowHours: number, showHeartbeats: boolean, rules: ReturnType<typeof parseRules>, now?: number }} options
 */
export function buildSnapshot(db, directory, options) {
  const now = options.now ?? Date.now()
  const hours = Math.max(1, Math.min(720, Number(options.windowHours) || 24))
  const since = `-${hours} hours`
  const taskSince = `-${Math.max(hours, 24 * 7)} hours`
  const rules = options.rules ?? []
  const warnings = []
  if (directory.error) warnings.push(directory.error)

  // ---- raw rows
  const hasMessages = db.has('messages')
  const hasBotRequests = db.has('bot_requests')
  const hasDispatch = db.has('dispatch_contexts')
  const hasTasks = db.has('tasks')
  const hasRuns = db.has('runs')
  if (!hasMessages && !hasTasks) {
    warnings.push('数据库里没有 messages 和 tasks 表，可能不是 Orca 的 orchestration.db。')
  }

  const msgCols = [
    'sequence', 'id', 'run_id', 'from_handle', 'to_handle', 'subject', 'body', 'type',
    'priority', 'thread_id', 'read', 'created_at', 'delivered_at', 'delivery_contract'
  ]
  const heartbeatFilter = options.showHeartbeats ? '' : "AND type <> 'heartbeat'"
  let messages = hasMessages
    ? db.all(
        `SELECT ${db.pick('messages', msgCols)} FROM messages
         WHERE created_at >= datetime('now', ?) ${heartbeatFilter}
         ORDER BY sequence DESC LIMIT ?`,
        since,
        MAX_MESSAGES
      )
    : []
  if (messages.length === MAX_MESSAGES) {
    warnings.push(`这个窗口的消息超过 ${MAX_MESSAGES} 条，条数只算最近的 ${MAX_MESSAGES} 条。`)
  }

  const botRequests = hasBotRequests
    ? db.all(
        `SELECT message_id, root_key, from_bot_id, to_bot_id, purpose, depth, record, created_at
         FROM bot_requests WHERE created_at >= datetime('now', ?)
         ORDER BY created_at DESC LIMIT ?`,
        since,
        MAX_BOT_REQUESTS
      )
    : []

  // Bot request mail that fell outside the message limit still belongs on its chain.
  if (hasMessages && botRequests.length) {
    const have = new Set(messages.map((m) => m.id))
    const missing = botRequests.map((b) => b.message_id).filter((id) => !have.has(id))
    if (missing.length) {
      messages = messages.concat(
        db.byIds(missing, (marks, ids) =>
          db.all(`SELECT ${db.pick('messages', msgCols)} FROM messages WHERE id IN (${marks})`, ...ids)
        )
      )
    }
  }

  const dispCols = [
    'id', 'run_id', 'task_id', 'assignee_handle', 'assignee_orca_session_id', 'creator_dispatch_id',
    'creator_handle', 'creator_orca_session_id', 'origin_ref', 'status', 'failure_count',
    'last_failure', 'termination_reason', 'depth', 'dispatched_at', 'completed_at', 'created_at',
    'last_heartbeat_at', 'progress_note', 'progress_updated_at', 'follow_up_of_dispatch_id'
  ]
  const taskCols = [
    'id', 'run_id', 'parent_id', 'task_title', 'display_name', 'spec', 'status', 'deps', 'result',
    'created_at', 'completed_at'
  ]

  const activeTasks = hasTasks
    ? db.all(
        `SELECT ${db.pick('tasks', taskCols)} FROM tasks
         WHERE status IN ('pending','ready','dispatched','blocked')
           AND (status = 'dispatched' OR created_at >= datetime('now', ?))
         ORDER BY status = 'dispatched' DESC, status = 'blocked' DESC, created_at DESC LIMIT ?`,
        taskSince,
        MAX_TASKS_ACTIVE
      )
    : []
  if (activeTasks.length === MAX_TASKS_ACTIVE) {
    warnings.push(`未结束的 task 达到 ${MAX_TASKS_ACTIVE} 个的上限，处理中和阻塞的优先，等待中的可能没算全。`)
  }
  const settledTasks = hasTasks
    ? db.all(
        `SELECT ${db.pick('tasks', taskCols)} FROM tasks
         WHERE status IN ('completed','failed') AND completed_at >= datetime('now', ?)
         ORDER BY completed_at DESC LIMIT ?`,
        since,
        MAX_TASKS_SETTLED
      )
    : []
  const tasks = [...activeTasks, ...settledTasks]

  let dispatches = hasDispatch
    ? db.all(
        `SELECT ${db.pick('dispatch_contexts', dispCols)} FROM dispatch_contexts
         WHERE created_at >= datetime('now', ?) OR status IN ('pending','dispatched')
         ORDER BY created_at DESC LIMIT ?`,
        since,
        MAX_DISPATCHES
      )
    : []
  if (hasDispatch && tasks.length) {
    const have = new Set(dispatches.map((d) => d.id))
    const extra = db
      .byIds(
        tasks.map((t) => t.id),
        (marks, ids) =>
          db.all(
            `SELECT ${db.pick('dispatch_contexts', dispCols)} FROM dispatch_contexts WHERE task_id IN (${marks})`,
            ...ids
          )
      )
      .filter((d) => !have.has(d.id))
    dispatches = dispatches.concat(extra)
  }

  const runIds = [
    ...messages.map((m) => m.run_id),
    ...tasks.map((t) => t.run_id),
    ...dispatches.map((d) => d.run_id)
  ]
  const runs = hasRuns
    ? db.byIds(runIds, (marks, ids) =>
        db.all(
          `SELECT ${db.pick('runs', ['id', 'objective', 'coordinator_handle', 'coordinator_orca_session_id', 'created_at', 'updated_at', 'legacy'])}
           FROM runs WHERE id IN (${marks})`,
          ...ids
        )
      )
    : []

  // ---- indexes
  const runById = new Map(runs.map((r) => [r.id, r]))
  const taskById = new Map(tasks.map((t) => [t.id, t]))
  if (hasTasks) {
    const missingTaskIds = dispatches.map((d) => d.task_id).filter((id) => id && !taskById.has(id))
    for (const t of db.byIds(missingTaskIds, (marks, ids) =>
      db.all(`SELECT ${db.pick('tasks', taskCols)} FROM tasks WHERE id IN (${marks})`, ...ids)
    )) {
      taskById.set(t.id, t)
    }
  }
  const dispatchById = new Map(dispatches.map((d) => [d.id, d]))
  const latestDispatchByHandle = new Map()
  const latestDispatchBySession = new Map()
  const latestDispatchByTask = new Map()
  for (const d of [...dispatches].sort((a, b) => msOf(a.created_at) - msOf(b.created_at))) {
    if (d.assignee_handle) latestDispatchByHandle.set(d.assignee_handle, d)
    if (d.assignee_orca_session_id) latestDispatchBySession.set(d.assignee_orca_session_id, d)
    if (d.task_id) latestDispatchByTask.set(d.task_id, d)
  }
  const runByCoordHandle = new Map()
  const runByCoordSession = new Map()
  for (const r of runs) {
    if (r.coordinator_handle) runByCoordHandle.set(r.coordinator_handle, r)
    if (r.coordinator_orca_session_id) runByCoordSession.set(r.coordinator_orca_session_id, r)
  }

  const taskTitle = (t) =>
    t ? t.task_title || t.display_name || firstLine(t.spec, 60) || short(t.id) : null

  // ---- node resolution
  const nodes = new Map()
  const node = (key, label, kind, extra = {}) => {
    let n = nodes.get(key)
    if (!n) {
      n = { key, label, kind, sent: 0, received: 0, lastAt: 0, ...extra }
      nodes.set(key, n)
    }
    return n
  }
  const botNode = (name) => node(`bot:${name}`, name, 'bot')

  const workerNode = (d) => {
    const t = taskById.get(d.task_id)
    const key = `worker:${d.assignee_handle || d.id}`
    const n = node(key, `Worker · ${taskTitle(t) ?? short(d.id)}`, 'worker', {
      taskId: d.task_id,
      dispatchId: d.id
    })
    return n
  }
  const coordinatorNode = (r) =>
    node(`coord:${r.id}`, `Coordinator · ${firstLine(r.objective, 40) || short(r.id)}`, 'coordinator', {
      runId: r.id
    })

  function fromSession(sid) {
    const chat = directory.chats.get(sid)
    if (chat) return botNode(chat.bot)
    const d = latestDispatchBySession.get(sid)
    if (d) return workerNode(d)
    const r = runByCoordSession.get(sid)
    if (r) return coordinatorNode(r)
    return node(`session:${sid}`, `Chat ${short(sid)}`, 'session')
  }

  function resolve(handle) {
    if (!handle) return node('unknown', '未知', 'other')
    const h = String(handle)
    if (h.startsWith('orca_session_id:')) return fromSession(h.slice('orca_session_id:'.length))
    if (h.startsWith('bot:')) return botNode(h.slice(4).split(/[?#]/)[0])
    if (h.startsWith('run:')) {
      const r = runById.get(h.slice(4))
      if (r?.coordinator_orca_session_id) return fromSession(r.coordinator_orca_session_id)
      if (r?.coordinator_handle) return resolve(r.coordinator_handle)
      return r ? coordinatorNode(r) : node(h, `Run ${short(h.slice(4))}`, 'coordinator')
    }
    if (h.startsWith('dispatch:')) {
      const d = dispatchById.get(h.slice(9))
      if (d?.assignee_orca_session_id && directory.chats.has(d.assignee_orca_session_id)) {
        return fromSession(d.assignee_orca_session_id)
      }
      return d ? workerNode(d) : node(h, `Dispatch ${short(h.slice(9))}`, 'worker')
    }
    if (h.startsWith('@')) return node(`group:${h}`, h, 'group')
    if (h === 'orca:items') return node(h, 'Orca 事项通知', 'system')
    if (h.startsWith('orca:')) return node(h, `Orca · ${h.slice(5)}`, 'system')
    if (directory.chats.has(h)) return fromSession(h)
    const d = latestDispatchByHandle.get(h)
    if (d) return workerNode(d)
    const r = runByCoordHandle.get(h)
    if (r) {
      if (r.coordinator_orca_session_id) return fromSession(r.coordinator_orca_session_id)
      return coordinatorNode(r)
    }
    return node(`term:${h}`, `终端 ${short(h)}`, 'terminal')
  }

  /** Who handed a Dispatch out: a chat's bot, a coordinator, or the worker that nested it. */
  function creatorNode(d) {
    if (d.creator_orca_session_id) return fromSession(d.creator_orca_session_id)
    if (d.creator_handle) return resolve(d.creator_handle)
    if (d.creator_dispatch_id && dispatchById.get(d.creator_dispatch_id)) {
      return workerNode(dispatchById.get(d.creator_dispatch_id))
    }
    const r = runById.get(d.run_id)
    return r ? resolve(`run:${r.id}`) : node('orca', 'Orca', 'other')
  }

  const botName = (id, recordName) => recordName || (id ? directory.byId.get(id) : null) || null

  // ---- messages → events
  const botByMessage = new Map(botRequests.map((b) => [b.message_id, b]))
  const events = []
  for (const m of messages) {
    const br = botByMessage.get(m.id)
    const record = br ? parseJson(br.record) ?? {} : null
    let from = resolve(m.from_handle)
    let to = resolve(m.to_handle)
    if (br) {
      const fromName = botName(br.from_bot_id, record.fromBotName)
      const toName = botName(br.to_bot_id, record.toBotName)
      if (fromName && !record.fromWorker) from = botNode(fromName)
      if (toName) to = botNode(toName)
    }
    const type = br ? br.purpose : m.type || 'status'
    const at = msOf(m.created_at)
    const rule = rules.length ? matchRule(rules, from, to, type) : null
    events.push({
      id: m.id,
      seq: m.sequence,
      at,
      from: from.key,
      to: to.key,
      type,
      priority: m.priority,
      subject: clip(m.subject, 160),
      body: clip(m.body),
      read: Boolean(m.read),
      deliveredAt: msOf(m.delivered_at) || null,
      runId: m.run_id,
      threadId: m.thread_id,
      bot: br
        ? {
            root: br.root_key,
            depth: br.depth,
            fromWorker: Boolean(record.fromWorker),
            group: record.group?.name ?? null,
            answers: record.answersRequest ?? null,
            pairedComputer: record.fromPairedComputer ?? null
          }
        : null,
      violates: rule ? rule.text : null
    })
  }
  events.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0))

  // ---- dispatches → assignment events (who handed which task to whom)
  const assignments = []
  for (const d of dispatches) {
    if (msOf(d.created_at) < now - hours * 3600_000) continue
    const creator = creatorNode(d)
    const assignee =
      d.assignee_orca_session_id && directory.chats.has(d.assignee_orca_session_id)
        ? fromSession(d.assignee_orca_session_id)
        : workerNode(d)
    assignments.push({
      dispatchId: d.id,
      at: msOf(d.created_at),
      from: creator.key,
      to: assignee.key,
      taskId: d.task_id,
      status: d.status
    })
  }

  // ---- edges
  const edges = new Map()
  const edge = (from, to) => {
    const key = `${from}→${to}`
    let e = edges.get(key)
    if (!e) {
      e = { key, from, to, total: 0, byType: {}, lastAt: 0, violations: 0, violationsByType: {}, unread: 0 }
      edges.set(key, e)
    }
    return e
  }
  const touch = (key, field, at) => {
    const n = nodes.get(key)
    if (!n) return
    n[field] += 1
    n.lastAt = Math.max(n.lastAt, at)
  }
  for (const ev of events) {
    const e = edge(ev.from, ev.to)
    e.total += 1
    e.byType[ev.type] = (e.byType[ev.type] ?? 0) + 1
    e.lastAt = Math.max(e.lastAt, ev.at)
    if (ev.violates) {
      e.violations += 1
      e.violationsByType[ev.type] = (e.violationsByType[ev.type] ?? 0) + 1
    }
    if (!ev.read) e.unread += 1
    touch(ev.from, 'sent', ev.at)
    touch(ev.to, 'received', ev.at)
  }
  for (const a of assignments) {
    const e = edge(a.from, a.to)
    e.total += 1
    e.byType.assign = (e.byType.assign ?? 0) + 1
    e.lastAt = Math.max(e.lastAt, a.at)
    touch(a.from, 'sent', a.at)
    touch(a.to, 'received', a.at)
  }
  // Bots with no traffic still belong on the map.
  for (const b of directory.bots) botNode(b.name)

  // ---- chains
  const chains = []
  const byRoot = new Map()
  // A reply to a bot request is ordinary mail whose thread is the request's message id.
  const rootOf = (ev) => ev.bot?.root ?? botByMessage.get(ev.threadId)?.root_key ?? null
  for (const ev of events) {
    const root = rootOf(ev)
    if (!root) continue
    const list = byRoot.get(root) ?? []
    list.push(ev)
    byRoot.set(root, list)
  }
  for (const [root, hops] of byRoot) {
    chains.push({
      key: `bot:${root}`,
      kind: 'bot',
      title: hops[0].subject || '(无标题)',
      startedAt: hops[0].at,
      lastAt: hops[hops.length - 1].at,
      hopCount: hops.length,
      hops: hops.slice(-MAX_CHAIN_HOPS).map((h) => h.id),
      violations: hops.filter((h) => h.violates).length
    })
  }
  const byRun = new Map()
  for (const ev of events) {
    if (rootOf(ev) || !ev.runId || ev.runId === 'legacy') continue
    const list = byRun.get(ev.runId) ?? []
    list.push(ev)
    byRun.set(ev.runId, list)
  }
  for (const [runId, hops] of byRun) {
    const r = runById.get(runId)
    chains.push({
      key: `run:${runId}`,
      kind: 'run',
      title: r?.objective ? firstLine(r.objective, 120) : `Run ${short(runId)}`,
      startedAt: hops[0].at,
      lastAt: hops[hops.length - 1].at,
      hopCount: hops.length,
      hops: hops.slice(-MAX_CHAIN_HOPS).map((h) => h.id),
      violations: hops.filter((h) => h.violates).length
    })
  }
  chains.sort((a, b) => b.lastAt - a.lastAt)
  const shippedChains = [
    ...chains.filter((c) => c.kind === 'bot').slice(0, MAX_CHAINS),
    ...chains.filter((c) => c.kind === 'run').slice(0, MAX_RUN_CHAINS)
  ]
  const isBot = (key) => nodes.get(key)?.kind === 'bot'
  const keepIds = new Set(shippedChains.flatMap((c) => c.hops))
  const recentIds = new Set(events.slice(-150).map((e) => e.id))
  const shippedEvents = events
    .filter(
      (e) => keepIds.has(e.id) || recentIds.has(e.id) || e.violates || (isBot(e.from) && isBot(e.to))
    )
    .slice(-MAX_SHIPPED_EVENTS)
    .map((e, i, list) =>
      e.body && i < list.length - MAX_SHIPPED_BODIES ? { ...e, body: null, bodyDropped: true } : e
    )

  // ---- tasks
  const taskRows = []
  for (const t of taskById.values()) {
    if (!tasks.some((x) => x.id === t.id)) continue
    const d = latestDispatchByTask.get(t.id) ?? null
    const run = runById.get(t.run_id)
    // The terminal handle says nothing to a person; name the assignee only when it is a bot.
    let assignee = null
    if (d) {
      assignee =
        d.assignee_orca_session_id && directory.chats.has(d.assignee_orca_session_id)
          ? fromSession(d.assignee_orca_session_id).label
          : 'worker'
    }
    let owner = null
    if (d?.creator_orca_session_id) owner = fromSession(d.creator_orca_session_id).label
    else if (run) owner = resolve(`run:${run.id}`).label
    taskRows.push({
      id: t.id,
      title: taskTitle(t),
      status: t.status,
      createdAt: msOf(t.created_at),
      completedAt: msOf(t.completed_at) || null,
      run: run ? firstLine(run.objective, 80) : null,
      runId: t.run_id,
      owner,
      assignee,
      assigneeKey: d ? (d.assignee_orca_session_id && directory.chats.has(d.assignee_orca_session_id) ? fromSession(d.assignee_orca_session_id).key : workerNode(d).key) : null,
      ownerKey: d?.creator_orca_session_id ? fromSession(d.creator_orca_session_id).key : run ? resolve(`run:${run.id}`).key : null,
      dispatch: d
        ? {
            id: d.id,
            status: d.status,
            depth: d.depth,
            failures: d.failure_count ?? 0,
            lastFailure: clip(d.last_failure, 200),
            dispatchedAt: msOf(d.dispatched_at) || null,
            heartbeatAt: msOf(d.last_heartbeat_at) || null,
            note: clip(d.progress_note, 300),
            noteAt: msOf(d.progress_updated_at) || null,
            origin: d.origin_ref ?? null
          }
        : null,
      spec: clip(t.spec, 400)
    })
  }
  const order = { dispatched: 0, blocked: 1, ready: 2, pending: 3, failed: 4, completed: 5 }
  taskRows.sort(
    (a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.createdAt - a.createdAt
  )

  // ---- workers under the bot that (directly or through another worker) sent them out
  const topOwner = (d) => {
    const seen = new Set()
    let current = d
    while (current && !seen.has(current.id)) {
      seen.add(current.id)
      const creator = creatorNode(current)
      if (creator.kind !== 'worker') return creator
      current = dispatchById.get(creator.dispatchId)
    }
    return null
  }
  for (const n of [...nodes.values()]) {
    if (n.kind !== 'worker') continue
    const first = dispatchById.get(n.dispatchId)
    const d = first?.assignee_handle ? latestDispatchByHandle.get(first.assignee_handle) ?? first : first
    if (!d) continue
    const t = taskById.get(d.task_id)
    n.title = taskTitle(t) ?? short(d.id)
    n.status = t?.status ?? d.status
    n.inWindow = n.sent + n.received > 0 || n.status === 'dispatched'
    const owner = topOwner(d)
    n.ownerKey = owner?.key ?? null
    if (!owner || !n.inWindow) continue
    owner.workers = owner.workers ?? { total: 0, working: 0, blocked: 0 }
    owner.workers.total += 1
    if (n.status === 'dispatched') owner.workers.working += 1
    if (n.status === 'blocked') owner.workers.blocked += 1
  }

  // ---- summary
  const tenMin = now - 10 * 60_000
  const summary = {
    working: taskRows.filter((t) => t.status === 'dispatched').length,
    waiting: taskRows.filter((t) => t.status === 'ready' || t.status === 'pending').length,
    blocked: taskRows.filter((t) => t.status === 'blocked').length,
    messages: events.length,
    recentMessages: events.filter((e) => e.at >= tenMin).length,
    botRequests: botRequests.length,
    violations: events.filter((e) => e.violates).length,
    recentViolations: events.filter((e) => e.violates && e.at >= tenMin).length,
    unread: events.filter((e) => !e.read).length
  }

  // The map and the table draw bots only; mail with anyone else is on the 链路 and 消息 pages.
  const allEdges = [...edges.values()]
  const botEdges = allEdges.filter((e) => isBot(e.from) && isBot(e.to))
  const hiddenViolations = allEdges
    .filter((e) => !(isBot(e.from) && isBot(e.to)))
    .reduce((sum, e) => sum + e.violations, 0)

  const result = {
    generatedAt: now,
    windowHours: hours,
    recentMs: RECENT_MS,
    dbPath: db.path,
    bots: directory.bots.map((b) => b.name),
    nodes: [],
    edges: botEdges,
    hiddenViolations,
    events: shippedEvents,
    chains: shippedChains,
    tasks: taskRows,
    // Newest first; the worker alerts from this list.
    violations: events
      .filter((e) => e.violates)
      .slice(-MAX_SHIPPED_VIOLATIONS)
      .reverse()
      .map((e) => ({
        id: e.id,
        at: e.at,
        from: nodes.get(e.from)?.label ?? e.from,
        to: nodes.get(e.to)?.label ?? e.to,
        type: e.type,
        subject: e.subject,
        rule: e.violates
      })),
    rules: rules.map((r) => r.text),
    summary,
    warnings
  }
  // Orca refuses an answer over 1 MiB, so a busy month gives up its oldest messages first.
  for (;;) {
    const used = new Set(result.events.flatMap((e) => [e.from, e.to]))
    for (const t of taskRows) used.add(t.assigneeKey).add(t.ownerKey)
    result.nodes = [...nodes.values()].filter(
      (n) => n.kind === 'bot' || n.kind === 'worker' || used.has(n.key)
    )
    if (result.events.length < 50 || Buffer.byteLength(JSON.stringify(result)) < MAX_ANSWER_BYTES) {
      return result
    }
    result.events = result.events.slice(Math.ceil(result.events.length / 4))
  }
}
