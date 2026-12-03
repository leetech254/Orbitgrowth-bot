'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { test } = require('node:test')
const { SETTINGS_PATH, parseControlCommand, menuText, readSettings, saveSettings } = require('../lib/botControl')

test('control commands accept prefixed and prefixless menu actions', () => {
  assert.deepEqual(parseControlCommand('.menu', '.'), { action: 'menu', rest: '' })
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
