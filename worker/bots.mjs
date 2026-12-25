// Bot names and chat ids, read through the `orca` CLI (`orca bot list`, `orca bot chats`).
// Read-only: these two commands only list. Cached, because each call is a process start.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const CACHE_MS = 60_000
const RETRY_MS = 5_000
const CALL_TIMEOUT_MS = 8_000

/**
 * The command to run. A path the person typed is used as is. Otherwise Orca's bundled launcher,
 * else the platform's bare name: never `orca` on Linux, where that is GNOME's screen reader.
 */
export function resolveCli(typed, { platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  // `orca` was the old default, so on Linux it counts as not typed.
  if (typed && !(platform === 'linux' && typed === 'orca')) return typed
  const name = platform === 'linux' ? 'orca-ide' : 'orca'
  const file = platform === 'win32' ? 'orca.exe' : name
  const resources = env.ORCA_APP_RESOURCES_PATH ? [env.ORCA_APP_RESOURCES_PATH] : []
  for (let dir = dirname(execPath); ; dir = dirname(dir)) {
    resources.push(join(dir, 'Resources'), join(dir, 'resources'))
    if (dir === dirname(dir)) break
  }
  return resources.map((r) => join(r, 'bin', file)).find((p) => existsSync(p)) ?? name
}

function run(cli, args) {
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      args,
      { timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || error).trim().split('\n')[0]
          reject(new Error(detail || 'orca CLI failed'))
          return
        }
        resolve(stdout)
      }
    )
  })
}

/** `--json` prints either the bare result or `{ ok, result }`; take whichever came. */
export function parseCliJson(stdout) {
  const lines = String(stdout).trim().split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines.slice(i).join('\n'))
      if (value && typeof value === 'object' && 'result' in value && 'ok' in value) {
        return value.result
      }
      return value
    } catch {
      // keep widening until the JSON parses
    }
  }
  throw new Error('orca CLI printed no JSON')
}

export class BotDirectory {
  constructor(now = Date.now) {
    this.now = now
    this.cache = null
    this.loadedAt = 0
    this.pending = null
  }

  /** @returns {Promise<{ bots: {id:string,name:string,agent?:string}[], chats: Map<string,{bot:string,title:string|null,home:boolean}>, byId: Map<string,string>, error: string|null }>} */
  async get(cli) {
    const fresh = this.cache && this.now() - this.loadedAt < (this.cache.error ? RETRY_MS : CACHE_MS)
    if (fresh) {
      return this.cache
    }
    if (!this.pending) {
      this.pending = this.load(cli || resolveCli(''))
        .then((value) => {
          this.cache = value
          this.loadedAt = this.now()
          return value
        })
        .finally(() => {
          this.pending = null
        })
    }
    // While a reload runs, answer with what we had, so the panel never waits on the CLI twice.
    return this.cache ?? this.pending
  }

  async load(cli) {
    // What a failed call could not refresh stays as it was.
    const previous = this.cache ?? { bots: [], chats: new Map(), byId: new Map() }
    let listed
    try {
      listed = parseCliJson(await run(cli, ['bot', 'list', '--json']))
    } catch (error) {
      return { ...previous, error: `orca bot list: ${error.message}` }
    }
    // Rows with `server` are bots on paired computers: their chats and mail are not in this database.
    const bots = (Array.isArray(listed?.bots) ? listed.bots : []).filter((bot) => bot?.name && !bot.server)
    const byId = new Map()
    const chats = new Map()
    const errors = []
    for (const bot of bots) {
      if (bot.id) byId.set(String(bot.id), String(bot.name))
      try {
        const result = parseCliJson(await run(cli, ['bot', 'chats', '--bot', String(bot.name), '--all', '--json']))
        for (const chat of Array.isArray(result?.chats) ? result.chats : []) {
          if (!chat?.id) continue
          chats.set(String(chat.id), {
            bot: String(bot.name),
            title: chat.title ?? null,
            home: Boolean(chat.home)
          })
        }
      } catch (error) {
        errors.push(`${bot.name}: ${error.message}`)
        for (const [id, chat] of previous.chats) if (chat.bot === String(bot.name)) chats.set(id, chat)
      }
    }
    return {
      bots: bots.map((bot) => ({ id: String(bot.id ?? ''), name: String(bot.name), agent: bot.agent })),
      chats,
      byId,
      error: errors.length ? `orca bot chats: ${errors.slice(0, 3).join('; ')}` : null
    }
  }
}
