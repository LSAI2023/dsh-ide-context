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
    createElement: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
  }
  const plugin = registration.factory((id: string) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require: ${id}`)
  })
  return { registration, plugin }
}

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
