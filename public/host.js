/**
 * Панель хоста: таймеры, управление, подключение и отключение экранов.
 * Токен хоста хранится в этом браузере — по нему сервер узнаёт «свои» таймеры.
 */
import { connect, formatTime, remainingNow } from '/common.js'

const $ = (id) => document.getElementById(id)
const TOKEN_KEY = 'remote-timer.host'
let token = localStorage.getItem(TOKEN_KEY) || ''
let timers = []
const cards = new Map()
let pairTimerId = null

$('siteHost').textContent = location.host
$('pairSite').textContent = location.host

const link = connect(onMessage, () => {
  setConn(true)
  link.send({ t: 'hello', role: 'host', token })
})

function onMessage(message) {
  if (message.t === 'host') {
    token = message.token
    localStorage.setItem(TOKEN_KEY, token)
  } else if (message.t === 'timers') {
    timers = message.timers
    renderCards()
    updatePairDialog()
  } else if (message.t === 'pair-done') {
    if (message.timerId === pairTimerId) {
      $('pairDone').hidden = false
      setTimeout(() => closePair(false), 1400)
    }
  } else if (message.t === 'offline') {
    setConn(false)
  }
}

function setConn(on) {
  $('conn').textContent = on ? 'на связи' : 'нет связи'
  $('conn').className = `conn conn--${on ? 'on' : 'off'}`
}

const cmd = (timerId, op, extra = {}) => link.send({ t: 'cmd', op, timerId, ...extra })

$('addTimer').addEventListener('click', () => link.send({ t: 'cmd', op: 'create' }))

// ——— Карточки ———

function renderCards() {
  const ids = new Set(timers.map((t) => t.id))
  for (const [id, card] of cards) {
    if (!ids.has(id)) {
      card.el.remove()
      cards.delete(id)
    }
  }
  for (const timer of timers) {
    let card = cards.get(timer.id)
    if (!card) {
      card = createCard(timer.id)
      cards.set(timer.id, card)
      $('timers').append(card.el)
    }
    card.timer = timer
    fillCard(card)
  }
}

function createCard(id) {
  const el = $('cardTemplate').content.firstElementChild.cloneNode(true)
  const q = (selector) => el.querySelector(selector)
  const card = { el, timer: null, q, lastText: '' }

  q('[data-action="toggle"]').addEventListener('click', () => cmd(id, card.timer.running ? 'pause' : 'start'))
  q('[data-action="reset"]').addEventListener('click', () => cmd(id, 'reset'))
  q('[data-action="delete"]').addEventListener('click', () => {
    if (confirm(`Удалить таймер «${card.timer.title || 'TIMER'}»? Подключённые экраны отключатся.`)) cmd(id, 'delete')
  })
  q('[data-action="pair"]').addEventListener('click', () => openPair(id))
  el.querySelectorAll('[data-adjust]').forEach((button) =>
    button.addEventListener('click', () => cmd(id, 'adjust', { deltaMs: Number(button.dataset.adjust) })),
  )
  el.querySelectorAll('[data-preset]').forEach((button) =>
    button.addEventListener('click', () => cmd(id, 'set', { durationMs: Number(button.dataset.preset) * 60000 })),
  )
  q('[data-duration]').addEventListener('submit', (event) => {
    event.preventDefault()
    const minutes = Number(q('[data-min]').value) || 0
    const seconds = Number(q('[data-sec]').value) || 0
    const ms = (minutes * 60 + seconds) * 1000
    if (ms >= 1000) cmd(id, 'set', { durationMs: ms })
  })
  // Тексты отправляются с задержкой (пока печатают) и при уходе из поля.
  for (const field of ['title', 'subtitle']) {
    const input = q(`[data-field="${field}"]`)
    let debounce = 0
    const push = () => cmd(id, 'set', { [field]: input.value })
    input.addEventListener('input', () => {
      clearTimeout(debounce)
      debounce = setTimeout(push, 400)
    })
    input.addEventListener('change', push)
  }
  for (const field of ['warn', 'sound']) {
    q(`[data-field="${field}"]`).addEventListener('change', (event) => cmd(id, 'set', { [field]: event.target.checked }))
  }
  const scale = q('[data-field="scale"]')
  scale.addEventListener('input', () => (q('[data-scale-out]').textContent = `${scale.value}%`))
  scale.addEventListener('change', () => cmd(id, 'set', { scale: Number(scale.value) }))
  return card
}

