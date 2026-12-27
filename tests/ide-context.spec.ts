import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as ideContext from '../src/index.js'
import type { IdeSnapshot } from '../src/index.js'
import { IdeBridge } from '../src/index.js'
import { win32Behavior } from '../src/platform.js'

/** Minimal logger accepted by scanLatestLock and the bridge. */
const quietLogger = {
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
} as unknown as Context['logger']

/** A valid file URL for `path` on every platform (drive letter included on Windows). */
function fileUri(path: string): string {
  return pathToFileURL(resolve(path)).href
}

function snapshot(overrides: Partial<IdeSnapshot> = {}): IdeSnapshot {
  return {
    ideName: 'IntelliJ IDEA',
    workspaceFolders: ['/work/project'],
    openedFiles: ['/work/project/src/Main.java', '/work/project/pom.xml'],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Lock-file discovery
// ---------------------------------------------------------------------------

describe('scanLatestLock', () => {
  let dir: string
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  function lockFile(name: string, content: unknown): void {
    writeFileSync(join(dir, name), JSON.stringify(content))
  }

  it('picks the newest lock file and parses port, token and metadata', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile('1000.lock', { ideName: 'IntelliJ IDEA', pid: 1, authToken: 'old', workspaceFolders: ['/a'] })
    lockFile('2000.lock', { ideName: 'Visual Studio Code', pid: 2, authToken: 'new-token', workspaceFolders: ['/b', '/c'] })
    // Distinct mtimes: same-millisecond writes otherwise make "newest" ambiguous.
    const old = new Date(1_000_000)
    const recent = new Date(2_000_000)
    utimesSync(join(dir, '1000.lock'), old, old)
    utimesSync(join(dir, '2000.lock'), recent, recent)
    const lock = ideContext.scanLatestLock(dir, quietLogger)
    expect(lock).toMatchObject({ port: 2000, ideName: 'Visual Studio Code', pid: 2, authToken: 'new-token' })
    expect(lock?.workspaceFolders).toEqual(['/b', '/c'])
  })

  it('returns undefined for a missing directory', () => {
    expect(ideContext.scanLatestLock(join(tmpdir(), 'does-not-exist-xyz'), quietLogger)).toBeUndefined()
  })

  it('returns undefined for an empty directory', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    expect(ideContext.scanLatestLock(dir, quietLogger)).toBeUndefined()
  })

  it('skips lock files without an auth token', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile('3000.lock', { ideName: 'IntelliJ IDEA' })
    expect(ideContext.scanLatestLock(dir, quietLogger)).toBeUndefined()
  })
})

describe('selectLockByWorkspace', () => {
  let dir: string
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  function candidate(name: string, workspaceFolders: string[], mtime: number) {
    return {
      path: join(dir, name),
      mtime,
      lock: {
        port: Number(name.replace('.lock', '')),
        ideName: 'Visual Studio Code',
        pid: 1,
        workspaceFolders,
        authToken: 'token',
      },
    }
  }

  it('prefers the newest lock whose workspace folder equals the cwd', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    const olderMatch = candidate('1000.lock', ['/proj'], 1000)
    const newerOther = candidate('2000.lock', ['/other'], 2000)
    const selected = ideContext.selectLockByWorkspace([newerOther, olderMatch], '/proj')
    expect(selected?.lock.port).toBe(1000)
  })

  it('falls back to the newest lock when no workspace matches', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    const newest = candidate('2000.lock', ['/other'], 2000)
    const selected = ideContext.selectLockByWorkspace([newest], '/proj')
    expect(selected?.lock.port).toBe(2000)
  })

  it('falls back to the newest lock when cwd is undefined', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    const newest = candidate('2000.lock', ['/proj'], 2000)
    const selected = ideContext.selectLockByWorkspace([newest], undefined)
    expect(selected?.lock.port).toBe(2000)
  })

  it('prefers the lock whose workspace folder contains the cwd (subdirectory match)', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    const containsCwd = candidate('1000.lock', ['/proj'], 1000)
    const newerOther = candidate('2000.lock', ['/elsewhere'], 2000)
    const selected = ideContext.selectLockByWorkspace([newerOther, containsCwd], '/proj/src/main')
    expect(selected?.lock.port).toBe(1000)
  })

  it('does not treat a sibling directory (prefix collision) as a match', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    const sibling = candidate('1000.lock', ['/proj-other'], 1000)
    const selected = ideContext.selectLockByWorkspace([sibling], '/proj')
    expect(selected?.lock.port).toBe(1000) // no exact/subdir match -> newest (only) lock
  })
})

