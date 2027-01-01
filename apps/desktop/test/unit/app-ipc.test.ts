import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestRegistrar } from './ipc-registrar-test-utils'

const { showErrorBox } = vi.hoisted(() => ({ showErrorBox: vi.fn() }))

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0-test'), isPackaged: false },
  dialog: { showErrorBox },
  shell: { openExternal: vi.fn() },
}))

vi.mock('../../src/main/channel', () => ({
  getChannelInfo: vi.fn(() => ({ channel: 'dev', productName: 'Maestrly' })),
  getInstanceId: vi.fn(() => 'instance-id'),
}))

vi.mock('../../src/main/i18n', () => ({
  tMain: vi.fn(() => (key: string) => key),
}))

vi.mock('../../src/main/open-external', () => ({
  getOpenTargets: vi.fn(),
  openExternal: vi.fn(),
}))

vi.mock('../../src/main/store', () => ({
  getConversation: vi.fn(),
  getWorkspace: vi.fn(),
}))

vi.mock('../../src/main/standalone-conversation-service', () => ({
  validateStandaloneConversationDirectory: vi.fn(),
}))

import { openExternalTarget, registerAppIpc } from '../../src/main/app-ipc'
import { openExternal } from '../../src/main/open-external'
import { validateStandaloneConversationDirectory } from '../../src/main/standalone-conversation-service'
import { getConversation } from '../../src/main/store'

describe('registerAppIpc', () => {
  afterEach(() => {
    delete process.env.AGENTS_HIDE_CHANNEL_BADGE
    vi.clearAllMocks()
  })

  it('registers external opening and app identity with the expected registrars', () => {
    const { reg, handles, mhandles, ons, mons } = createTestRegistrar()

    registerAppIpc(reg)

    expect([...handles.keys()].sort()).toEqual(['app:info', 'open:targets'])
    expect([...mhandles.keys()].sort()).toEqual(['open:external', 'open:url'])
    expect(ons.size).toBe(0)
    expect(mons.size).toBe(0)
  })

  it('hides the badge only when the local recording flag is enabled', () => {
    const { reg, handles } = createTestRegistrar()
    registerAppIpc(reg)
    const appInfo = handles.get('app:info')
    expect(appInfo).toBeDefined()

    expect(appInfo!({} as never)).toMatchObject({
      channel: 'dev',
      instanceId: 'instance-id',
      hideChannelBadge: false,
    })

    process.env.AGENTS_HIDE_CHANNEL_BADGE = '1'
    expect(appInfo!({} as never)).toMatchObject({
      channel: 'dev',
      instanceId: 'instance-id',
      hideChannelBadge: true,
    })
  })

  it('opens workspace and standalone conversation folders and reports validation errors safely', async () => {
    vi.mocked(openExternal).mockResolvedValue({ ok: true })
    vi.mocked(getConversation).mockReturnValue({ scope: 'project', cwd: '/repo/worktree' } as never)
    expect(await openExternalTarget('conv', 'c1', 'finder')).toEqual({ ok: true })
    expect(openExternal).toHaveBeenCalledWith('/repo/worktree', 'finder')
    expect(showErrorBox).not.toHaveBeenCalled()

    vi.mocked(getConversation).mockReturnValue({ scope: 'standalone', cwd: '/managed/chat' } as never)
    vi.mocked(validateStandaloneConversationDirectory).mockResolvedValue('/managed/chat')
    expect(await openExternalTarget('conv', 'c2', 'finder')).toEqual({ ok: true })
    expect(openExternal).toHaveBeenLastCalledWith('/managed/chat', 'finder')

    vi.mocked(validateStandaloneConversationDirectory).mockRejectedValue(new Error('Unsafe standalone chat directory.'))
    expect(await openExternalTarget('conv', 'c2', 'finder')).toEqual({
      ok: false,
      error: 'Unsafe standalone chat directory.',
    })
    expect(showErrorBox).toHaveBeenCalledWith('dialog.cannotOpenTitle', 'Unsafe standalone chat directory.')
  })
})
