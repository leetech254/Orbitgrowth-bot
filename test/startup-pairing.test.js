'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { isWritableDirectory, resolveAuthDir } = require('../lib/storagePaths')
const { createPairingServer } = require('../lib/pairingServer')
const { configuredCommandPrefix, createConnectionNoticeGate, createSocketWatchdog, dailyStatusAlertText, disconnectStatus, isAdvertCommand, isOwner, isOwnerControlText, isSelfMessage, isStreamAckFailure, probeWhatsAppSession, repeatedStreamAckFailure, restartNoticeText, resolvePort, rotateAuthDirectory, shouldStartFreshPairing, socketTransportIsOpen, statusAlertSlot, textOf } = require('../index')

test('interactive WhatsApp replies are converted into command text', () => {
  assert.equal(textOf({ message: { buttonsResponseMessage: { selectedButtonId: 'services' } } }), 'services')
  assert.equal(textOf({ message: { templateButtonReplyMessage: { selectedId: 'help' } } }), 'help')
  assert.equal(textOf({ message: { listResponseMessage: { singleSelectReply: { selectedRowId: 'order' } } } }), 'order')
})

test('runtime prefix supports custom values and none', () => {
  const previousCommandPrefix = process.env.COMMAND_PREFIX
  const previousPrefix = process.env.PREFIX
  try {
    delete process.env.COMMAND_PREFIX
    process.env.PREFIX = '!!'
    assert.equal(configuredCommandPrefix(), '!!')
    assert.equal(isAdvertCommand('!!   advert status', '!!'), true)
    assert.equal(isAdvertCommand('.advert status', '!!'), false)
    process.env.COMMAND_PREFIX = 'none'
    assert.equal(configuredCommandPrefix(), '')
    assert.equal(isAdvertCommand('advert status', ''), true)
    assert.equal(isAdvertCommand('.advert status', ''), false)
  } finally {
    if (previousCommandPrefix === undefined) delete process.env.COMMAND_PREFIX
    else process.env.COMMAND_PREFIX = previousCommandPrefix
    if (previousPrefix === undefined) delete process.env.PREFIX
    else process.env.PREFIX = previousPrefix
  }
})

test('self-message guard blocks bot replies from re-entering command routing', () => {
  const sock = { user: { id: '254700000000:1@s.whatsapp.net' } }
  assert.equal(isSelfMessage(sock, { key: { fromMe: true, remoteJid: '254700000000@s.whatsapp.net', id: 'typed-self-chat' } }), false)
  sock._orbitGrowthSentMessageIds = new Set(['bot-self-chat'])
  assert.equal(isSelfMessage(sock, { key: { fromMe: true, remoteJid: '254700000000@s.whatsapp.net', id: 'bot-self-chat' } }), true)
  const lidSock = { user: { id: '254700000000:1@s.whatsapp.net', lid: '123456789@lid' } }
  assert.equal(isSelfMessage(lidSock, { key: { fromMe: true, remoteJid: '123456789@lid', id: 'typed-lid-chat' } }), false)
  assert.equal(isSelfMessage(sock, { key: { fromMe: true, remoteJid: '123456789@lid', senderPn: '254700000000@s.whatsapp.net', id: 'typed-lid-phone-chat' } }), false)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '254700000000@s.whatsapp.net' } }), false)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '254700000000@s.whatsapp.net', senderPn: '254700000000@s.whatsapp.net' } }), false)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '123@g.us', participant: '254700000000@s.whatsapp.net' } }), true)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '254711111111@s.whatsapp.net' } }), false)
})

test('restart notice reports owner, prefix, connection, and response readiness', () => {
  const previousOwner = process.env.OWNER_NUMBER
  const previousPrefix = process.env.COMMAND_PREFIX
  try {
    process.env.OWNER_NUMBER = '254712345678'
    process.env.COMMAND_PREFIX = '!!'
    const notice = restartNoticeText()
    assert.match(notice, /restarted successfully/i)
    assert.match(notice, /ONLINE/)
    assert.match(notice, /CONNECTED/)
    assert.match(notice, /READY AND RESPONDING/)
    assert.match(notice, /\+254712345678/)
    assert.match(notice, /!!/)
  } finally {
    if (previousOwner === undefined) delete process.env.OWNER_NUMBER
    else process.env.OWNER_NUMBER = previousOwner
    if (previousPrefix === undefined) delete process.env.COMMAND_PREFIX
    else process.env.COMMAND_PREFIX = previousPrefix
  }
})

