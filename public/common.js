/** Общее для экрана и хоста: WebSocket с переподключением, часы сервера, формат времени. */

export function connect(onMessage, onOpen) {
  let socket
  let retry = 0
  let pingTimer = 0
  const listeners = { onMessage, onOpen }
  const api = {
    send(message) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    },
    offset: 0,
    rtt: Infinity,
    online: false,
  }

  function open() {
    socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
    socket.addEventListener('open', () => {
      retry = 0
      api.online = true
      listeners.onOpen?.()
      ping()
      clearInterval(pingTimer)
      pingTimer = setInterval(ping, 10000)
    })
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.t === 'pong') {
        // Поправка часов по самому быстрому обмену: сервер ответил в середине пути.
        const rtt = Date.now() - message.c
        if (rtt <= api.rtt * 1.5 || rtt < 150) {
          api.rtt = Math.min(api.rtt, rtt)
          api.offset = message.now - (message.c + rtt / 2)
        }
        return
      }
      listeners.onMessage(message)
    })
    socket.addEventListener('close', () => {
      api.online = false
      clearInterval(pingTimer)
      listeners.onMessage({ t: 'offline' })
      setTimeout(open, Math.min(10000, 500 * 2 ** retry++))
    })
  }
  function ping() {
    api.send({ t: 'ping', c: Date.now() })
  }
  open()
  return api
}

/** Остаток таймера сейчас (по часам сервера). */
export function remainingNow(timer, offset) {
  if (!timer) return 0
  return timer.running ? Math.max(0, timer.endsAt - (Date.now() + offset)) : timer.remainingMs
}

export function formatTime(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

export function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    const ctx = (window.__audio ??= new Ctx())
    if (ctx.state === 'suspended') ctx.resume()
    ;[0, 0.24, 0.48].forEach((offset) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.frequency.value = 740
      const start = ctx.currentTime + offset
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(0.18, start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.16)
      osc.connect(gain).connect(ctx.destination)
      osc.start(start)
      osc.stop(start + 0.17)
    })
  } catch {
    /* звук необязателен */
  }
}

/** Звук на iOS/Android разрешается только после касания — «будим» его заранее. */
export function primeAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    const ctx = (window.__audio ??= new Ctx())
    if (ctx.state === 'suspended') ctx.resume()
  } catch {
    /* ignore */
  }
}

/**
 * Текущий этап очереди с учётом автоперехода: экран и хост сами «переходят»
 * к следующему этапу ровно в момент окончания, не дожидаясь сервера.
 */
export function resolve(timer, offset) {
  if (!timer) return null
  const queue = timer.queue?.length ? timer.queue : [{ id: 'one', title: timer.title, subtitle: timer.subtitle, durationMs: timer.durationMs }]
  let index = Math.min(timer.index ?? 0, queue.length - 1)
  if (!timer.running) return { index, segment: queue[index], remainingMs: timer.remainingMs, count: queue.length }
  const at = Date.now() + offset
  let endsAt = timer.endsAt
  while (endsAt <= at && timer.autoNext && index < queue.length - 1) {
    index += 1
    endsAt += queue[index].durationMs
  }
  return { index, segment: queue[index], remainingMs: Math.max(0, endsAt - at), count: queue.length }
}
