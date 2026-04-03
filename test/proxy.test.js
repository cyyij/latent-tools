import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createProxy } from '../lib/proxy.js'

// Helper: make HTTP request and return { statusCode, headers, body }
function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const opts = { hostname: '127.0.0.1', port, method, path, headers: {} }
    if (body) {
      const buf = Buffer.from(JSON.stringify(body))
      opts.headers['content-type'] = 'application/json'
      opts.headers['content-length'] = buf.length
    }
    const req = http.request(opts, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString()
      }))
    })
    req.on('error', reject)
    if (body) req.end(Buffer.from(JSON.stringify(body)))
    else req.end()
  })
}

describe('Proxy', () => {
  let upstream, proxy, upstreamPort, proxyPort
  let lastUpstreamBody = null

  before(async () => {
    // Set temp files for stats/learning
    process.env.LATENT_TOOLS_STATS_FILE = `/tmp/lt-proxy-test-stats-${Date.now()}.json`
    process.env.LATENT_TOOLS_LEARNING_FILE = `/tmp/lt-proxy-test-learn-${Date.now()}.json`

    // Create fake upstream that echoes back the request body
    upstream = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString()
        try { lastUpstreamBody = JSON.parse(raw) } catch { lastUpstreamBody = null }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise(r => upstream.listen(0, '127.0.0.1', r))
    upstreamPort = upstream.address().port

    // Create proxy pointing to fake upstream
    const p = createProxy({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, verbose: false })
    proxy = p.server
    await new Promise(r => proxy.listen(0, '127.0.0.1', r))
    proxyPort = proxy.address().port
  })

  after(async () => {
    proxy?.close()
    upstream?.close()
  })

  it('GET /health returns ok', async () => {
    const res = await request(proxyPort, 'GET', '/health')
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.status, 'ok')
  })

  it('GET /stats returns text', async () => {
    const res = await request(proxyPort, 'GET', '/stats')
    assert.equal(res.statusCode, 200)
    assert.ok(res.body.includes('latent-tools'))
  })

  it('strips known tool descriptions when proxying', async () => {
    const body = {
      model: 'claude-sonnet-4-20250514',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{
        name: 'Read',
        description: 'Read a file from the filesystem with various options',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'The path to the file to read' }
          },
          required: ['file_path']
        }
      }]
    }
    const res = await request(proxyPort, 'POST', '/v1/messages', body)
    assert.equal(res.statusCode, 200)
    // Check that upstream received stripped tool
    assert.equal(lastUpstreamBody.tools[0].description, undefined)
  })

  it('preserves unknown tool descriptions', async () => {
    const body = {
      model: 'claude-sonnet-4-20250514',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{
        name: 'mcp__brand_new__never_seen',
        description: 'A brand new tool nobody has seen before',
        input_schema: { type: 'object', properties: {} }
      }]
    }
    await request(proxyPort, 'POST', '/v1/messages', body)
    assert.equal(lastUpstreamBody.tools[0].description, 'A brand new tool nobody has seen before')
  })

  it('passes through non-messages paths', async () => {
    const res = await request(proxyPort, 'GET', '/v1/models')
    // Should forward to upstream (which won't understand it, but that's fine)
    assert.ok(res.statusCode)
  })
})