test('daily status alerts use local morning/evening greetings and complete readiness status', () => {
  const sock = { user: { id: '254700000000:1@s.whatsapp.net' } }
  const morning = new Date(2026, 11, 7, 8, 0, 0)
  const evening = new Date(2026, 11, 7, 18, 0, 0)
  assert.equal(statusAlertSlot(morning), 'morning')
  assert.equal(statusAlertSlot(evening), 'evening')
  const morningText = dailyStatusAlertText('morning', sock, morning)
  const eveningText = dailyStatusAlertText('evening', sock, evening)
  assert.match(morningText, /Good morning/)
  assert.match(eveningText, /Good evening/)
  for (const text of [morningText, eveningText]) {
    assert.match(text, /Support AI: ONLINE & READY/)
    assert.match(text, /WhatsApp connection: \*CONNECTED\*/)
    assert.match(text, /Customer support: \*ONLINE and ready to respond\*/)
    assert.match(text, /Advertising:/)
  }
})

test('connection notice gate suppresses duplicate notices across reconnect-created sockets', () => {
  const gate = createConnectionNoticeGate()
  assert.equal(gate.claimConnected(), true)
  assert.equal(gate.claimConnected(), false)
  assert.equal(gate.claimReconnecting(), true)
  assert.equal(gate.claimReconnecting(), false)
})

test('owner control classifier recognizes commands for unknown self-chat JIDs', () => {
  assert.equal(isOwnerControlText('.menu', '.'), true)
  assert.equal(isOwnerControlText('.ping', '.'), true)
  assert.equal(isOwnerControlText('.advert status', '.'), true)
  assert.equal(isOwnerControlText('.settings', '.'), true)
  assert.equal(isOwnerControlText('customer question', '.'), false)
})

test('owner identity is detected automatically from the linked WhatsApp device', () => {
  const previousOwner = process.env.OWNER_NUMBER
  try {
    delete process.env.OWNER_NUMBER
    const sock = { user: { id: '254700000000:1@s.whatsapp.net', lid: '123456789@lid' } }
    assert.equal(isOwner(sock, { key: { remoteJid: '254700000000@s.whatsapp.net' } }), true)
    assert.match(restartNoticeText(sock), /\+254700000000/)
  } finally {
    if (previousOwner === undefined) delete process.env.OWNER_NUMBER
    else process.env.OWNER_NUMBER = previousOwner
  }
})

test('auth storage falls back from a stale hosted /app path to a writable project path', () => {
  const root = path.join(os.tmpdir(), `orbit-auth-${process.pid}`)
  assert.equal(resolveAuthDir({ PORT: '8000', P_SERVER_UUID: 'server', AUTH_DIR: '/app/auth', PWD: root }), path.resolve('auth'))
  assert.equal(isWritableDirectory(root), true)
})

test('host port resolution accepts SERVER_PORT and prefers PORT when both are set', () => {
  assert.equal(resolvePort({ SERVER_PORT: '18081' }), '18081')
  assert.equal(resolvePort({ PORT: '18080', SERVER_PORT: '18081' }), '18080')
  assert.equal(resolvePort({}), '')
})

test('disconnect status extraction handles Baileys error shapes', () => {
  assert.equal(disconnectStatus({ output: { statusCode: 401 } }), 401)
  assert.equal(disconnectStatus({ statusCode: 515 }), 515)
  assert.equal(disconnectStatus({ cause: { output: { statusCode: 500 } } }), 500)
  assert.equal(disconnectStatus({ message: 'Connection Failure' }), 0)
})

