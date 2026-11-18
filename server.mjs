/**
 * Remote Timer — timer.dejaswyf.com
 *
 * Хост (/host) создаёт сессии (в коде — timer) и управляет ими; в сессии —
 * очередь таймеров (queue). Экран (/) подключается к сессии по одноразовому коду, который хост открывает кнопкой «Подключить
 * экран»: код живёт, пока открыто окно подключения, и сгорает после первого
 * успешного входа. Хост видит подключённые экраны и может отключить любой.
 *
 * Время ведёт сервер: у запущенного таймера хранится момент окончания
 * (endsAt), экраны считают остаток сами с поправкой на часы сервера (ping).
 * Состояние — в памяти и в data/state.json (переживает перезапуск).
 */
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

import { WebSocketServer } from 'ws'

const ROOT = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC = join(ROOT, 'public')
const DATA = join(ROOT, 'data')
const STATE_FILE = join(DATA, 'state.json')
const PORT = Number(process.env.PORT ?? 8140)
const HOST = process.env.HOST ?? '127.0.0.1'

const LIMITS = { timersPerHost: 30, displaysPerTimer: 10, title: 60, maxDurationMs: 100 * 3600 * 1000 }
const PAIR_TTL_MS = 15 * 60 * 1000
const PAIR_ATTEMPTS = { max: 20, windowMs: 10 * 60 * 1000 }

const hash = (token) => createHash('sha256').update(token).digest('hex')
const newToken = () => randomBytes(24).toString('base64url')
const newId = () => randomBytes(8).toString('hex')
const now = () => Date.now()

// ——— Состояние ———

/**
 * hosts:    hash(токена хоста) → { id, timers: [timerId] }
 * timers:   id → { id, hostId, title, subtitle, durationMs, remainingMs, running, endsAt, warn, sound, scale, createdAt }
 * displays: hash(токена экрана) → { id, timerId, name, connectedAt }
 */
let state = { hosts: {}, timers: {}, displays: {} }
if (existsSync(STATE_FILE)) {
  try {
    state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }
  } catch (error) {
    console.error('state.json не прочитан, начинаем с пустого:', error.message)
  }
}

/**
 * Очередь этапов: у таймера список queue [{ id, title, subtitle, durationMs }]
 * и номер текущего этапа index. Поля title/subtitle/durationMs таймера —
 * копия текущего этапа. С autoNext по окончании этапа сразу стартует следующий.
 */
function ensureQueue(timer) {
  if (!Array.isArray(timer.queue) || !timer.queue.length) {
    timer.queue = [{ id: newId(), title: timer.title ?? 'TIMER', subtitle: timer.subtitle ?? '', durationMs: timer.durationMs ?? 300000 }]
    timer.index = 0
  }
  if (typeof timer.autoNext !== 'boolean') timer.autoNext = true
  timer.index = Math.min(Math.max(0, timer.index ?? 0), timer.queue.length - 1)
  return timer
}

function applySegment(timer, index) {
  const segment = timer.queue[index]
  timer.index = index
  timer.title = segment.title
  timer.subtitle = segment.subtitle
  timer.durationMs = segment.durationMs
}

/** Запущенный таймер прошёл конец этапа: следующий этап (без паузы) или остановка. */
function advance(timer, at) {
  let changed = false
  while (timer.running && timer.endsAt <= at) {
    changed = true
    if (timer.autoNext && timer.index < timer.queue.length - 1) {
      applySegment(timer, timer.index + 1)
      timer.endsAt += timer.durationMs
    } else {
      timer.running = false
      timer.remainingMs = 0
    }
  }
  return changed
}

for (const timer of Object.values(state.timers)) {
  ensureQueue(timer)
  timer.name ??= 'Сессия'
}

let saveTimer = null
function save() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    mkdirSync(DATA, { recursive: true })
    writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state))
    renameSync(`${STATE_FILE}.tmp`, STATE_FILE)
  }, 500)
}

