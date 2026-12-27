/**
 * IDE-context plugin: assembles the background IDE bridge (WebSocket + MCP),
 * the lock-file workspace selection, and the change-suppressed per-turn
 * injection. This entry re-exports the full public API so the package surface
 * is unchanged; the implementation is organized into focused modules:
 *
 * - {@link ./types.js}     domain model + configuration
 * - {@link ./constants.js} shared names and tunables
 * - {@link ./platform.js}  path/URI handling (POSIX now, Windows seam in place)
 * - {@link ./lock.js}      lock-file discovery and workspace selection
 * - {@link ./ws.js}        zero-dependency RFC 6455 WebSocket client
 * - {@link ./protocol.js}  MCP tool-result parsing
 * - {@link ./bridge.js}    connection lifecycle + snapshot maintenance
 * - {@link ./format.js}    snapshot rendering (pluggable selection strategy)
 *
 * @module @deepseek-ai/dsh-ide-context
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import {
  createUserMessage,
  type ContextFormed,
  type MessageSource,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import {
  DATA_READY_TIMEOUT_MS,
  DEFAULT_LOCK_DIR,
  name,
  SNAPSHOT_ROUTE,
  SOURCE_KIND,
} from './constants.js'
import { IdeBridge } from './bridge.js'
import { renderReading, renderState } from './format.js'
import {
  toChatSnapshot,
  validatePositiveInteger,
  type Config,
  type IdeChatSnapshot,
  type IdeSnapshot,
} from './types.js'
import type {} from '@deepseek-ai/dsh-client-connection'

// ---------------------------------------------------------------------------
// Public API — the package surface is unchanged; implementation moves below.
// ---------------------------------------------------------------------------

// Domain model (types + config schema).
export { Config } from './types.js'
export type { IdePosition, IdeSelection, IdeSnapshot } from './types.js'

// Plugin identity.
export { name, inject } from './constants.js'

// Lock-file discovery and workspace selection.
export { scanLocks, scanLatestLock, selectLockByWorkspace, filterFilesUnderRoots } from './lock.js'

// Bridge.
export { IdeBridge } from './bridge.js'

// Protocol parsing.
export { extractOpenedFiles, extractSelectionToolResult } from './protocol.js'

// Rendering.
export { renderState } from './format.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The active IDE bridge; provided by this plugin unless a test replaces it. */
    ideContext?: IdeBridge
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'plugin:ide-context': { kind: 'plugin:ide-context' } & ContextFormed
  }
}

/**
 * Whether a durable user message is one of this plugin's readings.
 *
 * `plugin:ide-context` is also what DSH's v4 session migration assigns to the
 * legacy `{ kind: 'plugin', plugin: 'ide-context' }` records written by 0.1.x.
 * The legacy shape is still recognized read-only for sessions that were not
 * migrated; new readings always use {@link SOURCE_KIND}.
 */
function isOwnInjection(source: MessageSource): boolean {
  const record = source as { kind: string; plugin?: unknown }
  return record.kind === SOURCE_KIND
    || (record.kind === 'plugin' && record.plugin === name)
}

/**
 * The stable state block of this plugin's latest durable injection, or
 * `undefined` when the session has none. Scans raw durable events so the
 * schedule survives compaction and resumed processes without process-local
 * cache state.
 */
async function latestInjectedState(agent: Agent): Promise<{ state: string; time: number } | undefined> {
  const events = await agent.session.readEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined
      || event.type !== 'user/message'
      || !isOwnInjection(event.data.source)) continue
    const [block] = event.data.content
    if (block?.type !== 'text') return undefined
    const newline = block.text.indexOf('\n')
    const state = newline === -1 ? '' : block.text.slice(newline + 1)
    return { state, time: event.time }
  }
  return undefined
}

/**
 * Read the latest snapshot, waiting briefly for the first poll when the bridge
 * supports it. Tests inject a minimal stub without `awaitLatest`, so fall back
 * to the synchronous read in that case.
 */
async function readSnapshot(bridge: IdeBridge, timeoutMs: number): Promise<IdeSnapshot | undefined> {
  if (typeof bridge.awaitLatest === 'function') return await bridge.awaitLatest(timeoutMs)
  return bridge.latest()
}

/**
 * Register a prepended pre-step listener plus the background IDE bridge for the
 * lifetime of `ctx`.
 * @param ctx - plugin context; the listener and bridge are disposed with it.
 * @param config - scheduling and bridge tuning.
 */
export function apply(ctx: Context, config: Config): void {
  const refreshIntervalMs = config.refreshIntervalMs
  const pollIntervalMs = config.pollIntervalMs ?? 5_000
  const lockDir = config.lockDir ?? DEFAULT_LOCK_DIR
  validatePositiveInteger(refreshIntervalMs, 'refreshIntervalMs')
  validatePositiveInteger(pollIntervalMs, 'pollIntervalMs')

  const bridge = ctx.get('ideContext') ?? new IdeBridge(lockDir, pollIntervalMs, ctx.logger)
  if (ctx.get('ideContext') === undefined) {
    ctx.provide('ideContext', bridge)
    ctx.effect(() => {
      bridge.start()
      return () => { bridge.dispose() }
    }, `${name} bridge`)
  }

  ctx.on('agent/pre-step', async (
    { agent, turn, step, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || step !== 1) return decision
    bridge.followWorkspace(agent.session.header.cwd)
    let previous: { state: string; time: number } | undefined
    try {
      previous = await latestInjectedState(agent)
    } catch (error) {
      // A storage failure must not fail the turn: treat it as "no known
      // previous injection" so the snapshot may simply be injected again.
      ctx.logger.warn(`ide-context: cannot read session history: ${error instanceof Error ? error.message : String(error)}`)
      previous = undefined
    }
    if (signal.aborted) return decision
    if (refreshIntervalMs !== undefined && refreshIntervalMs > 0 && previous !== undefined) {
      const now = Date.now()
      if (now >= previous.time && now - previous.time < refreshIntervalMs) return decision
    }
    const snapshot = await readSnapshot(bridge, DATA_READY_TIMEOUT_MS)
    if (signal.aborted || snapshot === undefined) return decision
    const state = renderState(snapshot)
    if (state.length === 0) return decision
    if (previous !== undefined && previous.state === state) return decision
    const text = renderReading(snapshot, turn)
    return {
      ...decision,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name, text }] },
        }),
        ...decision.messages,
      ],
    }
  }, { prepend: true })

  // Web-only live snapshot route for the composer dock. The route lives inside
  // Connection's trusted /api channel: only owner Peers reach exact Fetch
  // routes, and query parameters arrive on the request URL.
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: SNAPSHOT_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        // Read-only by design: the bridge follows only the workspace of the
        // session that most recently ran a turn (via the pre-step listener).
        // Answering a poll for a different workspace with an empty payload
        // keeps parallel Web tabs or TUI sessions from fighting over the
        // shared IDE connection instead of re-adopting the lock per poll.
        const rawCwd = new URL(request.url).searchParams.get('cwd')
        const bridge = ctx.get('ideContext')
        let payload: IdeChatSnapshot = { openedFiles: [] }
        if (bridge !== undefined && rawCwd !== null && rawCwd !== '') {
          const snapshot = bridge.latest()
          if (snapshot !== undefined && bridge.matchesWorkspace(rawCwd)) payload = toChatSnapshot(snapshot)
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      },
    }), `${name}: Web snapshot route`)
  })
}