test('transient stream acknowledgements preserve the linked session', () => {
  assert.equal(shouldStartFreshPairing({ statusCode: 500, message: 'Stream Errored (ack)' }, 500), false)
  assert.equal(shouldStartFreshPairing({ statusCode: 500, message: 'Stream Errored' }, 500), false)
  assert.equal(shouldStartFreshPairing({ statusCode: 500, message: 'Bad session' }, 500), true)
  assert.equal(shouldStartFreshPairing({ statusCode: 401, message: 'logged out' }, 401), true)
  assert.equal(shouldStartFreshPairing({ statusCode: 408, message: 'QR refs attempts ended' }, 408), false)
})

test('repeated stream acknowledgement failures are classified for stale-session recovery', () => {
  assert.equal(isStreamAckFailure({ statusCode: 500, message: 'Stream Errored (ack)' }, 500), true)
  assert.equal(isStreamAckFailure({ statusCode: 500, message: 'Network timeout' }, 500), false)
  assert.equal(isStreamAckFailure({ statusCode: 408, message: 'Stream Errored (ack)' }, 408), false)
})

test('stale-session rotation activates on the third stream acknowledgement failure in six hours', () => {
  const history = []
  const start = 1_000_000
  assert.equal(repeatedStreamAckFailure(start, history), false)
  assert.equal(repeatedStreamAckFailure(start + 60_000, history), false)
  assert.equal(repeatedStreamAckFailure(start + 120_000, history), true)

  const expiredHistory = []
  assert.equal(repeatedStreamAckFailure(start, expiredHistory), false)
  assert.equal(repeatedStreamAckFailure(start + 6 * 60 * 60 * 1000 + 1, expiredHistory), false)
  assert.equal(expiredHistory.length, 1)
})

test('transport watchdog recognizes a closed WebSocket without rejecting test doubles', () => {
  assert.equal(socketTransportIsOpen({ ws: { readyState: 1 } }), true)
  assert.equal(socketTransportIsOpen({ ws: { readyState: 3 } }), false)
  assert.equal(socketTransportIsOpen({}), true)
})