/** Активные коды подключения (только в памяти): код → { timerId, expiresAt }. */
const pairings = new Map()
/** Сокеты: хосты по hostId, экраны по displayId. */
const hostSockets = new Map()
const displaySockets = new Map()
const pairAttempts = new Map()

function remaining(timer, at = now()) {
  return timer.running ? Math.max(0, timer.endsAt - at) : timer.remainingMs
}

function displayView(timer) {
  const { id, title, subtitle, durationMs, running, endsAt, warn, sound, scale, index, autoNext } = timer
  const queue = timer.queue.map(({ id, title, subtitle, durationMs }) => ({ id, title, subtitle, durationMs }))
  return { id, title, subtitle, durationMs, remainingMs: remaining(timer), running, endsAt, warn, sound, scale, index, autoNext, queue }
}

/** Для хоста: название сессии (экранам не показывается). */
function hostView(timer) {
  const displays = Object.entries(state.displays)
    .filter(([, d]) => d.timerId === timer.id)
    .map(([, d]) => ({ id: d.id, name: d.name, connectedAt: d.connectedAt, online: displaySockets.has(d.id) }))
  const pairing = [...pairings.entries()].find(([, p]) => p.timerId === timer.id)
  return { ...displayView(timer), name: timer.name, displays, pairing: pairing ? { code: pairing[0], expiresAt: pairing[1].expiresAt } : null }
}

function hostTimers(hostId) {
  return Object.values(state.timers)
    .filter((t) => t.hostId === hostId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

// ——— Рассылка ———

function send(socket, message) {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ ...message, now: now() }))
}

function pushHost(hostId) {
  for (const socket of hostSockets.get(hostId) ?? []) send(socket, { t: 'timers', timers: hostTimers(hostId).map(hostView) })
}

function pushTimer(timer) {
  for (const [, display] of Object.entries(state.displays)) {
    if (display.timerId !== timer.id) continue
    for (const socket of displaySockets.get(display.id) ?? []) send(socket, { t: 'timer', timer: displayView(timer) })
  }
  pushHost(timer.hostId)
}

function dropDisplay(tokenHash, reason) {
  const display = state.displays[tokenHash]
  if (!display) return
  delete state.displays[tokenHash]
  for (const socket of displaySockets.get(display.id) ?? []) {
    send(socket, { t: reason })
    socket.close()
  }
  displaySockets.delete(display.id)
}

// ——— Команды хоста ———

const clampText = (value, max) => String(value ?? '').slice(0, max)
const clampMs = (value) => Math.min(LIMITS.maxDurationMs, Math.max(1000, Math.round(Number(value) || 0)))

function newPairCode() {
  for (;;) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    if (!pairings.has(code)) return code
  }
}

function closePairing(timerId) {
  for (const [code, p] of pairings) if (p.timerId === timerId) pairings.delete(code)
}

