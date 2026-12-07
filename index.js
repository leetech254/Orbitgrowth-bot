'use strict'

require('dotenv').config()
const fs = require('node:fs')
const path = require('node:path')
const pino = require('pino')
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore, fetchLatestWaWebVersion } = require('@whiskeysockets/baileys')
const { resolveAuthDir } = require('./lib/storagePaths')
const { cleanupStorage } = require('./lib/storageCleanup')
const { createPairingServer } = require('./lib/pairingServer')
const { handleBotControlCommand } = require('./lib/botControl')
const { orbitGrowthSettings } = require('./lib/orbitGrowthSettings')
const { advertCommand, handleChannelUpdate, attachAdvertScheduler, detachAdvertScheduler, rememberAdvertMediaMessage, loadState: loadAdvertState } = require('./commands/advert')
const { orbitGrowthCommand } = require('./commands/orbitGrowth')
const { CHANNEL_LINKS, createChannelAutomation } = require('./lib/channelAutomation')

const authDir = resolveAuthDir(process.env)
const channelStatePath = path.join(authDir, '.channel-automation.json')
const pairingSettingsPath = path.join(authDir, '.pairing-settings.json')
const statusAlertPath = path.join(authDir, '.status-alerts.json')
const logger = pino({ level: process.env.LOG_LEVEL || 'info' })
const whatsappLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' })
const seenMessages = new Map()
function configuredMilliseconds(value, fallback, minimum) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(minimum, parsed) : fallback
}
const SOCKET_WATCHDOG_INTERVAL_MS = configuredMilliseconds(process.env.ORBIT_SESSION_PING_MS, 30_000, 10_000)
const SOCKET_PROBE_TIMEOUT_MS = configuredMilliseconds(process.env.ORBIT_SESSION_PING_TIMEOUT_MS, 10_000, 5_000)
const SOCKET_MAX_AGE_MS = configuredMilliseconds(process.env.WA_MAX_SOCKET_AGE_MS, 6 * 60 * 60 * 1000, 15 * 60 * 1000)
const BAILEYS_KEEPALIVE_MS = configuredMilliseconds(process.env.WA_KEEPALIVE_MS, 10_000, 5_000)
const STREAM_ACK_FAILURE_WINDOW_MS = 6 * 60 * 60 * 1000
const STREAM_ACK_FAILURE_LIMIT = 3
const STATUS_ALERT_TIME_ZONE = process.env.STATUS_ALERT_TIME_ZONE || 'Africa/Nairobi'
const runtime = {
  connection: 'starting',
  ready: false,
  connected: false,
  registered: false,
  error: '',
  authDir,
  processStartedAt: new Date().toISOString(),
  connectedAt: null,
  socketStartedAt: null,
  lastInboundAt: null,
  lastDisconnectedAt: null,
  lastDisconnectStatus: 0,
  lastDisconnectError: '',
  reconnectAttempts: 0,
  lastSessionPingAt: null,
  lastSessionPingError: '',
  lastOwnerCommandAt: null,
  lastOwnerCommand: '',
  lastOwnerCommandRoute: ''
}
let reconnectTimer = null
let reconnectAttempts = 0
let activeSocket = null
let starting = false
let pairingServer = null
let startupLogged = false
let waWebVersion = null
let statusAlertTimer = null
const recentStreamAckFailures = []
// These gates intentionally live outside start(). A reconnect creates a new
// Baileys socket, but it is still the same bot process and must not send a
// fresh "restarted successfully" message every time the transport recovers.
function createConnectionNoticeGate() {
  let connectedSent = false
  let reconnectingSent = false
  return {
    claimConnected() {
      if (connectedSent) return false
      connectedSent = true
      return true
    },
    claimReconnecting() {
      if (reconnectingSent) return false
      reconnectingSent = true
      return true
    }
  }
}
const connectionNoticeGate = createConnectionNoticeGate()

