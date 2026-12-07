'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { resolveAuthDir } = require('./storagePaths')
const { automaticUpdate, scheduleRestart } = require('./automaticUpdate')

const SETTINGS_PATH = path.join(resolveAuthDir(process.env), '.bot-settings.json')
const MENU_STYLES = new Set(['premium', 'minimal', 'terminal'])

function readSettings() {
  try {
    const value = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))
    return { menuStyle: MENU_STYLES.has(value?.menuStyle) ? value.menuStyle : 'premium' }
  } catch (_) { return { menuStyle: 'premium' } }
}

function saveSettings(next) {
  const requestedStyle = String(next?.menuStyle || '').toLowerCase()
  const state = { ...readSettings(), ...next, menuStyle: MENU_STYLES.has(requestedStyle) ? requestedStyle : readSettings().menuStyle }
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true, mode: 0o700 })
  const temporary = `${SETTINGS_PATH}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, SETTINGS_PATH)
  return state
}

async function send(sock, chatId, message, text) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let timer
    try {
      const request = sock.sendMessage(chatId, { text }, { quoted: message })
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('owner command reply timed out')), 15_000) })
      return await Promise.race([request, timeout])
    } catch (error) {
      if (attempt === 2) console.warn('[bot-control] owner command reply failed', { chatId, error: error?.message || String(error) })
      else await new Promise(resolve => setTimeout(resolve, 750))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return null
}

function parseControlCommand(value, prefix = '.') {
  let text = String(value || '').trim()
  const configuredPrefix = String(prefix || '')
  if (configuredPrefix && text.toLowerCase().startsWith(configuredPrefix.toLowerCase())) text = text.slice(configuredPrefix.length).trimStart()
  const match = text.match(/^(menu|help|start|services|settings|update|ping)(?:\s+([\s\S]*))?$/i)
  return match ? { action: match[1].toLowerCase(), rest: String(match[2] || '').trim() } : null
}

function currentRevision() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unavailable' } catch (_) { return 'unavailable' }
}

function menuText({ prefix = '.', connected = false, runtime = {}, owner = false, style = readSettings().menuStyle } = {}) {
  const p = prefix || ''
  const command = name => p ? `${p}${name}` : name
  const ownerCommand = name => owner ? command(name) : name
  const status = connected ? 'CONNECTED ✅' : (runtime.connection === 'close' ? 'RECONNECTING 🔄' : 'STARTING ⏳')
  const line = style === 'minimal' ? '────────────────────' : style === 'terminal' ? '━━━━━━━━━━━━━━━━━━━━' : '╭────────────────────╮'
  const end = style === 'minimal' ? '────────────────────' : style === 'terminal' ? '━━━━━━━━━━━━━━━━━━━━' : '╰────────────────────╯'
  return [
    line,
    '│ *ORBIT GROWTH BOT*',
    `│ Status: *${status}*`,
    '│ Customer support and automation center',
    end,
    '',
    '*CUSTOMER SUPPORT*',
    '• order <ID> — check one order',
    '• orders <email> — list orders',
    '• Ask about delivery, payment, refunds, pricing, or security',
    '',
    ...(owner ? [
      '*OWNER TOOLS*',
      `• ${ownerCommand('advert')} help — scheduled adverts and channels`,
      `• ${ownerCommand('orbit')} on|off|status — customer support switch`,
      `• ${ownerCommand('settings')} — persistent bot settings`,
      `• ${ownerCommand('update')} — deployment/update status`,
      ''
    ] : []),
    '',
    '*PAIRING AND HEALTH*',
    '• Open the hosted /pairing page for QR or phone-code pairing',
    '• Use /health for live runtime health',
    '',
    owner ? `Send *${ownerCommand('menu')}* at any time to reopen this menu.` : 'Send *help* at any time for customer support options.',
    end
  ].join('\n')
}

function customerWelcomeText(action) {
  if (action === 'services') {
    return '👋 Welcome to Orbit Growth Support AI.\n\nExplore Orbit Growth social media boosting services: https://orbitgrowth.co.ke/\n\nSend help if you need customer support.'
  }
  return '👋 Welcome to Orbit Growth Support AI.\n\nI can help with order status, delivery, payments, refunds, cancellations, pricing, and account security.\n\nExplore our social media boosting services: https://orbitgrowth.co.ke/'
}

function customerWelcomeButtons() {
  return [
    { buttonId: 'order', buttonText: { displayText: 'Check order' }, type: 1 },
    { buttonId: 'services', buttonText: { displayText: 'View services' }, type: 1 },
    { buttonId: 'help', buttonText: { displayText: 'Get support' }, type: 1 }
  ]
}

async function sendCustomerWelcome(sock, chatId, message, action) {
  const text = customerWelcomeText(action)
  const payload = {
    text,
    footer: 'Orbit Growth Support AI • Tap an option or type a message',
    buttons: customerWelcomeButtons(),
    headerType: 1
  }
  try {
    return await sock.sendMessage(chatId, payload, { quoted: message })
  } catch (_) {
    return send(sock, chatId, message, text)
  }
}

async function handleBotControlCommand(sock, chatId, message, text, context = {}) {
  const parsed = parseControlCommand(text, context.prefix)
  if (!parsed) return false
  if (parsed.action === 'menu' && context.isOwnerOrSudoCheck !== true) {
    await sendCustomerWelcome(sock, chatId, message, 'menu')
    return true
  }
  if (['help', 'start', 'services'].includes(parsed.action) && context.isOwnerOrSudoCheck !== true) {
    await sendCustomerWelcome(sock, chatId, message, parsed.action)
    return true
  }
  if (parsed.action === 'ping') {
    await send(sock, chatId, message, `🏓 *PONG*\n\nOrbit Growth is online and ${context.connected ? 'connected to WhatsApp' : 'reconnecting to WhatsApp'}.`)
    return true
  }
  if (parsed.action === 'menu' || parsed.action === 'help' || parsed.action === 'start') {
    await send(sock, chatId, message, menuText({ prefix: context.prefix, connected: context.connected, runtime: context.runtime, owner: context.isOwnerOrSudoCheck === true }))
    return true
  }
  if (!context.isOwnerOrSudoCheck) {
    await send(sock, chatId, message, '🔒 This control is available to the bot owner or sudo only. Send `menu` to view customer features.')
    return true
  }
  if (parsed.action === 'settings') {
    if (!parsed.rest || parsed.rest.toLowerCase() === 'status') {
      const settings = readSettings()
      await send(sock, chatId, message, `⚙️ *ORBIT GROWTH SETTINGS*\n\nMenu style: *${settings.menuStyle}*\nSupport automation: *${context.supportEnabled ? 'ON' : 'OFF'}*\nPairing mode: *${context.pairingMode || 'QR'}*\nStorage: *${context.authDir || 'persistent auth directory'}*\n\nUse *${context.prefix || ''}settings menu premium|minimal|terminal* to change the persistent menu style.`)
      return true
    }
    const match = parsed.rest.match(/^menu\s+(premium|minimal|terminal)$/i)
    if (!match) {
      await send(sock, chatId, message, `Usage: ${context.prefix || ''}settings\n${context.prefix || ''}settings menu premium|minimal|terminal`)
      return true
    }
    const settings = saveSettings({ menuStyle: match[1].toLowerCase() })
    await send(sock, chatId, message, `✅ Menu style saved as *${settings.menuStyle}*. Send ${context.prefix || ''}menu to view it.`)
    return true
  }
  if (parsed.action === 'update') {
    await send(sock, chatId, message, '🔄 *ORBIT GROWTH UPDATE STARTED*\n\nDownloading the latest GitHub `main` code, preserving WhatsApp credentials and settings, and installing dependencies. Please keep the bot online.')
    try {
      const result = await automaticUpdate({ preservePaths: [context.authDir] })
      await send(sock, chatId, message, `✅ *ORBIT GROWTH UPDATED*\n\nLatest GitHub main code is installed successfully. Persistent WhatsApp credentials and settings were preserved.\n\nRestarting through the ${result.restartMode}; the bot will reconnect automatically.`)
      scheduleRestart()
    } catch (error) {
      const storageError = error?.code === 'UPDATE_STORAGE_LOW' || error?.code === 'ENOSPC' || /no space left on (?:device|disk)|enospc/i.test(String(error?.message || error || ''))
      if (storageError) {
        await send(sock, chatId, message, '❌ *ORBIT GROWTH UPDATE PAUSED — STORAGE FULL*\n\nThe update was not applied because the application volume does not have enough free space. Your current bot code, WhatsApp session, and settings were preserved.\n\nFree space on the hosting volume, then send the update command again.')
        return true
      }
      await send(sock, chatId, message, `❌ *ORBIT GROWTH UPDATE FAILED SAFELY*\n\n${String(error.message || error).slice(0, 900)}\n\nYour current bot process and saved WhatsApp session were not intentionally replaced.`)
    }
    return true
  }
  return false
}

module.exports = { SETTINGS_PATH, readSettings, saveSettings, parseControlCommand, menuText, handleBotControlCommand, currentRevision }