describe('filterFilesUnderRoots', () => {
  it('keeps files under a root and drops siblings and unrelated trees', () => {
    const roots = ['/proj']
    const files = ['/proj/a.js', '/proj/sub/b.js', '/proj-other/c.js', '/elsewhere/d.js']
    expect(ideContext.filterFilesUnderRoots(files, roots)).toEqual(['/proj/a.js', '/proj/sub/b.js'])
  })

  it('keeps everything when roots is empty', () => {
    expect(ideContext.filterFilesUnderRoots(['/a', '/b'], [])).toEqual(['/a', '/b'])
  })
})

describe('IdeBridge.followWorkspace rebuilding', () => {
  let dir: string
  let bridge: IdeBridge
  afterEach(() => {
    bridge?.dispose()
    if (dir) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function lockFile(port: number, workspaceFolders: string[], mtimeAdvance = 0): void {
    const content = {
      pid: 1,
      workspaceFolders,
      ideName: 'Visual Studio Code',
      authToken: `token-${port}`,
    }
    writeFileSync(join(dir, `${port}.lock`), JSON.stringify(content))
    // Bump mtime so newest-first ordering is deterministic across rewrites.
    const target = new Date(Date.now() + mtimeAdvance * 1000)
    utimesSync(join(dir, `${port}.lock`), target, target)
  }

  it('rebuilds when the same port\'s workspaceFolders change (switch back to the project)', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    const connect = vi.spyOn(IdeBridge.prototype as never, 'connect' as never)

    // Initial adoption for project A.
    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    const firstCalls = connect.mock.calls.length

    // Simulate the same VS Code window switching to project B: same port,
    // different workspaceFolders content in the lock file.
    lockFile(65291, ['/Users/lsai/workspace/project-b'], 1000)
    bridge.followWorkspace('/Users/lsai/workspace/project-b')

    // The bridge must re-adopt (reconnect) despite the port being unchanged.
    expect(connect.mock.calls.length).toBeGreaterThan(firstCalls)

    // Switch back to A with the same port again — must rebuild again.
    lockFile(65291, ['/Users/lsai/workspace/project-a'], 2000)
    const beforeReturn = connect.mock.calls.length
    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    expect(connect.mock.calls.length).toBeGreaterThan(beforeReturn)
  })

  it('does not reconnect when the same port and folders are re-selected', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    const connect = vi.spyOn(IdeBridge.prototype as never, 'connect' as never).mockImplementation(() => {})

    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    const afterFirst = connect.mock.calls.length
    // A live socket is the second half of the short-circuit condition.
    ;(bridge as unknown as { ws?: { isOpen: () => boolean; close: () => void } }).ws = {
      isOpen: () => true,
      close: () => {},
    }
    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    bridge.followWorkspace('/Users/lsai/workspace/project-a')

    expect(connect.mock.calls.length).toBe(afterFirst)
  })

  it('matchesWorkspace reports the currently followed workspace', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    const connect = vi.spyOn(IdeBridge.prototype as never, 'connect' as never).mockImplementation(() => {})

    // Before any follow the filter roots are empty: everything matches.
    expect(bridge.matchesWorkspace('/Users/lsai/workspace/anywhere')).toBe(true)
    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    expect(bridge.matchesWorkspace('/Users/lsai/workspace/project-a')).toBe(true)
    expect(bridge.matchesWorkspace('/Users/lsai/workspace/project-a/src')).toBe(true)
    expect(bridge.matchesWorkspace('/Users/lsai/workspace/project-b')).toBe(false)
  })

  it('latest() is undefined while only ideName is known (no files/selection yet)', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    vi.spyOn(IdeBridge.prototype as never, 'connect' as never).mockImplementation(() => {})

    // Adopting the lock writes ideName immediately, before any poll returns.
    bridge.followWorkspace('/Users/lsai/workspace/project-a')

    // ideName alone is connection metadata, not injectable context.
    expect(bridge.latest()).toBeUndefined()
  })

  it('reconnects the same lock in place without wiping the snapshot', () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    const connect = vi.spyOn(IdeBridge.prototype as never, 'connect' as never).mockImplementation(() => {})

    bridge.followWorkspace('/Users/lsai/workspace/project-a')
    // Snapshot as it looks after a successful IDE poll.
    const internal = bridge as unknown as {
      snapshot: { openedFiles: string[] }
      ws?: { isOpen: () => boolean; close: () => void }
    }
    internal.snapshot.openedFiles = ['/Users/lsai/workspace/project-a/src/Main.tsx']

    // The socket dropped, but the lock selection is unchanged: the 2s rescan
    // must reconnect in place instead of wiping opened files.
    internal.ws = { isOpen: () => false, close: () => {} }
    const afterFirst = connect.mock.calls.length
    bridge.followWorkspace('/Users/lsai/workspace/project-a')

    expect(internal.snapshot.openedFiles).toHaveLength(1)
    expect(connect.mock.calls.length).toBe(afterFirst + 1)

    // A genuinely different lock still resets the snapshot.
    lockFile(65292, ['/Users/lsai/workspace/project-b'], 1000)
    bridge.followWorkspace('/Users/lsai/workspace/project-b')
    expect(internal.snapshot.openedFiles).toHaveLength(0)
  })

  it('awaitLatest() resolves undefined when no substantive data arrives before the timeout', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ide-context-'))
    lockFile(65291, ['/Users/lsai/workspace/project-a'])
    bridge = new IdeBridge(dir, 5000, quietLogger)
    vi.spyOn(IdeBridge.prototype as never, 'connect' as never).mockImplementation(() => {})

    bridge.followWorkspace('/Users/lsai/workspace/project-a')

    const result = await bridge.awaitLatest(20)
    expect(result).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Tool-result parsing (both IDE dialects)
// ---------------------------------------------------------------------------

describe('opened-files extraction', () => {
  it('parses a newline-separated list (IntelliJ get_all_opened_file_paths)', () => {
    const result = { content: [{ type: 'text', text: '/a/b.java\n/c/d.ts\n' }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual(['/a/b.java', '/c/d.ts'])
  })

  it('parses a JSON array of paths', () => {
    const result = { content: [{ type: 'text', text: '["/a/b.java","/c/d.ts"]' }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual(['/a/b.java', '/c/d.ts'])
  })

  it('parses the VS Code getOpenEditors tabs object (uri + fileName entries)', () => {
    const payload = JSON.stringify({
      tabs: [
        { uri: fileUri('/a/b.java'), isActive: false },
        { fileName: '/c/d.ts', isActive: true },
      ],
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual([resolve('/a/b.java'), '/c/d.ts'])
  })

  it('keeps a fileName entry that is a bare absolute path on every platform', () => {
    const file = resolve('/a/real.ts')
    const result = { content: [{ type: 'text', text: JSON.stringify({ tabs: [{ fileName: file }] }) }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual([file])
  })

  it('decodes file:// uris and prefers fileName when present', () => {
    const payload = JSON.stringify({
      tabs: [
        { uri: fileUri('/Users/x/a b.ts') },
        { uri: fileUri('/wrong.ts'), fileName: '/Users/x/real.ts' },
      ],
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual([resolve('/Users/x/a b.ts'), '/Users/x/real.ts'])
  })

  it('returns an empty list for an empty tabs object (no editors open)', () => {
    const result = { content: [{ type: 'text', text: '{"tabs":[]}' }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual([])
  })

  it('drops virtual-document URIs (git:, output:) while keeping real files', () => {
    const payload = JSON.stringify({
      tabs: [
        { uri: fileUri('/a/real.js') },
        { fileName: '/a/real2.ts' },
        { uri: 'git:/a/README.md?%7B%22path%22%3A%22x%22%7D' },
        { uri: 'output:renderer' },
      ],
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractOpenedFiles(result)).toEqual([resolve('/a/real.js'), '/a/real2.ts'])
  })

  it('returns undefined when the result has no usable text', () => {
    expect(ideContext.extractOpenedFiles({ content: [] })).toBeUndefined()
    expect(ideContext.extractOpenedFiles(undefined)).toBeUndefined()
  })
})

describe('selection extraction', () => {
  it('parses a getCurrentSelection result with full text', () => {
    const payload = JSON.stringify({
      success: true,
      filePath: '/work/src/Main.java',
      selection: { start: { line: 3, character: 1 }, end: { line: 5, character: 9 } },
      text: 'selected\nlines',
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractSelectionToolResult(result)).toEqual({
      filePath: '/work/src/Main.java',
      start: { line: 3, character: 1 },
      end: { line: 5, character: 9 },
      text: 'selected\nlines',
    })
  })

  it('returns undefined when the selection is missing (no caret to report)', () => {
    const payload = JSON.stringify({ success: true, filePath: '/work/src/Main.java' })
    const result = { text: payload }
    expect(ideContext.extractSelectionToolResult(result)).toBeUndefined()
  })

  it('returns undefined when VS Code reports an empty caret (isEmpty: true)', () => {
    const payload = JSON.stringify({
      success: true,
      filePath: '/work/src/Main.java',
      selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: true },
      text: '',
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractSelectionToolResult(result)).toBeUndefined()
  })

  it('returns undefined for a (0,0)-(0,0) caret with no text', () => {
    const payload = JSON.stringify({
      success: true,
      filePath: '/work/src/Main.java',
      selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: false },
      text: '',
    })
    const result = { content: [{ type: 'text', text: payload }] }
    expect(ideContext.extractSelectionToolResult(result)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

describe('rendering', () => {
  it('renders opened files and the selection', () => {
    const state = ideContext.renderState(snapshot({
      openedFiles: ['/work/src/Main.java'],
      selection: {
        filePath: '/work/src/Main.java',
        start: { line: 3, character: 1 },
        end: { line: 5, character: 9 },
        text: 'selected',
      },
    }))
    expect(state).toContain('ide: IntelliJ IDEA')
    expect(state).toContain('opened files (1):')
    expect(state).toContain('- /work/src/Main.java')
    expect(state).toContain('The user selected lines 4 to 6 from /work/src/Main.java:')
    expect(state).toContain('selected')
    expect(state).toContain('This may or may not be related to the current task.')
  })

  it('renders a single-line selection with the singular "line" wording', () => {
    const state = ideContext.renderState(snapshot({
      selection: {
        filePath: '/work/src/Main.java',
        start: { line: 8, character: 0 },
        end: { line: 8, character: 4 },
        text: 'code',
      },
    }))
    expect(state).toContain('The user selected line 9 from /work/src/Main.java:')
    expect(state).toContain('code')
  })

  it('omits an empty caret selection', () => {
    const state = ideContext.renderState(snapshot({
      selection: { filePath: '/work/src/Main.java', start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, text: '' },
    }))
    expect(state).not.toContain('The user selected')
  })
})

// ---------------------------------------------------------------------------
// agent/pre-step injection (DSH 0.4.x)
// ---------------------------------------------------------------------------

type IdeContextStub = {
  latest: () => IdeSnapshot | undefined
  followWorkspace: (cwd: string | undefined) => void
  awaitLatest?: (timeoutMs: number) => Promise<IdeSnapshot | undefined>
}

type InjectedSource = {
  kind: string
  plugin?: string
  form?: string
  sections?: { name: string; text: string }[]
}

type InjectedBlock = { type: string; text?: string }

type InjectedMessage = {
  role?: string
  source: InjectedSource
  content: InjectedBlock[]
}

type FakeEvent = {
  type: string
  time: number
  data: { source?: InjectedSource; content?: InjectedBlock[] }
}

type FakeAgent = {
  events: FakeEvent[]
  session: {
    header: { cwd: string | undefined }
    readEvents: () => Promise<FakeEvent[]>
  }
}

type PreStepPayload = {
  agent: FakeAgent
  turn: number,
  step: number,
  signal: AbortSignal
  messages: unknown[]
}

type PreStepDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: InjectedMessage[]; startsRequestSeries?: true }

type PreStepHandler = (
  payload: PreStepPayload,
  next: () => Promise<PreStepDecision>,
) => Promise<PreStepDecision>

const SIGNAL = new AbortController().signal

function fakeAgent(events: FakeEvent[] = [], cwd: string | undefined = '/work/project'): FakeAgent {
  return {
    events,
    session: {
      header: { cwd },
      readEvents: async () => [...events],
    },
  }
}

function textOf(message: InjectedMessage): string {
  return message.content.find(block => block.type === 'text')?.text ?? ''
}

function injectionEvent(message: InjectedMessage, time: number): FakeEvent {
  return {
    type: 'user/message',
    time,
    data: { source: message.source, content: message.content },
  }
}

function isOwnSource(source: InjectedSource | undefined): boolean {
  return source?.kind === 'plugin:ide-context'
    || (source?.kind === 'plugin' && source.plugin === 'ide-context')
}

function injectedTexts(agent: FakeAgent): string[] {
  return agent.events
    .filter(event => event.type === 'user/message' && isOwnSource(event.data.source))
    .map(event => event.data.content?.find(block => block.type === 'text')?.text ?? '')
}

function capturePreStep(
  snap: IdeSnapshot | undefined,
  config: Record<string, unknown> = {},
  stub?: IdeContextStub,
): PreStepHandler {
  let handler: PreStepHandler | undefined
  const ideStub = stub ?? { latest: () => snap, followWorkspace: () => {} }
  const ctx = {
    get: () => ideStub,
    inject: () => {},
    on: (event: string, listener: PreStepHandler) => {
      if (event === 'agent/pre-step') handler = listener
      return () => {}
    },
    logger: quietLogger,
  }
  ideContext.apply(ctx as never, config as never)
  if (handler === undefined) throw new Error('agent/pre-step listener was not registered')
  return handler
}

async function fire(
  handler: PreStepHandler,
  agent: FakeAgent,
  turn: number,
  step = 1,
  signal: AbortSignal = SIGNAL,
): Promise<PreStepDecision> {
  const decision = await handler(
    { agent, turn, step, signal, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  if (decision.kind === 'enter') {
    const time = Date.now()
    for (const message of decision.messages) {
      agent.events.push(injectionEvent(message, time))
    }
  }
  return decision
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ide-context injection', () => {
  it('injects the IDE snapshot on the first step of a turn', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()

    const decision = await fire(handler, agent, 1, 1)

    expect(decision.kind).toBe('enter')
    const texts = injectedTexts(agent)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('ide context (turn 1):')
    expect(texts[0]).toContain('- /work/project/src/Main.java')
    const event = agent.events.at(-1)
    if (event?.type !== 'user/message') throw new Error('missing ide context')
    expect(event.data.source).toEqual({
      kind: 'plugin:ide-context',
      form: 'snapshot',
      sections: [{ name: 'ide-context', text: texts[0] }],
    })
  })

  it('does not inject on later steps of the same turn', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()

    await fire(handler, agent, 1, 1)
    const decision = await fire(handler, agent, 1, 2)

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(injectedTexts(agent)).toHaveLength(1)
  })

  it('does not inject again while the rendered state is unchanged', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()

    await fire(handler, agent, 1, 1)
    await fire(handler, agent, 2, 1)

    expect(injectedTexts(agent)).toHaveLength(1)
  })

  it('recognizes migrated 0.1.x readings without injecting again', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    await fire(handler, agent, 1, 1)

    // DSH's v4 migration rewrites { kind: 'plugin', plugin: 'ide-context' }
    // to { kind: 'plugin:ide-context' } and drops the plugin field.
    const original = agent.events[0]!
    const source = original.data.source!
    agent.events.splice(0, 1, {
      type: 'user/message',
      time: original.time,
      data: {
        source: { kind: 'plugin:ide-context', form: source.form, sections: source.sections },
        content: original.data.content,
      },
    })

    await fire(handler, agent, 2, 1)
    expect(injectedTexts(agent)).toHaveLength(1)
  })

  it('still recognizes un-migrated legacy plugin readings read-only', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    await fire(handler, agent, 1, 1)

    const original = agent.events[0]!
    const source = original.data.source!
    agent.events.splice(0, 1, {
      type: 'user/message',
      time: original.time,
      data: {
        source: {
          kind: 'plugin',
          plugin: 'ide-context',
          form: source.form,
          sections: source.sections,
        },
        content: original.data.content,
      },
    })

    await fire(handler, agent, 2, 1)
    expect(injectedTexts(agent)).toHaveLength(1)
    // No new event was written: the legacy record stays the only one.
    expect(agent.events).toHaveLength(1)
  })

  it('re-injects when the selection changed', async () => {
    const snap = snapshot()
    let current: IdeSnapshot = snap
    const handler = capturePreStep(undefined, {}, {
      latest: () => current,
      followWorkspace: () => {},
    })
    const agent = fakeAgent()

    await fire(handler, agent, 1, 1)
    current = {
      ...snap,
      selection: {
        filePath: '/work/project/src/Main.java',
        start: { line: 9, character: 0 },
        end: { line: 10, character: 2 },
        text: 'new selection',
      },
    }
    await fire(handler, agent, 2, 1)

    const texts = injectedTexts(agent)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('The user selected lines 10 to 11 from /work/project/src/Main.java:')
    expect(texts[1]).toContain('new selection')
  })

  it('suppresses injections within refreshIntervalMs and resumes after it', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    let current = snapshot()
    const handler = capturePreStep(undefined, { refreshIntervalMs: 60_000 }, {
      latest: () => current,
      followWorkspace: () => {},
    })
    const agent = fakeAgent()

    await fire(handler, agent, 1, 1)
    current = snapshot({ openedFiles: ['/work/project/other.ts'] })
    now.mockReturnValue(1_059_999)
    await fire(handler, agent, 2, 1)
    expect(injectedTexts(agent)).toHaveLength(1)

    now.mockReturnValue(1_060_000)
    await fire(handler, agent, 3, 1)
    const texts = injectedTexts(agent)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('- /work/project/other.ts')
  })

  it('is a no-op without any IDE data', async () => {
    const handler = capturePreStep(undefined)
    const agent = fakeAgent()

    const decision = await fire(handler, agent, 1, 1)

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(injectedTexts(agent)).toHaveLength(0)
  })

  it('does not inject when the step signal is aborted', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    const controller = new AbortController()
    controller.abort()

    const decision = await fire(handler, agent, 1, 1, controller.signal)

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(injectedTexts(agent)).toHaveLength(0)
  })

  it('keeps the turn alive when reading session history fails', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    agent.session.readEvents = async () => { throw new Error('storage boom') }

    const decision = await fire(handler, agent, 1, 1)

    // The failure is contained: the turn proceeds and the snapshot is simply
    // injected as if the session had no previous reading.
    expect(decision.kind).toBe('enter')
    expect(injectedTexts(agent)).toHaveLength(1)
  })

  it('stops after awaiting when the step signal aborts mid-flight', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    const controller = new AbortController()
    const original = agent.session.readEvents.bind(agent.session)
    agent.session.readEvents = async () => {
      controller.abort()
      return original()
    }

    const decision = await fire(handler, agent, 1, 1, controller.signal)

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(injectedTexts(agent)).toHaveLength(0)
  })

  it('preserves a downstream startsRequestSeries decision', async () => {
    const handler = capturePreStep(snapshot())
    const agent = fakeAgent()
    const downstream: InjectedMessage = {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'the actual prompt' }],
    }

    const decision = await handler(
      { agent, turn: 1, step: 1, signal: SIGNAL, messages: [] },
      async () => ({ kind: 'enter', messages: [downstream], startsRequestSeries: true }),
    )

    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') throw new Error('expected enter')
    expect(decision.startsRequestSeries).toBe(true)
    expect(decision.messages).toHaveLength(2)
    expect(textOf(decision.messages[0]!)).toContain('ide context (turn 1):')
    expect(decision.messages[1]).toBe(downstream)
  })

  it('waits for the first poll via awaitLatest instead of missing the first step', async () => {
    const snap = snapshot()
    let resolved = false
    const stub: IdeContextStub = {
      latest: () => (resolved ? snap : undefined),
      followWorkspace: () => {},
      awaitLatest: async () => {
        await new Promise(r => { setTimeout(r, 10) })
        resolved = true
        return snap
      },
    }
    const handler = capturePreStep(undefined, {}, stub)
    const agent = fakeAgent()

    await fire(handler, agent, 1, 1)

    const texts = injectedTexts(agent)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('- /work/project/src/Main.java')
  })
})

type SnapshotRoute = {
  path: string
  methods: string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

function captureSnapshotRoute(options: { snapshot?: IdeSnapshot; matches?: boolean } = {}) {
  let route: SnapshotRoute | undefined
  const stub = {
    latest: () => options.snapshot,
    followWorkspace: vi.fn(),
    matchesWorkspace: vi.fn(() => options.matches ?? true),
  }
  const ctx = {
    get: () => stub,
    on: () => () => {},
    inject: (_deps: string[], callback: (scope: unknown) => void) => {
      callback({
        effect: (execute: () => unknown) => execute(),
        connection: {
          fetch: {
            register: (registered: SnapshotRoute) => {
              route = registered
              return () => Promise.resolve()
            },
          },
        },
      })
    },
    logger: quietLogger,
  }
  ideContext.apply(ctx as never, {})
  if (route === undefined) throw new Error('snapshot route was not registered')
  return { route, stub }
}

describe('Web snapshot route', () => {
  it('answers a matching workspace with a live, selection-text-free snapshot and no side effects', async () => {
    const { route, stub } = captureSnapshotRoute({
      snapshot: snapshot({
        selection: {
          filePath: '/work/project/src/Main.java',
          start: { line: 3, character: 1 },
          end: { line: 5, character: 9 },
          text: 'secret selected text',
        },
      }),
    })

    expect(route.path).toBe('/api/ide-context/snapshot')
    expect(route.methods).toEqual(['GET'])
    expect(route.requestBody).toBe('buffered')

    const response = await route.fetch(new Request(
      `http://127.0.0.1/api/ide-context/snapshot?cwd=${encodeURIComponent('/work/project')}`,
    ))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body).toEqual({
      ideName: 'IntelliJ IDEA',
      openedFiles: ['/work/project/src/Main.java', '/work/project/pom.xml'],
      selection: {
        filePath: '/work/project/src/Main.java',
        startLine: 4,
        endLine: 6,
      },
    })
    expect(JSON.stringify(body)).not.toContain('secret selected text')
    // Read-only: polling must never re-adopt the lock or reconnect.
    expect(stub.followWorkspace).not.toHaveBeenCalled()
    expect(stub.matchesWorkspace).toHaveBeenCalledWith('/work/project')
  })

  it('answers a different workspace with an empty payload', async () => {
    const { route, stub } = captureSnapshotRoute({ snapshot: snapshot(), matches: false })

    const response = await route.fetch(new Request(
      `http://127.0.0.1/api/ide-context/snapshot?cwd=${encodeURIComponent('/other/project')}`,
    ))

    expect(await response.json()).toEqual({ openedFiles: [] })
    expect(stub.followWorkspace).not.toHaveBeenCalled()
  })

  it('returns an empty payload when no IDE data exists', async () => {
    const { route, stub } = captureSnapshotRoute({})

    const response = await route.fetch(new Request('http://127.0.0.1/api/ide-context/snapshot'))

    expect(await response.json()).toEqual({ openedFiles: [] })
    expect(stub.followWorkspace).not.toHaveBeenCalled()
  })

  it('ignores an empty cwd query parameter', async () => {
    const { route, stub } = captureSnapshotRoute({ snapshot: snapshot() })

    await route.fetch(new Request('http://127.0.0.1/api/ide-context/snapshot?cwd='))

    expect(stub.matchesWorkspace).not.toHaveBeenCalled()
  })

  it('omits a cleared (empty-caret) selection instead of reporting line 1', async () => {
    const { route } = captureSnapshotRoute({
      snapshot: snapshot({
        selection: {
          filePath: '/work/project/src/Main.java',
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
          text: '',
        },
      }),
    })

    const response = await route.fetch(new Request(
      `http://127.0.0.1/api/ide-context/snapshot?cwd=${encodeURIComponent('/work/project')}`,
    ))
    const body = await response.json()

    expect(body).toEqual({
      ideName: 'IntelliJ IDEA',
      openedFiles: ['/work/project/src/Main.java', '/work/project/pom.xml'],
    })
    expect(body).not.toHaveProperty('selection')
  })
})

describe('win32 path behavior', () => {
  it('treats drive-letter paths as real files and non-file schemes as virtual', () => {
    expect(win32Behavior.isDiskPath('C:\\Users\\x\\a.ts')).toBe(true)
    expect(win32Behavior.isDiskPath('c:/x/a.ts')).toBe(true)
    expect(win32Behavior.isDiskPath('relative/a.ts')).toBe(true)
    expect(win32Behavior.isDiskPath('file:///C:/x/a.ts')).toBe(true)
    expect(win32Behavior.isDiskPath('git:/a/README.md')).toBe(false)
    expect(win32Behavior.isDiskPath('output:renderer')).toBe(false)
  })
})
