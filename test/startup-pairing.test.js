'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { isWritableDirectory, resolveAuthDir } = require('../lib/storagePaths')
const { createPairingServer } = require('../lib/pairingServer')
const { configuredCommandPrefix, isAdvertCommand, isSelfMessage, resolvePort, rotateAuthDirectory } = require('../index')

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
  assert.equal(isSelfMessage(sock, { key: { fromMe: true, remoteJid: '254700000000@s.whatsapp.net' } }), true)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '123@g.us', participant: '254700000000@s.whatsapp.net' } }), true)
  assert.equal(isSelfMessage(sock, { key: { remoteJid: '254711111111@s.whatsapp.net' } }), false)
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

test('logged-out auth is archived instead of being reused forever', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-logout-'))
  const auth = path.join(root, 'auth')
  fs.mkdirSync(auth, { recursive: true })
  fs.writeFileSync(path.join(auth, 'creds.json'), '{"registered":true}')
  fs.writeFileSync(path.join(auth, 'advertisements.json'), '{"version":2,"groups":{"123@g.us":{"enabled":true}}}')
  fs.writeFileSync(path.join(auth, '.channel-automation.json'), '{"accounts":{}}')
  fs.writeFileSync(path.join(auth, 'advert-demo.jpg'), 'image')
  try {
    rotateAuthDirectory(auth)
    assert.equal(fs.existsSync(path.join(auth, 'creds.json')), false)
    assert.equal(fs.existsSync(path.join(auth, 'advertisements.json')), true)
    assert.equal(fs.existsSync(path.join(auth, '.channel-automation.json')), true)
    assert.equal(fs.existsSync(path.join(auth, 'advert-demo.jpg')), true)
    assert.equal(fs.readdirSync(root).filter(name => name.startsWith('auth.logged-out-')).length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('pairing server exposes health and does not leak QR or codes through health', async () => {
  const server = createPairingServer({ port: 0, getRuntime: () => ({ connection: 'connecting', ready: true, connected: false, registered: false }), onMode: async () => {}, requestPairingCode: async () => 'ABCD-1234' })
  const address = await server.listen()
  const get = pathname => new Promise((resolve, reject) => http.get({ port: address.port, path: pathname }, response => { let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode, body })) }).on('error', reject))
  try {
    const health = await get('/health')
    assert.equal(health.status, 200)
    assert.equal(JSON.parse(health.body).ok, true)
    assert.equal(JSON.parse(health.body).qr, undefined)
    const page = await get('/pairing')
    assert.equal(page.status, 200)
    assert.match(page.body, /Orbit Growth WhatsApp pairing/)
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
