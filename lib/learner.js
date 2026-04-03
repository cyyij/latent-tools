// learner.js — Adaptive tool schema compression with self-learning state machine
import { countTokens } from '@anthropic-ai/tokenizer'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'

const LEARNING_FILE = process.env.LATENT_TOOLS_LEARNING_FILE ||
  `${process.env.HOME || '/tmp'}/.latent-tools/state.json`

// State constants
const S = { NEW: 'new', LIGHT: 'light', CANARY: 'canary', NUKED: 'nuked', PROTECTED: 'protected' }

// Thresholds
const THRESHOLD_NEW_TO_LIGHT = 1
const THRESHOLD_LIGHT_TO_CANARY = 3
const THRESHOLD_CANARY_TO_NUKED = 3
const PROTECTED_TTL_DAYS = 30
const GC_DAYS = 30

// Destructive tool denylist — never auto-nuke these
const DENYLIST_PATTERNS = [/delete/i, /remove/i, /drop/i, /destroy/i, /kill/i, /force/i]

// Claude Code built-in tools — Claude is trained on these, no description needed
const KNOWN_TOOLS = new Set([
  'Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep',
  'Agent', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  'EnterWorktree', 'ExitWorktree',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'TaskStop',
  'WebFetch', 'WebSearch', 'NotebookEdit',
  'SendMessage', 'TeamCreate', 'TeamDelete',
  'CronCreate', 'CronDelete', 'CronList',
  'RemoteTrigger', 'Skill',
  'ListMcpResourcesTool', 'ReadMcpResourceTool',
])

// MCP tool name prefixes — Claude knows these well, safe to nuke
const KNOWN_MCP_PREFIXES = [
  'mcp__github__',
  'mcp__claude_ai_Gmail__',
  'mcp__claude_ai_Google_Calendar__',
  'mcp__claude_ai_Excalidraw__',
  'mcp__perplexity__',
  'mcp__plugin_context7_',
  'mcp__plugin_episodic',
]

function isKnownTool(name) {
  if (KNOWN_TOOLS.has(name)) return true
  return KNOWN_MCP_PREFIXES.some(prefix => name.startsWith(prefix))
}

// --- Utility functions ---

function schemaHash(inputSchema) {
  if (!inputSchema) return 'none'
  const str = JSON.stringify(inputSchema)
  return createHash('md5').update(str).digest('hex').slice(0, 8)
}

function isDenylisted(name) {
  return DENYLIST_PATTERNS.some(re => re.test(name))
}

function toolKey(name, hash) {
  return `${name}::${hash}`
}

function nowISO() { return new Date().toISOString() }
function daysBetween(a, b) { return (new Date(b) - new Date(a)) / 86400000 }

// --- Description compression functions ---

function nukeDescription(tool) {
  delete tool.description
  const schema = tool.input_schema || tool.parameters
  if (!schema?.properties) return
  for (const prop of Object.values(schema.properties)) {
    delete prop.description
    if (prop.properties) nukeProps(prop.properties)
    if (prop.items?.properties) nukeProps(prop.items.properties)
  }
}

function nukeProps(properties) {
  if (!properties || typeof properties !== 'object') return
  for (const prop of Object.values(properties)) {
    delete prop.description
    if (prop.properties) nukeProps(prop.properties)
    if (prop.items?.properties) nukeProps(prop.items.properties)
  }
}

function firstSentence(text) {
  if (!text || typeof text !== 'string') return text
  const cutPoints = [
    text.indexOf('. '),
    text.indexOf('.\n'),
    text.indexOf('\n\n'),
    text.indexOf('Usage:'),
    text.indexOf('IMPORTANT:'),
  ].filter(i => i > 0)
  if (cutPoints.length === 0) {
    return text.length > 80 ? text.slice(0, 80).trim() : text
  }
  const cut = Math.min(...cutPoints)
  const result = text.slice(0, cut + 1).trim()
  return result.length > 0 ? result : text.slice(0, 80).trim()
}

function lightStrip(tool) {
  if (tool.description) tool.description = firstSentence(tool.description)
  const schema = tool.input_schema || tool.parameters
  if (!schema?.properties) return
  for (const prop of Object.values(schema.properties)) {
    if (prop.description) prop.description = firstSentence(prop.description)
    if (prop.properties) lightStripProps(prop.properties)
    if (prop.items?.properties) lightStripProps(prop.items.properties)
  }
}

function lightStripProps(properties) {
  if (!properties || typeof properties !== 'object') return
  for (const prop of Object.values(properties)) {
    if (prop.description) prop.description = firstSentence(prop.description)
    if (prop.properties) lightStripProps(prop.properties)
    if (prop.items?.properties) lightStripProps(prop.items.properties)
  }
}

