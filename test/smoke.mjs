// node test/smoke.mjs — builds a throwaway database with Orca's table names in /tmp and checks
// that the snapshot finds the bots, the chain, the task and the rule hit, then how the worker
// behaves around a fake `orca` script. Touches no real Orca data and runs no real Orca command.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFixture, fixtureDirectory } from './fixture.mjs'
import { ViolationAlerts } from '../worker/alerts.mjs'
import { OrcaDb, buildSnapshot, lintRules, parseRules } from '../worker/snapshot.mjs'

const path = join(tmpdir(), `bot-monitor-smoke-${process.pid}.db`)
buildFixture(path)
const db = new OrcaDb(path)
const snap = buildSnapshot(db, fixtureDirectory, {
  windowHours: 24,
  showHeartbeats: false,
  rules: parseRules('调研员 -> 写手 : question')
})
const label = (key) => snap.nodes.find((n) => n.key === key)?.label
assert.ok(snap.edges.some((e) => label(e.from) === '调研员' && label(e.to) === '写手' && e.violations === 1))
assert.equal(snap.chains.find((c) => c.kind === 'bot')?.hops.length, 4, '三跳加一条回复')
assert.equal(snap.summary.working, 1)
assert.ok(!snap.events.some((e) => e.type === 'heartbeat'))
assert.throws(() => db.open().exec("INSERT INTO runs (id, objective) VALUES ('x', 'y')"))

// The map and the table: bots only, and what each bot sent out.
const bot = (name) => snap.nodes.find((n) => n.key === `bot:${name}`)
assert.ok(snap.edges.every((e) => e.from.startsWith('bot:') && e.to.startsWith('bot:')))
assert.deepEqual(bot('调研员').workers, { total: 3, working: 1, blocked: 1 }, '含 worker 再派的 worker')
assert.equal(bot('闲着的').sent + bot('闲着的').received, 0)
assert.equal(snap.nodes.find((n) => n.key === 'worker:term_w3').ownerKey, 'bot:调研员')
assert.equal(snap.tasks.find((t) => t.id === 'task_1').status, 'dispatched')
assert.equal(snap.nodes.find((n) => n.key === 'orca:items').kind, 'system')

// Rules: `*` is any other bot, not workers, Orca's notices or the bot itself.
const hits = (text) =>
  buildSnapshot(db, fixtureDirectory, { windowHours: 24, showHeartbeats: false, rules: parseRules(text) })
    .violations.map((v) => v.id)
    .sort()
assert.deepEqual(hits('* -> 写手'), ['m1'])
assert.deepEqual(hits('worker -> 调研员 : question'), ['m5'])
assert.deepEqual(hits('写手 -> 写手'), ['m10'])
assert.deepEqual(hits(''), [])
assert.equal(lintRules('调研员 -> 写手\n写错 -> 写手\n没有箭头', fixtureDirectory.bots.map((b) => b.name)).length, 2)
db.close()

// Alerts: new messages once each; nothing old, nothing from before a rule change, retry on failure.
let clock = 1_000_000
let fail = false
const shown = []
const alerts = new ViolationAlerts(async (n) => {
  if (fail) throw new Error('not_permitted')
  shown.push(n)
  return { delivered: true }
}, () => clock)
const hit = (id, at) => ({ id, at, from: 'A', to: 'B', type: 'question', subject: '主题', rule: 'A -> B' })
await alerts.check([hit('old', clock - 60_000)], 'A -> B')
assert.equal(shown.length, 0)
fail = true
await alerts.check([hit('n1', clock + 1000)], 'A -> B')
assert.equal(alerts.lastError, 'not_permitted')
fail = false
await alerts.check([hit('n1', clock + 1000)], 'A -> B')
await alerts.check([hit('n1', clock + 1000)], 'A -> B')
assert.equal(shown.length, 1)
assert.match(shown[0].title, /A → B（提问）/)
await alerts.check([hit('n2', clock + 2000), hit('n3', clock + 2000)], 'A -> B')
assert.equal(shown.length, 2, '同一轮的几条合成一条通知')
clock += 60_000
await alerts.check([hit('n4', clock - 30_000)], 'A -> B\nA -> C')
assert.equal(shown.length, 2, '改规则前的消息不补发')
console.log('smoke ok:', snap.nodes.length, 'nodes,', snap.edges.length, 'edges,', snap.chains.length, 'chains,', snap.tasks.length, 'tasks')
rmSync(path, { force: true })

await import('./worker.mjs')