test('transport watchdog reconnects an apparently open but inactive socket', async () => {
  let recoveries = 0
  let probes = 0
  const stop = createSocketWatchdog({
    sock: { ws: { readyState: 1 } },
    isActive: () => true,
    isConnected: () => true,
    probe: async () => { probes += 1; throw new Error('probe failed') },
    onTransportClosed: reason => { recoveries += 1; assert.equal(reason, 'probe-failed') },
    intervalMs: 5
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  stop()
  assert.equal(probes > 0, true)
  assert.equal(recoveries > 0, true)
})

test('transport watchdog keeps a quiet socket alive when the transport probe succeeds', async () => {
  let recoveries = 0
  let probes = 0
  let successfulPings = 0
  const stop = createSocketWatchdog({
    sock: { ws: { readyState: 1 } },
    isActive: () => true,
    isConnected: () => true,
    getLastInboundAt: () => Date.now() - 100,
    inboundIdleMs: 10,
    probe: async () => { probes += 1 },
    onProbeSuccess: () => { successfulPings += 1 },
    onTransportClosed: () => { recoveries += 1 },
    intervalMs: 5
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  stop()
  assert.equal(probes > 0, true)
  assert.equal(successfulPings > 0, true)
  assert.equal(recoveries, 0)
})

test('automatic WhatsApp session ping prefers WebSocket ping and falls back to availability', async () => {
  let presenceCalls = 0
  let wsPings = 0
  await probeWhatsAppSession({
    ws: { ping: () => { wsPings += 1 } },
    sendPresenceUpdate: async () => { presenceCalls += 1 }
  }, 25)
  assert.equal(wsPings, 1)
  assert.equal(presenceCalls, 0)

  await probeWhatsAppSession({ sendPresenceUpdate: async state => { presenceCalls += 1; assert.equal(state, 'available') } }, 25)
  assert.equal(presenceCalls, 1)
})

test('automatic WhatsApp session ping times out instead of hanging indefinitely', async () => {
  await assert.rejects(
    probeWhatsAppSession({ sendPresenceUpdate: () => new Promise(() => {}) }, 10),
    /session ping timed out/i
  )
})

test('transport watchdog refreshes a socket by maximum age without inbound commands', async () => {
  let recoveries = 0
  const stop = createSocketWatchdog({
    sock: { ws: { readyState: 1 } },
    isActive: () => true,
    isConnected: () => true,
    getSocketStartedAt: () => Date.now() - 100,
    maxSocketAgeMs: 10,
    onTransportClosed: reason => { recoveries += 1; assert.equal(reason, 'max-age') },
    intervalMs: 5
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  stop()
  assert.equal(recoveries, 1)
})

test('logged-out auth is archived instead of being reused forever', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-logout-'))
  const auth = path.join(root, 'auth')
  fs.mkdirSync(auth, { recursive: true })
  fs.writeFileSync(path.join(auth, 'creds.json'), '{"registered":true}')
  fs.writeFileSync(path.join(auth, 'advertisements.json'), '{"version":2,"groups":{"123@g.us":{"enabled":true}}}')
  fs.writeFileSync(path.join(auth, '.channel-automation.json'), '{"accounts":{}}')
  fs.writeFileSync(path.join(auth, '.pairing-settings.json'), '{"pairingMode":"code"}')
  fs.writeFileSync(path.join(auth, '.bot-settings.json'), '{"menuStyle":"minimal"}')
  fs.writeFileSync(path.join(auth, 'advert-demo.jpg'), 'image')
  fs.mkdirSync(path.join(auth, 'data'), { recursive: true })
  fs.writeFileSync(path.join(auth, 'data', 'orbitGrowthSettings.json'), '{"enabled":false}')
  try {
    rotateAuthDirectory(auth)
    assert.equal(fs.existsSync(path.join(auth, 'creds.json')), false)
    assert.equal(fs.existsSync(path.join(auth, 'advertisements.json')), true)
    assert.equal(fs.existsSync(path.join(auth, '.channel-automation.json')), true)
    assert.equal(fs.existsSync(path.join(auth, '.pairing-settings.json')), true)
    assert.equal(fs.existsSync(path.join(auth, '.bot-settings.json')), true)
    assert.equal(fs.existsSync(path.join(auth, 'advert-demo.jpg')), true)
    assert.equal(fs.readFileSync(path.join(auth, 'data', 'orbitGrowthSettings.json'), 'utf8'), '{"enabled":false}')
    assert.equal(fs.readdirSync(root).filter(name => name.startsWith('auth.logged-out-')).length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('pairing server exposes health and does not leak QR or codes through health', async () => {
  const server = createPairingServer({ port: 0, getRuntime: () => ({ connection: 'connecting', ready: true, connected: false, registered: false, processStartedAt: new Date(Date.now() - 5000).toISOString() }), onMode: async () => {}, requestPairingCode: async () => 'ABCD-1234' })
  const address = await server.listen()
  const get = pathname => new Promise((resolve, reject) => http.get({ port: address.port, path: pathname }, response => { let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode, body })) }).on('error', reject))
  try {
    const health = await get('/health')
    assert.equal(health.status, 200)
    const healthBody = JSON.parse(health.body)
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.sessionHealthy, false)
    assert.equal(healthBody.uptimeSeconds >= 5, true)
    assert.equal(healthBody.qr, undefined)
    const page = await get('/pairing')
    assert.equal(page.status, 200)
    assert.match(page.body, /Orbit Growth Control Center/)
  } finally { await new Promise(resolve => server.server.close(resolve)) }
})

test('control center includes organized features and persists pairing mode', async () => {
  const saved = []
  let selectedMode = ''
  const server = createPairingServer({
    port: 0,
    initialMode: 'code',
    getRuntime: () => ({ connection: 'connecting', ready: true, connected: false, registered: false }),
    onMode: async mode => { selectedMode = mode },
    saveSettings: settings => saved.push(settings),
    requestPairingCode: async () => 'ABCD-1234'
  })
  const address = await server.listen()
  const request = (method, pathname, body) => new Promise((resolve, reject) => {
    const req = http.request({ port: address.port, path: pathname, method, headers: body ? { 'content-type': 'application/json' } : {} }, response => {
      let text = ''; response.on('data', chunk => { text += chunk }); response.on('end', () => resolve({ status: response.statusCode, body: text }))
    }); req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end()
  })
  try {
    const page = await request('GET', '/pairing')
    assert.match(page.body, /Control center/)
    assert.match(page.body, /WhatsApp is connected/)
    assert.match(page.body, /Bot features/)
    assert.match(page.body, /Copy pairing code/)
    assert.match(page.body, /navigator\.clipboard/)
    const settings = await request('GET', '/api/settings')
    assert.deepEqual(JSON.parse(settings.body), { ok: true, pairingMode: 'code', persistent: true })
    const changed = await request('POST', '/api/pairing/mode', { mode: 'qr' })
    assert.equal(changed.status, 200)
    assert.equal(selectedMode, 'qr')
    assert.deepEqual(saved, [{ pairingMode: 'qr' }])
  } finally { await new Promise(resolve => server.server.close(resolve)) }
})

test('phone-code pairing delegates while WhatsApp is reconnecting', async () => {
  let calls = 0
  const server = createPairingServer({ port: 0, initialMode: 'code', getRuntime: () => ({ connection: 'close', ready: false, connected: false, registered: false }), onMode: async () => {}, requestPairingCode: async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 20)); return 'ABCD-1234' } })
  const address = await server.listen()
  const request = number => new Promise((resolve, reject) => {
    const req = http.request({ port: address.port, path: '/api/pairing/code', method: 'POST', headers: { 'content-type': 'application/json' } }, result => {
      let body = ''; result.on('data', chunk => { body += chunk }); result.on('end', () => resolve({ status: result.statusCode, body: JSON.parse(body) }))
    }); req.on('error', reject); req.write(JSON.stringify({ number })); req.end()
  })
  try {
    const first = request('254781231617')
    const duplicate = request('254781231617')
    const different = request('254700000000')
    const [response, reused, conflict] = await Promise.all([first, duplicate, different])
    assert.equal(response.status, 200)
    assert.equal(response.body.code, 'ABCD-1234')
    assert.equal(reused.status, 200)
    assert.equal(reused.body.reused, true)
    assert.equal(reused.body.code, 'ABCD-1234')
    assert.equal(conflict.status, 409)
    assert.match(conflict.body.error, /another number/)
    assert.equal(calls, 1)
    const cached = await request('254781231617')
    assert.equal(cached.status, 200)
    assert.equal(cached.body.reused, true)
    assert.equal(calls, 1)
  } finally { await new Promise(resolve => server.server.close(resolve)) }
})

test('phone-code timeout clears the active request for a later retry', async () => {
  let calls = 0
  const server = createPairingServer({ port: 0, initialMode: 'code', codeRequestTimeoutMs: 10, getRuntime: () => ({ connection: 'close', ready: false, connected: false, registered: false }), onMode: async () => {}, requestPairingCode: async phone => { calls += 1; if (calls === 1) await new Promise(() => {}); return `CODE-${phone.slice(-4)}` } })
  const address = await server.listen()
  const request = number => new Promise((resolve, reject) => {
    const req = http.request({ port: address.port, path: '/api/pairing/code', method: 'POST', headers: { 'content-type': 'application/json' } }, result => {
      let body = ''; result.on('data', chunk => { body += chunk }); result.on('end', () => resolve({ status: result.statusCode, body: JSON.parse(body) }))
    }); req.on('error', reject); req.write(JSON.stringify({ number })); req.end()
  })
  try {
    const timedOut = await request('254781231617')
    assert.equal(timedOut.status, 502)
    assert.match(timedOut.body.error, /did not respond/)
    const retry = await request('254781231617')
    assert.equal(retry.status, 200)
    assert.equal(retry.body.code, 'CODE-1617')
    assert.equal(calls, 2)
  } finally { await new Promise(resolve => server.server.close(resolve)) }
})

test('pairing server rejects duplicate port binding with a useful error', async () => {
  const first = http.createServer().listen(0)
  await new Promise(resolve => first.once('listening', resolve))
  const port = first.address().port
  const second = createPairingServer({ port, getRuntime: () => ({}), onMode: async () => {}, requestPairingCode: async () => 'code' })
  await assert.rejects(second.listen(), /already in use/)
  await new Promise(resolve => first.close(resolve))
})
