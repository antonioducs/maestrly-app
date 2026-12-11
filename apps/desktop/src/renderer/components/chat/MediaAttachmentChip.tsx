import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileAudio, FileVideo, ScanText } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useHostApi, useHostId } from '@/lib/hosts/host-context'
import { useHostInfo } from '@/lib/hosts/use-hosts'
import type { MessagePart } from '../../../shared/chat'

const CHIP = 'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] text-foreground'

/**
 * Audio or video attachment in a sent message. Once persisted (carries its artifactId), clicking opens the media
 * file in the operating system's viewer (or downloads and opens locally when connected to a remote host).
 */
export function MediaAttachmentChip({
  part,
  conversationId,
  messageId,
}: {
  part: Extract<MessagePart, { type: 'file' }>
  conversationId: string
  messageId: string
}) {
  const { t } = useTranslation('chat')
  const api = useHostApi()
  const host = useHostInfo()
  const hostId = useHostId()
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const isAudio = part.kind === 'audio'
  const Icon = isAudio ? FileAudio : FileVideo
  const badge = isAudio ? t('messages.audioBadge') : t('messages.videoBadge')

  const content = (
    <>
      <Icon className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="text-[10px] font-medium uppercase text-muted-foreground">{badge}</span>
      <span className="max-w-[160px] truncate">{part.name}</span>
      {part.description && (
        <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] text-emerald-300">
          <ScanText className="h-2.5 w-2.5" />
          {t('messages.imageDescribedBadge')}
        </span>
      )}
    </>
  )

  const viaDownload = host.remote && !host.desktopEffects
  if (!part.artifactId || (!host.desktopEffects && !viaDownload)) {
    return (
      <span className={cn(CHIP, 'border-white/[0.08] bg-white/[0.04]')} title={part.name}>
        {content}
      </span>
    )
  }

  const open = async () => {
    setOpening(true)
    try {
      if (viaDownload) {
        const file = await api.chatAttachmentMediaFile(conversationId, messageId, part.id)
        setFailed(!file.ok)
        if (file.ok) await window.api.transfersOpen(hostId, file.path)
      } else {
        const result = await api.chatOpenAttachmentMedia(conversationId, messageId, part.id)
        setFailed(!result.ok)
      }
    } catch {
      setFailed(true)
    } finally {
      setOpening(false)
    }
  }

  return (
    <button
      type="button"
      onClick={() => void open()}
      disabled={opening}
      title={failed ? t('messages.mediaOpenFailed') : t('messages.openMedia', { name: part.name })}
      className={cn(
        CHIP,
        'cursor-pointer transition-colors disabled:cursor-progress',
        failed
          ? 'border-destructive/50 bg-destructive/10'
          : 'border-white/[0.08] bg-white/[0.04] hover:border-white/[0.16] hover:bg-white/[0.07]'
      )}
    >
      {content}
    </button>
  )
}
