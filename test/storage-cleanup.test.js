'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const cleanup = require('../lib/storageCleanup')

function olden(target, ageMs) {
  const time = new Date(Date.now() - ageMs)
  fs.utimesSync(target, time, time)
}

test('storage housekeeping removes disposable files but preserves active data', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-cleanup-test-'))
  const authDir = path.join(root, 'auth')
  const tmpDir = path.join(root, 'tmp')
  fs.mkdirSync(authDir, { recursive: true })
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    fs.writeFileSync(path.join(authDir, 'advertisements.json'), JSON.stringify({ groups: {
      '123@g.us': { media: { file: 'advert-kept.jpg' } }
    } }))
    fs.writeFileSync(path.join(authDir, 'advert-kept.jpg'), 'keep')
    fs.writeFileSync(path.join(authDir, 'advert-orphan.jpg'), 'remove')
    fs.writeFileSync(path.join(authDir, 'advertisements.json.123.tmp'), 'remove')
    fs.writeFileSync(path.join(authDir, 'orbit-growth.sqlite'), 'remove')
    fs.writeFileSync(path.join(authDir, 'orbit-growth.sqlite-wal'), 'remove')
    fs.writeFileSync(path.join(authDir, 'orbit-growth.sqlite3'), 'keep')
    olden(path.join(authDir, 'advert-orphan.jpg'), cleanup.ORPHAN_MEDIA_MAX_AGE_MS + 1000)
    olden(path.join(authDir, 'advertisements.json.123.tmp'), cleanup.ATOMIC_TEMP_MAX_AGE_MS + 1000)
    olden(path.join(authDir, 'orbit-growth.sqlite'), cleanup.DISPOSABLE_DATABASE_MAX_AGE_MS + 1000)
    olden(path.join(authDir, 'orbit-growth.sqlite-wal'), cleanup.DISPOSABLE_DATABASE_MAX_AGE_MS + 1000)

    const updateTemp = path.join(tmpDir, 'orbit-growth-update-old')
    fs.mkdirSync(updateTemp)
    olden(updateTemp, cleanup.UPDATE_TEMP_MAX_AGE_MS + 1000)

    const oldBackups = ['one', 'two', 'three'].map((name) => path.join(root, `auth.logged-out-${name}`))
    for (const [index, backup] of oldBackups.entries()) {
      fs.mkdirSync(backup)
      olden(backup, cleanup.LOGGED_OUT_MAX_AGE_MS + 1000 + index * 1000)
    }

    const result = cleanup.cleanupStorage({ authDir, tmpDir })
    assert.equal(result.total, 7)
    assert.equal(fs.existsSync(path.join(authDir, 'advert-kept.jpg')), true)
    assert.equal(fs.existsSync(path.join(authDir, 'advert-orphan.jpg')), false)
    assert.equal(fs.existsSync(path.join(authDir, 'advertisements.json.123.tmp')), false)
    assert.equal(fs.existsSync(path.join(authDir, 'orbit-growth.sqlite')), false)
    assert.equal(fs.existsSync(path.join(authDir, 'orbit-growth.sqlite-wal')), false)
    assert.equal(fs.existsSync(path.join(authDir, 'orbit-growth.sqlite3')), true)
    assert.equal(fs.existsSync(updateTemp), false)
    assert.equal(fs.existsSync(oldBackups[0]), true)
    assert.equal(fs.existsSync(oldBackups[1]), false)
    assert.equal(fs.existsSync(oldBackups[2]), false)
    assert.equal(fs.existsSync(path.join(authDir, 'advertisements.json')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