function hostCommand(hostId, message) {
  const timer = message.timerId ? state.timers[message.timerId] : null
  if (message.timerId && (!timer || timer.hostId !== hostId)) return
  if (message.op !== 'create' && !timer) return
  const at = now()
  switch (message.op) {
    case 'create': {
      if (hostTimers(hostId).length >= LIMITS.timersPerHost) return
      const id = newId()
      state.timers[id] = {
        id,
        hostId,
        name: `Сессия ${hostTimers(hostId).length + 1}`,
        title: 'TIMER',
        subtitle: '',
        durationMs: 5 * 60 * 1000,
        remainingMs: 5 * 60 * 1000,
        running: false,
        endsAt: 0,
        warn: true,
        sound: false,
        scale: 100,
        createdAt: at,
      }
      ensureQueue(state.timers[id])
      save()
      return pushHost(hostId)
    }
    case 'delete':
      closePairing(timer.id)
      for (const [tokenHash, d] of Object.entries(state.displays)) if (d.timerId === timer.id) dropDisplay(tokenHash, 'deleted')
      delete state.timers[timer.id]
      save()
      return pushHost(hostId)
    case 'start':
      if (timer.running) return
      if (timer.remainingMs <= 0) timer.remainingMs = timer.durationMs
      timer.running = true
      timer.endsAt = at + timer.remainingMs
      break
    case 'pause':
      if (!timer.running) return
      timer.remainingMs = remaining(timer, at)
      timer.running = false
      break
    case 'reset':
      timer.running = false
      timer.remainingMs = timer.durationMs
      break
    case 'adjust': {
      const delta = Math.round(Number(message.deltaMs) || 0)
      if (timer.running) timer.endsAt = Math.max(at, timer.endsAt + delta)
      else timer.remainingMs = Math.min(LIMITS.maxDurationMs, Math.max(0, timer.remainingMs + delta))
      break
    }
    case 'set': {
      const segment = timer.queue[timer.index]
      if ('title' in message) segment.title = timer.title = clampText(message.title, LIMITS.title)
      if ('subtitle' in message) segment.subtitle = timer.subtitle = clampText(message.subtitle, LIMITS.title)
      if ('autoNext' in message) timer.autoNext = Boolean(message.autoNext)
      if ('name' in message) timer.name = clampText(message.name, LIMITS.title)
      if ('warn' in message) timer.warn = Boolean(message.warn)
      if ('sound' in message) timer.sound = Boolean(message.sound)
      if ('scale' in message) timer.scale = Math.min(160, Math.max(60, Math.round(Number(message.scale) || 100)))
      if ('durationMs' in message) {
        segment.durationMs = timer.durationMs = clampMs(message.durationMs)
        // Новая длительность — таймер сбрасывается на неё.
        timer.running = false
        timer.remainingMs = timer.durationMs
      }
      break
    }
    case 'reset-all':
      applySegment(timer, 0)
      timer.running = false
      timer.remainingMs = timer.durationMs
      break
    case 'goto': {
      const index = Math.round(Number(message.index))
      if (!(index >= 0 && index < timer.queue.length)) return
      applySegment(timer, index)
      timer.remainingMs = timer.durationMs
      if (timer.running) timer.endsAt = at + timer.durationMs
      break
    }
    case 'queue-add': {
      if (timer.queue.length >= 50) return
      const last = timer.queue[timer.queue.length - 1]
      timer.queue.push({ id: newId(), title: clampText(message.title ?? `TIMER ${timer.queue.length + 1}`, LIMITS.title), subtitle: '', durationMs: clampMs(message.durationMs ?? last.durationMs) })
      break
    }
    case 'queue-update': {
      const index = timer.queue.findIndex((segment) => segment.id === message.segmentId)
      if (index < 0) return
      const segment = timer.queue[index]
      if ('title' in message) segment.title = clampText(message.title, LIMITS.title)
      if ('subtitle' in message) segment.subtitle = clampText(message.subtitle, LIMITS.title)
      if ('durationMs' in message) {
        const next = clampMs(message.durationMs)
        if (index === timer.index) {
          // Текущий этап: запущен — сдвигаем конец, стоит — остаток на новую длительность.
          if (timer.running) timer.endsAt = Math.max(at, timer.endsAt + next - segment.durationMs)
          else timer.remainingMs = next
        }
        segment.durationMs = next
      }
      if (index === timer.index) {
        timer.title = segment.title
        timer.subtitle = segment.subtitle
        timer.durationMs = segment.durationMs
      }
      break
    }
    case 'queue-remove': {
      if (timer.queue.length <= 1) return
      const index = timer.queue.findIndex((segment) => segment.id === message.segmentId)
      if (index < 0) return
      timer.queue.splice(index, 1)
      if (index < timer.index) timer.index -= 1
      else if (index === timer.index) {
        applySegment(timer, Math.min(index, timer.queue.length - 1))
        timer.running = false
        timer.remainingMs = timer.durationMs
      }
      break
    }
    case 'queue-move': {
      const index = timer.queue.findIndex((segment) => segment.id === message.segmentId)
      const target = index + (Number(message.dir) < 0 ? -1 : 1)
      if (index < 0 || target < 0 || target >= timer.queue.length) return
      const currentId = timer.queue[timer.index].id
      ;[timer.queue[index], timer.queue[target]] = [timer.queue[target], timer.queue[index]]
      timer.index = timer.queue.findIndex((segment) => segment.id === currentId)
      break
    }
    case 'pair-open': {
      // Каждое открытие окна подключения — новый код; старый сгорает.
      closePairing(timer.id)
      const code = newPairCode()
      pairings.set(code, { timerId: timer.id, hostId, expiresAt: at + PAIR_TTL_MS })
      return pushHost(hostId)
    }
    case 'pair-close':
      closePairing(timer.id)
      return pushHost(hostId)
    case 'kick': {
      const entry = Object.entries(state.displays).find(([, d]) => d.id === message.displayId && d.timerId === timer.id)
      if (entry) dropDisplay(entry[0], 'kicked')
      save()
      return pushHost(hostId)
    }
    default:
      return
  }
  save()
  pushTimer(timer)
}

