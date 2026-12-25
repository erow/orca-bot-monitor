// Bot 链路监控 — worker. Answers the panel's `snapshot` request and keeps the status bar item
// current. It only reads: orchestration.db opened read-only, and `orca bot list/chats`.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BotDirectory, resolveCli } from './bots.mjs'
import { ViolationAlerts } from './alerts.mjs'
import { OrcaDb, buildSnapshot, lintRules, parseRules } from './snapshot.mjs'

const STATUS_EVERY_MS = 15_000

function defaultDbPath() {
  const candidates = []
  if (process.env.ORCA_USER_DATA_PATH) {
    candidates.push(join(process.env.ORCA_USER_DATA_PATH, 'orchestration.db'))
  }
  const home = homedir()
  if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'orca', 'orchestration.db'))
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    candidates.push(join(appData, 'orca', 'orchestration.db'))
  } else {
    candidates.push(join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'orca', 'orchestration.db'))
  }
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  const directory = new BotDirectory()
  let db = null
  let dbPathInUse = null
  let timer = null
  const alerts = new ViolationAlerts((params) => orca.host.call('notifications.show', params))

  const setting = async (key, fallback) => {
    try {
      const value = await orca.settings.get(key)
      return value ?? fallback
    } catch {
      return fallback
    }
  }

  async function readSettings() {
    return {
      pollSeconds: Number(await setting('pollSeconds', 3)) || 3,
      windowHours: Number(await setting('windowHours', 24)) || 24,
      showHeartbeats: Boolean(await setting('showHeartbeats', false)),
      rulesText: String(await setting('watchRules', '')),
      notifyViolations: Boolean(await setting('notifyViolations', true)),
      orcaCli: resolveCli(String(await setting('orcaCli', '')).trim()),
      dbPath: String(await setting('dbPath', '')).trim()
    }
  }

  function database(path) {
    if (!db || dbPathInUse !== path) {
      db?.close()
      db = new OrcaDb(path)
      dbPathInUse = path
    }
    return db
  }

  async function snapshot(windowHours) {
    const s = await readSettings()
    const path = s.dbPath || defaultDbPath()
    if (!existsSync(path)) {
      // Orca creates the database only once bots or orchestration are first used.
      if (!s.dbPath) {
        return {
          error: '还没有编排数据：第一次用 bot 或派 worker 后会出现。',
          neutral: true,
          settings: { pollSeconds: s.pollSeconds, windowHours: s.windowHours }
        }
      }
      return {
        error: `找不到 orchestration.db：${path}。可以在插件设置里填写路径。`,
        settings: { pollSeconds: s.pollSeconds, windowHours: s.windowHours }
      }
    }
    const bots = await directory.get(s.orcaCli)
    const handle = database(path)
    let result
    try {
      result = buildSnapshot(handle, bots, {
        windowHours: windowHours ?? s.windowHours,
        showHeartbeats: s.showHeartbeats,
        rules: parseRules(s.rulesText)
      })
    } catch (error) {
      // A schema change or a locked file: reopen next time rather than keep a bad handle.
      handle.close()
      throw error
    }
    result.warnings.push(...lintRules(s.rulesText, result.bots))
    result.settings = {
      pollSeconds: s.pollSeconds,
      windowHours: s.windowHours,
      notifyViolations: s.notifyViolations
    }
    result.alerts = { error: alerts.lastError }
    if (alerts.lastError && s.notifyViolations && result.rules.length) {
      result.warnings.push(`桌面通知没有发出：${alerts.lastError}。越界消息仍会在状态栏和面板里标红。`)
    }
    result.rulesText = s.rulesText
    return result
  }

  orca.panels.handle('snapshot', async (input) => {
    const hours = input && Number.isFinite(Number(input.windowHours)) ? Number(input.windowHours) : undefined
    try {
      return await snapshot(hours)
    } catch (error) {
      orca.log(`snapshot failed: ${error?.stack || error}`)
      return { error: `读取失败：${error?.message || error}` }
    }
  })

  // Lets the person (or `orca plugin dev request`) see that a notification really arrives.
  orca.panels.handle('testAlert', () => alerts.test())

  async function refreshStatusBar() {
    try {
      const snap = await snapshot(1)
      if (snap.error) {
        await orca.host.call('statusBar.update', {
          id: 'summary',
          text: snap.neutral ? 'Bot 监控' : 'Bot 监控：未连上',
          tone: snap.neutral ? 'neutral' : 'warning',
          tooltip: snap.error.slice(0, 256)
        })
        return
      }
      if (snap.settings.notifyViolations) {
        await alerts.check(snap.violations, snap.rulesText)
        if (alerts.lastError) orca.log(`alert not shown: ${alerts.lastError}`)
      } else {
        alerts.skip(snap.violations, snap.rulesText)
      }
      const { working, recentMessages, recentViolations, blocked } = snap.summary
      const parts = [`${working} 个处理中`, `${recentMessages} 条/10分钟`]
      if (recentViolations) parts.push(`${recentViolations} 条越界`)
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text: parts.join(' · ').slice(0, 64),
        tone: recentViolations ? 'danger' : blocked ? 'warning' : working ? 'accent' : 'neutral',
        tooltip: `处理中 ${working} · 阻塞 ${blocked} · 近 10 分钟消息 ${recentMessages}${
          recentViolations ? ` · 违反沟通规则 ${recentViolations}` : ''
        }。打开侧栏的「Bot 链路监控」看详情。`.slice(0, 256)
      })
    } catch (error) {
      orca.log(`status bar update failed: ${error?.message || error}`)
    }
  }

  // Not awaited: Orca kills a worker that is not ready in 10 s, and the CLI is one call per bot.
  void refreshStatusBar()
  timer = setInterval(() => {
    refreshStatusBar().catch(() => {})
  }, STATUS_EVERY_MS)

  activate.stop = () => {
    if (timer) clearInterval(timer)
    timer = null
    db?.close()
  }
}

export async function deactivate() {
  activate.stop?.()
}
