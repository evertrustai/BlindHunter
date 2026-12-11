import { useEffect, useState } from 'react'
import { Sidebar } from './components/Sidebar'
import { ConsoleView } from './views/ConsoleView'
import { ChatView } from './views/ChatView'
import { BrowserPanel } from './components/BrowserPanel'
import { FileViewerPanel, fileKey, type OpenFile } from './components/FileViewerPanel'
import { SettingsView } from './views/SettingsView'
import { AgentsManager } from './components/AgentsManager'
import { TerminalPanel } from './components/TerminalPanel'
import { BypassModal } from './components/Modal'
import { api } from './lib/api'
import { applyLanguage, applyTheme } from './lib/appearance'
import type { SettingsTabId } from './lib/commands'
import type { Agent, Group, ModelRef, Session } from './lib/api'

type View = 'console' | 'chat' | 'settings'

/** localStorage helpers that no-op safely (private mode / disabled storage). */
function loadLS(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function saveLS(key: string, val: string | null): void {
  try {
    if (val === null) localStorage.removeItem(key)
    else localStorage.setItem(key, val)
  } catch {
    // storage unavailable — ignore
  }
}

/** Workspaces the user has already accepted Bypass/Full-access for (per path). */
const BYPASS_ACK_KEY = 'bh.bypassAcked'
function bypassAcked(ws: string): boolean {
  try {
    return (JSON.parse(loadLS(BYPASS_ACK_KEY) ?? '[]') as string[]).includes(ws)
  } catch {
    return false
  }
}
function recordBypassAck(ws: string): void {
  try {
    const set = new Set(JSON.parse(loadLS(BYPASS_ACK_KEY) ?? '[]') as string[])
    set.add(ws)
    saveLS(BYPASS_ACK_KEY, JSON.stringify([...set]))
  } catch {
    // ignore
  }
}

export function App() {
  const [view, setView] = useState<View>('console')
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('general')
  const [agents, setAgents] = useState<Agent[]>([])
  const [agentsView, setAgentsView] = useState<'agent' | 'subagent' | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  // Interactive terminal side panel (toggled from the composer's terminal button).
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [termWidth, setTermWidth] = useState<number>(() => {
    const n = Number(loadLS('bh.termWidth'))
    return n >= 320 && n <= 2000 ? n : 480
  })
  useEffect(() => saveLS('bh.termWidth', String(termWidth)), [termWidth])
  // In-app browser side panel (toggled from the composer's 🌐 button).
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browserWidth, setBrowserWidth] = useState<number>(() => {
    const n = Number(loadLS('bh.browserWidth'))
    return n >= 340 && n <= 2400 ? n : 620
  })
  useEffect(() => saveLS('bh.browserWidth', String(browserWidth)), [browserWidth])
  // File viewer side panel — opened by clicking a file the agent wrote/read in chat.
  const [openFiles, setOpenFiles] = useState<OpenFile[]>([])
  const [activeFile, setActiveFile] = useState<string | null>(null)
  const [fileWidth, setFileWidth] = useState<number>(() => {
    const n = Number(loadLS('bh.fileWidth'))
    return n >= 360 && n <= 2400 ? n : 640
  })
  useEffect(() => saveLS('bh.fileWidth', String(fileWidth)), [fileWidth])

  /** Open a file (from a chat tool) in the viewer panel, de-duping already-open tabs. */
  function openFile(filePath: string, cwd: string) {
    const f: OpenFile = { path: filePath, cwd }
    const key = fileKey(f)
    setOpenFiles((list) => (list.some((x) => fileKey(x) === key) ? list : [...list, f]))
    setActiveFile(key)
  }
  function closeFile(key: string) {
    setOpenFiles((list) => {
      const rest = list.filter((x) => fileKey(x) !== key)
      setActiveFile((a) => (a !== key ? a : rest.length ? fileKey(rest[rest.length - 1]) : null))
      return rest
    })
  }
  const [models, setModels] = useState<ModelRef[]>([])
  // Console selections persist across refresh/restart. Sessions keep their OWN
  // workspace (stored server-side), so this is only the default for new sessions.
  const [selectedModel, setSelectedModel] = useState<string | null>(() => loadLS('bh.model'))
  const [workspace, setWorkspace] = useState<string | null>(() => loadLS('bh.workspace'))
  const [session, setSession] = useState<Session | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [pendingImages, setPendingImages] = useState<string[] | undefined>(undefined)
  const [sessions, setSessions] = useState<Session[]>([])
  const [groups, setGroups] = useState<Group[]>([])
  // Permission is seeded from the Settings › Permissions default (below); the
  // composer picker overrides it per session (in-memory, not persisted).
  const [permission, setPermission] = useState('auto')
  const [effort, setEffort] = useState(() => loadLS('bh.effort') ?? 'high')
  // When switching a workspace to Bypass for the first time, hold the pending
  // workspace here to show the confirmation modal ({ ws } | null).
  const [bypassAsk, setBypassAsk] = useState<{ ws: string | null } | null>(null)

  useEffect(() => saveLS('bh.workspace', workspace), [workspace])
  useEffect(() => saveLS('bh.model', selectedModel), [selectedModel])
  useEffect(() => saveLS('bh.effort', effort), [effort])

  async function loadModels() {
    try {
      const m = await api.getModels()
      setModels(m)
      // Precedence: the current/persisted selection if still valid, else the configured
      // default model, else the first available model. (QA-19)
      const configuredDefault = await api
        .getSettings()
        .then((s) => s.defaultModel)
        .catch(() => undefined)
      setSelectedModel((cur) => {
        if (cur && m.some((x) => x.ref === cur)) return cur
        if (configuredDefault && m.some((x) => x.ref === configuredDefault)) return configuredDefault
        return m[0]?.ref ?? null
      })
    } catch {
      // server not up yet
    }
  }

  async function loadSessions() {
    try {
      setSessions(await api.getSessions())
    } catch {
      // ignore
    }
  }

  async function loadGroups() {
    try {
      setGroups(await api.getGroups())
    } catch {
      // ignore
    }
  }

  async function loadAgents() {
    try {
      setAgents(await api.getAgents())
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    void loadModels()
    void loadSessions()
    void loadGroups()
    void loadAgents()
    // Apply the persisted theme + language app-wide on startup.
    void api
      .getSettings()
      .then((s) => {
        applyTheme(s.theme)
        applyLanguage(s.language)
        setPermission(s.defaultPermission ?? 'auto')
      })
      .catch(() => {
        // server not up — keep the default dark theme
      })
  }, [])

  // Keep the sidebar's per-session run indicators (the yellow dot) fresh, so a run
  // progressing or finishing in the background shows up even while viewing another
  // session. Cheap local poll; `running` changes don't reorder the list.
  useEffect(() => {
    const t = window.setInterval(() => {
      api.getSessions().then(setSessions).catch(() => {})
    }, 3000)
    return () => window.clearInterval(t)
  }, [])

  async function pinSession(s: Session, pinned: boolean) {
    await api.updateSession(s.id, { pinned })
    await loadSessions()
  }
  async function renameSession(s: Session, title: string) {
    await api.updateSession(s.id, { title })
    await loadSessions()
  }
  async function moveSession(s: Session, groupId: string | null) {
    await api.updateSession(s.id, { groupId })
    await loadSessions()
  }
  async function removeSession(s: Session) {
    await api.deleteSession(s.id)
    if (session?.id === s.id) {
      setSession(null)
      setView('console')
    }
    await loadSessions()
  }
  async function makeGroup(name: string): Promise<Group> {
    const g = await api.createGroup(name)
    await loadGroups()
    return g
  }
  async function renameGroupH(id: string, name: string) {
    await api.renameGroup(id, name)
    await loadGroups()
  }
  async function removeGroup(id: string) {
    await api.deleteGroup(id)
    await Promise.all([loadGroups(), loadSessions()])
  }

  async function handleSend(prompt: string, images?: string[]) {
    if (!workspace || !selectedModel) return
    // No title — the backend auto-names the session from the first prompt.
    const s = await api.createSession({ workspace, model: selectedModel })
    setSession(s)
    setPending(prompt)
    setPendingImages(images)
    setView('chat')
    void loadSessions()
  }

  function newSession() {
    setSession(null)
    setPending(null)
    setView('console')
    void loadSessions()
  }

  function openSession(s: Session) {
    setSession(s)
    setPending(null)
    setView('chat')
  }

  /** Jump to Settings, optionally on a specific tab — used by the sidebar and "/" commands. */
  function openSettings(tab: SettingsTabId = 'general') {
    setSettingsTab(tab)
    setView('settings')
  }

  /**
   * Permission changes flow through here. Switching to Bypass (Full access) prompts
   * a one-time confirmation per workspace; every other change applies immediately.
   */
  function requestPermission(id: string) {
    if (id === 'bypass') {
      const ws = view === 'chat' && session ? session.workspace : workspace
      if (!ws || !bypassAcked(ws)) {
        setBypassAsk({ ws: ws ?? null })
        return
      }
    }
    setPermission(id)
  }
  function confirmBypass() {
    if (bypassAsk?.ws) recordBypassAck(bypassAsk.ws)
    setPermission('bypass')
    setBypassAsk(null)
  }

  /** Pick a folder and open a fresh session in it (the "+" next to Workspaces). */
  async function addWorkspace() {
    try {
      const { path } = await api.pickFolder()
      if (!path) return
      setWorkspace(path)
      newSession()
    } catch {
      // dialog unavailable — ignore
    }
  }

  // The terminal opens in the active session's workspace, or the console's selected one.
  const termCwd = view === 'chat' && session ? session.workspace : workspace

  // Grid columns: sidebar? · main · file? · browser? · terminal? (right-docked panels).
  const fileViewerOpen = openFiles.length > 0
  const gridCols =
    fileViewerOpen || browserOpen || terminalOpen
      ? [
          sidebarCollapsed ? null : '264px',
          'minmax(0, 1fr)',
          fileViewerOpen ? `${fileWidth}px` : null,
          browserOpen ? `${browserWidth}px` : null,
          terminalOpen ? `${termWidth}px` : null,
        ]
          .filter(Boolean)
          .join(' ')
      : undefined

  return (
    <div
      className={sidebarCollapsed ? 'app collapsed' : 'app'}
      style={gridCols ? { gridTemplateColumns: gridCols } : undefined}
    >
      {sidebarCollapsed ? (
        <button className="expand-side" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarCollapsed(false)}>
          ⟩⟨
        </button>
      ) : (
        <Sidebar
          sessions={sessions}
          groups={groups}
          activeId={session?.id}
          onNew={newSession}
          onOpenSettings={openSettings}
          onOpenAgents={setAgentsView}
          onOpen={openSession}
          onPin={pinSession}
          onRename={renameSession}
          onMove={moveSession}
          onDelete={removeSession}
          onCreateGroup={makeGroup}
          onRenameGroup={renameGroupH}
          onDeleteGroup={removeGroup}
          onCollapse={() => setSidebarCollapsed(true)}
          onAddWorkspace={addWorkspace}
        />
      )}
      <main className="main">
        {view === 'console' && (
          <ConsoleView
            models={models}
            selectedModel={selectedModel}
            onSelectModel={setSelectedModel}
            workspace={workspace}
            onSelectWorkspace={setWorkspace}
            onSend={handleSend}
            permission={permission}
            onPermission={requestPermission}
            effort={effort}
            onEffort={setEffort}
            onOpenSettings={openSettings}
            agents={agents}
            onOpenAgents={setAgentsView}
            onBrowser={() => setBrowserOpen((v) => !v)}
            onTerminal={() => setTerminalOpen((v) => !v)}
          />
        )}
        {view === 'chat' && session && (
          <ChatView
            key={session.id}
            session={session}
            model={session.model || selectedModel || ''}
            models={models}
            running={sessions.find((s) => s.id === session.id)?.running}
            lastActivity={sessions.find((s) => s.id === session.id)?.updatedAt}
            initialPrompt={pending}
            initialImages={pendingImages}
            onConsumePrompt={() => {
              setPending(null)
              setPendingImages(undefined)
            }}
            onUpdated={loadSessions}
            permission={permission}
            onPermission={requestPermission}
            effort={effort}
            onEffort={setEffort}
            onOpenSettings={openSettings}
            onNewSession={newSession}
            agents={agents}
            onOpenAgents={setAgentsView}
            onBrowser={() => setBrowserOpen((v) => !v)}
            onTerminal={() => setTerminalOpen((v) => !v)}
            onOpenFile={(p) => openFile(p, session.workspace)}
          />
        )}
        {view === 'settings' && (
          <SettingsView
            initialTab={settingsTab}
            onClose={() => {
              void loadModels()
              setView('console')
            }}
            onDataChanged={() => {
              void loadSessions()
              void loadGroups()
              // A provider connect/disconnect (Claude, Codex, or an API key) changes which
              // models exist — refresh the composer's model list immediately. (connect-refresh fix)
              void loadModels()
            }}
          />
        )}
      </main>

      {fileViewerOpen && (
        <FileViewerPanel
          files={openFiles}
          activeKey={activeFile}
          onActivate={setActiveFile}
          onCloseFile={closeFile}
          onClose={() => {
            setOpenFiles([])
            setActiveFile(null)
          }}
          width={fileWidth}
          onWidth={setFileWidth}
        />
      )}

      {browserOpen && (
        <BrowserPanel width={browserWidth} onWidth={setBrowserWidth} onClose={() => setBrowserOpen(false)} />
      )}

      <TerminalPanel
        open={terminalOpen}
        cwd={termCwd}
        width={termWidth}
        onWidth={setTermWidth}
        onClose={() => setTerminalOpen(false)}
      />

      {agentsView && (
        <AgentsManager
          initialKind={agentsView}
          onClose={() => {
            setAgentsView(null)
            void loadAgents()
          }}
        />
      )}

      {bypassAsk && (
        <BypassModal
          workspace={bypassAsk.ws}
          onCancel={() => setBypassAsk(null)}
          onConfirm={confirmBypass}
        />
      )}
    </div>
  )
}