// ——— Подключение экрана по коду ———

function tryPair(socket, ip, code, name) {
  const attempts = (pairAttempts.get(ip) ?? []).filter((t) => t > now() - PAIR_ATTEMPTS.windowMs)
  if (attempts.length >= PAIR_ATTEMPTS.max) return send(socket, { t: 'pair-error', reason: 'too-many' })
  attempts.push(now())
  pairAttempts.set(ip, attempts)

  const pairing = pairings.get(String(code ?? '').replace(/\D/g, ''))
  if (!pairing || pairing.expiresAt < now()) return send(socket, { t: 'pair-error', reason: 'invalid' })
  const timer = state.timers[pairing.timerId]
  if (!timer) return send(socket, { t: 'pair-error', reason: 'invalid' })
  if (Object.values(state.displays).filter((d) => d.timerId === timer.id).length >= LIMITS.displaysPerTimer) {
    return send(socket, { t: 'pair-error', reason: 'full' })
  }
  // Код одноразовый: после входа окно подключения у хоста закрывается.
  closePairing(timer.id)
  const token = newToken()
  const display = { id: newId(), timerId: timer.id, name: clampText(name, 60) || 'Экран', connectedAt: now() }
  state.displays[hash(token)] = display
  save()
  attachDisplay(socket, display)
  send(socket, { t: 'paired', token, timer: displayView(timer) })
  for (const host of hostSockets.get(timer.hostId) ?? []) send(host, { t: 'pair-done', timerId: timer.id })
  pushHost(timer.hostId)
}

function attachDisplay(socket, display) {
  socket.displayId = display.id
  if (!displaySockets.has(display.id)) displaySockets.set(display.id, new Set())
  displaySockets.get(display.id).add(socket)
}

// ——— HTTP: статика ———

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}
const ROUTES = { '/': 'index.html', '/host': 'host.html' }

/**
 * Версия файлов: Cloudflare держит .js/.css в кэше браузера до 4 часов, поэтому
 * ссылки на них в HTML/JS идут с ?v=<хеш содержимого> (метка __V__ в исходниках).
 */
const VERSION = (() => {
  const h = createHash('sha256')
  for (const file of ['index.html', 'host.html', 'app.css', 'display.css', 'host.css', 'common.js', 'display.js', 'host.js', 'bg.jpg']) {
    if (existsSync(join(PUBLIC, file))) h.update(readFileSync(join(PUBLIC, file)))
  }
  return h.digest('hex').slice(0, 10)
})()

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  const file = ROUTES[url.pathname] ?? url.pathname.slice(1)
  const path = normalize(join(PUBLIC, file))
  if (!path.startsWith(PUBLIC) || !existsSync(path)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('Не найдено')
  }
  const type = TYPES[extname(path)] ?? 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': type.startsWith('font/') || type.startsWith('image/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  const body = readFileSync(path)
  res.end(/\.(html|js|css)$/.test(path) ? body.toString('utf8').replaceAll('__V__', VERSION) : body)
})

