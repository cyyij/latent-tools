import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

// Persistent stats file location (env-overridable for testing)
function getStatsFile() {
  return process.env.LATENT_TOOLS_STATS_FILE ||
    `${process.env.HOME || '/tmp'}/.latent-tools/stats.json`
}

let _persistent = null

function loadPersistent() {
  if (_persistent) return _persistent
  try {
    const file = getStatsFile()
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'))
      if (parsed?.lifetime) { _persistent = parsed; return _persistent }
    }
  } catch {}
  _persistent = {
    lifetime: { requests: 0, tokensSaved: 0, seedTokensSaved: 0, learnedTokensSaved: 0 },
    today: { date: '', requests: 0, tokensSaved: 0, seedTokensSaved: 0, learnedTokensSaved: 0 },
  }
  return _persistent
}

function flushPersistent() {
  if (!_persistent) return
  try {
    const file = getStatsFile()
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    _persistent.lifetime.lastUpdated = new Date().toISOString()
    writeFileSync(file, JSON.stringify(_persistent, null, 2), 'utf-8')
  } catch {}
}

/**
 * Record a proxy request in persistent stats.
 * @param {object} opts
 * @param {number} opts.saved - total tokens saved this request
 * @param {number} opts.seededCount - number of seeded (built-in) tools compressed
 * @param {number} opts.learnedCount - number of learned (dynamic) tools compressed
 */
export function recordPersistentRequest({ saved, seededCount, learnedCount }) {
  const data = loadPersistent()
  const today = new Date().toISOString().slice(0, 10)
  if (data.today.date !== today) {
    data.today = { date: today, requests: 0, tokensSaved: 0, seedTokensSaved: 0, learnedTokensSaved: 0 }
  }

  const totalCount = (seededCount || 0) + (learnedCount || 0)
  const seedRatio = totalCount > 0 ? (seededCount || 0) / totalCount : 1
  const seedSaved = Math.round((saved || 0) * seedRatio)
  const learnedSaved = (saved || 0) - seedSaved

  data.lifetime.requests += 1
  data.lifetime.tokensSaved += (saved || 0)
  data.lifetime.seedTokensSaved = (data.lifetime.seedTokensSaved || 0) + seedSaved
  data.lifetime.learnedTokensSaved = (data.lifetime.learnedTokensSaved || 0) + learnedSaved
  data.today.requests += 1
  data.today.tokensSaved += (saved || 0)
  data.today.seedTokensSaved = (data.today.seedTokensSaved || 0) + seedSaved
  data.today.learnedTokensSaved = (data.today.learnedTokensSaved || 0) + learnedSaved
  flushPersistent()
}

/**
 * Get current persistent stats (lifetime + today).
 */
export function getPersistentStats() {
  return loadPersistent()
}

/**
 * Reset in-memory cache so next call reloads from disk. For testing.
 * Also removes the current stats file to ensure a clean slate.
 */
export function resetStats() {
  _persistent = null
  try {
    const file = getStatsFile()
    if (existsSync(file)) unlinkSync(file)
  } catch {}
}