function fillCard(card) {
  const { timer, q } = card
  const setIfIdle = (selector, value, prop = 'value') => {
    const input = q(selector)
    if (document.activeElement !== input && input[prop] !== value) input[prop] = value
  }
  setIfIdle('[data-field="title"]', timer.title)
  setIfIdle('[data-field="subtitle"]', timer.subtitle)
  setIfIdle('[data-field="warn"]', timer.warn, 'checked')
  setIfIdle('[data-field="sound"]', timer.sound, 'checked')
  setIfIdle('[data-field="scale"]', String(timer.scale))
  q('[data-scale-out]').textContent = `${timer.scale}%`
  const total = Math.round(timer.durationMs / 1000)
  setIfIdle('[data-min]', String(Math.floor(total / 60)))
  setIfIdle('[data-sec]', String(total % 60))
  q('[data-action="toggle"]').textContent = timer.running ? 'Пауза' : 'Старт'

  const list = q('[data-screens]')
  list.replaceChildren()
  q('[data-count]').textContent = String(timer.displays.length)
  if (!timer.displays.length) {
    const empty = document.createElement('li')
    empty.className = 'screens__empty'
    empty.textContent = 'Пока никто не подключён'
    list.append(empty)
  }
  for (const display of timer.displays) {
    const item = document.createElement('li')
    const name = document.createElement('span')
    const dot = document.createElement('i')
    dot.className = `dot${display.online ? ' on' : ''}`
    dot.title = display.online ? 'на связи' : 'не в сети'
    name.append(dot, display.name)
    const kick = document.createElement('button')
    kick.type = 'button'
    kick.textContent = 'Отключить'
    kick.addEventListener('click', () => cmd(timer.id, 'kick', { displayId: display.id }))
    item.append(name, kick)
    list.append(item)
  }
}

// Живое время на карточках.
function tick() {
  requestAnimationFrame(tick)
  for (const card of cards.values()) {
    const timer = card.timer
    if (!timer) continue
    const ms = remainingNow(timer, link.offset)
    const text = formatTime(ms)
    if (text !== card.lastText) {
      card.q('[data-time]').textContent = text
      card.lastText = text
    }
    const ended = ms === 0
    card.el.classList.toggle('card--running', timer.running && !ended)
    card.el.classList.toggle('card--paused', !timer.running && !ended && ms < timer.durationMs)
    card.el.classList.toggle('card--ended', ended)
    card.el.classList.toggle('card--urgent', !ended && timer.warn && ms <= 10000)
  }
}
tick()

// ——— Подключение экрана ———

function openPair(timerId) {
  pairTimerId = timerId
  $('pairDone').hidden = true
  $('pairCode').textContent = '——————'
  cmd(timerId, 'pair-open')
  $('pairDialog').showModal()
}

function updatePairDialog() {
  if (!pairTimerId) return
  const timer = timers.find((t) => t.id === pairTimerId)
  if (!timer) return closePair(false)
  if (timer.pairing) $('pairCode').textContent = timer.pairing.code.replace(/(\d{3})(\d{3})/, '$1 $2')
  else if ($('pairDone').hidden && $('pairDialog').open) $('pairCode').textContent = '——————'
}

function closePair(sendClose = true) {
  if (pairTimerId && sendClose) cmd(pairTimerId, 'pair-close')
  pairTimerId = null
  if ($('pairDialog').open) $('pairDialog').close()
}
$('pairClose').addEventListener('click', () => closePair())
// Esc / закрытие окна любым способом — код сбрасывается.
$('pairDialog').addEventListener('close', () => {
  if (pairTimerId) closePair()
})
