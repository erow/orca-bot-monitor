// Desktop notifications for messages that break a watch rule: one per new message, never for
// messages from before the worker started or before the rules were last changed.
const TYPE_NAMES = { question: '提问', handoff: '转交', status: '状态' }

export class ViolationAlerts {
  /** @param {(params: { title: string, body: string }) => Promise<unknown>} show */
  constructor(show, now = Date.now) {
    this.show = show
    this.now = now
    this.seen = new Set()
    this.rulesText = null
    this.since = this.second()
    this.lastError = null
  }

  /** Orca stores whole seconds, so compare against the start of this one. */
  second() {
    return Math.floor(this.now() / 1000) * 1000
  }

  fresh(violations, rulesText) {
    if (this.rulesText !== null && this.rulesText !== rulesText) this.since = this.second()
    this.rulesText = rulesText
    return violations.filter((v) => v.at >= this.since && !this.seen.has(v.id))
  }

  /** Alerts are off: remember these so turning alerts on does not replay them. */
  skip(violations, rulesText) {
    for (const v of this.fresh(violations, rulesText)) this.seen.add(v.id)
    this.lastError = null
  }

  async check(violations, rulesText) {
    const fresh = this.fresh(violations, rulesText)
    if (!fresh.length) return 0
    const lines = fresh.map((v) => `${v.from} → ${v.to}（${TYPE_NAMES[v.type] ?? v.type}）`)
    const first = fresh[0]
    const sent =
      fresh.length === 1
        ? await this.send(`越界消息：${lines[0]}`, `${first.subject || '(无标题)'}\n规则：${first.rule}`)
        : await this.send(
            `${fresh.length} 条越界消息`,
            [...new Set(lines)].slice(0, 4).join('\n')
          )
    // A failed one is tried again on the next check.
    if (sent) for (const v of fresh) this.seen.add(v.id)
    return sent ? fresh.length : 0
  }

  async send(title, body) {
    try {
      const result = await this.show({ title: title.slice(0, 120), body: body.slice(0, 300) })
      this.lastError = result?.delivered === false ? 'Orca 或系统没有显示通知' : null
    } catch (error) {
      this.lastError = String(error?.message || error)
    }
    return this.lastError === null
  }

  async test() {
    const ok = await this.send('Bot 链路监控：测试提醒', '出现违反沟通规则的消息时，会这样提醒你。')
    return { ok, error: this.lastError }
  }
}
