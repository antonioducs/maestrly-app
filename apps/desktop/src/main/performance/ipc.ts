import { app, powerMonitor } from 'electron'
import { startEventLoopSampler, stopEventLoopSampler } from './latency'
import type { IpcRegistrar } from '../ipc-registrar'
import { getPerformanceDiagnostics, resetPerformanceCounters } from './metrics'
import { isMemoryAutoReclaimEnabled, runMemoryReclaim, setMemoryAutoReclaimEnabled } from './memory-reclaimer'

/** Only sample timer drift in the background. Full diagnostics remain on demand. */
export function registerPerformanceIpc(reg: IpcRegistrar): void {
  startEventLoopSampler()
  powerMonitor.on('suspend', stopEventLoopSampler)
  powerMonitor.on('resume', startEventLoopSampler)
  app.once('will-quit', () => {
    stopEventLoopSampler()
    powerMonitor.off('suspend', stopEventLoopSampler)
    powerMonitor.off('resume', startEventLoopSampler)
  })

  reg.mhandle('performance:diagnostics', () => getPerformanceDiagnostics())
  reg.mhandle('performance:counters-reset', () => {
    resetPerformanceCounters()
  })
  reg.handle('performance:auto-reclaim-get', () => isMemoryAutoReclaimEnabled())
  reg.on('performance:auto-reclaim-set', (_e, enabled: boolean) => {
    setMemoryAutoReclaimEnabled(enabled === true)
  })
  reg.mhandle('performance:reclaim-now', () => runMemoryReclaim('manual'))
}