function readChannelState() { try { return JSON.parse(fs.readFileSync(channelStatePath, 'utf8')) } catch (_) { return { accounts: {} } } }
function saveChannelState(state) {
  fs.mkdirSync(path.dirname(channelStatePath), { recursive: true, mode: 0o700 })
  const temporary = `${channelStatePath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, channelStatePath)
}
function readPairingSettings() {
  try {
    const value = JSON.parse(fs.readFileSync(pairingSettingsPath, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch (_) { return {} }
}
function savePairingSettings(settings) {
  fs.mkdirSync(path.dirname(pairingSettingsPath), { recursive: true, mode: 0o700 })
  const temporary = `${pairingSettingsPath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, pairingSettingsPath)
}
function delay(milliseconds) { return new Promise(resolve => setTimeout(resolve, milliseconds)) }
function parseWaWebVersion(value) {
  const parts = String(value || '').trim().split(/[.,\s-]+/).filter(Boolean).map(Number)
  return parts.length === 3 && parts.every(Number.isInteger) ? parts : null
}
async function resolveWaWebVersion() {
  if (waWebVersion) return waWebVersion
  const configured = String(process.env.WA_WEB_VERSION || '').trim().toLowerCase()
  if (configured && configured !== 'auto') waWebVersion = parseWaWebVersion(configured)
  if (!waWebVersion) {
    try { waWebVersion = (await fetchLatestWaWebVersion()).version } catch (error) { logger.warn({ error: error.message }, 'Live WhatsApp Web version lookup failed; using compatibility fallback') }
  }
  if (!waWebVersion) waWebVersion = [2, 3000, 1033893291]
  return waWebVersion
}
function disconnectStatus(error) {
  return error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || error?.data?.attrs?.code || error?.cause?.output?.statusCode || error?.cause?.statusCode || 0
}
function disconnectMessage(error, status) {
  const message = String(error?.message || '').trim()
  if (message && message !== 'Connection Failure') return message
  if (status === DisconnectReason.loggedOut) return 'WhatsApp logged out this device.'
  if (status === DisconnectReason.badSession) return 'WhatsApp rejected the saved session.'
  if (status === DisconnectReason.multideviceMismatch) return 'WhatsApp reported a device/session mismatch.'
  if (status === 405) return 'WhatsApp Web compatibility handshake failed before pairing.'
  if (status === 428) return 'WhatsApp pairing handshake is restarting.'
  return message || 'WhatsApp connection closed.'
}
function shouldStartFreshPairing(error, status) {
  if (status === DisconnectReason.loggedOut || status === DisconnectReason.multideviceMismatch) return true
  if (status !== DisconnectReason.badSession) return false
  // Baileys also reports a transient stream acknowledgement failure as
  // status 500. Do not archive a valid linked session for that condition.
  const message = String(error?.message || '').toLowerCase()
  if (/stream errored|\back\b/.test(message)) return false
  return true
}
function isStreamAckFailure(error, status) {
  return Number(status) === 500 && /stream\s+errored.*ack/i.test(String(error?.message || error || ''))
}
function repeatedStreamAckFailure(now = Date.now(), history = recentStreamAckFailures) {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (now - history[index] > STREAM_ACK_FAILURE_WINDOW_MS) history.splice(index, 1)
  }
  history.push(now)
  return history.length >= STREAM_ACK_FAILURE_LIMIT
}
function socketTransportIsOpen(sock) {
  const readyState = sock?.ws?.readyState
  return readyState === undefined || readyState === 1
}
function createSocketWatchdog({ sock, isActive, isConnected, probe, getSocketStartedAt, maxSocketAgeMs = SOCKET_MAX_AGE_MS, getLastInboundAt, inboundIdleMs = 2 * 60 * 60 * 1000, onTransportClosed, onProbeSuccess, intervalMs = SOCKET_WATCHDOG_INTERVAL_MS }) {
  let probing = false
  let recoveryRequested = false
  const timer = setInterval(async () => {
    if (!isActive() || !isConnected()) return
    const socketStartedAt = typeof getSocketStartedAt === 'function' ? getSocketStartedAt() : null
    if (!recoveryRequested && socketStartedAt && Date.now() - socketStartedAt >= maxSocketAgeMs) {
      recoveryRequested = true
      onTransportClosed('max-age')
      return
    }
    // Silence is normal when the bot has no customer traffic. Do not tear down
    // a healthy socket just because no command arrived; the transport probe
    // below detects an actually stalled connection. Keep the idle arguments
    // for API compatibility with existing callers and diagnostics.
    void getLastInboundAt
    void inboundIdleMs
    if (!socketTransportIsOpen(sock)) {
      recoveryRequested = true
      onTransportClosed(sock.ws?.readyState)
      return
    }
    if (typeof probe !== 'function' || probing) return
    probing = true
    try {
      await probe()
      onProbeSuccess?.()
    } catch (error) {
      if (isActive() && isConnected()) onTransportClosed('probe-failed')
    } finally {
      probing = false
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
async function probeWhatsAppSession(sock, timeoutMs = SOCKET_PROBE_TIMEOUT_MS) {
  let timeout = null
  try {
    // Baileys already maintains the WhatsApp application session. Prefer a
    // transport-level ping here so the watchdog does not create extra
    // presence/ack traffic that can destabilize a long-lived stream.
    const probe = typeof sock?.ws?.ping === 'function'
      ? Promise.resolve(sock.ws.ping())
      : (typeof sock?.sendPresenceUpdate === 'function' ? sock.sendPresenceUpdate('available') : Promise.resolve())
    await Promise.race([
      probe,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('WhatsApp session ping timed out')), timeoutMs) })
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}
function scheduleSocketStart(delayMs, reason = 'reconnect') {
  if (reconnectTimer) return false
  const waitMs = Math.max(250, Number(delayMs) || 1000)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    start().catch(error => {
      runtime.error = error.message || String(error)
      reconnectAttempts += 1
      runtime.reconnectAttempts = reconnectAttempts
      logger.error({ err: error, reason, retryInMs: Math.min(120_000, 15_000 * (2 ** Math.min(reconnectAttempts - 1, 3))) }, 'WhatsApp start attempt failed; retry scheduled')
      scheduleSocketStart(Math.min(120_000, 15_000 * (2 ** Math.min(reconnectAttempts - 1, 3))), reason)
    })
  }, waitMs)
  reconnectTimer.unref?.()
  return true
}
async function waitForPairingSocket(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    if (!activeSocket && !starting) {
      try { await start() } catch (error) { lastError = error }
    }
    const socket = activeSocket
    // For an unregistered account, Baileys is ready for phone-code pairing
    // when it emits the registration QR/handshake event. Waiting for `open`
    // here is incorrect: `open` only happens after the user links WhatsApp.
    if (socket && runtime.ready && socket === activeSocket) return socket
    await delay(250)
  }
  const message = lastError?.message || 'WhatsApp is still reconnecting.'
  throw new Error(`${message} Keep the pairing page open and try again in a few seconds.`)
}
function normalizeNumber(value) { return String(value || '').replace(/\D/g, '') }
function configuredCommandPrefix() {
  const raw = process.env.COMMAND_PREFIX ?? process.env.PREFIX
  if (raw === undefined) return '.'
  const value = String(raw).trim()
  return value.toLowerCase() === 'none' ? '' : value
}
function resolvePort(env = process.env) {
  return String(env.PORT || env.SERVER_PORT || '').trim()
}
function isAdvertCommand(text, prefix = configuredCommandPrefix()) {
  const raw = String(text || '').trim()
  const escaped = String(prefix || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = prefix ? `^${escaped}\\s*advert(?=\\s|$)` : '^advert(?=\\s|$)'
  return new RegExp(pattern, 'i').test(raw)
}
function isOwnerControlText(text, prefix = configuredCommandPrefix()) {
  const raw = String(text || '').trim()
  if (!raw) return false
  const escaped = String(prefix || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const command = prefix ? `^${escaped}\\s*` : '^'
  return new RegExp(`${command}(?:menu|help|start|services|settings|update|ping|advert|orbit)(?=\\s|$)`, 'i').test(raw)
}
function isSelfMessage(sock, message) {
  const identities = [sock?.user?.id, sock?.user?.jid, sock?.user?.lid, process.env.OWNER_NUMBER]
    .map(value => normalizeNumber(String(value || '').split('@')[0].split(':')[0]))
    .filter(Boolean)
  const account = identities[0] || ''
  const remoteJid = normalizeNumber(String(message?.key?.remoteJid || '').split('@')[0].split(':')[0])
  const isOwnChat = Boolean(remoteJid && identities.some(identity => remoteJid === identity || remoteJid.endsWith(identity) || identity.endsWith(remoteJid)))
  const senderNumbers = [message?.key?.participant, message?.key?.senderPn, message?.key?.participantPn]
    .map(value => normalizeNumber(String(value || '').split('@')[0].split(':')[0]))
    .filter(Boolean)
  const senderMatchesAccount = senderNumbers.some(sender => identities.some(identity => sender === identity || sender.endsWith(identity) || identity.endsWith(sender)))
  if (message?.key?.fromMe === true) {
    // WhatsApp marks manually typed messages in the linked account's
    // "Message yourself" chat as fromMe=true. Only suppress self-chat
    // messages whose IDs were actually created by this bot process. Some
    // accounts receive the self-chat as a LID while the linked device exposes
    // a phone JID (or vice versa), so sender identity is also accepted.
    if (isOwnChat || senderMatchesAccount) return Boolean(sock?._orbitGrowthSentMessageIds?.has(message.key?.id))
    return true
  }
  if (!account) return false
  if (isOwnChat) return false
  // A message sent from the owner's phone to the linked account can use the
  // bot's own remoteJid while still having fromMe=false. Do not discard that
  // self-chat; only a participant/sender identity proves it came from the bot.
  return senderMatchesAccount
}
function linkedIdentityNumbers(sock) {
  return [sock?.user?.id, sock?.user?.jid, sock?.user?.lid, process.env.OWNER_NUMBER]
    .map(value => normalizeNumber(String(value || '').split('@')[0].split(':')[0]))
    .filter(Boolean)
}
function isOwner(sock, message) {
  if (message?.key?.fromMe) return true
  const identities = linkedIdentityNumbers(sock)
  if (!identities.length) return false
  const sender = normalizeNumber(message?.key?.participant || message?.key?.remoteJid)
  return sender && identities.some(identity => sender === identity || sender.endsWith(identity) || identity.endsWith(sender))
}
function ownerChatId(sock) {
  const owner = normalizeNumber(process.env.OWNER_NUMBER)
  if (owner) return `${owner}@s.whatsapp.net`
  const linkedJid = sock?.user?.id || sock?.user?.jid || ''
  return String(linkedJid || '').replace(/:\d+(?=@)/, '')
}
async function sendConnectionNotice(sock, text) {
  const chatId = ownerChatId(sock)
  if (!chatId || !sock?.sendMessage) return
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await sock.sendMessage(chatId, { text })
      return true
    } catch (error) {
      if (attempt < 3) await delay(attempt * 2000)
      else logger.warn({ chatId, error: error.message || String(error) }, 'WhatsApp owner status notice could not be sent')
    }
  }
  return false
}

