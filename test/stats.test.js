import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { recordPersistentRequest, getPersistentStats, resetStats } from '../lib/stats.js'

describe('Stats', () => {
  beforeEach(() => {
    process.env.LATENT_TOOLS_STATS_FILE = `/tmp/latent-tools-stats-test-${Date.now()}.json`
    resetStats()
  })

  it('records request and increments counters', () => {
    recordPersistentRequest({ saved: 1000, seededCount: 5, learnedCount: 1 })
    const stats = getPersistentStats()
    assert.equal(stats.lifetime.requests, 1)
    assert.equal(stats.lifetime.tokensSaved, 1000)
  })

  it('accumulates across multiple requests', () => {
    recordPersistentRequest({ saved: 1000, seededCount: 5, learnedCount: 1 })
    recordPersistentRequest({ saved: 2000, seededCount: 5, learnedCount: 1 })
    const stats = getPersistentStats()
    assert.equal(stats.lifetime.requests, 2)
    assert.equal(stats.lifetime.tokensSaved, 3000)
  })

  it('tracks seed vs learned separately', () => {
    recordPersistentRequest({ saved: 1000, seededCount: 9, learnedCount: 1 })
    const stats = getPersistentStats()
    // seedRatio = 9/10 = 0.9, so seedSaved = 900, learnedSaved = 100
    assert.equal(stats.lifetime.seedTokensSaved, 900)
    assert.equal(stats.lifetime.learnedTokensSaved, 100)
  })

  it('has today stats', () => {
    recordPersistentRequest({ saved: 500, seededCount: 3, learnedCount: 0 })
    const stats = getPersistentStats()
    assert.equal(stats.today.requests, 1)
    assert.equal(stats.today.tokensSaved, 500)
    assert.ok(stats.today.date)
  })
})
