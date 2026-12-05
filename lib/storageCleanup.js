'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const UPDATE_TEMP_PREFIX = 'orbit-growth-update-'
const UPDATE_TEMP_MAX_AGE_MS = 60 * 60 * 1000
const ATOMIC_TEMP_MAX_AGE_MS = 60 * 60 * 1000
const ORPHAN_MEDIA_MAX_AGE_MS = 24 * 60 * 60 * 1000
const LOGGED_OUT_MAX_AGE_MS = 24 * 60 * 60 * 1000
const KEEP_LOGGED_OUT_BACKUPS = 1
const DISPOSABLE_DATABASE_MAX_AGE_MS = 24 * 60 * 60 * 1000

function ageMs(stat, now) {
  return Math.max(0, now - Number(stat.mtimeMs || 0))
}

function remove(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true })
    return true
  } catch (_) {
    return false
  }
}

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }) } catch (_) { return [] }
}

function cleanupUpdateTemps(now, tmpDir) {
  let removed = 0
  for (const entry of entries(tmpDir)) {
    if (!entry.name.startsWith(UPDATE_TEMP_PREFIX)) continue
    const target = path.join(tmpDir, entry.name)
    try {
      if (ageMs(fs.statSync(target), now) > UPDATE_TEMP_MAX_AGE_MS && remove(target)) removed += 1
    } catch (_) {}
  }
  return removed
}

function cleanupAtomicTemps(now, authDir) {
  let removed = 0
  const patterns = [
    /^advertisements\.json\.[^.]+\.tmp$/,
    /^\.channel-automation\.json\.[^.]+\.tmp$/,
    /^\.pairing-settings\.json\.[^.]+\.tmp$/,
    /^\.bot-settings\.json\.[^.]+\.tmp$/
  ]
  for (const entry of entries(authDir)) {
    if (!entry.isFile() || !patterns.some((pattern) => pattern.test(entry.name))) continue
    const target = path.join(authDir, entry.name)
    try {
      if (ageMs(fs.statSync(target), now) > ATOMIC_TEMP_MAX_AGE_MS && remove(target)) removed += 1
    } catch (_) {}
  }
  return removed
}

function referencedAdvertMedia(authDir) {
  const referenced = new Set()
  try {
    const state = JSON.parse(fs.readFileSync(path.join(authDir, 'advertisements.json'), 'utf8'))
    for (const config of Object.values(state?.groups || {})) {
      const file = config?.media?.file
      if (typeof file === 'string' && /^advert-[\w-]+\.jpg$/i.test(path.basename(file))) referenced.add(path.basename(file))
    }
  } catch (_) {}
  return referenced
}

function cleanupOrphanAdvertMedia(now, authDir) {
  const referenced = referencedAdvertMedia(authDir)
  let removed = 0
  for (const entry of entries(authDir)) {
    if (!entry.isFile() || !/^advert-[\w-]+\.jpg$/i.test(entry.name) || referenced.has(entry.name)) continue
    const target = path.join(authDir, entry.name)
    try {
      if (ageMs(fs.statSync(target), now) > ORPHAN_MEDIA_MAX_AGE_MS && remove(target)) removed += 1
    } catch (_) {}
  }
  return removed
}

function cleanupLoggedOutBackups(now, authDir) {
  const parent = path.dirname(authDir)
  const base = path.basename(authDir)
  const candidates = entries(parent)
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${base}.logged-out-`))
    .map((entry) => {
      const target = path.join(parent, entry.name)
      try { return { target, mtimeMs: fs.statSync(target).mtimeMs } } catch (_) { return null }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  let removed = 0
  candidates.slice(KEEP_LOGGED_OUT_BACKUPS).forEach((candidate) => {
    if (now - candidate.mtimeMs > LOGGED_OUT_MAX_AGE_MS && remove(candidate.target)) removed += 1
  })
  return removed
}

function isDisposableDatabase(name) {
  // Orbit Growth uses JSON and Baileys multi-file auth, not a live database.
  // Restrict cleanup to conventional legacy/cache database names and SQLite
  // sidecars so credentials, settings, and unknown application data survive.
  return /^(?:database|orbit-growth|orbitgrowth|session|cache)\.(?:db|sqlite|sqlite3)(?:-(?:journal|wal|shm))?$/i.test(name)
    || /^(?:database|orbit-growth|orbitgrowth|session|cache)\.(?:db|sqlite|sqlite3)\.(?:journal|wal|shm)$/i.test(name)
}

function cleanupDisposableDatabases(now, authDir) {
  let removed = 0
  for (const entry of entries(authDir)) {
    if (!entry.isFile() || !isDisposableDatabase(entry.name)) continue
    const target = path.join(authDir, entry.name)
    try {
      if (ageMs(fs.statSync(target), now) > DISPOSABLE_DATABASE_MAX_AGE_MS && remove(target)) removed += 1
    } catch (_) {}
  }
  return removed
}

function cleanupStorage({ authDir, tmpDir = os.tmpdir(), now = Date.now() } = {}) {
  const result = {
    updateTempDirectories: cleanupUpdateTemps(now, tmpDir),
    atomicTempFiles: cleanupAtomicTemps(now, authDir),
    orphanAdvertMedia: cleanupOrphanAdvertMedia(now, authDir),
    loggedOutBackups: cleanupLoggedOutBackups(now, authDir),
    disposableDatabases: cleanupDisposableDatabases(now, authDir)
  }
  result.total = Object.values(result).reduce((total, count) => total + count, 0)
  return result
}

module.exports = {
  cleanupStorage,
  UPDATE_TEMP_MAX_AGE_MS,
  ATOMIC_TEMP_MAX_AGE_MS,
  ORPHAN_MEDIA_MAX_AGE_MS,
  LOGGED_OUT_MAX_AGE_MS,
  KEEP_LOGGED_OUT_BACKUPS,
  DISPOSABLE_DATABASE_MAX_AGE_MS
}
