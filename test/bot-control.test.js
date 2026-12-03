'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { test } = require('node:test')
const { SETTINGS_PATH, parseControlCommand, menuText, readSettings, saveSettings, handleBotControlCommand } = require('../lib/botControl')

function fakeSocket() {
  const sent = []
  return {
    sent,
    async sendMessage(chatId, payload) {
      sent.push({ chatId, payload })
    }
  }
}

test('control commands accept prefixed and prefixless menu actions', () => {
  assert.deepEqual(parseControlCommand('.menu', '.'), { action: 'menu', rest: '' })
  assert.deepEqual(parseControlCommand('services', '.'), { action: 'services', rest: '' })
  assert.deepEqual(parseControlCommand('.help', '.'), { action: 'help', rest: '' })
  assert.deepEqual(parseControlCommand('settings menu minimal', '.'), { action: 'settings', rest: 'menu minimal' })
  assert.deepEqual(parseControlCommand('!!update', '!!'), { action: 'update', rest: '' })
  assert.equal(parseControlCommand('.advert help', '.'), null)
})

test('menu output is organized and reflects connection state', () => {
  const output = menuText({ prefix: '.', connected: true, runtime: {} })
  assert.match(output, /ORBIT GROWTH BOT/)
  assert.match(output, /CONNECTED/)
  assert.match(output, /• order <ID>/)
  assert.doesNotMatch(output, /\.order <ID>/)
  assert.doesNotMatch(output, /\.settings/)
  assert.doesNotMatch(output, /\.update/)
})

test('owner menu keeps prefixes only on owner controls', () => {
  const output = menuText({ prefix: '.', connected: true, owner: true, runtime: {} })
  assert.match(output, /• order <ID>/)
  assert.match(output, /\.settings/)
  assert.match(output, /\.update/)
})

test('customer menu gives the support welcome while the full menu remains owner-only', async () => {
  const customerSock = fakeSocket()
  const handledCustomer = await handleBotControlCommand(customerSock, 'customer@s.whatsapp.net', null, 'menu', {
    prefix: '.',
    isOwnerOrSudoCheck: false
  })
  assert.equal(handledCustomer, true)
  assert.match(customerSock.sent[0].payload.text, /Welcome to Orbit Growth Support AI/i)
  assert.match(customerSock.sent[0].payload.text, /social media boosting services/i)
  assert.match(customerSock.sent[0].payload.text, /https:\/\/orbitgrowth\.co\.ke\//)

  const ownerSock = fakeSocket()
  const handledOwner = await handleBotControlCommand(ownerSock, 'owner@s.whatsapp.net', null, '.menu', {
    prefix: '.',
    isOwnerOrSudoCheck: true,
    connected: true,
    runtime: {}
  })
  assert.equal(handledOwner, true)
  assert.match(ownerSock.sent[0].payload.text, /ORBIT GROWTH BOT/)
  assert.match(ownerSock.sent[0].payload.text, /\.settings/)
})

test('customer help, start, and services keywords receive tailored welcome messages', async () => {
  for (const keyword of ['help', 'start', 'services']) {
    const sock = fakeSocket()
    const handled = await handleBotControlCommand(sock, 'customer@s.whatsapp.net', null, keyword, {
      prefix: '.',
      isOwnerOrSudoCheck: false
    })
    assert.equal(handled, true)
    assert.match(sock.sent[0].payload.text, /Welcome to Orbit Growth Support AI/i)
    assert.match(sock.sent[0].payload.text, /https:\/\/orbitgrowth\.co\.ke\//)
    if (keyword === 'services') assert.match(sock.sent[0].payload.text, /social media boosting services/i)
    else assert.match(sock.sent[0].payload.text, /order status/i)
  }
})

test('menu settings persist atomically and reject unsupported styles', () => {
  const existed = fs.existsSync(SETTINGS_PATH)
  const previous = existed ? fs.readFileSync(SETTINGS_PATH) : null
  try {
    assert.equal(saveSettings({ menuStyle: 'minimal' }).menuStyle, 'minimal')
    assert.equal(readSettings().menuStyle, 'minimal')
    assert.equal(saveSettings({ menuStyle: 'not-a-style' }).menuStyle, 'minimal')
  } finally {
    if (previous) fs.writeFileSync(SETTINGS_PATH, previous)
    else fs.rmSync(SETTINGS_PATH, { force: true })
  }
})
