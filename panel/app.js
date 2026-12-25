'use strict'
// Bot 链路监控 — panel. Asks the plugin's worker for a snapshot every few seconds and draws it.
// All text from the database goes into the page as text nodes, never as HTML.
;(function () {
  var TYPE_NAMES = {
    question: '提问',
    handoff: '转交',
    status: '状态',
    dispatch: '派发',
    assign: '分派 task',
    worker_done: '完成',
    escalation: '升级',
    decision_gate: '待决定',
    merge_ready: '可合并',
    heartbeat: '心跳'
  }
  var STATUS_NAMES = {
    dispatched: '处理中',
    blocked: '阻塞',
    ready: '等待派发',
    pending: '等待依赖',
    completed: '已完成',
    failed: '失败'
  }
  var TABS = ['graph', 'matrix', 'chains', 'tasks', 'feed']

  var state = {
    snap: null,
    tab: 'graph',
    focus: null,
    paused: false,
    windowHours: null,
    open: {},
    pair: null,
    onlyBad: false,
    showAll: false,
    showRuns: false,
    matrixType: null,
    acked: {},
    testResult: null,
    busy: false,
    timer: null
  }

  // ------------------------------------------------------------- helpers
  function h(tag, attrs) {
    var el = document.createElement(tag)
    if (attrs) {
      for (var k in attrs) {
        if (attrs[k] == null || attrs[k] === false) continue
        if (k === 'class') el.className = attrs[k]
        else if (k === 'text') el.textContent = attrs[k]
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), attrs[k])
        else el.setAttribute(k, attrs[k])
      }
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i]
      if (c == null || c === false) continue
      if (Array.isArray(c)) c.forEach(function (x) { if (x != null && x !== false) el.appendChild(typeof x === 'string' ? document.createTextNode(x) : x) })
      else el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
    }
    return el
  }
  var SVGNS = 'http://www.w3.org/2000/svg'
  function s(tag, attrs) {
    var el = document.createElementNS(SVGNS, tag)
    for (var k in attrs || {}) {
      if (attrs[k] == null) continue
      if (k === 'text') el.textContent = attrs[k]
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), attrs[k])
      else el.setAttribute(k, attrs[k])
    }
    return el
  }
  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild)
  }
  function ago(ms) {
    if (!ms) return ''
    var d = Math.max(0, Date.now() - ms) / 1000
    if (d < 60) return Math.round(d) + ' 秒前'
    if (d < 3600) return Math.round(d / 60) + ' 分钟前'
    if (d < 86400) return Math.round(d / 3600) + ' 小时前'
    return Math.round(d / 86400) + ' 天前'
  }
  function hm(ms) {
    if (!ms) return ''
    var t = new Date(ms)
    var p = function (n) { return (n < 10 ? '0' : '') + n }
    var today = new Date()
    var sameDay = t.toDateString() === today.toDateString()
    return (sameDay ? '' : t.getMonth() + 1 + '/' + t.getDate() + ' ') + p(t.getHours()) + ':' + p(t.getMinutes())
  }
  function typeColor(type) {
    var v = getComputedStyle(document.documentElement).getPropertyValue('--t-' + type).trim()
    return v || getComputedStyle(document.documentElement).getPropertyValue('--t-status').trim() || '#888'
  }
  function badge(type) {
    return h('span', { class: 'badge', style: 'background:' + typeColor(type), text: TYPE_NAMES[type] || type })
  }
  function hash(str) {
    var x = 2166136261
    for (var i = 0; i < str.length; i++) {
      x ^= str.charCodeAt(i)
      x = Math.imul(x, 16777619)
    }
    return x >>> 0
  }
  function nodeColor(n) {
    return 'hsl(' + (hash(n.key) % 360) + ' 55% 48%)'
  }
  function nodeByKey(key) {
    var list = state.snap ? state.snap.nodes : []
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i]
    return null
  }
  function labelOf(key) {
    var n = nodeByKey(key)
    return n ? n.label : key
  }
  function involves(ev) {
    return !state.focus || ev.from === state.focus || ev.to === state.focus
  }

  // ------------------------------------------------------------- data
  function request(name, input) {
    var o = window.orca
    if (o && o.plugin && typeof o.plugin.request === 'function') {
      return o.plugin.request(name, input, { timeoutMs: 30000 })
    }
    if (o && o.host) {
      return o.host.call('plugin.request', { name: name, input: input, timeoutMs: 30000 }).then(function (r) { return r.output })
    }
    if (window.__BM_MOCK__) return window.__BM_MOCK__(name, input)
    return Promise.reject(new Error('这个页面需要在 Orca 里打开'))
  }

  function load() {
    if (state.busy) return Promise.resolve()
    state.busy = true
    var input = state.windowHours ? { windowHours: state.windowHours } : {}
    return request('snapshot', input)
      .then(function (snap) {
        state.snap = snap
        if (!state.windowHours && snap && snap.settings) {
          state.windowHours = snap.settings.windowHours
          setWindowSelect(state.windowHours)
        }
        // Redrawing would close the tip someone is reading; the next answer draws it all.
        if (tipOwner && tipOwner.isConnected && !snap.error) return
        render()
      })
      .catch(function (err) {
        state.snap = { error: '读取失败：' + ((err && (err.message || err.code)) || err) }
        render()
      })
      .then(function () {
        state.busy = false
        schedule()
      })
  }
  function schedule() {
    clearTimeout(state.timer)
    if (state.paused) return
    var secs = (state.snap && state.snap.settings && state.snap.settings.pollSeconds) || 3
    state.timer = setTimeout(load, secs * 1000)
  }
  function hoursText(hours) {
    return hours % 24 || hours === 24 ? hours + ' 小时' : hours / 24 + ' 天'
  }
  function setWindowSelect(hours) {
    var sel = document.getElementById('window')
    var best = null
    for (var i = 0; i < sel.options.length; i++) if (Number(sel.options[i].value) === Number(hours)) best = sel.options[i]
    if (!best) {
      best = h('option', { value: String(hours), text: hoursText(hours) })
      sel.appendChild(best)
    }
    sel.value = best.value
  }

  // ------------------------------------------------------------- render
  function render() {
    var snap = state.snap
    hideTip()
    renderSummary()
    renderFocus()
    renderAlert()
    var foot = document.getElementById('foot')
    clear(foot)
    if (!snap || snap.error) {
      ;TABS.forEach(function (t) {
        var el = document.getElementById('tab-' + t)
        if (t !== 'graph') clear(el)
      })
      ;['graph', 'legend', 'workers', 'idle'].forEach(function (id) { clear(document.getElementById(id)) })
      foot.appendChild(h('div', { class: snap && snap.neutral ? 'meta' : 'error', text: (snap && snap.error) || '还没有数据' }))
      return
    }
    if (state.tab === 'graph') renderGraph()
    if (state.tab === 'matrix') renderMatrix()
    if (state.tab === 'chains') renderChains()
    if (state.tab === 'tasks') renderTasks()
    if (state.tab === 'feed') renderFeed()
    foot.appendChild(
      h('div', null, '更新于 ' + hm(snap.generatedAt) + ' · 最近 ' + hoursText(snap.windowHours) + ' · ' + (state.paused ? '已暂停' : '自动刷新'))
    )
    if (snap.rules && snap.rules.length) {
      foot.appendChild(h('div', null, '不允许：' + snap.rules.join('；')))
      foot.appendChild(
        h('div', null, snap.settings.notifyViolations ? '越界提醒：开 ' : '越界提醒：关（可在插件设置里打开） ',
          h('button', { type: 'button', class: 'link', text: '发一条测试提醒', onclick: testAlert }), state.testResult ? ' ' + state.testResult : null)
      )
    }
    ;(snap.warnings || []).forEach(function (w) {
      foot.appendChild(h('div', { class: 'warn', text: w }))
    })
    foot.appendChild(h('div', { title: snap.dbPath }, '只读：' + snap.dbPath))
  }

  function testAlert() {
    request('testAlert', {})
      .then(function (r) { state.testResult = r && r.ok ? '已发出' : '没发出：' + ((r && r.error) || '未知原因') })
      .catch(function (err) { state.testResult = '没发出：' + ((err && err.message) || err) })
      .then(render)
  }

  function renderSummary() {
    var el = document.getElementById('summary')
    clear(el)
    var snap = state.snap
    if (!snap || !snap.summary) return
    var m = snap.summary
    function chip(label, n, cls, act) {
      return h(act ? 'button' : 'span', { class: 'chip' + (cls ? ' ' + cls : ''), type: act ? 'button' : null, onclick: act }, label + ' ', h('b', { text: String(n) }))
    }
    var toTasks = function () { switchTab('tasks') }
    el.appendChild(chip('处理中', m.working, '', toTasks))
    if (m.waiting) el.appendChild(chip('等待', m.waiting, '', toTasks))
    if (m.blocked) el.appendChild(chip('阻塞', m.blocked, 'warn', toTasks))
    var between = 0
    snap.edges.forEach(function (e) { if (e.from !== e.to) between += messageCount(e) })
    el.appendChild(chip('bot 之间', between + ' 条'))
    if (snap.rules && snap.rules.length) el.appendChild(chip('越界', m.violations, m.violations ? 'bad' : '', m.violations ? showViolations : null))
  }

  function renderFocus() {
    var el = document.getElementById('focus')
    clear(el)
    if (!state.focus) {
      el.hidden = true
      return
    }
    el.hidden = false
    el.appendChild(h('span', { class: 'focus-name' }, '只看：', h('b', { text: labelOf(state.focus) })))
    el.appendChild(h('button', { type: 'button', text: '清除', onclick: function () { setFocus(null) } }))
  }
  function setFocus(key) {
    state.focus = state.focus === key ? null : key
    state.pair = null
    state.onlyBad = false
    render()
  }

  // ---- bots
  function botLinks() {
    // Between two different bots; a bot's own chats writing to each other are shown on the bot.
    return state.snap.edges.filter(function (e) { return e.from !== e.to })
  }
  function selfCount(key) {
    var n = 0
    state.snap.edges.forEach(function (e) { if (e.from === key && e.to === key) n += messageCount(e) })
    return n
  }
  /** Messages only: handing out a task is not a message. */
  function messageCount(e, type) {
    if (type) return e.byType[type] || 0
    var n = 0
    for (var t in e.byType) if (t !== 'assign') n += e.byType[t]
    return n
  }
  function edgeTypes(e) {
    return Object.keys(e.byType)
      .filter(function (t) { return t !== 'assign' })
      .sort(function (a, b) { return e.byType[b] - e.byType[a] })
  }
  function describeEdge(e) {
    return labelOf(e.from) + ' → ' + labelOf(e.to) + '\n' +
      edgeTypes(e).map(function (t) { return (TYPE_NAMES[t] || t) + ' ' + e.byType[t] }).join(' · ') +
      '\n最近：' + ago(e.lastAt) + (e.unread ? '\n未读 ' + e.unread : '') +
      (e.violations ? '\n违反沟通规则 ' + e.violations + ' 条' : '')
  }
  function workersOf(key) {
    var rank = { dispatched: 0, blocked: 1, failed: 2, ready: 3, pending: 4, completed: 5 }
    return state.snap.nodes
      .filter(function (n) { return n.kind === 'worker' && n.inWindow && n.ownerKey === key })
      .sort(function (a, b) { return (rank[a.status] == null ? 9 : rank[a.status]) - (rank[b.status] == null ? 9 : rank[b.status]) || b.lastAt - a.lastAt })
  }

  // ---- graph
  var measure = document.createElement('canvas').getContext('2d')
  function textWidth(text, px, weight) {
    measure.font = (weight || 400) + ' ' + px + 'px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif')
    return measure.measureText(text).width
  }
  function fit(text, px, max, weight) {
    if (textWidth(text, px, weight) <= max) return text
    var chars = Array.from(text)
    while (chars.length > 1 && textWidth(chars.join('') + '…', px, weight) > max) chars.pop()
    return chars.join('') + '…'
  }
  function hits(a, b, gap) {
    return Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap
  }

  /** Neighbours on the ring talk to each other most, so few lines cross. */
  function ringOrder(bots, links) {
    var weight = {}
    links.forEach(function (e) {
      var k = [e.from, e.to].sort().join('|')
      weight[k] = (weight[k] || 0) + messageCount(e)
    })
    var between = function (a, b) { return weight[[a.key, b.key].sort().join('|')] || 0 }
    var degree = function (n) { return links.reduce(function (sum, e) { return sum + (e.from === n.key || e.to === n.key ? messageCount(e) : 0) }, 0) }
    var rest = bots.slice().sort(function (a, b) { return degree(b) - degree(a) || (a.key < b.key ? -1 : 1) })
    var out = rest.length ? [rest.shift()] : []
    while (rest.length) {
      var last = out[out.length - 1]
      var best = 0
      for (var i = 1; i < rest.length; i++) if (between(last, rest[i]) > between(last, rest[best])) best = i
      out.push(rest.splice(best, 1)[0])
    }
    return out
  }

  /**
   * The bot with the most mail sits in the middle column, the others left and right of it, the
   * ones it talks to most nearest. Rows are a fixed distance apart, so boxes never touch however
   * narrow the panel is.
   */
  function placeBots(bots, links, W) {
    var maxW = Math.min(150, Math.floor(W * 0.44))
    var boxes = bots.map(function (n) {
      var sub = botSubtitle(n)
      var name = fit(n.label, 12.5, maxW - 20, 600)
      return {
        n: n, name: name, sub: fit(sub, 10.5, maxW - 16),
        w: Math.min(maxW, Math.max(72, textWidth(name, 12.5, 600) + 22, textWidth(sub, 10.5) + 18)),
        h: sub ? 42 : 30, x: W / 2, y: 0
      }
    })
    var pad = 10
    if (boxes.length === 1) {
      boxes[0].y = 21 + pad
      return { boxes: boxes, H: 42 + pad * 2 }
    }
    if (boxes.length === 2) {
      var side = W >= 430
      boxes.forEach(function (b, i) {
        b.x = side ? (i ? W - pad - b.w / 2 : pad + b.w / 2) : W / 2
        b.y = side ? 75 : i ? 190 : pad + 21
      })
      return { boxes: boxes, H: side ? 150 : 221 }
    }
    var hub = boxes[0]
    var withHub = function (b) {
      return links.reduce(function (sum, e) {
        return sum + ((e.from === hub.n.key && e.to === b.n.key) || (e.to === hub.n.key && e.from === b.n.key) ? messageCount(e) : 0)
      }, 0)
    }
    var others = boxes.slice(1).map(function (b, i) { return { b: b, w: withHub(b), i: i } })
      .sort(function (x, y) { return y.w - x.w || x.i - y.i })
      .map(function (x) { return x.b })
    var pairs = Math.ceil(others.length / 2)
    var hubRow = others.length < 4 ? 0 : Math.floor(pairs / 2)
    var rows = []
    for (var i = 0; i <= pairs; i++) if (i !== hubRow) rows.push(i)
    // Nearest rows first; an odd bot out goes last, alone in the middle of the last row.
    rows.sort(function (x, y) { return Math.abs(x - hubRow) - Math.abs(y - hubRow) || y - x })
    if (others.length % 2) rows.push(rows.splice(rows.indexOf(pairs), 1)[0])
    var rowY = function (row) { return pad + 21 + row * 116 }
    hub.y = rowY(hubRow)
    others.forEach(function (b, k) {
      b.y = rowY(rows[Math.floor(k / 2)])
      if (k === others.length - 1 && k % 2 === 0) return
      var reach = Math.min(W / 2 - pad - b.w / 2, 210)
      b.x = W / 2 + (k % 2 ? reach : -reach)
    })
    return { boxes: boxes, H: rowY(pairs) + 21 + pad }
  }

  function curve(p, q, bend) {
    var dx = q.x - p.x, dy = q.y - p.y
    var d = Math.sqrt(dx * dx + dy * dy) || 1
    var c = { x: (p.x + q.x) / 2 - (dy / d) * bend, y: (p.y + q.y) / 2 + (dx / d) * bend }
    return { a: borderPoint(p, c.x, c.y, 2), c: c, b: borderPoint(q, c.x, c.y, 4) }
  }
  function along(k, t) {
    var u = 1 - t
    return { x: u * u * k.a.x + 2 * u * t * k.c.x + t * t * k.b.x, y: u * u * k.a.y + 2 * u * t * k.c.y + t * t * k.b.y }
  }
  /** How far to bow the lines between two bots so that they go round the bots in between. */
  function detour(p, q, boxes, W, gap) {
    var best = 0
    var least = Infinity
    ;[0, 24, -24, 48, -48, 80, -80, 120, -120, 170, -170, 230, -230].forEach(function (bend) {
      var bad = Math.abs(bend) / 1000
      ;[bend - gap, bend + gap].forEach(function (x) {
        var k = curve(p, q, x)
        for (var t = 0.05; t < 1; t += 0.05) {
          var at = along(k, t)
          if (at.x < 4 || at.x > W - 4) bad += 1
          boxes.forEach(function (o) {
            if (o !== p && o !== q && Math.abs(at.x - o.x) < o.w / 2 + 4 && Math.abs(at.y - o.y) < o.h / 2 + 4) bad += 1
          })
        }
      })
      if (bad < least) { least = bad; best = bend }
    })
    return best
  }
  function botSubtitle(n) {
    var parts = []
    if (n.workers) parts.push(n.workers.total + ' worker' + (n.workers.working ? ' · ' + n.workers.working + ' 在做' : ''))
    var own = selfCount(n.key)
    if (own && !n.workers) parts.push('内部 ' + own + ' 条')
    return parts.join(' · ')
  }

  /** Where the line from a box's centre towards (tx, ty) leaves the box. */
  function borderPoint(b, tx, ty, gap) {
    var dx = tx - b.x, dy = ty - b.y
    var k = Math.min((b.w / 2 + gap) / (Math.abs(dx) || 1e-6), (b.h / 2 + gap) / (Math.abs(dy) || 1e-6))
    return { x: b.x + dx * k, y: b.y + dy * k }
  }

  function renderGraph() {
    var snap = state.snap
    var svg = document.getElementById('graph')
    var W = Math.max(220, Math.floor(document.querySelector('.graph-wrap').clientWidth) || 320)
    clear(svg)
    var links = botLinks()
    var bots = snap.nodes.filter(function (n) { return n.kind === 'bot' })
    var active = bots.filter(function (n) {
      return n.workers || n.sent + n.received > 0
    })
    var idle = bots.filter(function (n) { return active.indexOf(n) < 0 })
    var focusBot = expandedBot()
    if (!active.length) {
      svg.setAttribute('viewBox', '0 0 ' + W + ' 60')
      svg.appendChild(s('text', { x: W / 2, y: 34, class: 'none', text: '这个时间窗口里 bot 之间没有消息' }))
    } else {
      drawBots(svg, active, links, W, focusBot)
    }
    renderWorkers(focusBot)
    renderIdle(idle)
    renderLegend(links)
  }

  function drawBots(svg, active, links, W, focusBot) {
    var snap = state.snap
    var placed = placeBots(ringOrder(active, links), links, W)
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + Math.ceil(placed.H))
    var boxOf = {}
    placed.boxes.forEach(function (b) { boxOf[b.n.key] = b })
    var pairs = {}
    links.forEach(function (e) { pairs[e.from + '|' + e.to] = true })
    var defs = s('defs')
    var gEdges = s('g')
    var gLabels = s('g')
    var gNodes = s('g')
    ;[defs, gEdges, gNodes, gLabels].forEach(function (g) { svg.appendChild(g) })
    var taken = placed.boxes.slice()

    links.slice().sort(function (a, b) { return messageCount(b) - messageCount(a) }).forEach(function (e) {
      var p = boxOf[e.from], q = boxOf[e.to]
      if (!p || !q || !messageCount(e)) return
      var types = edgeTypes(e)
      var color = e.violations ? 'var(--danger)' : typeColor(types[0])
      var markerId = 'arrow-' + (e.violations ? 'violation' : types[0])
      if (!defs.querySelector('#' + markerId)) {
        var marker = s('marker', { id: markerId, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '9', markerHeight: '9', markerUnits: 'userSpaceOnUse', orient: 'auto' })
        marker.appendChild(s('path', { d: 'M0 0L10 5L0 10z', fill: color }))
        defs.appendChild(marker)
      }
      // Both directions are measured from the same end, so they bow the same way round.
      var forward = e.from < e.to
      var gap = pairs[e.to + '|' + e.from] ? 15 : 0
      var way = forward ? detour(p, q, placed.boxes, W, gap) : -detour(q, p, placed.boxes, W, gap)
      var k = curve(p, q, way + gap)
      var dim = focusBot && e.from !== focusBot && e.to !== focusBot
      var cls = (snap.generatedAt - e.lastAt < (snap.recentMs || 90000) ? ' live' : '') + (dim ? ' dim' : '')
      var path = 'M' + k.a.x + ' ' + k.a.y + ' Q ' + k.c.x + ' ' + k.c.y + ' ' + k.b.x + ' ' + k.b.y
      gEdges.appendChild(s('path', { d: path, class: 'edge' + cls, stroke: color, 'stroke-width': String(1.2 + Math.min(3, Math.log2(1 + messageCount(e)) * 0.5)), 'marker-end': 'url(#' + markerId + ')' }))
      var open = function () { showPair(e.from, e.to) }
      var hit = s('path', { d: path, class: 'hit', onclick: open })
      bindTip(hit, describeEdge(e))
      gEdges.appendChild(hit)

      // The label takes the first free place along its line; the short form needs less room.
      var full = types.slice(0, 3).map(function (t) { return { text: (TYPE_NAMES[t] || t) + ' ' + e.byType[t], color: typeColor(t) } })
      var rest = messageCount(e) - e.byType[types[0]]
      var main = rest ? [full[0], { text: '+' + rest, color: 'var(--muted)' }] : full
      var brief = [{ text: String(messageCount(e)), color: color }]
      var spot = null
      ;[full, main, brief].some(function (parts) {
        var w = parts.reduce(function (sum, x) { return sum + textWidth(x.text, 10.5, 600) + 6 }, 6)
        // A wide label would hide the line it belongs to.
        if (parts === full && w > Math.max(90, W * 0.3)) return false
        return [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8].some(function (t) {
          var at = along(k, t)
          var box = { x: at.x, y: at.y, w: w, h: 16 }
          box.x = Math.max(w / 2 + 2, Math.min(W - w / 2 - 2, box.x))
          if (taken.some(function (o) { return hits(box, o, 2) })) return false
          spot = { box: box, parts: parts }
          return true
        })
      })
      if (!spot) return
      taken.push(spot.box)
      var g = s('g', { class: 'elabel' + (dim ? ' dim' : ''), onclick: open })
      g.appendChild(s('rect', { x: spot.box.x - spot.box.w / 2, y: spot.box.y - 8, width: spot.box.w, height: 16, rx: 8, stroke: color }))
      var x = spot.box.x - spot.box.w / 2 + 6
      spot.parts.forEach(function (part) {
        g.appendChild(s('text', { x: x, y: spot.box.y + 3.8, fill: part.color, text: part.text }))
        x += textWidth(part.text, 10.5, 600) + 6
      })
      bindTip(g, describeEdge(e))
      gLabels.appendChild(g)
    })

    placed.boxes.forEach(function (b) {
      var n = b.n
      var linked = !focusBot || n.key === focusBot || links.some(function (e) {
        return (e.from === focusBot && e.to === n.key) || (e.to === focusBot && e.from === n.key)
      })
      var press = function () { setFocus(n.key) }
      var g = s('g', {
        class: 'node' + (focusBot === n.key ? ' focused' : '') + (linked ? '' : ' dim'),
        transform: 'translate(' + b.x + ' ' + b.y + ')',
        tabindex: '0', role: 'button', 'aria-label': n.label, 'aria-expanded': String(focusBot === n.key),
        onclick: press,
        onkeydown: function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); press() } }
      })
      g.appendChild(s('rect', { x: -b.w / 2, y: -b.h / 2, width: b.w, height: b.h, rx: 8, class: 'shape' }))
      g.appendChild(s('rect', { x: -b.w / 2 + 5, y: -b.h / 2 + 7, width: 3, height: b.h - 14, rx: 1.5, fill: nodeColor(n) }))
      g.appendChild(s('text', { class: 'name', x: 3, y: b.sub ? -3 : 4, text: b.name }))
      if (b.sub) g.appendChild(s('text', { class: 'sub' + (n.workers && n.workers.working ? ' on' : ''), x: 3, y: 13, text: b.sub }))
      var own = selfCount(n.key)
      bindTip(g, n.label + '\n发出 ' + n.sent + ' · 收到 ' + n.received +
        (n.workers ? '\n派了 ' + n.workers.total + ' 个 worker：' + n.workers.working + ' 个处理中，' + n.workers.blocked + ' 个阻塞' : '') +
        (own ? '\n自己的 chat 之间 ' + own + ' 条' : '') +
        (n.lastAt ? '\n最近：' + ago(n.lastAt) : ''))
      gNodes.appendChild(g)
    })
  }

  /** The bot whose workers are open: the chosen one, or the owner of the chosen worker. */
  function expandedBot() {
    var n = state.focus && nodeByKey(state.focus)
    if (!n) return null
    if (n.kind === 'bot') return n.key
    var owner = n.ownerKey && nodeByKey(n.ownerKey)
    return owner && owner.kind === 'bot' ? owner.key : null
  }

  function renderWorkers(botKey) {
    var el = document.getElementById('workers')
    clear(el)
    el.hidden = !botKey
    if (!botKey) return
    var list = workersOf(botKey)
    el.appendChild(h('div', { class: 'tray-title' }, h('b', { text: labelOf(botKey) }), ' 派的 worker（' + list.length + '）'))
    if (!list.length) {
      el.appendChild(h('div', { class: 'meta', text: '这个时间窗口里没有派 worker。' }))
      return
    }
    var dots = h('div', { class: 'dots' })
    list.forEach(function (n) {
      var status = STATUS_NAMES[n.status] || n.status
      var dot = h('button', {
        type: 'button', class: 'wdot status-' + n.status + (state.focus === n.key ? ' on' : ''),
        'aria-label': n.title + '，' + status,
        onclick: function () { setFocus(state.focus === n.key ? botKey : n.key) }
      })
      bindTip(dot, n.title + '\n' + status + (n.lastAt ? ' · 最近 ' + ago(n.lastAt) : ''))
      dots.appendChild(dot)
    })
    el.appendChild(dots)
    var counts = {}
    list.forEach(function (n) { counts[n.status] = (counts[n.status] || 0) + 1 })
    el.appendChild(h('div', { class: 'meta keys' }, Object.keys(counts).map(function (k) {
      return h('span', null, h('i', { class: 'key status-' + k }), (STATUS_NAMES[k] || k) + ' ' + counts[k])
    })))
    var picked = nodeByKey(state.focus)
    if (picked && picked.kind === 'worker') {
      el.appendChild(h('div', { class: 'picked' }, h('span', { text: picked.title }),
        h('button', { type: 'button', text: '看 task', onclick: function () { switchTab('tasks') } })))
    }
  }

  function renderIdle(idle) {
    var el = document.getElementById('idle')
    clear(el)
    el.hidden = !idle.length
    if (!idle.length) return
    el.appendChild(h('span', { class: 'idle-title', text: '没有消息往来' }))
    idle.forEach(function (n) { el.appendChild(h('span', { class: 'idle-bot', title: n.label, text: n.label })) })
  }

  function renderLegend(links) {
    var el = document.getElementById('legend')
    clear(el)
    var used = {}
    links.forEach(function (e) { edgeTypes(e).forEach(function (t) { used[t] = true }) })
    Object.keys(used).forEach(function (t) {
      el.appendChild(h('span', null, h('i', { style: 'background:' + typeColor(t) }), TYPE_NAMES[t] || t))
    })
    if (links.some(function (e) { return e.violations })) {
      el.appendChild(h('span', null, h('i', { style: 'background:var(--danger)' }), '违反沟通规则'))
    }
    if (state.snap.hiddenViolations) {
      el.appendChild(h('button', { type: 'button', class: 'link', onclick: showViolations, text: '另有 ' + state.snap.hiddenViolations + ' 条越界消息涉及 worker 或终端，图上没画' }))
    }
  }

  // ---- matrix
  function renderMatrix() {
    var el = document.getElementById('tab-matrix')
    var old = el.querySelector('.matrix-wrap')
    var left = old ? old.scrollLeft : 0
    clear(el)
    var type = state.matrixType
    var bar = h('div', { class: 'filters' })
    ;[[null, '全部'], ['question', '提问'], ['handoff', '转交'], ['status', '状态']].forEach(function (x) {
      bar.appendChild(h('button', { type: 'button', class: type === x[0] ? 'on' : '', 'aria-pressed': String(type === x[0]), text: x[1], onclick: function () { state.matrixType = x[0]; render() } }))
    })
    el.appendChild(bar)
    var cells = {}
    var keys = []
    state.snap.edges.forEach(function (e) {
      if (!messageCount(e, type)) return
      cells[e.from + '|' + e.to] = e
      ;[e.from, e.to].forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k) })
    })
    if (!keys.length) {
      el.appendChild(h('p', { class: 'empty', text: '这个时间窗口里 bot 之间没有' + (type ? TYPE_NAMES[type] : '消息') + '。' }))
      return
    }
    keys = ringOrder(keys.map(nodeByKey), state.snap.edges).map(function (n) { return n.key })
    var head = h('tr', null, h('th', { class: 'corner', scope: 'col' }, '发出 ↓ 接收 →'))
    keys.forEach(function (k) { head.appendChild(h('th', { scope: 'col', title: labelOf(k) }, h('span', { text: labelOf(k) }))) })
    var body = h('tbody')
    keys.forEach(function (from) {
      var row = h('tr', null, h('th', { scope: 'row', title: labelOf(from), text: labelOf(from) }))
      keys.forEach(function (to) {
        var e = cells[from + '|' + to]
        if (!e) {
          row.appendChild(h('td', { class: from === to ? 'self' : '' }))
          return
        }
        var bad = type ? (e.violationsByType || {})[type] || 0 : e.violations
        var btn = h('button', {
          type: 'button', text: String(messageCount(e, type)),
          'aria-label': labelOf(from) + ' 发给 ' + labelOf(to) + ' ' + messageCount(e, type) + ' 条' + (bad ? '，违反规则 ' + bad + ' 条' : ''),
          onclick: function () { showPair(from, to, type) }
        })
        bindTip(btn, describeEdge(e))
        row.appendChild(h('td', { class: (from === to ? 'self' : '') + (bad ? ' bad' : '') }, btn))
      })
      body.appendChild(row)
    })
    var wrap = h('div', { class: 'matrix-wrap' }, h('table', { class: 'matrix' }, h('thead', null, head), body))
    el.appendChild(wrap)
    wrap.scrollLeft = left
    el.appendChild(h('p', { class: 'hint' }, '点格子看这些消息。灰底是同一个 bot 的不同 chat 之间。' +
      (state.snap.rules.length ? '红格里有违反沟通规则的消息。' : '还没有填沟通规则，所以不会标红。规则在 Orca 设置 → Plugins → Bot 链路监控。')))
  }

  /** The tip of an element that a refresh is about to remove would otherwise stay on screen. */
  var tipOwner = null
  function hideTip() {
    tipOwner = null
    document.getElementById('tip').hidden = true
  }
  function bindTip(el, text) {
    function show(x, y) {
      var tip = document.getElementById('tip')
      tipOwner = el
      tip.textContent = text
      tip.hidden = false
      tip.style.left = Math.max(4, Math.min(x + 12, window.innerWidth - tip.offsetWidth - 6)) + 'px'
      tip.style.top = (y + 14 + tip.offsetHeight > window.innerHeight ? Math.max(4, y - tip.offsetHeight - 10) : y + 14) + 'px'
    }
    el.addEventListener('mousemove', function (ev) { show(ev.clientX, ev.clientY) })
    el.addEventListener('mouseleave', hideTip)
    el.addEventListener('focus', function () {
      if (!el.matches(':focus-visible')) return
      var r = el.getBoundingClientRect()
      show(r.left, r.bottom - 8)
    })
    el.addEventListener('blur', hideTip)
  }

  // ---- chains
  function eventById() {
    var map = {}
    state.snap.events.forEach(function (e) { map[e.id] = e })
    return map
  }
  function isBotKey(key) {
    var n = nodeByKey(key)
    return Boolean(n && n.kind === 'bot')
  }
  function toggle(label, on, act) {
    return h('button', { type: 'button', class: on ? 'on' : '', 'aria-pressed': String(on), text: label, onclick: act })
  }
  function hopRow(ev) {
    var key = 'hop:' + ev.id
    var open = state.open[key]
    var flip = function (e) { e.stopPropagation(); state.open[key] = !state.open[key]; render() }
    return h(
      'div',
      { class: 'hop' + (ev.violates ? ' bad' : ''), onclick: flip },
      h('div', { class: 'time', text: hm(ev.at), title: new Date(ev.at).toLocaleString() }),
      h(
        'div',
        { class: 'who' },
        h('span', { text: labelOf(ev.from) }),
        h('span', { class: 'arrow', text: '→' }),
        h('span', { text: labelOf(ev.to) }),
        badge(ev.type),
        ev.bot && ev.bot.group ? h('span', { class: 'badge ghost', text: '群组 ' + ev.bot.group }) : null,
        ev.violates ? h('span', { class: 'badge rule', text: '违反规则', title: ev.violates }) : null,
        ev.read ? null : h('span', { class: 'dot', title: '收件方还没读' })
      ),
      ev.subject ? h('div', { class: 'subject' + (open ? '' : ' one'), text: ev.subject }) : null,
      open ? h('div', { class: 'body', text: ev.body || (ev.bodyDropped ? '（正文只保留最近 200 条，把时间窗口调小再看）' : '（没有正文）') }) : null
    )
  }
  function chainCard(c, byId) {
    var hops = c.hops.map(function (id) { return byId[id] }).filter(Boolean)
    var key = 'chain:' + c.key
    var open = state.open[key]
    var people = []
    var route = []
    hops.forEach(function (e) {
      ;[labelOf(e.from), labelOf(e.to)].forEach(function (name) {
        if (people.indexOf(name) < 0) people.push(name)
        if (route[route.length - 1] !== name) route.push(name)
      })
    })
    if (people.length === 1) route = people[0] + '（自己的 chat 之间）'
    else if (people.length === 2) route = people.join(route.length > 2 ? ' ⇄ ' : ' → ')
    // A long back-and-forth reads better as its ends than as twenty names.
    else route = (route.length > 5 ? route.slice(0, 3).concat('…', route[route.length - 1]) : route).join(' → ')
    return h(
      'div',
      { class: 'card chain' + (c.violations ? ' bad' : '') },
      h('button', { type: 'button', class: 'fold', 'aria-expanded': String(Boolean(open)), onclick: function () { state.open[key] = !open; render() } },
        h('span', { class: 'fold-title' + (open ? '' : ' two'), text: c.title }),
        c.kind === 'bot' || open ? h('span', { class: 'route', text: route }) : null,
        h('span', { class: 'meta' }, (open ? '▾ ' : '▸ ') + c.hopCount + ' 条 · ' + ago(c.lastAt),
          c.violations ? h('span', { class: 'badge rule', text: c.violations + ' 条越界' }) : null)
      ),
      open && c.hopCount > hops.length ? h('div', { class: 'meta', text: '只显示最近 ' + hops.length + ' 条' }) : null,
      open ? hops.map(hopRow) : null
    )
  }
  function renderChains() {
    var el = document.getElementById('tab-chains')
    clear(el)
    var byId = eventById()
    var mine = state.snap.chains.filter(function (c) {
      return c.hops.some(function (id) { return byId[id] && involves(byId[id]) })
    })
    var bots = mine.filter(function (c) { return c.kind === 'bot' })
    var runs = mine.filter(function (c) { return c.kind === 'run' })
    var focused = state.focus && nodeByKey(state.focus)
    var showRuns = state.showRuns || Boolean(focused && focused.kind === 'worker')
    if (!bots.length) el.appendChild(h('p', { class: 'empty', text: '这个时间窗口里没有 bot 之间的链路。' }))
    bots.forEach(function (c) { el.appendChild(chainCard(c, byId)) })
    if (!runs.length) return
    el.appendChild(h('div', { class: 'filters after' }, toggle((showRuns ? '收起' : '显示') + ' worker 的 Run 邮件（' + runs.length + '）', showRuns, function () { state.showRuns = !showRuns; render() })))
    if (showRuns) runs.forEach(function (c) { el.appendChild(chainCard(c, byId)) })
  }

  // ---- tasks
  function taskCard(t) {
    var d = t.dispatch
    var key = 'task:' + t.id
    var open = Boolean(state.open[key])
    var running = t.status === 'dispatched'
    var line = []
    if (t.owner) line.push((Array.from(t.owner).length > 18 ? Array.from(t.owner).slice(0, 17).join('') + '…' : t.owner) + ' → ' + (t.assignee || '还没派'))
    if (t.completedAt) line.push(ago(t.completedAt) + '结束')
    else if (running && d && d.dispatchedAt) line.push(ago(d.dispatchedAt) + '开始')
    else line.push(ago(t.createdAt) + '创建')
    if (running && d && d.heartbeatAt) line.push('心跳 ' + ago(d.heartbeatAt))
    if (d && d.failures) line.push('失败 ' + d.failures + ' 次')
    var more = []
    if (open) {
      if (t.run) more.push(h('div', { class: 'meta', text: 'Run：' + t.run }))
      if (d && d.depth > 1) more.push(h('div', { class: 'meta', text: '第 ' + d.depth + ' 层派发' }))
      if (t.spec) more.push(h('div', { class: 'spec', text: t.spec }))
    }
    return h(
      'div',
      { class: 'card task edge-' + t.status },
      h('button', { type: 'button', class: 'fold', 'aria-expanded': String(open), onclick: function () { state.open[key] = !open; render() } },
        h('span', { class: 'fold-title' + (open ? '' : ' two'), text: t.title || t.id }),
        h('span', { class: 'meta', text: line.join(' · ') })
      ),
      d && d.note && (running || open) ? h('div', { class: 'note' }, h('div', { class: open ? '' : 'two', text: (d.noteAt ? ago(d.noteAt) + '：' : '') + d.note })) : null,
      d && d.lastFailure && t.status !== 'completed' ? h('div', { class: 'fail' + (open ? '' : ' two'), text: d.lastFailure === 'stopped' ? 'worker 已停止' : d.lastFailure }) : null,
      more
    )
  }
  function renderTasks() {
    var el = document.getElementById('tab-tasks')
    clear(el)
    var tasks = state.snap.tasks.filter(function (t) {
      return !state.focus || t.assigneeKey === state.focus || t.ownerKey === state.focus || workerOwner(t.assigneeKey) === state.focus
    })
    if (!tasks.length) {
      el.appendChild(h('p', { class: 'empty', text: '没有正在处理或最近结束的 task。' }))
      return
    }
    ;[
      ['dispatched', '处理中'],
      ['blocked', '阻塞'],
      ['ready', '等待派发'],
      ['pending', '等待依赖'],
      ['failed', '最近失败'],
      ['completed', '最近完成']
    ].forEach(function (g) {
      var list = tasks.filter(function (t) { return t.status === g[0] })
      if (!list.length) {
        if (g[0] === 'dispatched') el.appendChild(h('div', { class: 'section-title', text: '处理中（0）' }))
        return
      }
      // What is going on now is open; what is over, or stuck for days, is one press away.
      var key = 'group:' + g[0]
      var open = state.open[key] == null ? g[0] !== 'completed' || Boolean(workerFocus()) : state.open[key]
      el.appendChild(h('button', { type: 'button', class: 'section-title', 'aria-expanded': String(open), text: (open ? '▾ ' : '▸ ') + g[1] + '（' + list.length + '）', onclick: function () { state.open[key] = !open; render() } }))
      if (open) list.forEach(function (t) { el.appendChild(taskCard(t)) })
    })
  }
  function workerOwner(key) {
    var n = key && nodeByKey(key)
    return n ? n.ownerKey : null
  }
  function workerFocus() {
    var n = state.focus && nodeByKey(state.focus)
    return n && n.kind === 'worker' ? n : null
  }

  // ---- feed
  function renderFeed() {
    var el = document.getElementById('tab-feed')
    clear(el)
    var pair = state.pair
    var all = state.snap.events.filter(function (e) {
      if (state.onlyBad) return e.violates
      if (pair) return e.from === pair.from && e.to === pair.to && (!pair.type || e.type === pair.type)
      return involves(e)
    })
    var bar = h('div', { class: 'filters' })
    if (pair || state.onlyBad) {
      bar.appendChild(h('span', { class: 'meta', text: state.onlyBad ? '只看越界消息' : labelOf(pair.from) + ' → ' + labelOf(pair.to) + (pair.type ? ' · ' + TYPE_NAMES[pair.type] : '') }))
      bar.appendChild(h('button', { type: 'button', text: '看全部', onclick: function () { state.pair = null; state.onlyBad = false; render() } }))
    }
    var events = all
    if (!pair && !state.onlyBad && !workerFocus()) {
      var bots = all.filter(function (e) { return e.violates || (isBotKey(e.from) && isBotKey(e.to)) })
      if (!state.showAll) events = bots
      if (all.length > bots.length) {
        bar.appendChild(toggle((state.showAll ? '隐藏' : '显示') + ' worker 和系统消息（' + (all.length - bots.length) + '）', state.showAll, function () { state.showAll = !state.showAll; render() }))
      }
    }
    if (bar.firstChild) el.appendChild(bar)
    events = events.slice().reverse().slice(0, 150)
    if (!events.length) {
      el.appendChild(h('p', { class: 'empty', text: '这个时间窗口里没有' + (state.showAll || pair ? '' : ' bot 之间的') + '消息。' }))
      return
    }
    var card = h('div', { class: 'card' })
    events.forEach(function (e) { card.appendChild(hopRow(e)) })
    el.appendChild(card)
  }
  function showPair(from, to, type) {
    state.pair = { from: from, to: to, type: type || null }
    state.onlyBad = false
    switchTab('feed')
  }
  function showViolations() {
    state.onlyBad = true
    state.pair = null
    switchTab('feed')
  }

  // ---- alert
  function renderAlert() {
    var el = document.getElementById('alert')
    clear(el)
    var since = state.snap && state.snap.generatedAt - 60 * 60 * 1000
    var fresh = ((state.snap && state.snap.violations) || []).filter(function (v) { return v.at >= since && !state.acked[v.id] })
    el.hidden = !fresh.length
    if (!fresh.length) return
    var v = fresh[0]
    el.appendChild(h('div', null, h('b', { text: '最近 1 小时有 ' + fresh.length + ' 条越界消息' })))
    el.appendChild(h('div', { class: 'two', text: v.from + ' → ' + v.to + ' · ' + (TYPE_NAMES[v.type] || v.type) + ' · ' + (v.subject || '(无标题)') }))
    el.appendChild(h('div', { class: 'alert-actions' },
      h('button', { type: 'button', text: '查看', onclick: showViolations }),
      h('button', { type: 'button', text: '知道了', onclick: function () { fresh.forEach(function (x) { state.acked[x.id] = true }); render() } })))
  }

  // ------------------------------------------------------------- wiring
  function switchTab(tab) {
    state.tab = tab
    var buttons = document.querySelectorAll('#tabs button')
    for (var i = 0; i < buttons.length; i++) buttons[i].classList.toggle('on', buttons[i].getAttribute('data-tab') === tab)
    ;TABS.forEach(function (t) {
      document.getElementById('tab-' + t).hidden = t !== tab
    })
    render()
  }

  document.getElementById('tabs').addEventListener('click', function (ev) {
    var tab = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-tab')
    if (!tab) return
    state.pair = null
    state.onlyBad = false
    switchTab(tab)
  })
  document.getElementById('window').addEventListener('change', function (ev) {
    state.windowHours = Number(ev.target.value)
    hideTip()
    load()
  })
  document.getElementById('pause').addEventListener('click', function (ev) {
    state.paused = !state.paused
    ev.target.textContent = state.paused ? '继续' : '暂停'
    if (state.paused) clearTimeout(state.timer)
    else load()
    render()
  })

  var width = 0
  new ResizeObserver(function () {
    var w = document.querySelector('.graph-wrap').clientWidth
    if (w === width) return
    width = w
    if (w && state.tab === 'graph' && state.snap && !state.snap.error) requestAnimationFrame(renderGraph)
  }).observe(document.querySelector('.graph-wrap'))

  load()
})()
