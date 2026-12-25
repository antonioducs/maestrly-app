import { FLEET_DEVICES_FEATURE } from '@maestrly/bot-fleet-protocol'
import Constants from 'expo-constants'
import { router } from 'expo-router'
import { useState } from 'react'
import { View } from 'react-native'
import { useChats } from '../chats/react'
import type { ChatsState } from '../chats/state'
import { useI18n, type LocalePreference } from '../i18n'
import { isComputerServer } from '../servers/registry'
import { useServers } from '../servers/ServersProvider'
import { useTheme, type ThemePreference } from '../theme/ThemeProvider'
import { confirm } from '../ui/confirm'
import { Button } from '../ui/primitives/Button'
import { Cell } from '../ui/primitives/Cell'
import { Group } from '../ui/primitives/Group'
import { Segmented } from '../ui/primitives/Segmented'
import { AppText } from '../ui/primitives/Text'
import { DictationSettings } from '../ui/sheets/DictationSettings'
import { NotificationSettings } from '../ui/sheets/NotificationSettings'
import { SheetScreen } from '../ui/SheetScreen'

const selectHosted = (state: ChatsState) => state.hosted

export default function Settings() {
  const theme = useTheme()
  const { t, preference, setPreference } = useI18n()
  const { active, forget, deviceName } = useServers()
  const [busy, setBusy] = useState(false)
  const computer = isComputerServer(active)
  const hosted = useChats(selectHosted) || computer
  const server = active?.name ?? ''
  const hostSubtitle =
    computer && active?.peer
      ? active.peer.trustedOrigin
        ? active.peer.trustedOrigin.replace(/^https?:\/\//, '')
        : active.peer.addresses[0]
          ? active.peer.port === 7690
            ? active.peer.addresses[0]
            : `${active.peer.addresses[0]}:${active.peer.port}`
          : active.origin.replace(/^https?:\/\//, '')
      : (active?.origin.replace(/^https?:\/\//, '') ?? '')

  async function unpair() {
    if (!active) return
    const sure = await confirm({
      title: t('settings.unpairTitle', { server }),
      message: t('settings.unpairBody', { server }),
      confirmLabel: t('settings.unpairConfirm'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    })
    if (!sure) return
    setBusy(true)
    try {
      await forget(active.id, { remote: true })
    } catch {
      // The server could not be told; forgetting it here leaves this phone listed there until `devices revoke`.
      const anyway = await confirm({
        title: t('settings.forgetTitle', { server }),
        message: t('settings.forgetBody'),
        confirmLabel: t('settings.forgetConfirm'),
        cancelLabel: t('common.cancel'),
        destructive: true,
      })
      if (!anyway) {
        setBusy(false)
        return
      }
      await forget(active.id, { remote: false })
    }
    setBusy(false)
    router.dismissAll()
    router.replace('/')
  }

  return (
    <SheetScreen title={t('settings.title')} onDone={() => router.back()}>
      {active ? (
        <Group label={t(computer ? 'settings.computer' : 'settings.server')}>
          <Cell
            icon={computer ? 'laptop' : 'server'}
            label={active.name}
            sub={hostSubtitle}
            chevron
            onPress={() => router.push('/servers')}
          />
          {!computer && active.features.includes(FLEET_DEVICES_FEATURE) ? (
            <Cell icon="smartphone" label={t('devices.title')} chevron onPress={() => router.push('/devices')} />
          ) : null}
        </Group>
      ) : null}
      <NotificationSettings />
      {hosted ? (
        <Group label={t('settings.newChats')} foot={t('settings.newChatsFoot', { server })}>
          <Cell icon="message" label={t('chat.defaults.title')} chevron onPress={() => router.push('/chat-defaults')} />
        </Group>
      ) : null}
      {hosted ? (
        <Group label={t('settings.subscriptions')} foot={t('settings.subscriptionsFoot', { server })}>
          <Cell icon="gauge" label={t('usage.title')} chevron onPress={() => router.push('/usage')} />
        </Group>
      ) : null}
      <AppText
        variant="label"
        tone="muted"
        accessibilityRole="header"
        style={{ marginTop: 18, marginBottom: 7, marginHorizontal: 6 }}
      >
        {t('settings.appearance')}
      </AppText>
      <Segmented<ThemePreference>
        label={t('settings.appearance')}
        value={theme.preference}
        onChange={theme.setPreference}
        options={[
          { value: 'system', label: t('theme.system') },
          { value: 'light', label: t('theme.light') },
          { value: 'dark', label: t('theme.dark') },
        ]}
      />
      <AppText
        variant="label"
        tone="muted"
        accessibilityRole="header"
        style={{ marginTop: 18, marginBottom: 7, marginHorizontal: 6 }}
      >
        {t('settings.language')}
      </AppText>
      <Segmented<LocalePreference>
        label={t('settings.language')}
        value={preference}
        onChange={setPreference}
        options={[
          { value: 'system', label: t('language.system') },
          { value: 'en', label: t('language.en') },
          { value: 'pt-BR', label: t('language.pt-BR') },
        ]}
      />
      <AppText variant="small" tone="muted" style={{ marginTop: 7, marginHorizontal: 6 }}>
        {t('settings.languageFoot')}
      </AppText>
      <DictationSettings />
      {active ? (
        <Group label={t('settings.thisPhone')} foot={t('settings.unpairFoot', { server })}>
          <Cell label={t('settings.deviceName')} value={active.deviceName || deviceName} />
          <View style={{ padding: 4 }}>
            <Button
              label={t('settings.unpair', { server })}
              variant="danger"
              busy={busy}
              onPress={() => void unpair()}
            />
          </View>
        </Group>
      ) : null}
      <AppText variant="small" tone="faint" style={{ textAlign: 'center', marginTop: 24 }}>
        {t('settings.about', { version: Constants.expoConfig?.version ?? '' })}
      </AppText>
    </SheetScreen>
  )
}
