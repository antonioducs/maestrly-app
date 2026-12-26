import os from 'node:os'
import { app } from 'electron'
import { readFleetServerRecords } from '../fleet/client/settings'
import type { HostFilesRoutes } from '../fleet/instance/host-files-http'
import type { EditorRoutes } from '../fleet/instance/server'
import { holdAwake } from '../power-manager'
import type { IpcHandlerTable } from '../remote-host/ipc-handler-table'
import type { PeerPairingPromptView } from '../../shared/peer'
import type { RemoteHostInfo, RemoteOs } from '../../shared/remote-bridge'
import type { PeerAttentionSource } from './attention'
import { PeerController } from './controller'
import { PeerHosting } from './hosting'
import { loadOrCreateIdentity, type PeerIdentity, renameIdentity, storedPeerName } from './identity'
import { PeerHosts } from './peer-hosts'
import { appPeerStorage } from './storage'
import { PeerStore } from './store'

const MAX_ADDRESSES = 8

let store: PeerStore | null = null
let identity: PeerIdentity | null = null
let hosting: PeerHosting | null = null
let hosts: PeerHosts | null = null
let controller: PeerController | null = null
const overviewListeners = new Set<() => void>()
const promptListeners = new Set<(prompt: PeerPairingPromptView) => void>()
const overviewChanged = (): void => {
  for (const listener of [...overviewListeners]) listener()
}

/** The owner's other computers this profile paired with. */
export function peerStore(): PeerStore {
  store ??= new PeerStore(appPeerStorage)
  return store
}

/** The paired computers as hosts of this computer's windows. */
export function peerHosts(): PeerHosts {
  hosts ??= new PeerHosts({ store: peerStore() })
  return hosts
}

/** The name this computer has on the first server it paired with, as the owner chose it there, else its host name. */
const defaultPeerName = (): string => readFleetServerRecords()[0]?.deviceName || os.hostname()

/** This profile's identity among the owner's computers, created on first use; null without a keyring. */
export function peerIdentity(): PeerIdentity | null {
  identity ??= loadOrCreateIdentity(appPeerStorage, { defaultName: defaultPeerName })
  return identity
}

/** Settings → Computers and the pairing dialogs of this computer. */
export function peerController(): PeerController {
  controller ??= new PeerController({
    available: () => appPeerStorage.secretsAvailable(),
    name: () => storedPeerName(appPeerStorage) ?? defaultPeerName(),
    identity: peerIdentity,
    rename: (name) => {
      if (!peerIdentity() || !renameIdentity(appPeerStorage, name)) return false
      // Loaded again with the new name, which the peer server answers from then on.
      identity = null
      return true
    },
    store: peerStore(),
    hosting: () => hosting,
    appVersion: app.getVersion(),
    os: localPeerOs(),
    localAddresses: localPeerAddresses,
    onChange: overviewChanged,
    onPrompt: (prompt) => {
      for (const listener of [...promptListeners]) listener(prompt)
    },
  })
  return controller
}

/** Calls `listener` whenever what Settings → Computers shows changes; returns its removal. */
export function onPeerOverviewChanged(listener: () => void): () => void {
  overviewListeners.add(listener)
  return () => overviewListeners.delete(listener)
}

/** Calls `listener` when another computer asks to pair with this one; returns its removal. */
export function onPeerPairingRequested(listener: (prompt: PeerPairingPromptView) => void): () => void {
  promptListeners.add(listener)
  return () => promptListeners.delete(listener)
}

export const localPeerOs = (): RemoteOs =>
  process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'

const VIRTUAL_INTERFACE = /^(?:docker|br-|veth|virbr|podman|cni|flannel|kube|lo)/i

function isTailscaleIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

function isTailscaleIpv6(address: string): boolean {
  return address.toLowerCase().startsWith('fd7a:115c:a1e0:')
}

/**
 * Where the owner's other computers and phones may reach this one: Tailscale addresses first (reachable from anywhere),
 * then private LAN IPv4 addresses, then this computer's host name, then remaining non-virtual addresses.
 */
export function localPeerAddresses(): string[] {
  const tailscale: string[] = []
  const lanIpv4: string[] = []
  const other: string[] = []
  const virtual: string[] = []
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    const isVirtual = VIRTUAL_INTERFACE.test(iface)
    for (const item of list ?? []) {
      if (item.internal) continue
      if (item.family === 'IPv6' && item.address.toLowerCase().startsWith('fe80')) continue
      if (item.family === 'IPv4' && isTailscaleIpv4(item.address)) tailscale.push(item.address)
      else if (item.family === 'IPv6' && isTailscaleIpv6(item.address)) tailscale.push(item.address)
      else if (isVirtual) virtual.push(item.address)
      else if (item.family === 'IPv4') lanIpv4.push(item.address)
      else other.push(item.address)
    }
  }
  const hostname = os.hostname()
  return [...new Set([...tailscale, ...lanIpv4, hostname, ...other, ...virtual].filter(Boolean))].slice(
    0,
    MAX_ADDRESSES
  )
}

/** Shares this desktop with the owner's other computers and phones while the owner keeps hosting on. */
export function startPeerHosting(deps: {
  table: IpcHandlerTable
  hostFiles: HostFilesRoutes & { sweep(): Promise<unknown> }
  editor: EditorRoutes & { closeAll(): void }
  hostInfo(): RemoteHostInfo
  attention?: PeerAttentionSource | null
}): PeerHosting {
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    console.error(JSON.stringify({ component: 'peer-host', level, message }))
  const started: PeerHosting = new PeerHosting({
    storage: appPeerStorage,
    identity: peerIdentity,
    store: peerStore(),
    appVersion: app.getVersion(),
    os: localPeerOs(),
    hub: { table: deps.table, appVersion: app.getVersion(), hostInfo: deps.hostInfo, log },
    hostFiles: deps.hostFiles,
    editor: deps.editor,
    attention: deps.attention,
    holdAwake,
    localAddresses: localPeerAddresses,
    // The code shows in this computer's window only: it is never logged.
    onPrompt: (prompt) => {
      log('info', `Pairing with ${prompt.name}: ${prompt.outcome}`)
      peerController().receivePrompt(prompt)
    },
    onChange: () => {
      log('info', `Hosting ${started.enabled() ? 'on' : 'off'}, ${started.connected().length} device(s) connected`)
      overviewChanged()
    },
    // An end-to-end test's instances reach each other on loopback only, never on the machine's network.
    ...(process.env.AGENTS_E2E === '1' ? { bind: { host: '127.0.0.1', port: 0 } } : {}),
  })
  hosting = started
  overviewChanged()
  return started
}

/** The sharing of this desktop, once the main process started it. */
export const peerHosting = (): PeerHosting | null => hosting