// --- ToolLearner ---

export class ToolLearner {
  constructor() {
    this._state = null
    this._round = 0
    this._dirty = false
  }

  _load() {
    if (this._state) return this._state
    try {
      const raw = readFileSync(LEARNING_FILE, 'utf-8')
      const parsed = JSON.parse(raw)
      if (parsed?.version === 1) { this._state = parsed; return this._state }
    } catch {}
    this._state = { version: 1, modelVersion: null, tools: {} }
    return this._state
  }

  _save() {
    if (!this._dirty) return
    const tmp = LEARNING_FILE + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify(this._state, null, 2), 'utf-8')
      renameSync(tmp, LEARNING_FILE)
    } catch {}
    this._dirty = false
  }

  _checkModelVersion(model) {
    const state = this._load()
    if (!model || model === state.modelVersion) return
    for (const [, tool] of Object.entries(state.tools)) {
      if (tool.seeded) continue
      if (tool.state === S.NUKED) {
        tool.state = S.LIGHT
        tool.successInState = 0
        tool.stateChangedAt = nowISO()
        this._dirty = true
      } else if (tool.state === S.PROTECTED) {
        tool.state = S.NEW
        tool.successInState = 0
        tool.stateChangedAt = nowISO()
        this._dirty = true
      }
    }
    state.modelVersion = model
    this._dirty = true
  }

  _gc() {
    const state = this._load()
    const now = nowISO()
    for (const [key, tool] of Object.entries(state.tools)) {
      if (tool.seeded) continue
      if (tool.lastSeenInRequest && daysBetween(tool.lastSeenInRequest, now) > GC_DAYS) {
        delete state.tools[key]
        this._dirty = true
      }
    }
  }

  processRequest(tools, messages, model) {
    this._round++
    this._load()
    this._checkModelVersion(model)

    const outcomes = this._extractOutcomes(messages)
    const tokensBefore = countTokens(JSON.stringify(tools))
    let nukedCount = 0, lightCount = 0, fullCount = 0

    for (const tool of tools) {
      const hash = schemaHash(tool.input_schema || tool.parameters)
      const key = toolKey(tool.name, hash)
      const entry = this._getOrCreate(key, tool.name, hash)
      entry.lastSeenInRequest = nowISO()

      const outcome = outcomes.get(tool.name)
      if (outcome) {
        entry.callCount = (entry.callCount || 0) + outcome.callCount
        entry.lastCalledRound = this._round
        if (outcome.hasError) {
          entry.errorCountAfter = (entry.errorCountAfter || 0) + 1
        } else {
          entry.successInState = (entry.successInState || 0) + outcome.callCount
        }
      }

      if (entry.lastCalledRound && entry.prevCalledRound) {
        const interval = entry.lastCalledRound - entry.prevCalledRound
        entry.avgInterval = entry.avgInterval
          ? entry.avgInterval * 0.7 + interval * 0.3
          : interval
      }
      if (outcome) entry.prevCalledRound = entry.lastCalledRound

      this._transition(entry, outcome)

      if (entry.state === S.NEW) {
        fullCount++
      } else if (entry.state === S.LIGHT || entry.state === S.PROTECTED) {
        lightStrip(tool)
        lightCount++
      } else if (entry.state === S.CANARY || entry.state === S.NUKED) {
        nukeDescription(tool)
        nukedCount++
      }
    }

    const tokensAfter = countTokens(JSON.stringify(tools))

    if (this._round % 10 === 0) this._gc()

    this._dirty = true
    this._save()

    return {
      toolCount: tools.length,
      nukedCount,
      lightCount,
      fullCount,
      saved: tokensBefore - tokensAfter,
      seededCount: Object.values(this._state.tools).filter(t => t.seeded && (t.state === S.NUKED || t.state === S.CANARY)).length,
      learnedCount: Object.values(this._state.tools).filter(t => !t.seeded && (t.state === S.NUKED || t.state === S.CANARY)).length,
    }
  }

  _getOrCreate(key, name, hash) {
    const state = this._load()
    if (state.tools[key]) return state.tools[key]

    const seeded = isKnownTool(name)
    const denylisted = !seeded && isDenylisted(name)

    const entry = {
      name,
      state: seeded ? S.NUKED : (denylisted ? S.PROTECTED : S.NEW),
      seeded,
      denylisted,
      firstSeen: nowISO(),
      callCount: 0,
      successInState: 0,
      errorCountBefore: 0,
      errorCountAfter: 0,
      avgInterval: null,
      lastCalledRound: null,
      prevCalledRound: null,
      lastSeenInRequest: nowISO(),
      stateChangedAt: nowISO(),
      schemaHash: hash,
    }
    state.tools[key] = entry
    this._dirty = true
    return entry
  }

  _transition(entry, outcome) {
    if (entry.seeded || entry.denylisted) return
    const prev = entry.state

    switch (entry.state) {
      case S.NEW:
        if (entry.successInState >= THRESHOLD_NEW_TO_LIGHT) {
          entry.state = S.LIGHT
          entry.successInState = 0
          entry.errorCountBefore = entry.errorCountAfter || 0
          entry.errorCountAfter = 0
        }
        break

      case S.LIGHT:
        if (entry.successInState >= THRESHOLD_LIGHT_TO_CANARY) {
          entry.state = S.CANARY
          entry.successInState = 0
          entry.errorCountBefore = entry.errorCountAfter || 0
          entry.errorCountAfter = 0
        }
        break

      case S.CANARY:
        if (outcome?.hasError && entry.errorCountAfter >= 3) {
          const baseline = (entry.errorCountBefore || 0) / Math.max(entry.callCount - entry.errorCountAfter, 1)
          const current = entry.errorCountAfter / Math.max(entry.successInState + entry.errorCountAfter, 1)
          if (current > baseline * 2 || baseline === 0) {
            entry.state = S.PROTECTED
            entry.successInState = 0
            entry.stateChangedAt = nowISO()
            this._dirty = true
            console.error(`[latent-tools] ROLLBACK: "${entry.name}" canary→protected (error rate spike)`)
            break
          }
        }
        if (entry.avgInterval && entry.lastCalledRound &&
            (this._round - entry.lastCalledRound) > entry.avgInterval * 3 &&
            entry.callCount >= 5) {
          console.error(`[latent-tools] WARN: "${entry.name}" unused for 3x avg interval since nuke — review recommended`)
        }
        if (entry.successInState >= THRESHOLD_CANARY_TO_NUKED) {
          entry.state = S.NUKED
          entry.stateChangedAt = nowISO()
        }
        break

      case S.PROTECTED:
        if (daysBetween(entry.stateChangedAt, nowISO()) > PROTECTED_TTL_DAYS) {
          entry.state = S.LIGHT
          entry.successInState = 0
          entry.stateChangedAt = nowISO()
          console.error(`[latent-tools] RETEST: "${entry.name}" protected TTL expired, back to light`)
        }
        break

      case S.NUKED:
        break
    }

    if (entry.state !== prev) {
      entry.stateChangedAt = nowISO()
      this._dirty = true
    }
  }

  _extractOutcomes(messages) {
    const outcomes = new Map()
    if (!Array.isArray(messages)) return outcomes
    const ERROR_RE = /error|failed|missing|invalid|required|unknown.param|exception|(?:^|\b)4[02][02]\b/i

    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use' && block.name) {
            const entry = outcomes.get(block.name) || { callCount: 0, hasError: false }
            entry.callCount++
            outcomes.set(block.name, entry)
          }
        }
      }
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_result' && block.is_error) {
            const name = this._findToolName(messages, block.tool_use_id)
            if (name) {
              const entry = outcomes.get(name) || { callCount: 0, hasError: false }
              entry.hasError = true
              outcomes.set(name, entry)
            }
          }
          if (block.type === 'tool_result' && !block.is_error) {
            const content = typeof block.content === 'string' ? block.content :
              Array.isArray(block.content) ? block.content.map(c => c.text || '').join('') : ''
            if (content.length < 2000 && ERROR_RE.test(content)) {
              const name = this._findToolName(messages, block.tool_use_id)
              if (name) {
                const entry = outcomes.get(name) || { callCount: 0, hasError: false }
                entry.hasError = true
                outcomes.set(name, entry)
              }
            }
          }
        }
      }
    }
    return outcomes
  }

  _findToolName(messages, toolUseId) {
    if (!toolUseId) return null
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use' && block.id === toolUseId) return block.name
        }
      }
    }
    return null
  }

  getStats() {
    const state = this._load()
    const tools = Object.values(state.tools)
    return {
      total: tools.length,
      byState: {
        [S.NEW]: tools.filter(t => t.state === S.NEW).length,
        [S.LIGHT]: tools.filter(t => t.state === S.LIGHT).length,
        [S.CANARY]: tools.filter(t => t.state === S.CANARY).length,
        [S.NUKED]: tools.filter(t => t.state === S.NUKED).length,
        [S.PROTECTED]: tools.filter(t => t.state === S.PROTECTED).length,
      },
      seeded: tools.filter(t => t.seeded).length,
      learned: tools.filter(t => !t.seeded && t.state === S.NUKED).length,
      denylisted: tools.filter(t => t.denylisted).length,
    }
  }
}
