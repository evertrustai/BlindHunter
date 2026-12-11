import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { SocketStream } from '@fastify/websocket'
import { spawnTerminal } from '../terminal/pty.js'
import { resolveShellKind } from '../tools/shell.js'
import { loadSettings } from '../config/store.js'
import { hostAllowed, originAllowed } from '../security/loopback.js'
import { setKey } from '../auth/claude.js'
import { upsertClaudeProvider } from './auth.js'

/** The one allowlisted managed command (not an arbitrary shell string). */
const CMD_SETUP_TOKEN = 'claude-setup-token'
// Strip ANSI/OSC escape sequences so the token/prompt can be matched in the raw PTY stream.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
// A Claude OAuth subscription token (sk-ant-oat01-…) printed by `claude setup-token`. Matched
// against the RAW stream (not ANSI-stripped) so the trailing escape/color-reset bounds the
// token — stripping ANSI first merges it with the following word (e.g. "…QAAStore"). The
// trailing lookahead requires a non-token char to have arrived, so a token split across chunks
// isn't captured half-formed; the high minimum length rejects a stray fragment.
const TOKEN_RE = /sk-ant-oat01-[A-Za-z0-9_-]{40,}(?=[^A-Za-z0-9_-])/
// The OAuth authorization URL that `claude setup-token` prints ("Opening browser to sign in…"
// / "Browser didn't open? Use the url below"). The CLI's own browser auto-open is unreliable
// (it silently fails on many Windows setups), so we lift this URL out of the PTY stream and
// hand it to the UI as a clickable link — the user never has to see the terminal. Matched
// against the RAW buffer and bounded by a trailing control/quote/backslash char (the ANSI
// reset or OSC terminator), so a URL split across chunks isn't captured half-formed.
const AUTH_URL_RE =
  /https:\/\/(?:[a-z0-9-]+\.)*(?:claude\.com|claude\.ai|anthropic\.com)\/[^\s\x00-\x1f\x7f'"\\]+(?=[\s\x00-\x1f\x7f'"\\])/i

type WsSocket = SocketStream['socket']

/** Send a structured control frame to the client as a BINARY message, so it's unambiguously
 * distinct from raw PTY output (which is sent as text and written straight into xterm). */
function sendCtrl(ws: WsSocket, obj: Record<string, unknown>): void {
  try {
    ws.send(Buffer.from(JSON.stringify(obj)))
  } catch {
    /* socket gone */
  }
}

/** Store a captured token and register the subscription provider; report into the terminal. */
async function storeToken(ws: WsSocket, token: string): Promise<void> {
  try {
    const r = await setKey(token)
    if (r.ok) {
      await upsertClaudeProvider()
      ws.send('\r\n\x1b[32m[BlindHunter] Token captured — Claude subscription connected. You can close this terminal.\x1b[0m\r\n')
      sendCtrl(ws, { t: 'connected' })
    } else {
      ws.send(`\r\n\x1b[31m[BlindHunter] Could not store the token: ${r.error ?? 'unknown error'}\x1b[0m\r\n`)
      sendCtrl(ws, { t: 'error', message: r.error ?? 'Could not store the token.' })
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    try {
      ws.send(`\r\n\x1b[31m[BlindHunter] ${message}\x1b[0m\r\n`)
    } catch {
      /* socket gone */
    }
    sendCtrl(ws, { t: 'error', message })
  }
}

/**
 * Interactive terminal over a WebSocket: one socket = one PTY-backed shell (a terminal tab).
 * Client → server messages are JSON: {t:'i',d} for keystrokes, {t:'r',c,r} to resize.
 * Server → client frames are raw PTY output the client writes straight into xterm.
 *
 * With ?cmd=claude-setup-token the shell auto-runs `claude setup-token` (Claude's own
 * long-lived-token flow) and the server watches the output for the resulting token, storing
 * it and connecting the subscription automatically — so the user only clicks Authorize.
 */
export async function terminalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/terminal/ws', { websocket: true }, async (conn: SocketStream, req: FastifyRequest) => {
    const ws = conn.socket
    // The upgrade is a GET, so the global CSRF (mutation-only) hook doesn't cover it. Re-check
    // host + origin here so a foreign page can't open a shell via DNS-rebinding.
    if (!hostAllowed(req.headers.host) || (req.headers.origin && !originAllowed(req.headers.origin))) {
      try {
        ws.close(1008, 'forbidden')
      } catch {
        /* already closing */
      }
      return
    }

    const q = req.query as { cwd?: string; cols?: string; rows?: string; cmd?: string }
    const setupMode = q.cmd === CMD_SETUP_TOKEN
    const settings = await loadSettings()
    const kind = resolveShellKind(settings.agentEnvironment, settings.terminalShell)

    let term
    try {
      // setup-token runs at a fixed wide width (and ignores client resizes, below) so the
      // ~110-char token prints on one line — a narrow/hidden terminal would reflow it across
      // lines and break the server-side capture.
      term = setupMode
        ? spawnTerminal(kind, q.cwd || '', 512, 40)
        : spawnTerminal(kind, q.cwd || '', Number(q.cols) || 80, Number(q.rows) || 24)
    } catch (e) {
      try {
        ws.send(`\r\n\x1b[31mCould not start a shell: ${e instanceof Error ? e.message : String(e)}\x1b[0m\r\n`)
        ws.close()
      } catch {
        /* ignore */
      }
      return
    }

    // setup-token mode: once the shell shows a prompt, type the command; then watch for the token.
    let capBuf = ''
    let captured = false
    let sentUrl = false
    let typed = !setupMode
    const typeCmd = () => {
      if (typed) return
      typed = true
      try {
        term.write('claude setup-token\r')
      } catch {
        /* ignore */
      }
    }
    const typeTimer = setupMode ? setTimeout(typeCmd, 2500) : undefined

    term.onData((d) => {
      try {
        ws.send(d)
      } catch {
        /* socket gone */
      }
      if (!setupMode) return
      capBuf += d
      if (capBuf.length > 60000) capBuf = capBuf.slice(-10000)
      const clean = capBuf.replace(ANSI, '')
      if (!typed && /[>$#]\s*$/.test(clean)) {
        if (typeTimer) clearTimeout(typeTimer)
        typeCmd()
      }
      // Surface the authorization URL as soon as the CLI prints it, so the UI can offer a
      // reliable click-through link regardless of whether the CLI managed to open a browser.
      if (!sentUrl) {
        const um = capBuf.match(AUTH_URL_RE)
        if (um) {
          sentUrl = true
          sendCtrl(ws, { t: 'auth_url', url: um[0] })
        }
      }
      if (!captured) {
        // Match the RAW buffer (not `clean`): the ANSI reset after the token is the boundary.
        const m = capBuf.match(TOKEN_RE)
        if (m) {
          captured = true
          void storeToken(ws, m[0])
        }
      }
    })
    term.onExit(() => {
      try {
        ws.close()
      } catch {
        /* already closed */
      }
    })

    ws.on('message', (raw: Buffer) => {
      let msg: { t?: string; d?: string; c?: number; r?: number }
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.t === 'i' && typeof msg.d === 'string') term.write(msg.d)
      // Ignore client resizes in setup-token mode — the PTY stays at its fixed wide width so
      // the token never wraps (see spawn above).
      else if (msg.t === 'r' && !setupMode) term.resize(Math.max(1, Number(msg.c) || 80), Math.max(1, Number(msg.r) || 24))
    })

    const stop = () => {
      if (typeTimer) clearTimeout(typeTimer)
      try {
        term.kill()
      } catch {
        /* already gone */
      }
    }
    ws.on('close', stop)
    ws.on('error', stop)
  })
}
