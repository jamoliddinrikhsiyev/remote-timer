/**
 * Экран таймера: вводит одноразовый код хоста и показывает таймер во весь
 * экран, без кнопок. Токен подключения хранится на устройстве, чтобы после
 * обрыва связи или перезагрузки экран вернулся к своему таймеру сам —
 * пока хост его не отключит.
 */
import { beep, connect, formatTime, primeAudio, resolve } from '/common.js?v=__V__'

const $ = (id) => document.getElementById(id)
const TOKEN_KEY = 'remote-timer.display'
let token = localStorage.getItem(TOKEN_KEY) || ''
let timer = null
let lastText = ''
let endedBeeped = false
let shownIndex = -1
let wakeLock = null

const link = connect(onMessage, () => link.send({ t: 'hello', role: 'display', token }))

function onMessage(message) {
  switch (message.t) {
    case 'need-code':
      token = ''
      localStorage.removeItem(TOKEN_KEY)
      showJoin()
      break
    case 'paired':
      token = message.token
      localStorage.setItem(TOKEN_KEY, token)
      setTimer(message.timer)
      break
    case 'timer':
      setTimer(message.timer)
      break
    case 'pair-error':
      $('joinError').hidden = false
      $('joinError').textContent =
        message.reason === 'too-many' ? 'Слишком много попыток. Подождите несколько минут.'
        : message.reason === 'full' ? 'К этому таймеру подключено слишком много экранов.'
        : 'Неверный или устаревший код.'
      $('joinForm').querySelector('button').disabled = false
      break
    case 'kicked':
    case 'deleted':
    case 'left':
      token = ''
      localStorage.removeItem(TOKEN_KEY)
      timer = null
      showJoin()
      showStatus(message.t === 'kicked' ? 'Хост отключил этот экран' : message.t === 'left' ? 'Экран отключён от сессии' : 'Сессия удалена', 4000)
      break
    case 'offline':
      if (timer) showStatus('Нет связи — переподключаемся…')
      break
  }
}

function showJoin() {
  $('stage').hidden = true
  $('join').hidden = false
  document.title = 'TIMER'
  releaseWakeLock()
}

function setTimer(next) {
  const wasEnded = timer && resolve(timer, link.offset).remainingMs === 0
  timer = next
  if (!wasEnded) endedBeeped = resolve(timer, link.offset).remainingMs === 0
  hideStatus()
  $('join').hidden = true
  $('stage').hidden = false
  shownIndex = -1
  $('stage').style.setProperty('--scale', String((timer.scale || 100) / 100))
  requestWakeLock()
  render()
}

function render() {
  requestAnimationFrame(render)
  if (!timer || $('stage').hidden) return
  const current = resolve(timer, link.offset)
  const ms = current.remainingMs
  // Новый этап очереди: свои заголовок и подпись; сигнал о переходе.
  if (current.index !== shownIndex) {
    if (shownIndex >= 0 && timer.running && timer.sound && current.index > shownIndex) beep()
    shownIndex = current.index
    $('title').textContent = current.segment.title || ''
    $('subtitle').textContent = current.segment.subtitle || ''
  }
  const text = formatTime(ms)
  if (text !== lastText) {
    $('time').textContent = text
    document.title = `${text} · ${current.segment.title || 'TIMER'}`
    lastText = text
  }
  const ended = ms === 0
  const stage = $('stage')
  stage.classList.toggle('stage--ended', ended)
  stage.classList.toggle('stage--urgent', !ended && timer.warn && ms <= 10000)
  stage.classList.toggle('stage--paused', !timer.running && !ended && ms < current.segment.durationMs)
  $('ended').hidden = !ended
  if (ended && !endedBeeped) {
    endedBeeped = true
    if (timer.sound) beep()
  }
  if (!ended) endedBeeped = false
}

// ——— Ввод кода ———
$('code').addEventListener('input', (event) => {
  event.target.value = event.target.value.replace(/\D/g, '').slice(0, 6)
  $('joinError').hidden = true
})
$('joinForm').addEventListener('submit', (event) => {
  event.preventDefault()
  const code = $('code').value
  if (code.length !== 6) return
  primeAudio()
  $('joinForm').querySelector('button').disabled = true
  link.send({ t: 'pair', code, name: deviceName() })
  $('code').value = ''
})

function deviceName() {
  const ua = navigator.userAgent
  if (/iPad/.test(ua)) return 'iPad'
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Android-планшет'
  if (/Mac/.test(ua)) return 'Mac'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Linux/.test(ua)) return 'Linux'
  return 'Экран'
}

// ——— Меню экрана: появляется по касанию или движению мыши, само прячется ———
let menuTimer = 0
function showMenu() {
  $('stage').classList.add('stage--menu')
  clearTimeout(menuTimer)
  menuTimer = setTimeout(() => $('stage').classList.remove('stage--menu'), 3000)
}
$('stage').addEventListener('pointerdown', () => {
  primeAudio()
  showMenu()
})
$('stage').addEventListener('pointermove', (event) => event.pointerType === 'mouse' && showMenu())
$('fullscreenBtn').addEventListener('click', (event) => {
  event.stopPropagation()
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {})
  else document.exitFullscreen?.()
  showMenu()
})
$('leaveBtn').addEventListener('click', (event) => {
  event.stopPropagation()
  if (!confirm('Отключить этот экран от сессии? Чтобы подключиться снова, понадобится новый код.')) return showMenu()
  link.send({ t: 'leave' })
  // Не ждём сервер: экран сразу возвращается к вводу кода.
  token = ''
  localStorage.removeItem(TOKEN_KEY)
  timer = null
  showJoin()
  showStatus('Экран отключён от сессии', 4000)
})

async function requestWakeLock() {
  try {
    if (!wakeLock && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen')
      wakeLock.addEventListener('release', () => (wakeLock = null))
    }
  } catch {
    /* браузер не дал — не страшно */
  }
}
function releaseWakeLock() {
  wakeLock?.release().catch(() => {})
  wakeLock = null
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && timer) requestWakeLock()
})

let statusTimer = 0
function showStatus(text, ms = 0) {
  $('status').textContent = text
  $('status').hidden = false
  clearTimeout(statusTimer)
  if (ms) statusTimer = setTimeout(hideStatus, ms)
}
function hideStatus() {
  $('status').hidden = true
}

if (!token) showJoin()
render()
