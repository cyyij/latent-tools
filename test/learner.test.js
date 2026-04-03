import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ToolLearner } from '../lib/learner.js'

describe('ToolLearner', () => {
  let learner

  beforeEach(() => {
    process.env.LATENT_TOOLS_LEARNING_FILE = `/tmp/latent-tools-test-${Date.now()}.json`
    learner = new ToolLearner()
  })

  it('seeds known tools as nuked', () => {
    const tools = [
      { name: 'Read', description: 'Read a file from disk', input_schema: { type: 'object', properties: { file_path: { type: 'string', description: 'Path to the file' } } } }
    ]
    const result = learner.processRequest(tools, [], null)
    assert.equal(result.nukedCount, 1)
    assert.equal(result.fullCount, 0)
    assert.equal(tools[0].description, undefined)
  })

  it('starts unknown tools as NEW (no compression)', () => {
    const tools = [
      { name: 'mcp__custom__do_thing', description: 'Does a custom thing', input_schema: { type: 'object', properties: {} } }
    ]
    const result = learner.processRequest(tools, [], null)
    assert.equal(result.fullCount, 1)
    assert.equal(result.nukedCount, 0)
    assert.equal(tools[0].description, 'Does a custom thing')
  })

  it('promotes NEW → LIGHT after successful call', () => {
    const tools = [
      { name: 'mcp__custom__do_thing', description: 'Does a thing. More details here about usage.', input_schema: { type: 'object', properties: {} } }
    ]
    learner.processRequest(tools, [], null)

    const tools2 = [
      { name: 'mcp__custom__do_thing', description: 'Does a thing. More details here about usage.', input_schema: { type: 'object', properties: {} } }
    ]
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'mcp__custom__do_thing', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] }
    ]
    const result = learner.processRequest(tools2, messages, null)
    assert.equal(result.lightCount, 1)
    assert.equal(tools2[0].description, 'Does a thing.')
  })

  it('denylists destructive tool names', () => {
    const tools = [
      { name: 'delete_everything', description: 'Deletes all data', input_schema: { type: 'object', properties: {} } }
    ]
    learner.processRequest(tools, [], null)
    const stats = learner.getStats()
    assert.equal(stats.denylisted, 1)
  })

  it('recognizes known MCP prefixes as seeded', () => {
    const tools = [
      { name: 'mcp__github__get_file_contents', description: 'Get file from repo', input_schema: { type: 'object', properties: {} } }
    ]
    const result = learner.processRequest(tools, [], null)
    assert.equal(result.nukedCount, 1)
  })

  it('demotes learned nuked tools on model version change', () => {
    const tools = [{ name: 'mcp__custom__x', description: 'X tool', input_schema: { type: 'object', properties: {} } }]

    // Manually get it to nuked state by repeated successful calls
    const successMsgs = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'mcp__custom__x', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] }
    ]
    // NEW → LIGHT (1 success)
    learner.processRequest([{...tools[0]}], [], 'model-v1')
    learner.processRequest([{...tools[0]}], successMsgs, 'model-v1')
    // LIGHT → CANARY (3 successes)
    for (let i = 0; i < 3; i++) learner.processRequest([{...tools[0]}], successMsgs, 'model-v1')
    // CANARY → NUKED (3 successes)
    for (let i = 0; i < 3; i++) learner.processRequest([{...tools[0]}], successMsgs, 'model-v1')

    // Now change model version — should demote learned tools
    const result = learner.processRequest([{...tools[0]}], [], 'model-v2')
    assert.equal(result.lightCount, 1, 'learned nuked tool should be demoted to light on model change')
  })
})
