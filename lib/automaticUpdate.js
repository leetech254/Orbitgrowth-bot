'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const crypto = require('node:crypto')
const { resolveAuthDir } = require('./storagePaths')
const { cleanupStorage } = require('./storageCleanup')

const execFileAsync = promisify(execFile)
const REPOSITORY = 'leetech254/Orbitgrowth-bot'
const ARCHIVE_URL = `https://github.com/${REPOSITORY}/archive/refs/heads/main.zip`
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
const UPDATE_SAFETY_BYTES = 8 * 1024 * 1024
const PRESERVED_ROOTS = new Set(['.env', '.git', 'node_modules', 'session', 'sessions', 'auth', 'data', 'tmp', 'temp'])
let updateInFlight = false

function preservedRoot(relative) {
  const root = String(relative || '').replace(/\\/g, '/').split('/')[0]
  return PRESERVED_ROOTS.has(root)
}

function remove(target) {
  try { fs.rmSync(target, { recursive: true, force: true }) } catch (_) {}
}

function cleanupStaleUpdateWorkspaces() {
  try {
    for (const entry of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
      if (entry.name.startsWith('orbit-growth-update-')) remove(path.join(os.tmpdir(), entry.name))
    }
  } catch (_) {}
}

async function downloadArchive(destination) {
  const response = await fetch(ARCHIVE_URL, { headers: { 'user-agent': 'OrbitGrowthBot-Updater/1.0' }, signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`GitHub update download failed with HTTP ${response.status}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('GitHub update archive is larger than the 50 MB safety limit')
  fs.writeFileSync(destination, buffer, { mode: 0o600 })
}

async function extractArchive(archive, destination) {
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 })
  await execFileAsync('unzip', ['-oq', archive, '-d', destination], { maxBuffer: 4 * 1024 * 1024 })
}

function normalizedProtectedPaths(paths = [], destination = process.cwd()) {
  return paths.map(value => {
    const absolute = path.resolve(destination, String(value || ''))
    const relative = path.relative(destination, absolute).replace(/\\/g, '/')
    return relative && relative !== '..' && !relative.startsWith('../') ? relative : ''
  }).filter(Boolean)
}

function fileDigest(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function sameFile(source, destination) {
  try {
    const sourceStat = fs.statSync(source)
    const destinationStat = fs.statSync(destination)
    return sourceStat.isFile() && destinationStat.isFile()
      && sourceStat.size === destinationStat.size
      && fileDigest(source) === fileDigest(destination)
  } catch (_) { return false }
}

function changedBytes(source, destination, relative = '', protectedPaths = []) {
  let total = 0
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const childRelative = relative ? path.join(relative, entry.name) : entry.name
    const normalizedChild = childRelative.replace(/\\/g, '/')
    if ((!relative && preservedRoot(childRelative)) || protectedPaths.some(protectedPath => normalizedChild === protectedPath || normalizedChild.startsWith(`${protectedPath}/`))) continue
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Refusing symbolic link in update archive: ${childRelative}`)
    if (entry.isDirectory()) total += changedBytes(from, to, childRelative, protectedPaths)
    else if (entry.isFile() && !sameFile(from, to)) total += fs.statSync(from).size
  }
  return total
}

function availableBytes(directory) {
  try {
    const stats = fs.statfsSync(directory)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch (_) { return null }
}

function ensureUpdateSpace(destination, requiredBytes) {
  const available = availableBytes(destination)
  if (available !== null && available < requiredBytes + UPDATE_SAFETY_BYTES) {
    const error = new Error(`Update needs approximately ${Math.ceil((requiredBytes + UPDATE_SAFETY_BYTES) / 1024 / 1024)} MB of free storage, but only ${Math.floor(available / 1024 / 1024)} MB is available on the application volume.`)
    error.code = 'UPDATE_STORAGE_LOW'
    throw error
  }
}

function dependenciesNeedInstall(source, destination) {
  if (!fs.existsSync(path.join(destination, 'node_modules'))) return true
  for (const filename of ['package.json', 'package-lock.json']) {
    const sourceFile = path.join(source, filename)
    const destinationFile = path.join(destination, filename)
    if (fs.existsSync(sourceFile) !== fs.existsSync(destinationFile)) return true
    if (fs.existsSync(sourceFile) && !sameFile(sourceFile, destinationFile)) return true
  }
  return false
}

function copyUpdatedTree(source, destination, relative = '', protectedPaths = []) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const childRelative = relative ? path.join(relative, entry.name) : entry.name
    const normalizedChild = childRelative.replace(/\\/g, '/')
    if ((!relative && preservedRoot(childRelative)) || protectedPaths.some(protectedPath => normalizedChild === protectedPath || normalizedChild.startsWith(`${protectedPath}/`))) continue
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Refusing symbolic link in update archive: ${childRelative}`)
    if (entry.isDirectory()) {
      fs.mkdirSync(to, { recursive: true })
      copyUpdatedTree(from, to, childRelative, protectedPaths)
    } else if (entry.isFile()) {
      if (sameFile(from, to)) continue
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
    }
  }
}

function managedHosting(env = process.env) {
  return Boolean(env.SERVER_PORT || env.P_SERVER_UUID || env.PTERODACTYL_SERVER_UUID || env.KATABUMP_SERVER_ID || env.DYNO || env.RENDER || env.RAILWAY_ENVIRONMENT)
}

function scheduleRestart() {
  if (managedHosting()) {
    setTimeout(() => process.exit(0), 2500).unref?.()
    return 'hosting supervisor'
  }
  const entry = path.resolve(process.argv[1] || 'index.js')
  const shell = process.env.SHELL || '/bin/sh'
  const command = `sleep 2; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)}`
  const child = spawn(shell, ['-c', command], { cwd: process.cwd(), env: { ...process.env, BOT_RESTARTED_AFTER_UPDATE: '1' }, detached: true, stdio: 'ignore' })
  child.unref()
  setTimeout(() => process.exit(0), 500).unref?.()
  return 'new process'
}

async function automaticUpdate(options = {}) {
  if (updateInFlight) throw new Error('An automatic update is already running.')
  updateInFlight = true
  cleanupStorage({ authDir: options.authDir || resolveAuthDir(process.env) })
  cleanupStaleUpdateWorkspaces()
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-growth-update-'))
  const archive = path.join(temporaryRoot, 'main.zip')
  const extracted = path.join(temporaryRoot, 'extracted')
  try {
    await downloadArchive(archive)
    await extractArchive(archive, extracted)
    const roots = fs.readdirSync(extracted, { withFileTypes: true }).filter(entry => entry.isDirectory())
    const source = roots.length === 1 ? path.join(extracted, roots[0].name) : extracted
      const protectedPaths = normalizedProtectedPaths([
        ...(Array.isArray(options.preservePaths) ? options.preservePaths : []),
        process.env.AUTH_DIR,
        process.env.DATA_DIR
      ], process.cwd())
      const needsInstall = dependenciesNeedInstall(source, process.cwd())
      ensureUpdateSpace(process.cwd(), changedBytes(source, process.cwd(), '', protectedPaths))
      copyUpdatedTree(source, process.cwd(), '', protectedPaths)
    if (needsInstall) await execFileAsync('npm', ['install', '--no-fund', '--no-audit', '--ignore-scripts'], { cwd: process.cwd(), timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })
    return { repository: REPOSITORY, restartMode: managedHosting() ? 'hosting supervisor' : 'new process' }
  } finally {
    remove(temporaryRoot)
    updateInFlight = false
  }
}

module.exports = { ARCHIVE_URL, PRESERVED_ROOTS, automaticUpdate, managedHosting, scheduleRestart }
