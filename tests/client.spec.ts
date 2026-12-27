import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const clientSource = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

function loadClient() {
  let registration: { id: string; factory: (require: (id: string) => unknown) => any } | undefined
  vm.runInNewContext(clientSource, {
    window: {
      __ModuleLoader__: {
        load(entry: typeof registration) {
          registration = entry
        },
      },
    },
  })
  if (registration === undefined) throw new Error('client module did not register')
  const fakeReact = {
    // Build a plain-node tree so the presentational component can be asserted
    // without a renderer.
    createElement(type: unknown, props: Record<string, unknown> | undefined, ...children: unknown[]) {
      return { type, props: props ?? {}, children }
    },
    useState: () => [null, () => {}],
    useEffect: () => {},
  }
  const plugin = registration.factory((id: string) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require: ${id}`)
  })
  return { registration, plugin }
}

type LabNode = { type: unknown; props: Record<string, unknown>; children?: unknown }

/** Collect every text string reachable in a fake-React node tree. */
function textsOf(value: unknown): string[] {
  const out: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      out.push(node)
      return
    }
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (node !== null && typeof node === 'object') {
      walk((node as LabNode).children)
    }
  }
  walk(value)
  return out
}

/** English-flavored stand-in for the locale seat. */
const t = (key: string, vars: Record<string, unknown> = {}): string => ({
  selectionLine: `Selected line ${vars.line} in ${vars.file}`,
  selectionRange: `Selected lines ${vars.start}–${vars.end} in ${vars.file}`,
  fileCount: `${vars.count} files`,
  opened: 'Opened',
  openedTitle: `Opened files:\n${vars.files ?? ''}`,
  more: `+${vars.count}`,
  aria: 'IDE context',
} as Record<string, string>)[key] ?? key

describe('Web client module', () => {
  it('registers the input-dock entry and locale dictionaries', () => {
    const { registration, plugin } = loadClient()
    expect(registration?.id).toBe('@deepseek-ai/dsh-ide-context')
    expect(plugin.inject).toEqual(['slots', 'locale'])

    const effects: Array<() => unknown> = []
    let localeCall: { ns: string; dicts: Record<string, Record<string, string>> } | undefined
    const slotCalls: Array<{ options: Record<string, unknown>; component: unknown }> = []
    const ctx = {
      effect: (execute: () => unknown) => {
        effects.push(execute)
        return () => {}
      },
      locale: {
        register: (ns: string, dicts: Record<string, Record<string, string>>) => {
          localeCall = { ns, dicts }
          return () => {}
        },
      },
      slots: {
        inject: (_name: string, callback: () => unknown) => callback(),
        register: (options: Record<string, unknown>, component: unknown) => {
          slotCalls.push({ options, component })
          return () => {}
        },
      },
    }

    plugin.apply(ctx)
    expect(effects).toHaveLength(1)
    effects[0]!()

    expect(localeCall?.ns).toBe('ideContext')
    for (const locale of ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
      expect(localeCall?.dicts[locale]).toBeDefined()
    }
    expect(localeCall?.dicts.zh?.selectionRange).toContain('{file}')
    expect(localeCall?.dicts.zh?.fileCount).toContain('{count}')

    expect(slotCalls).toHaveLength(1)
    expect(slotCalls[0]!.options).toEqual({
      name: 'conversation.input.left',
      id: 'ide-context',
      order: 10,
      locale: 'ideContext',
    })
    expect(typeof slotCalls[0]!.component).toBe('function')
  })
})

describe('chip helpers', () => {
  const { plugin } = loadClient()
  const { __test } = plugin as { __test: {
    baseName: (path: string) => string
    normalizeSelection: (value: unknown) => unknown
    isSnapshot: (value: unknown) => boolean
    lineLabel: (selection: { filePath: string; startLine: number; endLine: number }) => string
    StatusBar: (props: { snapshot: any; t: typeof t }) => LabNode | null
  } }

  it('validates snapshot selection shapes', () => {
    const ok = { filePath: '/a/Main.java', startLine: 3, endLine: 5 }
    expect(__test.normalizeSelection(ok)).toEqual(ok)
    expect(__test.normalizeSelection({ filePath: '/a/Main.java', startLine: 1, endLine: 1 })).toEqual({ filePath: '/a/Main.java', startLine: 1, endLine: 1 })
    expect(__test.normalizeSelection({ filePath: '/a/Main.java', startLine: 5, endLine: 3 })).toBeUndefined()
    expect(__test.normalizeSelection({ filePath: '/a/Main.java', startLine: 0, endLine: 2 })).toBeUndefined()
    expect(__test.normalizeSelection({ startLine: 1, endLine: 1 })).toBeUndefined()
    expect(__test.normalizeSelection(null)).toBeUndefined()
    expect(__test.normalizeSelection(undefined)).toBeUndefined()
  })

  it('renders the selection range plus the opened-file count', () => {
    const snapshot = {
      ideName: 'Visual Studio Code',
      openedFiles: ['C:/p/README.md', 'C:/p/package.json', 'C:/p/tsconfig.json', 'C:/p/src/client.js'],
      selection: { filePath: 'C:/p/src/client.js', startLine: 10, endLine: 12 },
    }
    const chip = __test.StatusBar({ snapshot, t })
    expect(chip).not.toBeNull()
    expect(chip!.props['data-ide-context-chip']).toBe(true)
    expect(chip!.props['aria-label']).toBe('IDE context')
    expect(chip!.props.title).toContain('Visual Studio Code')
    expect(chip!.props.title).toContain('Selected lines 10–12 in C:/p/src/client.js')
    expect(chip!.props.title).toContain('C:/p/tsconfig.json')
    const texts = textsOf(chip)
    expect(texts).toContain('client.js:10–12')
    expect(texts).toContain('4 files')
  })

  it('falls back to the first opened file when nothing is selected', () => {
    const snapshot = {
      openedFiles: ['/p/README.md', '/p/package.json', '/p/b.ts', '/p/c.ts'],
    }
    const chip = __test.StatusBar({ snapshot, t })
    const texts = textsOf(chip)
    expect(texts).toContain('Opened README.md +3')
    expect(texts.join('\n')).not.toContain('files')
  })

  it('hides the chip when the payload carries nothing', () => {
    expect(__test.StatusBar({ snapshot: { openedFiles: [] }, t })).toBeNull()
  })

  it('labels a single-line selection without a range', () => {
    expect(__test.lineLabel({ filePath: '/a/Main.java', startLine: 7, endLine: 7 })).toBe('Main.java:7')
    expect(__test.lineLabel({ filePath: '/a/Main.java', startLine: 7, endLine: 9 })).toBe('Main.java:7–9')
    expect(__test.baseName('C:/x/y/z.ts')).toBe('z.ts')
    expect(__test.baseName('/x/y/z.ts')).toBe('z.ts')
  })

  it('validates snapshot payloads', () => {
    expect(__test.isSnapshot({ openedFiles: [] })).toBe(true)
    expect(__test.isSnapshot({ openedFiles: ['/a'], selection: null })).toBe(true)
    expect(__test.isSnapshot({ openedFiles: 'nope' })).toBe(false)
    expect(__test.isSnapshot(null)).toBe(false)
  })
})
