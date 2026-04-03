#!/usr/bin/env node
import { createProxy } from '../lib/proxy.js'

const args = process.argv.slice(2)

if (args.includes('--help') || args.includes('-h')) {
  console.log(`latent-tools — adaptive tool schema compression proxy

Usage: latent-tools [options]

Options:
  --port, -p <port>        Port to listen on (default: 7778)
  --upstream, -u <url>     Upstream API URL (default: https://api.anthropic.com)
  --verbose, -v            Enable request logging
  --help, -h               Show this help message
  --version                Show version

Environment:
  ANTHROPIC_BASE_URL       Set to http://localhost:<port> in your Claude Code config
  LATENT_TOOLS_LEARNING_FILE  Path to learning state file (default: ~/.latent-tools/state.json)
  LATENT_TOOLS_STATS_FILE     Path to stats file (default: ~/.latent-tools/stats.json)

Quick start:
  latent-tools                                    # Start proxy on :7778
  ANTHROPIC_BASE_URL=http://localhost:7778 claude  # Point Claude Code to proxy
`)
  process.exit(0)
}

if (args.includes('--version')) {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))
  console.log(pkg.version)
  process.exit(0)
}

function flag(name, short) {
  const i = args.findIndex(a => a === `--${name}` || (short && a === `-${short}`))
  if (i === -1) return undefined
  return args[i + 1]
}

const port = parseInt(flag('port', 'p') || '7778', 10)
const upstream = flag('upstream', 'u') || 'https://api.anthropic.com'
const verbose = args.includes('--verbose') || args.includes('-v')

const { server } = createProxy({ port, upstream, verbose })

server.listen(port, () => {
  console.error(`[latent-tools] listening on http://localhost:${port}`)
  console.error(`[latent-tools] upstream: ${upstream}`)
  console.error(`[latent-tools] Set ANTHROPIC_BASE_URL=http://localhost:${port}`)
})