// ——— WebSocket ———

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 })

wss.on('connection', (socket, req) => {
  const ip = String(req.headers['cf-connecting-ip'] ?? req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '')
  socket.isAlive = true
  socket.on('pong', () => (socket.isAlive = true))

  socket.on('message', (raw) => {
    let message
    try {
      message = JSON.parse(String(raw))
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return

    if (message.t === 'ping') return send(socket, { t: 'pong', c: message.c })

    if (message.t === 'hello' && message.role === 'host') {
      let token = typeof message.token === 'string' ? message.token : ''
      let host = token ? state.hosts[hash(token)] : null
      if (!host) {
        token = newToken()
        host = { id: newId(), createdAt: now() }
        state.hosts[hash(token)] = host
        save()
      }
      socket.hostId = host.id
      if (!hostSockets.has(host.id)) hostSockets.set(host.id, new Set())
      hostSockets.get(host.id).add(socket)
      send(socket, { t: 'host', token })
      if (hostTimers(host.id).length === 0) hostCommand(host.id, { op: 'create' })
      else pushHost(host.id)
      return
    }

    if (message.t === 'hello' && message.role === 'display') {
      const display = typeof message.token === 'string' ? state.displays[hash(message.token)] : null
      const timer = display ? state.timers[display.timerId] : null
      if (!display || !timer) return send(socket, { t: 'need-code' })
      attachDisplay(socket, display)
      send(socket, { t: 'timer', timer: displayView(timer) })
      return pushHost(timer.hostId)
    }

    if (message.t === 'pair') return tryPair(socket, ip, message.code, message.name)

    // Экран сам отключается от сессии.
    if (message.t === 'leave' && socket.displayId) {
      const entry = Object.entries(state.displays).find(([, d]) => d.id === socket.displayId)
      if (!entry) return
      const timer = state.timers[entry[1].timerId]
      dropDisplay(entry[0], 'left')
      save()
      if (timer) pushHost(timer.hostId)
      return
    }

    if (message.t === 'cmd' && socket.hostId) return hostCommand(socket.hostId, message)
  })

  socket.on('close', () => {
    if (socket.hostId) {
      hostSockets.get(socket.hostId)?.delete(socket)
      // Закрыли панель хоста — открытые коды подключения сгорают.
      if (!hostSockets.get(socket.hostId)?.size) {
        hostSockets.delete(socket.hostId)
        for (const [code, p] of pairings) if (p.hostId === socket.hostId) pairings.delete(code)
      }
    }
    if (socket.displayId) {
      const set = displaySockets.get(socket.displayId)
      set?.delete(socket)
      if (!set?.size) displaySockets.delete(socket.displayId)
      const display = Object.values(state.displays).find((d) => d.id === socket.displayId)
      const timer = display ? state.timers[display.timerId] : null
      if (timer) pushHost(timer.hostId)
    }
  })
})

// Пульс: обрываем «мёртвые» соединения, завершаем истёкшие таймеры и коды.
setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate()
      continue
    }
    socket.isAlive = false
    socket.ping()
  }
}, 20000)

setInterval(() => {
  const at = now()
  for (const timer of Object.values(state.timers)) {
    if (timer.running && timer.endsAt <= at && advance(timer, at)) {
      save()
      pushTimer(timer)
    }
  }
  for (const [code, p] of pairings) {
    if (p.expiresAt < at) {
      pairings.delete(code)
      pushHost(p.hostId)
    }
  }
}, 250)

server.listen(PORT, HOST, () => console.log(`remote-timer: http://${HOST}:${PORT}`))
