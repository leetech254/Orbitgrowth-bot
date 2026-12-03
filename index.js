'use strict'

require('dotenv').config()
const fs = require('fs')
const path = require('path')
const pino = require('pino')
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys')
const { resolveAuthDir } = require('./lib/storagePaths')
const { advertCommand, handleChannelUpdate, attachAdvertScheduler, detachAdvertScheduler } = require('./commands/advert')
const { orbitGrowthCommand } = require('./commands/orbitGrowth')
const { CHANNEL_LINKS, createChannelAutomation } = require('./lib/channelAutomation')

const authDir = resolveAuthDir(process.env)
const channelStatePath = path.join(authDir, '.channel-automation.json')
const logger = pino({ level: process.env.LOG_LEVEL || 'info' })
const seenMessages = new Map()
let reconnectTimer = null

function readChannelState() {
  try { return JSON.parse(fs.readFileSync(channelStatePath, 'utf8')) } catch (_) { return { accounts: {} } }
}

function saveChannelState(state) {
  fs.mkdirSync(path.dirname(channelStatePath), { recursive: true })
  const temporary = `${channelStatePath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, channelStatePath)
}

function normalizeNumber(value) {
  return String(value || '').replace(/\D/g, '')
}

function isOwner(sock, message) {
  if (message?.key?.fromMe) return true
  const configured = normalizeNumber(process.env.OWNER_NUMBER)
  if (!configured) return false
  const sender = normalizeNumber(message?.key?.participant || message?.key?.remoteJid)
  return sender && (sender === configured || sender.endsWith(configured) || configured.endsWith(sender))
}

function textOf(message) {
  const content = message?.message || {}
  return String(content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.videoMessage?.caption || '')
}

function remember(messageId) {
  if (!messageId) return false
  const now = Date.now()
  for (const [id, timestamp] of seenMessages) if (now - timestamp > 24 * 60 * 60 * 1000) seenMessages.delete(id)
  if (seenMessages.has(messageId)) return true
  seenMessages.set(messageId, now)
  return false
}

async function start() {
  fs.mkdirSync(authDir, { recursive: true })
  const { state, saveCreds } = await useMultiFileAuthState(authDir)
  const sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    printQRInTerminal: true,
    markOnlineOnConnect: false,
    syncFullHistory: false
  })
  sock.ev.on('creds.update', saveCreds)

  const channelState = readChannelState()
  const channelAutomation = createChannelAutomation({
    channels: CHANNEL_LINKS,
    state: channelState,
    persist: saveChannelState,
    logger
  })

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update
    if (connection === 'open') {
      const account = sock.user?.id || sock.user?.jid
      logger.info({ account, channels: CHANNEL_LINKS.map((channel) => channel.url) }, 'Orbit Growth bot connected')
      if (account) await channelAutomation.followChannels(sock, account).catch((error) => logger.warn({ err: error }, 'Channel follow setup failed'))
      attachAdvertScheduler(sock)
    }
    if (connection === 'close') {
      detachAdvertScheduler(sock)
      const status = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode
      if (status !== DisconnectReason.loggedOut) {
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => start().catch((error) => logger.error({ err: error }, 'Reconnect failed')), 3000)
      } else logger.error('WhatsApp session logged out; pair again to continue.')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!['notify', 'append'].includes(type)) return
    const message = messages?.[0]
    if (!message?.message || remember(message.key?.id)) return
    const chatId = message.key?.remoteJid
    if (!chatId) return
    const account = sock.user?.id || sock.user?.jid || ''

    if (chatId.endsWith('@newsletter')) {
      await channelAutomation.handleMessage(sock, message, account, type).catch(() => {})
      await handleChannelUpdate(sock, message).catch((error) => logger.warn({ err: error }, 'Channel forwarding failed'))
      return
    }
    if (chatId === 'status@broadcast') return

    const isGroup = chatId.endsWith('@g.us')
    const owner = isOwner(sock, message)
    const rawText = textOf(message).trim()
    if (!rawText) return

    if (rawText.toLowerCase().startsWith('.advert')) {
      if (!owner) return sock.sendMessage(chatId, { text: '❌ Advertising controls are owner-only.' }, { quoted: message }).catch(() => {})
      await advertCommand(sock, chatId, message, rawText, { isOwnerOrSudoCheck: true, isGroup, prefix: '.' }).catch((error) => logger.warn({ err: error }, 'Advert command failed'))
      return
    }

    if (!isGroup) {
      await orbitGrowthCommand(sock, chatId, message, rawText, {
        isOwnerOrSudoCheck: owner,
        isGroup: false,
        prefix: '.',
        channelLinks: CHANNEL_LINKS
      }).catch((error) => logger.warn({ err: error }, 'Orbit Growth conversation failed'))
    }
  })

  return sock
}

start().catch((error) => {
  logger.error({ err: error }, 'Orbit Growth bot failed to start')
  process.exitCode = 1
})

module.exports = { start, normalizeNumber, isOwner }
