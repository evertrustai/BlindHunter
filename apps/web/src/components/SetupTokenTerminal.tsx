import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

/**
 * A small embedded terminal that runs `claude setup-token` (via the terminal WS in
 * cmd=claude-setup-token mode). The server auto-runs the command, opens the browser, and
 * watches the output for the resulting token — so the user only clicks Authorize. The
 * terminal is interactive, so the user can also paste the code if Claude prompts for it.
 */
export function SetupTokenTerminal({
  onAuthUrl,
  onConnected,
  onError,
}: {
  onAuthUrl?: (url: string) => void
  onConnected?: () => void
  onError?: (message: string) => void
} = {}) {
  const hostRef = useRef<HTMLDivElement>(null)
  // Keep the latest callbacks in a ref — the socket is wired once (empty deps) but must call
  // through to whatever the parent currently passes.
  const cbRef = useRef({ onAuthUrl, onConnected, onError })
  cbRef.current = { onAuthUrl, onConnected, onError }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      theme: { background: '#0c0d10', foreground: '#d7d7db', cursor: '#e6b450', selectionBackground: '#2a3a55' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    try {
      fit.fit()
    } catch {
      /* not sized yet */
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}/api/terminal/ws?cmd=claude-setup-token&cols=${term.cols}&rows=${term.rows}`)
    // Control frames (auth URL, connected, error) arrive as BINARY; raw PTY output as text.
    ws.binaryType = 'arraybuffer'
    const send = (m: Record<string, unknown>) => {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m))
      } catch {
        /* not ready */
      }
    }
    ws.onopen = () => {
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
      send({ t: 'r', c: term.cols, r: term.rows })
      term.focus()
    }
    ws.onmessage = (e) => {
      // Raw PTY output (text) goes straight to xterm; binary frames are structured control
      // messages from the server (the lifted authorization URL, connected, or an error).
      if (typeof e.data === 'string') {
        term.write(e.data)
        return
      }
      try {
        const msg = JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer)) as {
          t?: string
          url?: string
          message?: string
        }
        if (msg.t === 'auth_url' && msg.url) cbRef.current.onAuthUrl?.(msg.url)
        else if (msg.t === 'connected') cbRef.current.onConnected?.()
        else if (msg.t === 'error') cbRef.current.onError?.(msg.message ?? 'Could not connect.')
      } catch {
        /* ignore malformed control frame */
      }
    }
    ws.onclose = () => term.write('\r\n\x1b[90m[session ended]\x1b[0m\r\n')
    const sub = term.onData((d) => send({ t: 'i', d }))
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
        send({ t: 'r', c: term.cols, r: term.rows })
      } catch {
        /* ignore */
      }
    })
    ro.observe(host)

    return () => {
      ro.disconnect()
      sub.dispose()
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      term.dispose()
    }
  }, [])

  return <div ref={hostRef} className="setup-term" />
}
