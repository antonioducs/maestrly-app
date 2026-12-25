import { router } from 'expo-router'
import { useI18n } from '../i18n'
import { isComputerServer, type PairedServer } from '../servers/registry'
import { useServers } from '../servers/ServersProvider'
import { Cell } from '../ui/primitives/Cell'
import { Group } from '../ui/primitives/Group'
import { SheetScreen } from '../ui/SheetScreen'

function subtitleOf(server: PairedServer): string {
  if (isComputerServer(server) && server.peer) {
    if (server.peer.trustedOrigin) return server.peer.trustedOrigin.replace(/^https?:\/\//, '')
    const first = server.peer.addresses[0]
    if (first) return server.peer.port === 7690 ? first : `${first}:${server.peer.port}`
  }
  return server.origin.replace(/^https?:\/\//, '')
}

export default function Servers() {
  const { t } = useI18n()
  const { servers, active, activate } = useServers()
  const computers = servers.filter(isComputerServer)
  const botServers = servers.filter((item) => !isComputerServer(item))

  return (
    <SheetScreen title={t('servers.title')} onDone={() => router.back()}>
      {computers.length > 0 ? (
        <Group label={t('servers.computers')}>
          {computers.map((computer) => (
            <Cell
              key={computer.id}
              icon="laptop"
              label={computer.name}
              sub={subtitleOf(computer)}
              checked={computer.id === active?.id}
              role="radio"
              accessibilityLabel={
                computer.id === active?.id ? `${computer.name}, ${t('servers.active')}` : computer.name
              }
              onPress={() => void activate(computer.id).then(() => router.back())}
            />
          ))}
        </Group>
      ) : null}
      {botServers.length > 0 ? (
        <Group label={t('servers.botServers')} foot={t('servers.foot')}>
          {botServers.map((server) => (
            <Cell
              key={server.id}
              icon="server"
              label={server.name}
              sub={subtitleOf(server)}
              checked={server.id === active?.id}
              role="radio"
              accessibilityLabel={server.id === active?.id ? `${server.name}, ${t('servers.active')}` : server.name}
              onPress={() => void activate(server.id).then(() => router.back())}
            />
          ))}
        </Group>
      ) : null}
      <Group foot={botServers.length === 0 ? t('servers.foot') : undefined}>
        <Cell icon="plus" label={t('servers.add')} tone="brass" onPress={() => router.push('/scan')} />
      </Group>
    </SheetScreen>
  )
}
