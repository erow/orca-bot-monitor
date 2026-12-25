// Builds a small orchestration.db with the same table and column names Orca uses, so the
// snapshot code can be checked without Orca. Three bots, one bot-to-bot chain, one Run.
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'

export function buildFixture(path) {
  rmSync(path, { force: true })
  rmSync(`${path}-wal`, { force: true })
  rmSync(`${path}-shm`, { force: true })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_handle TEXT,
      coordinator_orca_session_id TEXT, legacy INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE messages (id TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT 'legacy',
      delivery_contract TEXT NOT NULL DEFAULT 'current_delivery', from_handle TEXT NOT NULL,
      to_handle TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'status', priority TEXT NOT NULL DEFAULT 'normal', thread_id TEXT,
      payload TEXT, read INTEGER NOT NULL DEFAULT 0, sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), delivered_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT 'legacy', parent_id TEXT,
      task_title TEXT, display_name TEXT, spec TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      deps TEXT NOT NULL DEFAULT '[]', result TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), completed_at TEXT);
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT 'legacy',
      task_id TEXT NOT NULL, assignee_handle TEXT, assignee_orca_session_id TEXT,
      creator_dispatch_id TEXT, creator_handle TEXT, creator_orca_session_id TEXT, origin_ref TEXT,
      status TEXT NOT NULL DEFAULT 'pending', failure_count INTEGER NOT NULL DEFAULT 0, last_failure TEXT,
      termination_reason TEXT, depth INTEGER NOT NULL DEFAULT 1, dispatched_at TEXT, completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), last_heartbeat_at TEXT, progress_note TEXT,
      progress_updated_at TEXT, follow_up_of_dispatch_id TEXT);
    CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT,
      to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), send_key TEXT);
  `)
  const ago = (min) => `datetime('now', '-${min} minutes')`
  const msg = (id, run, from, to, subject, body, type, min, read = 1, thread = null) =>
    db.exec(`INSERT INTO messages (id, run_id, from_handle, to_handle, subject, body, type, read, thread_id, created_at, delivered_at)
      VALUES ('${id}', '${run}', '${from}', '${to}', '${subject}', '${body}', '${type}', ${read}, ${thread ? `'${thread}'` : 'NULL'}, ${ago(min)}, ${ago(min)})`)
  const req = (id, root, fromId, fromName, toId, toName, purpose, depth, min) =>
    db.exec(`INSERT INTO bot_requests (message_id, root_key, from_bot_id, to_bot_id, purpose, depth, record, created_at)
      VALUES ('${id}', '${root}', '${fromId}', '${toId}', '${purpose}', ${depth},
      '${JSON.stringify({ fromBotId: fromId, fromBotName: fromName, toBotId: toId, toBotName: toName, purpose, depth, askers: [] })}', ${ago(min)})`)

  // Bot chats: 调研员 s-res, 写手 s-wri, 审稿 s-rev
  msg('m1', 'legacy', 'orca_session_id:s-res', 'orca_session_id:s-wri', '帮我核对第 3 节的数据来源', '第 3 节引用的 2024 年数据出自哪里？', 'question', 40)
  req('m1', 'root-1', 'b-res', '调研员', 'b-wri', '写手', 'question', 1, 40)
  msg('m2', 'legacy', 'orca_session_id:s-wri', 'orca_session_id:s-rev', '交给你审：第 3 节初稿', '初稿在 drafts/s3.md', 'handoff', 30)
  req('m2', 'root-1', 'b-wri', '写手', 'b-rev', '审稿', 'handoff', 2, 30)
  msg('m3', 'legacy', 'orca_session_id:s-rev', 'orca_session_id:s-res', '审稿进度', '还剩两处引用要改', 'status', 1, 0)
  req('m3', 'root-1', 'b-rev', '审稿', 'b-res', '调研员', 'status', 3, 1)

  // A Run coordinated by 调研员's chat, two tasks on two worker terminals.
  db.exec(`INSERT INTO runs (id, objective, coordinator_handle, coordinator_orca_session_id, created_at)
    VALUES ('run_a', '整理第 3 节的实验表格', 'term_coord', 's-res', ${ago(50)})`)
  db.exec(`INSERT INTO tasks (id, run_id, task_title, spec, status, created_at) VALUES
    ('task_1', 'run_a', '跑消融实验表', '把 5 折结果整理成表', 'dispatched', ${ago(45)}),
    ('task_2', 'run_a', '画对比图', '画 PCK 曲线', 'completed', ${ago(44)}),
    ('task_3', 'run_a', '写结论段', '等前两个完成', 'pending', ${ago(44)})`)
  db.exec(`UPDATE tasks SET completed_at = ${ago(10)} WHERE id = 'task_2'`)
  db.exec(`INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, creator_orca_session_id, status, depth, dispatched_at, created_at, progress_note, progress_updated_at, last_heartbeat_at) VALUES
    ('d1', 'run_a', 'task_1', 'term_w1', 's-res', 'dispatched', 1, ${ago(44)}, ${ago(44)}, '已跑完 fold 1-3，正在跑 fold 4', ${ago(3)}, ${ago(1)}),
    ('d2', 'run_a', 'task_2', 'term_w2', 's-res', 'completed', 1, ${ago(43)}, ${ago(43)}, NULL, NULL, NULL)`)
  msg('m4', 'run_a', 'orca_session_id:s-res', 'dispatch:d1', '任务：跑消融实验表', '', 'dispatch', 44)
  msg('m5', 'run_a', 'term_w1', 'run:run_a', 'fold 4 用哪个 seed？', '配置里有两个 seed', 'question', 20, 1, 'q1')
  msg('m6', 'run_a', 'orca_session_id:s-res', 'dispatch:d1', 'Re: fold 4 用哪个 seed？', '用 seed 0', 'status', 18, 1, 'q1')
  msg('m7', 'run_a', 'term_w2', 'run:run_a', 'worker_done task_2', '图在 figs/pck.png', 'worker_done', 10)
  // A reply on the bot chain: ordinary mail whose thread is the request.
  msg('m9', 'legacy', 'orca_session_id:s-wri', 'orca_session_id:s-res', 'Re: 帮我核对第 3 节的数据来源', '出自年报', 'status', 35, 1, 'm1')
  // A bot's own chats, and Orca's notice to a bot: neither is one bot writing to another.
  msg('m10', 'legacy', 'orca_session_id:s-wri2', 'orca_session_id:s-wri', '继续', '', 'status', 25)
  msg('m11', 'legacy', 'orca:items', 'orca_session_id:s-wri', 'Your owner updated', '', 'status', 24)
  // task_1's worker hands a part of it to a worker of its own.
  db.exec(`INSERT INTO tasks (id, run_id, task_title, spec, status, created_at) VALUES ('task_4', 'run_a', '核对 fold 2', '核对', 'blocked', ${ago(20)})`)
  db.exec(`INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, creator_dispatch_id, status, depth, created_at)
    VALUES ('d3', 'run_a', 'task_4', 'term_w3', 'd1', 'failed', 2, ${ago(20)})`)
  msg('m8', 'run_a', 'term_w1', 'run:run_a', 'heartbeat', '', 'heartbeat', 0)
  db.close()
}

export const fixtureDirectory = {
  bots: [
    { id: 'b-res', name: '调研员' },
    { id: 'b-wri', name: '写手' },
    { id: 'b-rev', name: '审稿' },
    { id: 'b-idle', name: '闲着的' }
  ],
  chats: new Map([
    ['s-res', { bot: '调研员', title: null, home: true }],
    ['s-wri', { bot: '写手', title: null, home: true }],
    ['s-wri2', { bot: '写手', title: null, home: false }],
    ['s-rev', { bot: '审稿', title: null, home: true }]
  ]),
  byId: new Map([
    ['b-res', '调研员'],
    ['b-wri', '写手'],
    ['b-rev', '审稿']
  ]),
  error: null
}
