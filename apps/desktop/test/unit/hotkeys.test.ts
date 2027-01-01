import { describe, expect, it, vi } from 'vitest'
import {
  attachConversationOpenFolderCapture,
  attachHotkeyCapture,
  setActiveDrawerShortcut,
  setActiveOpenFolderShortcut,
  setActiveShortcuts,
  setHotkeyHandler,
} from '../../src/main/hotkeys'
import {
  defaultDrawerShortcut,
  defaultOpenFolderShortcut,
  defaultShortcuts,
  mergeShortcuts,
} from '../../src/shared/shortcuts'

function capture() {
  let listener: ((event: { preventDefault(): void }, input: Record<string, unknown>) => void) | null = null
  const wc = {
    on: vi.fn((event: string, next: typeof listener) => {
      if (event === 'before-input-event') listener = next
    }),
  }
  attachHotkeyCapture(wc as never)
  return (accepted: boolean) => {
    const preventDefault = vi.fn()
    listener?.(
      { preventDefault },
      {
        type: 'keyDown',
        key: 'b',
        code: 'KeyB',
        meta: true,
        control: true,
        alt: false,
        shift: false,
        isAutoRepeat: false,
      }
    )
    expect(preventDefault).toHaveBeenCalledTimes(accepted ? 1 : 0)
  }
}

describe('captura central dos atalhos', () => {
  it('consumes the combination only when the tool gate accepts the action', () => {
    setActiveShortcuts(defaultShortcuts('mac'))
    const accepted = vi.fn(() => false)
    setHotkeyHandler({
      visibleConvId: () => 'conv-1',
      isSuppressed: () => false,
      openPopup: accepted,
      openFloating: vi.fn(() => false),
      closeTop: vi.fn(() => false),
      toggleDrawer: vi.fn(() => false),
      openFolder: vi.fn(() => false),
    })
    const press = capture()

    press(false)
    accepted.mockReturnValue(true)
    press(true)
  })

  it('toggles the drawer and consumes the shortcut when a conversation is visible', () => {
    setActiveDrawerShortcut(defaultDrawerShortcut('mac'))
    const toggleDrawer = vi.fn(() => true)
    setHotkeyHandler({
      visibleConvId: () => 'conv-1',
      isSuppressed: () => false,
      openPopup: vi.fn(() => false),
      openFloating: vi.fn(() => false),
      closeTop: vi.fn(() => false),
      toggleDrawer,
      openFolder: vi.fn(() => false),
    })
    let listener: (event: { preventDefault(): void }, input: Record<string, unknown>) => void = () => undefined
    attachHotkeyCapture({ on: (_event: string, cb: typeof listener) => (listener = cb) } as never)
    const preventDefault = vi.fn()
    listener(
      { preventDefault },
      {
        type: 'keyDown',
        key: 'd',
        code: 'KeyD',
        meta: true,
        control: true,
        alt: false,
        shift: false,
        isAutoRepeat: false,
      }
    )
    expect(toggleDrawer).toHaveBeenCalledWith('conv-1')
    expect(preventDefault).toHaveBeenCalledOnce()
  })

  it('opens the conversation folder when visible and unsuppressed, and honors disable/fallthrough', () => {
    setActiveShortcuts(defaultShortcuts('mac'))
    setActiveOpenFolderShortcut(defaultOpenFolderShortcut('mac'))
    let visible: string | null = 'conv-1'
    let suppressed = false
    const openFolder = vi.fn(() => true)
    const openPopup = vi.fn(() => true)
    setHotkeyHandler({
      visibleConvId: () => visible,
      isSuppressed: () => suppressed,
      openPopup,
      openFloating: vi.fn(() => false),
      closeTop: vi.fn(() => false),
      toggleDrawer: vi.fn(() => false),
      openFolder,
    })
    let listener: (event: { preventDefault(): void }, input: Record<string, unknown>) => void = () => undefined
    attachHotkeyCapture({ on: (_event: string, cb: typeof listener) => (listener = cb) } as never)

    const fire = (code = 'KeyO', key = 'o') => {
      const preventDefault = vi.fn()
      listener(
        { preventDefault },
        {
          type: 'keyDown',
          key,
          code,
          meta: true,
          control: true,
          alt: false,
          shift: false,
          isAutoRepeat: false,
        }
      )
      return preventDefault
    }

    expect(fire()).toHaveBeenCalledOnce()
    expect(openFolder).toHaveBeenCalledWith('conv-1')

    // Suppressed modal or no visible conversation does not trigger or consume.
    openFolder.mockClear()
    suppressed = true
    expect(fire()).not.toHaveBeenCalled()
    expect(openFolder).not.toHaveBeenCalled()
    suppressed = false
    visible = null
    expect(fire()).not.toHaveBeenCalled()
    expect(openFolder).not.toHaveBeenCalled()

    // Rejected openFolder (e.g. remote conversation) falls through to matching tool shortcuts.
    visible = 'remote/conv-2'
    openFolder.mockReturnValue(false)
    setActiveShortcuts(mergeShortcuts('mac', { files: defaultOpenFolderShortcut('mac') }))
    expect(fire()).toHaveBeenCalledOnce()
    expect(openFolder).toHaveBeenCalledWith('remote/conv-2')
    expect(openPopup).toHaveBeenCalledWith('remote/conv-2', 'files')

    // Disabled open-folder shortcut does nothing.
    openFolder.mockClear()
    openPopup.mockClear()
    setActiveShortcuts(defaultShortcuts('mac'))
    setActiveOpenFolderShortcut(null)
    expect(fire()).not.toHaveBeenCalled()
    expect(openFolder).not.toHaveBeenCalled()
  })

  it('captures the open-folder shortcut inside a detached conversation window', () => {
    setActiveOpenFolderShortcut(defaultOpenFolderShortcut('mac'))
    const openFolder = vi.fn(() => true)
    setHotkeyHandler({
      visibleConvId: () => null,
      isSuppressed: () => false,
      openPopup: vi.fn(() => false),
      openFloating: vi.fn(() => false),
      closeTop: vi.fn(() => false),
      toggleDrawer: vi.fn(() => false),
      openFolder,
    })
    let listener: (event: { preventDefault(): void }, input: Record<string, unknown>) => void = () => undefined
    attachConversationOpenFolderCapture(
      { on: (_event: string, cb: typeof listener) => (listener = cb) } as never,
      'detached-conv'
    )
    const preventDefault = vi.fn()
    listener(
      { preventDefault },
      {
        type: 'keyDown',
        key: 'o',
        code: 'KeyO',
        meta: true,
        control: true,
        alt: false,
        shift: false,
        isAutoRepeat: false,
      }
    )
    expect(openFolder).toHaveBeenCalledWith('detached-conv')
    expect(preventDefault).toHaveBeenCalledOnce()
  })
})