function readStatusAlerts() {
  try {
    const value = JSON.parse(fs.readFileSync(statusAlertPath, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch (_) { return {} }
}

function saveStatusAlerts(state) {
  fs.mkdirSync(path.dirname(statusAlertPath), { recursive: true, mode: 0o700 })
  const temporary = `${statusAlertPath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, statusAlertPath)
}

function alertTimeParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: STATUS_ALERT_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false
  }).formatToParts(now)
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
}

function localDateKey(now = new Date()) {
  const parts = alertTimeParts(now)
  return `${parts.year}-${parts.month}-${parts.day}`
}

function statusAlertSlot(now = new Date()) {
  const hour = Number(alertTimeParts(now).hour)
  if (hour >= 5 && hour < 12) return 'morning'
  if (hour >= 17 && hour < 23) return 'evening'
  return null
}

function advertStatusSummary() {
  const groups = Object.values(loadAdvertState().groups || {})
  const enabled = groups.filter(group => group?.enabled === true).length
  return `${enabled}/${groups.length} scheduled adverts online`
}

function dailyStatusAlertText(slot, sock, now = new Date()) {
  const greeting = slot === 'morning' ? '🌅 Good morning' : '🌆 Good evening'
  const closing = slot === 'morning' ? 'Have a nice day.' : 'Have a peaceful evening.'
  const owner = normalizeNumber(process.env.OWNER_NUMBER) || linkedIdentityNumbers(sock)[0]
  return [
    `${greeting}, *Orbit Growth owner*!`,
    '',
    '✅ *Orbit Growth Support AI: ONLINE & READY*',
    '📡 WhatsApp connection: *CONNECTED*',
    '🛟 Customer support: *ONLINE and ready to respond*',
    `📢 Advertising: *${advertStatusSummary()}*`,
    `🕒 Status check: *${now.toLocaleString('en-KE', { timeZone: STATUS_ALERT_TIME_ZONE })} EAT*`,
    `👤 Owner: *${owner ? `+${owner}` : 'linked device'}*`,
    '',
    `Everything is running and ready for Orbit Growth customers. ${closing}`
  ].join('\n')
}

async function checkDailyStatusAlert(sock = activeSocket, now = new Date()) {
  if (!sock?.user || !runtime.connected || !runtime.ready) return false
  const slot = statusAlertSlot(now)
  if (!slot) return false
  const key = `${localDateKey(now)}:${slot}`
  const state = readStatusAlerts()
  if (state.lastSent === key) return false
  const sent = await sendConnectionNotice(sock, dailyStatusAlertText(slot, sock, now))
  if (!sent) return false
  saveStatusAlerts({ lastSent: key, updatedAt: new Date().toISOString() })
  logger.info({ slot }, 'Daily Orbit Growth status alert sent to owner')
  return true
}

function startDailyStatusAlerts() {
  if (statusAlertTimer) return
  statusAlertTimer = setInterval(() => { void checkDailyStatusAlert() }, 60 * 1000)
  statusAlertTimer.unref?.()
  void checkDailyStatusAlert()
}

function stopDailyStatusAlerts() {
  if (statusAlertTimer) clearInterval(statusAlertTimer)
  statusAlertTimer = null
}

function restartNoticeText(sock) {
  const owner = normalizeNumber(process.env.OWNER_NUMBER) || linkedIdentityNumbers(sock)[0]
  const prefix = configuredCommandPrefix()
  return [
    '✅ *Orbit Growth bot restarted successfully*',
    '',
    'Status: *ONLINE*',
    'WhatsApp: *CONNECTED*',
    'Response system: *READY AND RESPONDING*',
    `Owner number: *${owner ? `+${owner}` : 'not configured'}*`,
    `Command prefix: *${prefix || 'none (prefixless)'}*`,
    '',
    `Send *${prefix || ''}menu* to view all available features.`
  ].join('\n')
}
function textOf(message) {
  let content = message?.message || {}
  for (let depth = 0; depth < 5 && content; depth += 1) {
    const nested = content.ephemeralMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.viewOnceMessageV2Extension?.message
    if (!nested || nested === content) break
    content = nested
  }
  return String(
    content.conversation
      || content.extendedTextMessage?.text
      || content.imageMessage?.caption
      || content.videoMessage?.caption
      || content.buttonsResponseMessage?.selectedButtonId
      || content.templateButtonReplyMessage?.selectedId
      || content.listResponseMessage?.singleSelectReply?.selectedRowId
      || ''
  )
}
function remember(messageId) {
  if (!messageId) return false
  const now = Date.now()
  for (const [id, timestamp] of seenMessages) if (now - timestamp > 24 * 60 * 60 * 1000) seenMessages.delete(id)
  if (seenMessages.has(messageId)) return true
  seenMessages.set(messageId, now)
  return false
}

function rotateAuthDirectory(directory = authDir) {
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 })
  if (fs.existsSync(directory)) {
    const backup = `${directory}.logged-out-${new Date().toISOString().replace(/[:.]/g, '-')}`
    const preservedNames = fs.readdirSync(directory).filter(name => name === 'data' || name === 'advertisements.json' || name === '.channel-automation.json' || name === '.pairing-settings.json' || name === '.bot-settings.json' || /^advert-[\w-]+\.jpg$/i.test(name))
    try {
      fs.renameSync(directory, backup)
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      for (const name of preservedNames) {
        const source = path.join(backup, name)
        const target = path.join(directory, name)
        if (fs.statSync(source).isDirectory()) fs.cpSync(source, target, { recursive: true, force: true })
        else fs.copyFileSync(source, target)
      }
      logger.warn({ backup, preserved: preservedNames.length }, 'Invalid WhatsApp session moved aside; advert configuration was preserved')
    } catch (error) {
      logger.warn({ err: error }, 'Could not archive the invalid WhatsApp session; recreating its files in place')
      fs.rmSync(directory, { recursive: true, force: true })
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    }
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
}
function setupPairingServer() {
  const configuredPort = resolvePort()
  if (pairingServer || !configuredPort) return Promise.resolve()
  const port = Number(configuredPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT or SERVER_PORT must be an integer from 1 to 65535.')
  const storedMode = readPairingSettings().pairingMode
  const configuredMode = String(process.env.PAIRING_MODE || '').toLowerCase()
  const initialMode = ['qr', 'code'].includes(storedMode) ? storedMode : (['qr', 'code'].includes(configuredMode) ? configuredMode : 'qr')
  pairingServer = createPairingServer({
    port,
    initialMode,
    saveSettings: settings => savePairingSettings({ ...readPairingSettings(), ...settings }),
    getRuntime: () => ({ ...runtime }),
    onMode: async mode => { pairingServer.setMode(mode); if (!activeSocket && !starting) await start() },
    requestPairingCode: async phone => {
      const phoneSuffix = String(phone).slice(-4)
      logger.info({ phoneSuffix }, 'Requesting WhatsApp phone pairing code')
      const code = await (await waitForPairingSocket()).requestPairingCode(phone)
      logger.info({ phoneSuffix }, 'WhatsApp phone pairing code generated')
      return code
    }
  })
  pairingServer.setMode(initialMode)
  return pairingServer.listen().then(address => logger.info({ address, pairing: `http://0.0.0.0:${port}/pairing` }, 'Orbit Growth health and pairing server listening'))
}

async function start() {
  if (activeSocket || starting) return activeSocket
  starting = true
  let sock
  let saveCreds
  try {
    await setupPairingServer()
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 })
    const cleanup = cleanupStorage({ authDir })
    if (cleanup.total > 0) logger.info({ ...cleanup }, 'Storage housekeeping removed disposable files')
    const { state, saveCreds: persistCredentials } = await useMultiFileAuthState(authDir)
    saveCreds = persistCredentials
    runtime.registered = Boolean(state.creds.registered)
    runtime.connected = false
    runtime.ready = false
    runtime.connection = 'connecting'
    runtime.error = ''
    if (pairingServer) pairingServer.setQr('')
    if (!startupLogged) { logger.info({ authDir, registered: runtime.registered }, 'Starting WhatsApp connection'); startupLogged = true }
    const version = await resolveWaWebVersion()
    sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, whatsappLogger) },
      logger: whatsappLogger,
      version,
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      markOnlineOnConnect: true,
      emitOwnEvents: true,
      syncFullHistory: false,
      defaultQueryTimeoutMs: 60_000,
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: BAILEYS_KEEPALIVE_MS
    })
  } catch (error) {
    starting = false
    runtime.connection = 'close'
    runtime.connected = false
    runtime.ready = false
    runtime.error = error.message || String(error)
    throw error
  }
  const sentMessageIds = new Set()
  sock._orbitGrowthSentMessageIds = sentMessageIds
  const originalSendMessage = sock.sendMessage.bind(sock)
  sock.sendMessage = async (...args) => {
    const result = await originalSendMessage(...args)
    const messageId = result?.key?.id
    if (messageId) {
      sentMessageIds.add(messageId)
      setTimeout(() => sentMessageIds.delete(messageId), 10 * 60 * 1000).unref?.()
    }
    return result
  }
  activeSocket = sock
  runtime.socketStartedAt = Date.now()
  starting = false
  sock._orbitGrowthWatchdog = createSocketWatchdog({
    sock,
    isActive: () => activeSocket === sock,
    isConnected: () => runtime.connected,
    getSocketStartedAt: () => runtime.socketStartedAt,
    maxSocketAgeMs: SOCKET_MAX_AGE_MS,
    getLastInboundAt: () => runtime.lastInboundAt,
    probe: () => probeWhatsAppSession(sock),
    onProbeSuccess: () => {
      runtime.lastSessionPingAt = new Date().toISOString()
      runtime.lastSessionPingError = ''
    },
    onTransportClosed: readyState => {
      runtime.lastSessionPingError = String(readyState || 'probe-failed')
      logger.warn({ readyState }, 'WhatsApp transport is inactive; reconnecting with the saved session')
      try { sock.ws?.close?.() } catch (error) { logger.debug({ error: error.message || String(error) }, 'WhatsApp transport close after watchdog check failed') }
    }
  })
  let pairingReadyLogged = false
  sock.ev.on('creds.update', update => Promise.resolve(saveCreds(update)).catch(error => logger.error({ err: error }, 'Could not persist WhatsApp credentials')))
  const channelAutomation = createChannelAutomation({ channels: CHANNEL_LINKS, state: readChannelState(), persist: saveChannelState, logger })

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect, qr } = update
    if (qr && pairingServer) {
      pairingServer.setQr(qr)
      if (!runtime.registered) { runtime.ready = true; runtime.error = '' }
      if (!pairingReadyLogged) {
        pairingReadyLogged = true
        logger.info('WhatsApp pairing is ready: QR and phone-code methods are available')
      }
    }
    if (connection) {
      runtime.connection = connection
      if (connection === 'connecting') logger.debug({ registered: runtime.registered }, 'WhatsApp websocket connecting')
    }
    if (connection === 'open') {
      reconnectAttempts = 0
      runtime.connected = true; runtime.ready = true; runtime.registered = true; runtime.error = ''
      runtime.connectedAt = new Date().toISOString()
      // A reconnect creates a new transport. Do not carry the previous
      // socket's idle timestamp into the new watchdog cycle.
      runtime.lastInboundAt = Date.now()
      runtime.reconnectAttempts = 0
      const account = sock.user?.id || sock.user?.jid
      logger.info({ account, authDir }, 'Orbit Growth bot connected')
      if (connectionNoticeGate.claimConnected()) await sendConnectionNotice(sock, restartNoticeText(sock))
      if (account) await channelAutomation.followChannels(sock, account).catch(error => logger.warn({ err: error }, 'Channel follow setup failed'))
      attachAdvertScheduler(sock)
      startDailyStatusAlerts()
    }
    if (connection === 'close') {
      sock._orbitGrowthWatchdog?.()
      const wasConnected = runtime.connected === true
      runtime.connected = false; runtime.ready = false; detachAdvertScheduler(sock)
      runtime.socketStartedAt = null
      if (activeSocket !== sock) return
      activeSocket = null
      const status = disconnectStatus(lastDisconnect?.error)
      const message = disconnectMessage(lastDisconnect?.error, status)
      runtime.error = `${message}${status ? ` (status ${status})` : ''}`
      runtime.lastDisconnectedAt = new Date().toISOString()
      runtime.lastDisconnectStatus = status
      runtime.lastDisconnectError = message
      const repeatedAckFailure = isStreamAckFailure(lastDisconnect?.error, status) && repeatedStreamAckFailure()
      const requiresFreshPairing = repeatedAckFailure || shouldStartFreshPairing(lastDisconnect?.error, status)
      if (!requiresFreshPairing) {
        reconnectAttempts += 1
        runtime.reconnectAttempts = reconnectAttempts
        const retryInMs = Math.min(120_000, 15_000 * (2 ** Math.min(reconnectAttempts - 1, 3)))
        if (reconnectAttempts === 1 || reconnectAttempts % 5 === 0) logger.warn({ status: status || 'unknown', error: runtime.error, retryInMs, attempt: reconnectAttempts }, 'WhatsApp connection closed; reconnect scheduled')
        scheduleSocketStart(retryInMs, 'connection-close')
      } else {
        runtime.registered = false
        if (repeatedAckFailure) {
          runtime.error = `${message} Repeated stream acknowledgements failed; the saved session is being refreshed.`
          logger.warn({ status, failures: recentStreamAckFailures.length, windowMs: STREAM_ACK_FAILURE_WINDOW_MS }, 'Repeated WhatsApp stream acknowledgements failed; starting fresh pairing')
          recentStreamAckFailures.length = 0
        } else {
          runtime.error = `${message} A fresh pairing window is starting.`
        }
        if (pairingServer) pairingServer.setQr('')
        rotateAuthDirectory()
        logger.warn({ status, error: runtime.error }, 'WhatsApp session logged out; credentials archived and fresh pairing scheduled')
        clearTimeout(reconnectTimer)
        reconnectTimer = null
        runtime.reconnectAttempts = 0
        scheduleSocketStart(1000, 'fresh-pairing')
      }
      // Never wait for a message on the closed transport before scheduling
      // recovery. A stale send path must not leave the bot unable to accept
      // commands after a transient stream/ack failure.
      if (wasConnected && connectionNoticeGate.claimReconnecting()) {
        void sendConnectionNotice(sock, '🔄 *Orbit Growth is reconnecting*\n\nWhatsApp temporarily disconnected. Your saved session and settings are preserved while the bot retries automatically.')
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!['notify', 'append'].includes(type)) return
    for (const message of messages || []) {
      if (!message?.message || remember(message.key?.id)) continue
      rememberAdvertMediaMessage(message)
      runtime.lastInboundAt = Date.now()
      const rawText = textOf(message).trim()
      const prefix = configuredCommandPrefix()
      // Self-chat messages can arrive with either fromMe=true or an alternate
      // LID/sender shape after a reconnect. The authenticated linked identity
      // is the authoritative owner check; do not require one specific flag
      // before allowing owner controls through the self-message guard.
      const ownerControl = isOwner(sock, message) && isOwnerControlText(rawText, prefix)
      // Baileys emits our own sends through messages.upsert too. Never feed
      // bot-generated order replies, adverts, or status text back into the
      // command routers, which would otherwise create loops. A manually typed
      // owner control command is allowed through even when WhatsApp delivers
      // its self-chat using an unfamiliar LID.
      if (isSelfMessage(sock, message) && !ownerControl) continue
      const chatId = message.key?.remoteJid
      if (!chatId) continue
      const account = sock.user?.id || sock.user?.jid || ''
      if (chatId.endsWith('@newsletter')) { await channelAutomation.handleMessage(sock, message, account, type).catch(() => {}); await handleChannelUpdate(sock, message).catch(error => logger.warn({ err: error }, 'Channel forwarding failed')); continue }
      if (chatId === 'status@broadcast') continue
      const isGroup = chatId.endsWith('@g.us'); const owner = isOwner(sock, message)
      if (!rawText) continue
      if (owner && !isGroup && isOwnerControlText(rawText, prefix)) {
        runtime.lastOwnerCommandAt = new Date().toISOString()
        runtime.lastOwnerCommand = rawText.slice(0, 80)
        runtime.lastOwnerCommandRoute = 'received'
        logger.info({ type, fromMe: message.key?.fromMe === true, command: rawText.split(/\s+/, 1)[0] }, 'Owner command received')
      }
      const controlled = await handleBotControlCommand(sock, chatId, message, rawText, {
        prefix,
        connected: runtime.connected,
        runtime,
        isOwnerOrSudoCheck: owner,
        supportEnabled: orbitGrowthSettings.isEnabled(),
        pairingMode: pairingServer?.getMode?.(),
        authDir
      })
      if (controlled && owner && !isGroup && isOwnerControlText(rawText, prefix)) {
        runtime.lastOwnerCommandRoute = 'control'
        logger.info({ command: rawText.split(/\s+/, 1)[0], route: 'control' }, 'Owner command routed')
      }
      if (controlled) continue
      if (owner && /^advert(?=\s|$)/i.test(rawText) && !isAdvertCommand(rawText, prefix)) {
        const advertCommand = prefix ? `${prefix}advert` : 'advert'
        await sock.sendMessage(chatId, { text: `Owner advertising commands must use the configured prefix. Use ${advertCommand} help or ${advertCommand} set all 8h | Your advert text.` }, { quoted: message }).catch(() => {})
        continue
      }
      if (isAdvertCommand(rawText, prefix)) {
        if (!owner) { await sock.sendMessage(chatId, { text: '❌ Advertising controls are owner-only.' }, { quoted: message }).catch(() => {}); continue }
        if (!isGroup) {
          runtime.lastOwnerCommandRoute = 'advert'
          logger.info({ command: rawText.split(/\s+/, 1)[0], route: 'advert' }, 'Owner command routed')
        }
        await advertCommand(sock, chatId, message, rawText, { isOwnerOrSudoCheck: true, isGroup, prefix }).catch(error => logger.warn({ err: error }, 'Advert command failed')); continue
      }
      if (!isGroup) {
        if (owner && isOwnerControlText(rawText, prefix)) {
          runtime.lastOwnerCommandRoute = 'orbit-growth'
          logger.info({ command: rawText.split(/\s+/, 1)[0], route: 'orbit-growth' }, 'Owner command routed')
        }
        await orbitGrowthCommand(sock, chatId, message, rawText, { isOwnerOrSudoCheck: owner, isGroup: false, prefix, channelLinks: CHANNEL_LINKS, ownerChatId: ownerChatId(sock) }).catch(error => {
          if (owner) runtime.lastOwnerCommandRoute = 'error'
          logger.warn({ err: error }, 'Orbit Growth conversation failed')
        })
      }
    }
  })
  return sock
}

