// proxy.js — Minimal HTTP proxy for tool schema compression
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import * as fzstd from 'fzstd'
import { ToolLearner } from './learner.js'
import { recordPersistentRequest, getPersistentStats } from './stats.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'))

const MAX_BODY = 50 * 1024 * 1024 // 50MB

function buildUpstreamUrl(reqPath, base) {
  const parsed = new URL(base)
  const basePath = parsed.pathname.replace(/\/+$/, '')
  const qIdx = reqPath.indexOf('?')
  if (qIdx !== -1) {
    parsed.pathname = basePath + reqPath.substring(0, qIdx)
    parsed.search = reqPath.substring(qIdx)
  } else {
    parsed.pathname = basePath + reqPath
  }
  return parsed
}

function fmt(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K'
  return String(n)
}

export function createProxy({ port = 0, upstream = 'https://api.anthropic.com', verbose = false } = {}) {
  const learner = new ToolLearner()
  const log = verbose ? (msg) => process.stderr.write(msg + '\n') : () => {}

  function forwardRequest(method, upstreamUrl, headers, body, res) {
    const mod = upstreamUrl.protocol === 'https:' ? https : http
    const opts = {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port,
      path: upstreamUrl.pathname + upstreamUrl.search,
      method,
      headers,
    }

    const uReq = mod.request(opts, (uRes) => {
      res.writeHead(uRes.statusCode, uRes.headers)
      uRes.pipe(res)
      uRes.on('error', (err) => {
        log(`[latent-tools] response stream error: ${err.code || ''} ${err.message}`)
        res.destroy()
      })
    })

    uReq.on('error', (err) => {
      log(`[latent-tools] upstream error: ${err.code || ''} ${err.message}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
      }
      res.end(JSON.stringify({ error: 'upstream_error', message: err.message }))
    })

    res.on('error', (err) => {
      log(`[latent-tools] client disconnect: ${err.code || ''} ${err.message}`)
      uReq.destroy()
    })

    if (body) uReq.end(body)
    else uReq.end()
  }

  function pipeRequest(req, res, upstreamUrl, prefixChunks) {
    const mod = upstreamUrl.protocol === 'https:' ? https : http
    const headers = { ...req.headers }
    delete headers.host

    const opts = {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port,
      path: upstreamUrl.pathname + upstreamUrl.search,
      method: req.method,
      headers,
    }

    const uReq = mod.request(opts, (uRes) => {
      res.writeHead(uRes.statusCode, uRes.headers)
      uRes.pipe(res)
    })

    uReq.on('error', (err) => {
      log(`[latent-tools] upstream error: ${err.code || ''} ${err.message}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
      }
      res.end(JSON.stringify({ error: 'upstream_error', message: err.message }))
    })

    if (prefixChunks) {
      for (const chunk of prefixChunks) uReq.write(chunk)
    }
    req.pipe(uReq)
  }

  const server = http.createServer(async (req, res) => {
    // --- Health check ---
    if (req.url === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const body = JSON.stringify({ status: 'ok', version: pkg.version })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      return res.end(req.method === 'HEAD' ? undefined : body)
    }

    // --- Stats endpoint ---
    if (req.url === '/stats' && req.method === 'GET') {
      const s = getPersistentStats()
      const l = s.lifetime
      const t = s.today
      const ls = learner.getStats()
      const out = [
        '=== latent-tools token savings ===',
        '',
        `lifetime (${l.requests} requests):`,
        `  seed tokens saved    : ${fmt(l.seedTokensSaved || 0)} tokens`,
        `  learned tokens saved : ${fmt(l.learnedTokensSaved || 0)} tokens`,
        `  total                : ${fmt(l.tokensSaved || 0)} tokens`,
        '',
        `today (${t.date || 'n/a'}, ${t.requests} requests):`,
        `  seed tokens saved    : ${fmt(t.seedTokensSaved || 0)} tokens`,
        `  learned tokens saved : ${fmt(t.learnedTokensSaved || 0)} tokens`,
        `  total                : ${fmt(t.tokensSaved || 0)} tokens`,
        '',
        `tool states: ${ls.total} tracked`,
        `  nuked: ${ls.byState.nuked} (${ls.seeded} seed + ${ls.learned} learned)`,
        `  light: ${ls.byState.light}  canary: ${ls.byState.canary}`,
        `  protected: ${ls.byState.protected}  new: ${ls.byState.new}`,
        `  denylisted: ${ls.denylisted}`,
      ].join('\n')
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      return res.end(out)
    }

    // --- Non-messages paths: pipe through unchanged ---
    const upstreamUrl = buildUpstreamUrl(req.url, upstream)

    if (req.url !== '/v1/messages' || req.method !== 'POST') {
      return pipeRequest(req, res, upstreamUrl)
    }

    // --- POST /v1/messages: buffer, decompress, compress tools, forward ---
    const chunks = []
    let size = 0
    let overflow = false

    for await (const chunk of req) {
      size += chunk.length
      chunks.push(chunk)
      if (size > MAX_BODY) {
        overflow = true
        break
      }
    }

    if (overflow) {
      log('[latent-tools] passthrough (body too large)')
      return pipeRequest(req, res, upstreamUrl, chunks)
    }

    const rawBody = Buffer.concat(chunks)
    const headers = { ...req.headers }
    delete headers.host

    // 解壓縮 request body
    const encoding = (req.headers['content-encoding'] || '').toLowerCase()
    let textBody
    let decompressed = false
    try {
      if (encoding === 'gzip') {
        textBody = zlib.gunzipSync(rawBody)
        decompressed = true
      } else if (encoding === 'deflate') {
        textBody = zlib.inflateSync(rawBody)
        decompressed = true
      } else if (encoding === 'br') {
        textBody = zlib.brotliDecompressSync(rawBody)
        decompressed = true
      } else if (encoding === 'zstd') {
        textBody = Buffer.from(fzstd.decompress(new Uint8Array(rawBody)))
        decompressed = true
      } else if (encoding && encoding !== 'identity') {
        log(`[latent-tools] passthrough (unsupported encoding: ${encoding})`)
        forwardRequest(req.method, upstreamUrl, headers, rawBody, res)
        return
      } else {
        textBody = rawBody
      }
    } catch {
      log('[latent-tools] passthrough (decompression failed)')
      forwardRequest(req.method, upstreamUrl, headers, rawBody, res)
      return
    }

    let finalBody
    try {
      const parsed = JSON.parse(textBody.toString('utf-8'))

      // 工具 schema 壓縮
      if (parsed.tools?.length) {
        const model = parsed.model || null
        const toolStats = learner.processRequest(parsed.tools, parsed.messages, model)

        if (verbose && toolStats.saved > 0) {
          log(`[latent-tools] ${toolStats.toolCount} tools (${toolStats.nukedCount} nuked, ${toolStats.lightCount} light, ${toolStats.fullCount} full), ${toolStats.saved} tokens saved`)
        }

        recordPersistentRequest({
          saved: toolStats.saved,
          seededCount: toolStats.seededCount,
          learnedCount: toolStats.learnedCount,
        })
      }

      finalBody = Buffer.from(JSON.stringify(parsed), 'utf-8')
    } catch (err) {
      log(`[latent-tools] passthrough (parse error): ${err.message}`)
      finalBody = rawBody
    }

    // 送未壓縮版本，content-length 準確
    if (decompressed) delete headers['content-encoding']
    headers['content-length'] = Buffer.byteLength(finalBody)
    delete headers['transfer-encoding']

    forwardRequest(req.method, upstreamUrl, headers, finalBody, res)
  })

  return { server, config: { port, upstream, verbose } }
}
