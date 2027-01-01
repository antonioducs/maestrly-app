import { createInstance } from 'i18next'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ShortcutsSection } from '../../src/renderer/components/settings/ShortcutsSection'
import type { TFn } from '../../src/renderer/components/settings/shared'
import enUi from '../../src/shared/i18n/en/ui'
import ptBrUi from '../../src/shared/i18n/pt-BR/ui'
import {
  defaultClosePopup,
  defaultDrawerShortcut,
  defaultOpenFolderShortcut,
  defaultShortcuts,
  type ShortcutOs,
} from '../../src/shared/shortcuts'

function makeT(lng: 'en' | 'pt-BR'): TFn {
  const instance = createInstance()
  void instance.init({
    lng,
    resources: { en: { ui: enUi }, 'pt-BR': { ui: ptBrUi } },
    defaultNS: 'ui',
    interpolation: { escapeValue: false },
  })
  return ((key: string, opts?: Record<string, unknown>) => instance.t(key, opts)) as TFn
}

function renderSection(
  os: ShortcutOs,
  overrides: Partial<Parameters<typeof ShortcutsSection>[0]> = {},
  lng: 'en' | 'pt-BR' = 'en'
): string {
  return renderToStaticMarkup(
    createElement(ShortcutsSection, {
      t: makeT(lng),
      shortcuts: defaultShortcuts(os),
      shortcutsOs: os,
      closeShortcut: defaultClosePopup(os),
      drawerShortcut: defaultDrawerShortcut(os),
      openFolderShortcut: defaultOpenFolderShortcut(os),
      openMode: 'popup',
      recording: null,
      setRecording: vi.fn(),
      setOpenModeState: vi.fn(),
      setCloseShortcutState: vi.fn(),
      disableShortcut: vi.fn(),
      disableOpenFolderShortcut: vi.fn(),
      resetShortcuts: vi.fn(),
      ...overrides,
    })
  )
}

describe('ShortcutsSection open-folder row', () => {
  it('renders the OS file manager name and default accelerator', () => {
    const mac = renderSection('mac')
    expect(mac).toContain('Open folder (Finder)')
    expect(mac).toContain('⌘⌃O')
    expect(mac).not.toContain('Conflict')

    const win = renderSection('win')
    expect(win).toContain('Open folder (Explorer)')
    expect(win).toContain('Ctrl+Alt+O')

    const ptMac = renderSection('mac', {}, 'pt-BR')
    expect(ptMac).toContain('Abrir pasta (Finder)')
  })

  it('shows Off when disabled and flags conflicts against drawer or tool shortcuts', () => {
    const disabled = renderSection('mac', { openFolderShortcut: null })
    expect(disabled).toContain('Open folder (Finder)')
    expect(disabled).toContain('Off')

    const drawerConflict = renderSection('mac', { openFolderShortcut: defaultDrawerShortcut('mac') })
    expect(drawerConflict.match(/> Conflict</g) ?? drawerConflict.match(/Conflict/g)).toBeTruthy()
    // Both Drawer and Open folder show the conflict indicator (title + text each -> 4 occurrences).
    expect((drawerConflict.match(/title="Conflict"/g) ?? []).length).toBe(2)

    const toolConflict = renderSection('mac', { openFolderShortcut: defaultShortcuts('mac').browser })
    expect((toolConflict.match(/title="Conflict"/g) ?? []).length).toBe(2)
  })
})
