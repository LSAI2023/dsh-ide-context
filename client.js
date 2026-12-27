/**
 * Browser half of `@deepseek-ai/dsh-ide-context`.
 *
 * Shows the live IDE opened files and selected line range in the full-width
 * row above the composer (`conversation.input.dock`). The Host half exposes the
 * owner-only snapshot at `SNAPSHOT_ROUTE`; this module polls it through the
 * same trusted `/api` channel the Web client already uses.
 *
 * `build.mjs` copies this file to `client.js`; keep it in the
 * `window.__ModuleLoader__` factory format DSH's Web module loader expects.
 */
window.__ModuleLoader__.load({
  id: '@deepseek-ai/dsh-ide-context',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'ideContext'
    const SNAPSHOT_ROUTE = 'api/ide-context/snapshot'
    const POLL_INTERVAL_MS = 1000
    const MAX_VISIBLE_FILES = 3

    const dictionaries = {
      en: {
        aria: 'IDE context',
        opened: 'Opened',
        openedTitle: 'Opened files:\n{files}',
        selectionLine: 'Selected line {line} in {file}',
        selectionRange: 'Selected lines {start}–{end} in {file}',
        more: '+{count}',
      },
      zh: {
        aria: 'IDE 上下文',
        opened: '打开的文件',
        openedTitle: '打开的文件：\n{files}',
        selectionLine: '在 {file} 中选中第 {line} 行',
        selectionRange: '在 {file} 中选中第 {start}–{end} 行',
        more: '+{count}',
      },
      ja: {
        aria: 'IDE コンテキスト',
        opened: '開いているファイル',
        openedTitle: '開いているファイル:\n{files}',
        selectionLine: '{file} の {line} 行目を選択中',
        selectionRange: '{file} の {start}–{end} 行目を選択中',
        more: '+{count}',
      },
      es: {
        aria: 'Contexto del IDE',
        opened: 'Abiertos',
        openedTitle: 'Archivos abiertos:\n{files}',
        selectionLine: 'Línea {line} seleccionada en {file}',
        selectionRange: 'Líneas {start}–{end} seleccionadas en {file}',
        more: '+{count}',
      },
      fr: {
        aria: 'Contexte de l’IDE',
        opened: 'Ouverts',
        openedTitle: 'Fichiers ouverts :\n{files}',
        selectionLine: 'Ligne {line} sélectionnée dans {file}',
        selectionRange: 'Lignes {start}–{end} sélectionnées dans {file}',
        more: '+{count}',
      },
      de: {
        aria: 'IDE-Kontext',
        opened: 'Geöffnet',
        openedTitle: 'Geöffnete Dateien:\n{files}',
        selectionLine: 'Zeile {line} in {file} ausgewählt',
        selectionRange: 'Zeilen {start}–{end} in {file} ausgewählt',
        more: '+{count}',
      },
      ru: {
        aria: 'Контекст IDE',
        opened: 'Открыто',
        openedTitle: 'Открытые файлы:\n{files}',
        selectionLine: 'Выбрана строка {line} в {file}',
        selectionRange: 'Выбраны строки {start}–{end} в {file}',
        more: '+{count}',
      },
      pt: {
        aria: 'Contexto da IDE',
        opened: 'Abertos',
        openedTitle: 'Arquivos abertos:\n{files}',
        selectionLine: 'Linha {line} selecionada em {file}',
        selectionRange: 'Linhas {start}–{end} selecionadas em {file}',
        more: '+{count}',
      },
    }

    const selectCwd = snapshot => snapshot.cwd

    const dockStyle = {
      boxSizing: 'border-box',
      width: 'calc(100% - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
      maxWidth: 'calc(var(--dsh-composer-card-max-width, 100%) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
      margin: '0 auto',
    }

    const barStyle = {
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      width: '100%',
      height: '36px',
      margin: '0 auto',
      padding: '4px 12px',
      borderRadius: 'var(--dsw-radius-md, 6px)',
      background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1))',
      boxShadow: 'var(--dsw-elevation-panel, none)',
      backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: '20px',
      overflow: 'hidden',
    }

    function baseName(path) {
      const trimmed = path.replace(/[\\/]+$/, '')
      const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
      return (index === -1 ? trimmed : trimmed.slice(index + 1)) || path
    }

    function normalizeSelection(selection) {
      if (selection === null || typeof selection !== 'object') return undefined
      const { filePath, startLine, endLine } = selection
      if (typeof filePath !== 'string' || filePath.length === 0) return undefined
      if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) return undefined
      return { filePath, startLine, endLine }
    }

    function isSnapshot(value) {
      return value !== null
        && typeof value === 'object'
        && Array.isArray(value.openedFiles)
        && value.openedFiles.every(file => typeof file === 'string')
    }

    function lineLabel(selection) {
      const file = baseName(selection.filePath)
      return selection.startLine === selection.endLine
        ? `${file}:${selection.startLine}`
        : `${file}:${selection.startLine}–${selection.endLine}`
    }

    function CodeIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary)' },
      }, h('polyline', { key: 'left', points: '8 6 3 12 8 18' }), h('polyline', { key: 'right', points: '16 6 21 12 16 18' }))
    }

    function StatusBar({ snapshot, t }) {
      const files = snapshot.openedFiles.filter(file => file.length > 0)
      const selection = normalizeSelection(snapshot.selection)
      if (files.length === 0 && selection === undefined) return null

      const ideTitle = typeof snapshot.ideName === 'string' && snapshot.ideName.length > 0 ? snapshot.ideName : 'IDE'
      const children = [
        h(CodeIcon, { key: 'icon' }),
        h('span', {
          key: 'ide',
          title: ideTitle,
          style: {
            flex: 'none',
            fontSize: '12px',
            fontWeight: 600,
            letterSpacing: '0.02em',
            color: 'var(--dsw-alias-label-secondary)',
          },
        }, 'IDE'),
      ]

      if (selection !== undefined) {
        const title = selection.startLine === selection.endLine
          ? t('selectionLine', { file: selection.filePath, line: selection.startLine })
          : t('selectionRange', { file: selection.filePath, start: selection.startLine, end: selection.endLine })
        children.push(h('span', {
          key: 'selection',
          title,
          'data-ide-context-selection': true,
          style: {
            flex: '0 1 auto',
            minWidth: 0,
            maxWidth: files.length > 0 ? '55%' : '100%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontWeight: 500,
          },
        }, lineLabel(selection)))
      }

      if (selection !== undefined && files.length > 0) {
        children.push(h('span', {
          key: 'separator',
          'aria-hidden': true,
          style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary)' },
        }, '·'))
      }

      if (files.length > 0) {
        const shown = files.slice(0, MAX_VISIBLE_FILES).map(baseName).join(', ')
        const rest = files.length - MAX_VISIBLE_FILES
        const names = rest > 0 ? `${shown} ${t('more', { count: rest })}` : shown
        children.push(h('span', {
          key: 'opened-label',
          style: { flex: 'none', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
        }, t('opened')))
        children.push(h('span', {
          key: 'opened-files',
          title: t('openedTitle', { files: files.join('\n') }),
          'data-ide-context-files': true,
          style: {
            flex: '1 1 auto',
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, names))
      }

      return h('div', { style: dockStyle, 'data-ide-context-dock': true },
        h('div', { role: 'group', 'aria-label': t('aria'), style: barStyle }, ...children))
    }

    function IdeContextDock({ useSession, t }) {
      const cwd = useSession(selectCwd)
      const [snapshot, setSnapshot] = React.useState(null)

      React.useEffect(() => {
        if (typeof cwd !== 'string' || cwd.length === 0) {
          setSnapshot(null)
          return undefined
        }
        const controller = new AbortController()
        let busy = false
        const load = async () => {
          if (busy) return
          busy = true
          try {
            const url = new URL(SNAPSHOT_ROUTE, document.baseURI)
            url.searchParams.set('cwd', cwd)
            const response = await fetch(url, {
              signal: controller.signal,
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!response.ok) return
            const payload = await response.json()
            if (!controller.signal.aborted && isSnapshot(payload)) setSnapshot(payload)
          } catch {
            // Transient Host/network failures keep the last good status. A real
            // session switch already reset the state and aborted this request.
          } finally {
            busy = false
          }
        }
        setSnapshot(null)
        void load()
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') void load()
        }, POLL_INTERVAL_MS)
        return () => {
          controller.abort()
          clearInterval(timer)
        }
      }, [cwd])

      if (snapshot === null) return null
      return h(StatusBar, { snapshot, t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'ide-context: dictionaries')
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'ide-context',
          order: 30,
          locale: NS,
        }, IdeContextDock))
      },
    }
  },
})