async function shutdown() { clearTimeout(reconnectTimer); reconnectTimer = null; stopDailyStatusAlerts(); const socket = activeSocket; activeSocket = null; starting = false; socket?._orbitGrowthWatchdog?.(); try { socket?.ws?.close?.() } catch (_) {} if (pairingServer) await new Promise(resolve => pairingServer.server.close(() => resolve())) }

if (require.main === module) {
  process.once('SIGTERM', () => shutdown().finally(() => process.exit(0)))
  process.once('SIGINT', () => shutdown().finally(() => process.exit(0)))
  start().catch(error => { runtime.error = error.message; logger.error({ err: error }, 'Orbit Growth bot failed to start; retry scheduled'); scheduleSocketStart(5000, 'initial-start') })
}

module.exports = { start, shutdown, normalizeNumber, configuredCommandPrefix, restartNoticeText, dailyStatusAlertText, statusAlertSlot, resolvePort, isAdvertCommand, isOwnerControlText, isSelfMessage, isOwner, textOf, runtime, rotateAuthDirectory, waitForPairingSocket, disconnectStatus, shouldStartFreshPairing, isStreamAckFailure, repeatedStreamAckFailure, socketTransportIsOpen, probeWhatsAppSession, createSocketWatchdog, createConnectionNoticeGate, resolveAuthDir: () => authDir }
