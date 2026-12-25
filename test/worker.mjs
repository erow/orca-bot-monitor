// Checks of the worker's edges, run by smoke.mjs: which command it runs, what it keeps when that
// fails, and odd databases. Every path is in a temporary folder; `orca` is a fake script.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildFixture, fixtureDirectory } from './fixture.mjs'
import * as bots from '../worker/bots.mjs'
import activate, { deactivate } from '../worker/main.mjs'
import { OrcaDb, buildSnapshot } from '../worker/snapshot.mjs'

const root = mkdtempSync(join(tmpdir(), 'bot-monitor-worker-'))
const posix = process.platform !== 'win32'
const failed = []
async function check(name, fn) {
  try {
    await fn()
  } catch (error) {
    failed.push(name)
    console.error(`FAIL ${name}\n  ${error.message.split('\n').join('\n  ')}`)
  }
}

/** A stand-in for `orca`: answers from state.json beside it and writes down each call. */
function fakeCli(dir, name = 'fake-orca') {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(__filename + '.log', args.join(' ') + '\\n')
const state = JSON.parse(fs.readFileSync(__filename + '.json', 'utf8'))
const fail = () => { console.error('boom'); process.exit(1) }
if (args[1] === 'list') {
  if (state.failList) fail()
  console.log(JSON.stringify({ ok: true, result: { bots: state.bots } }))
} else {
  const bot = args[args.indexOf('--bot') + 1]
  if ((state.failChats || []).includes(bot)) fail()
  const chats = (state.chats[bot] || []).filter((c) => !c.closed || args.includes('--all'))
  console.log(JSON.stringify({ ok: true, result: { chats } }))
}
`)
  chmodSync(file, 0o755)
  const set = (state) => writeFileSync(`${file}.json`, JSON.stringify(state))
  const calls = () => (existsSync(`${file}.log`) ? readFileSync(`${file}.log`, 'utf8').trim().split('\n') : [])
  set({ bots: [], chats: {} })
  return { file, set, calls }
}

const two = {
  bots: [{ id: 'b-a', name: 'alpha' }, { id: 'b-b', name: 'beta' }],
  chats: { alpha: [{ id: 'a1' }], beta: [{ id: 'b1' }] }
}

/** Runs the worker against a fake host until its first status bar update. */
async function start(settings, fn) {
  let update
  const updated = new Promise((resolve) => (update = resolve))
  const seen = { updates: [], handlers: {} }
  await activate({
    settings: { get: async (key) => settings[key] },
    host: {
      call: async (method, params) => {
        if (method === 'statusBar.update') {
          seen.updates.push(params)
          update(params)
        }
        return { delivered: true }
      }
    },
    panels: { handle: (name, handler) => (seen.handlers[name] = handler) },
    log: () => {}
  })
  try {
    await fn(seen, updated)
  } finally {
    await updated
    await deactivate()
  }
}

// Nothing below may find the real Orca: its data folder, its launcher or its command on PATH.
const saved = { ...process.env }
const decoy = join(root, 'path')
const userData = join(root, 'user-data')
for (const key of ['HOME', 'APPDATA', 'XDG_CONFIG_HOME']) process.env[key] = join(root, 'home')
process.env.ORCA_USER_DATA_PATH = userData
delete process.env.ORCA_APP_RESOURCES_PATH
process.env.PATH = [decoy, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter)

const fixture = join(root, 'fixture.db')
buildFixture(fixture)

await check('1 命令名', () => {
  const none = { env: {}, execPath: join(root, 'nowhere', 'node') }
  assert.equal(bots.resolveCli('', { ...none, platform: 'linux' }), 'orca-ide')
  assert.equal(bots.resolveCli('orca', { ...none, platform: 'linux' }), 'orca-ide')
  assert.equal(bots.resolveCli('', { ...none, platform: 'darwin' }), 'orca')
  assert.equal(bots.resolveCli('', { ...none, platform: 'win32' }), 'orca')
  assert.equal(bots.resolveCli('/opt/x/orca', { ...none, platform: 'linux' }), '/opt/x/orca')
  assert.equal(bots.resolveCli('orca', { ...none, platform: 'darwin' }), 'orca')

  const launcher = (dir, name) => {
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'bin', name), '')
    return join(dir, 'bin', name)
  }
  const fromEnv = launcher(join(root, 'env-resources'), 'orca-ide')
  assert.equal(
    bots.resolveCli('', { ...none, platform: 'linux', env: { ORCA_APP_RESOURCES_PATH: join(root, 'env-resources') } }),
    fromEnv
  )
  // The worker's own binary sits deep inside the app's resources folder.
  const fromExec = launcher(join(root, 'App', 'Resources'), 'orca')
  const execPath = join(root, 'App', 'Resources', 'runtime', 'bun', 'orca-runtime')
  assert.equal(bots.resolveCli('', { platform: 'darwin', env: {}, execPath }), fromExec)
  const windows = launcher(join(root, 'Win', 'resources'), 'orca.exe')
  const found = bots.resolveCli('', { platform: 'win32', env: {}, execPath: join(root, 'Win', 'Orca.exe') })
  assert.equal(found.toLowerCase(), windows.toLowerCase())

  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.contributes.settings.find((s) => s.key === 'orcaCli').default, '')
})

if (posix) {
  await check('1 默认用自带的命令，不用 PATH 里的 orca', async () => {
    const name = process.platform === 'linux' ? 'orca-ide' : 'orca'
    const bundled = fakeCli(join(root, 'resources', 'bin'), name)
    const bare = [fakeCli(decoy, 'orca'), fakeCli(decoy, 'orca-ide')]
    process.env.ORCA_APP_RESOURCES_PATH = join(root, 'resources')
    try {
      await start({ dbPath: fixture }, async (seen, updated) => {
        await updated
        assert.ok(bundled.calls().includes('bot list --json'), '没有运行自带的命令')
        assert.deepEqual(bare.flatMap((c) => c.calls()), [])
      })
    } finally {
      delete process.env.ORCA_APP_RESOURCES_PATH
    }
  })

  await check('3 activate 不等命令行', async () => {
    const cli = fakeCli(join(root, 'slow'))
    await start({ dbPath: fixture, orcaCli: cli.file }, async (seen) => {
      assert.equal(seen.updates.length, 0, 'activate 返回前已经跑完了第一次刷新')
    })
  })

  await check('4 关掉的 chat 仍算它的 bot', async () => {
    const cli = fakeCli(join(root, 'closed'))
    cli.set({ bots: two.bots, chats: { alpha: [{ id: 'a1' }, { id: 'a-old', closed: true }] } })
    const directory = await new bots.BotDirectory().get(cli.file)
    assert.equal(directory.chats.get('a-old')?.bot, 'alpha')
  })

  await check('5 配对电脑上的 bot 跳过', async () => {
    const cli = fakeCli(join(root, 'paired'))
    const server = { name: 'other', on: true }
    cli.set({
      bots: [...two.bots, { id: 'r-g', name: 'gamma', server }, { id: 'r-a', name: 'alpha', server }],
      chats: two.chats
    })
    const directory = await new bots.BotDirectory().get(cli.file)
    assert.deepEqual(directory.bots.map((b) => b.name), ['alpha', 'beta'])
    assert.deepEqual([...directory.byId.keys()], ['b-a', 'b-b'])
    assert.equal(cli.calls().filter((c) => c.startsWith('bot chats')).length, 2)
  })

  await check('6 读取失败时保留已知的名字，约 5 秒后重试', async () => {
    const cli = fakeCli(join(root, 'flaky'))
    let clock = 0
    const directory = new bots.BotDirectory(() => clock)
    const reload = async (ms) => {
      clock += ms
      await directory.get(cli.file)
      await directory.pending
      return directory.cache
    }
    cli.set(two)
    await reload(0)
    cli.set({ ...two, failList: true })
    let now = await reload(61_000)
    assert.match(now.error, /bot list/)
    assert.deepEqual(now.bots.map((b) => b.name), ['alpha', 'beta'])
    assert.equal(now.chats.size, 2)
    assert.equal(now.byId.size, 2)

    cli.set({ ...two, chats: { alpha: [{ id: 'a2' }] }, failChats: ['beta'] })
    now = await reload(6_000)
    assert.match(now.error, /bot chats: beta/)
    assert.deepEqual([...now.chats.keys()].sort(), ['a2', 'b1'])

    cli.set(two)
    now = await reload(6_000)
    assert.equal(now.error, null)
    const calls = cli.calls().length
    await reload(6_000)
    assert.equal(cli.calls().length, calls, '成功后仍缓存 60 秒')
  })
}

await check('7 还没有数据库是正常状态', async () => {
  await start({}, async (seen, updated) => {
    const status = await updated
    assert.equal(status.tone, 'neutral')
    assert.equal(status.text, 'Bot 监控')
    const answer = await seen.handlers.snapshot({})
    assert.match(answer.error, /第一次用 bot 或派 worker 后会出现/)
    assert.equal(answer.neutral, true)
  })
  // A path the person typed that is not there is still a warning.
  await start({ dbPath: join(root, 'typo.db') }, async (seen, updated) => {
    assert.equal((await updated).tone, 'warning')
    assert.match((await seen.handlers.snapshot({})).error, /插件设置里填写路径/)
  })
})

await check('8 task 到上限时处理中和阻塞的在前', () => {
  const file = join(root, 'tasks.db')
  buildFixture(file)
  const write = new DatabaseSync(file)
  const add = write.prepare(
    "INSERT INTO tasks (id, run_id, spec, status, created_at) VALUES (?, 'run_a', 'x', 'pending', datetime('now'))"
  )
  for (let i = 0; i < 150; i += 1) add.run(`new_${i}`)
  write.close()
  const db = new OrcaDb(file)
  const snap = buildSnapshot(db, fixtureDirectory, { windowHours: 24, showHeartbeats: false })
  db.close()
  assert.equal(snap.summary.working, 1)
  assert.equal(snap.summary.blocked, 1)
  assert.ok(snap.warnings.some((w) => w.includes('150')))
})

await check('9 后来才建的表能读到', () => {
  const file = join(root, 'late.db')
  const write = new DatabaseSync(file)
  write.exec('PRAGMA journal_mode = WAL')
  const db = new OrcaDb(file)
  assert.equal(db.has('messages'), false)
  write.exec('CREATE TABLE messages (id TEXT)')
  assert.equal(db.has('messages'), true)
  db.close()
  write.close()
})

Object.assign(process.env, saved)
for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
rmSync(root, { recursive: true, force: true })
if (failed.length) {
  console.error(`worker checks failed: ${failed.length}`)
  process.exit(1)
}
console.log(posix ? 'worker ok' : 'worker ok (假命令行的检查在 Windows 上跳过)')
