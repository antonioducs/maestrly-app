/** Contenteditable composer with structured file and agent mentions.
 * Preserve mention identities, caret placement, and IME composition across React updates. */
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  forwardRef,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { FileCode, Folder, Bot, Box } from 'lucide-react'
import { cn } from '@/lib/utils'
import { BotAvatar } from '@/components/fleet/BotAvatar'
import { cachedBotAvatarUrl, loadBotAvatar } from '@/lib/fleet/bot-avatar'
import { useFleetServerId } from '@/lib/fleet/server-context'
import { findMentions } from '../../../shared/chat-mentions'
import {
  filterPeerMentionOptions,
  findPeerMentions,
  isDuplicatePeerName,
  peerMentionMatchRange,
  type PeerMentionOption,
} from '../../../shared/chat-peer-mentions'
import { validateStructuredAgentMentions, type StructuredAgentMentionDraft } from '../../../shared/chat-agent-mentions'
import { normalizeSubagentProfileKey, type SubagentAgentDto } from '../../../shared/subagent-profiles'
import type { ChatFileHit } from '../../../shared/chat'
import { NO_FLEET_SERVER, type FleetServerId } from '../../../shared/fleet-servers'

export interface MentionEditorHandle {
  serialize(): { text: string; mentions: StructuredAgentMentionDraft[] }

  focus(): void
}

export interface MentionEditorProps {
  value: string
  onChange: (text: string) => void
  onMentionsChange?: (mentions: StructuredAgentMentionDraft[]) => void
  structuredAgentMentions?: StructuredAgentMentionDraft[]

  agents: SubagentAgentDto[] | null
  /** Other bots, in a bot's conversation: given, `@` lists them instead of files. */
  peers?: PeerMentionOption[] | null
  /** Whether a picked bot goes in as a chip; false leaves the typed `@text` as it was. */
  onPickPeer?: (peer: PeerMentionOption) => boolean | Promise<boolean>
  disabled?: boolean
  placeholder?: string
  className?: string
  maxHeight?: number

  onSearchFiles?: (query: string) => Promise<ChatFileHit[]>
  /** Optional handler for opening a file chip. */
  onOpenMention?: (path: string, startLine?: number, endLine?: number) => void

  onAddFiles?: (files: File[]) => void

  onRequestSubmit?: () => void

  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => boolean
  /** Focus the inline editor and place the caret at the end on mount. */
  autoFocus?: boolean
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)

const FILE_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>'
const FOLDER_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>'
const BOT_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>'

function makeChip(
  document: Document,
  t: TFunction<'chat'>,
  path: string,
  startLine?: number,
  endLine?: number
): HTMLSpanElement {
  const span = document.createElement('span')
  span.dataset.mention = path
  if (startLine) span.dataset.sl = String(startLine)
  if (endLine) span.dataset.el = String(endLine)
  span.contentEditable = 'false'
  span.className =
    'mx-0.5 inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-sky-400/25 bg-sky-400/[0.14] px-1.5 py-0.5 align-middle text-[13px] text-sky-300 hover:bg-sky-400/[0.2]'
  const isDir = path.endsWith('/')
  const clean = path.replace(/\/+$/, '')
  const base = clean.split('/').pop() || clean
  const label = startLine ? `${base}:L${startLine}${endLine && endLine !== startLine ? '-' + endLine : ''}` : base
  span.title = t('composer.chipOpenTitle', { path: clean })
  span.innerHTML =
    `<span class="shrink-0">${isDir ? FOLDER_SVG : FILE_SVG}</span>` +
    `<span class="max-w-[220px] truncate">${escapeHtml(label)}</span>` +
    `<span data-x title="${escapeHtml(t('composer.remove'))}" class="ml-0.5 rounded px-0.5 text-sky-300/70 hover:bg-sky-400/25 hover:text-sky-100">×</span>`
  return span
}

function makeAgentChip(document: Document, t: TFunction<'chat'>, agent: SubagentAgentDto, id: string): HTMLSpanElement {
  const span = document.createElement('span')
  span.dataset.agentMention = agent.name
  span.dataset.agentMentionId = id
  span.contentEditable = 'false'
  span.className =
    'mx-0.5 inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-indigo-400/25 bg-indigo-400/[0.14] px-1.5 py-0.5 align-middle text-[13px] text-indigo-300 hover:bg-indigo-400/[0.2]'
  span.title = agent.virtual ? t('composer.agentChipVirtual', { name: agent.name }) : agent.description || agent.name
  span.innerHTML =
    `<span class="shrink-0">${BOT_SVG}</span>` +
    `<span class="max-w-[220px] truncate">${escapeHtml(agent.name)}</span>` +
    `<span data-x title="${escapeHtml(t('composer.remove'))}" class="ml-0.5 rounded px-0.5 text-indigo-300/70 hover:bg-indigo-400/25 hover:text-indigo-100">×</span>`
  return span
}

function PeerHighlight({ text, query }: { text: string; query: string }) {
  const match = peerMentionMatchRange(text, query)
  if (!match) return <>{text}</>
  return (
    <>
      {text.slice(0, match.start)}
      <mark className="rounded-[3px] bg-foreground/20 text-inherit">{text.slice(match.start, match.end)}</mark>
      {text.slice(match.end)}
    </>
  )
}

/** A bot mentioned in another bot's conversation; it goes out as `@Name`, which the bot resolves with its peer list. */
function makePeerChip(
  document: Document,
  t: TFunction<'chat'>,
  peer: Pick<PeerMentionOption, 'id' | 'name' | 'tint' | 'avatar' | 'environment'>,
  serverId: FleetServerId,
  showEnvironment: boolean
): HTMLSpanElement {
  const span = document.createElement('span')
  span.dataset.peerMention = peer.id
  span.dataset.peerName = peer.name
  span.contentEditable = 'false'
  span.className =
    'mx-0.5 inline-flex select-none items-center gap-1 rounded-md border border-white/[0.14] bg-white/[0.06] py-0.5 pl-0.5 pr-1.5 align-middle text-[13px] text-foreground'
  span.title = peer.environment
    ? t('composer.peerChipTitleEnvironment', { name: peer.name, environment: peer.environment })
    : t('composer.peerChipTitle', { name: peer.name })
  const envHtml =
    showEnvironment && peer.environment
      ? `<span class="max-w-[110px] truncate text-[11px] text-muted-foreground">· ${escapeHtml(peer.environment)}</span>`
      : ''
  span.innerHTML =
    `<span aria-hidden="true" data-peer-avatar class="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded text-[9.5px] font-semibold text-white">${escapeHtml(peer.name.charAt(0).toUpperCase())}</span>` +
    `<span class="max-w-[220px] truncate">${escapeHtml(peer.name)}</span>` +
    envHtml +
    `<span data-x title="${escapeHtml(t('composer.remove'))}" class="ml-0.5 cursor-pointer rounded px-0.5 text-muted-foreground hover:bg-white/[0.1] hover:text-foreground">×</span>`
  const avatar = span.querySelector<HTMLElement>('[data-peer-avatar]')
  if (avatar) {
    avatar.style.background = peer.tint
    const setImage = (url: string) => {
      const img = document.createElement('img')
      img.src = url
      img.alt = ''
      img.draggable = false
      img.className = 'size-full rounded-[inherit] object-cover'
      avatar.replaceChildren(img)
    }
    const cached = cachedBotAvatarUrl(serverId, peer.id, peer.avatar)
    if (cached) {
      setImage(cached)
    } else if (peer.avatar) {
      void loadBotAvatar(serverId, peer.id, peer.avatar)
        .then((url) => {
          if (url && avatar.isConnected) setImage(url)
        })
        .catch(() => {})
    }
  }
  return span
}

function insertChipAt(
  editor: HTMLElement,
  node: Text,
  atOffset: number,
  trigger: '@' | '#',
  chip: HTMLSpanElement
): void {
  const document = editor.ownerDocument
  const parent = node.parentNode
  if (!parent) return
  const full = node.textContent ?? ''
  const beforeAt = full.slice(0, atOffset)
  const tokenRest = new RegExp(`[^\\s${trigger}]*`).exec(full.slice(atOffset + 1))?.[0] ?? ''
  const after = full.slice(atOffset + 1 + tokenRest.length)
  const space = document.createTextNode(' ' + after)
  if (beforeAt) parent.insertBefore(document.createTextNode(beforeAt), node)
  parent.insertBefore(chip, node)
  parent.insertBefore(space, node)
  parent.removeChild(node)
  const range = document.createRange()
  range.setStart(space, 1)
  range.collapse(true)
  const sel = document.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
  editor.focus()
}

// Adoption preserves the source realm's prototype; new chips use the destination realm.
function isHtmlElement(node: Node): node is HTMLElement {
  return node.nodeType === 1 && 'dataset' in node
}

function serializeWithMentions(root: HTMLElement): { text: string; mentions: StructuredAgentMentionDraft[] } {
  let out = ''
  const mentions: StructuredAgentMentionDraft[] = []
  const walk = (node: Node): void => {
    node.childNodes.forEach((child) => {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.textContent ?? ''
      } else if (child.nodeName === 'BR') {
        out += '\n'
      } else if (isHtmlElement(child) && child.dataset.mention != null) {
        const p = child.dataset.mention
        const sl = child.dataset.sl
        const el = child.dataset.el
        out += '@' + p + (sl ? ':L' + sl + (el && el !== sl ? '-' + el : '') : '')
      } else if (isHtmlElement(child) && child.dataset.agentMention != null) {
        const raw = child.dataset.agentMention
        const id = child.dataset.agentMentionId ?? ''
        const start = out.length
        out += '#' + raw
        const name = normalizeSubagentProfileKey(raw)
        if (id && name) mentions.push({ id, name, start, end: out.length })
      } else if (isHtmlElement(child) && child.dataset.peerMention != null) {
        out += '@' + (child.dataset.peerName ?? '')
      } else if (isHtmlElement(child) && (child.nodeName === 'DIV' || child.nodeName === 'P')) {
        if (out && !out.endsWith('\n')) out += '\n'
        walk(child)
      } else {
        walk(child)
      }
    })
  }
  walk(root)

  if (root.lastChild?.nodeName === 'BR' && out.endsWith('\n')) out = out.slice(0, -1)
  return { text: out, mentions }
}

function renderValue(
  t: TFunction<'chat'>,
  root: HTMLElement,
  text: string,
  agents: readonly SubagentAgentDto[] | null,
  structured: readonly StructuredAgentMentionDraft[],
  peers: readonly PeerMentionOption[] | null = null,
  serverId: FleetServerId = NO_FLEET_SERVER
): void {
  const document = root.ownerDocument
  root.replaceChildren()
  const frag = document.createDocumentFragment()
  const pushText = (s: string) => {
    if (s) frag.appendChild(document.createTextNode(s))
  }
  const byIndex = new Map<number, { end: number; el: Node }>()
  for (const m of findMentions(text)) {
    byIndex.set(m.index, { end: m.index + m.raw.length, el: makeChip(document, t, m.path, m.startLine, m.endLine) })
  }
  // A bot's draft is kept as text: its `@Name` chips come back from the names of the bots it knows.
  if (peers) {
    for (const m of findPeerMentions(text, peers)) {
      byIndex.set(m.index, {
        end: m.end,
        el: makePeerChip(document, t, m.peer, serverId, isDuplicatePeerName(peers, m.peer.name)),
      })
    }
  }
  if (agents === null) {
    for (const m of structured) {
      if (!m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string') continue
      if (typeof m.start !== 'number' || typeof m.end !== 'number') continue
      if (m.start < 0 || m.end > text.length || m.end <= m.start) continue
      const slice = text.slice(m.start, m.end)
      if (!slice.startsWith('#')) continue
      const stub: SubagentAgentDto = {
        name: m.name,
        description: m.name,
        source: 'loading',
      }
      byIndex.set(m.start, { end: m.end, el: makeAgentChip(document, t, stub, m.id) })
    }
  } else {
    const available = new Map(agents.map((a) => [normalizeSubagentProfileKey(a.name), a]))
    for (const m of validateStructuredAgentMentions(
      structured,
      text,
      agents.map((a) => a.name)
    )) {
      const agent = available.get(m.name)
      if (!agent) continue
      byIndex.set(m.start, { end: m.end, el: makeAgentChip(document, t, agent, m.id) })
    }
  }
  let last = 0
  for (const [index, { end, el }] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
    if (index < last) continue
    pushText(text.slice(last, index))
    frag.appendChild(el)
    last = end
  }
  pushText(text.slice(last))
  root.appendChild(frag)
}

function focusEditorAtEnd(el: HTMLDivElement): void {
  const document = el.ownerDocument
  // A delayed focus request may land after the user has already placed the caret.
  if (document.activeElement === el || !el.isContentEditable) return
  try {
    el.focus({ preventScroll: true })
  } catch {
    el.focus()
  }
  // A hidden editor cannot take focus. Leave the visible conversation's selection alone.
  if (document.activeElement !== el) return
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  const sel = document.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

export const MentionEditor = forwardRef<MentionEditorHandle, MentionEditorProps>(function MentionEditor(
  {
    value,
    onChange,
    onMentionsChange,
    structuredAgentMentions = [],
    agents,
    peers = null,
    onPickPeer,
    disabled,
    placeholder,
    className,
    maxHeight,
    onSearchFiles,
    onOpenMention,
    onAddFiles,
    onRequestSubmit,
    onKeyDown,
    autoFocus,
  },
  ref
) {
  const { t } = useTranslation('chat')
  const serverId = useFleetServerId()
  const editorRef = useRef<HTMLDivElement>(null)
  const lastValueRef = useRef<string>('')
  const lastAgentsRef = useRef<string>('')
  const lastPeersRef = useRef<string | null>(null)
  const [focused, setFocused] = useState(false)
  const composingRef = useRef(false) // IME composition is active.
  const peerMenuRef = useRef<HTMLDivElement>(null)

  type ComposerMention =
    | { kind: 'file'; query: string; node: Text; atOffset: number }
    | { kind: 'agent'; query: string; node: Text; atOffset: number }
    | { kind: 'peer'; query: string; node: Text; atOffset: number }
  const [mention, setMention] = useState<ComposerMention | null>(null)
  const [hits, setHits] = useState<ChatFileHit[]>([])
  const [activeIdx, setActiveIdx] = useState(0)
  // Escape keeps the bot list closed until the text changes; the key release would otherwise reopen it.
  const [peerDismissed, setPeerDismissed] = useState(false)

  useImperativeHandle(ref, () => ({
    serialize: () => {
      const el = editorRef.current
      if (!el) return { text: value, mentions: [] }
      return serializeWithMentions(el)
    },
    focus: () => {
      const el = editorRef.current
      if (el) focusEditorAtEnd(el)
    },
  }))

  const agentQuery = mention?.kind === 'agent' ? mention.query : null
  const agentHits = useMemo(() => {
    if (agentQuery === null || agents === null || agents.length === 0) return []
    const q = agentQuery.toLowerCase()
    const matches = agents.filter((agent) => {
      const name = agent.name.toLowerCase()
      return (
        name.startsWith(q) ||
        name.includes(q) ||
        agent.description.toLowerCase().includes(q) ||
        (agent.category?.toLowerCase().includes(q) ?? false)
      )
    })
    return matches.sort((x, y) => {
      const xp = x.name.toLowerCase().startsWith(q) ? 0 : 1
      const yp = y.name.toLowerCase().startsWith(q) ? 0 : 1
      return xp - yp || x.name.localeCompare(y.name)
    })
  }, [agentQuery, agents])
  const agentMenuOpen = mention?.kind === 'agent' && agentHits.length > 0

  const peerQuery = mention?.kind === 'peer' ? mention.query : null
  const peerHits = useMemo(
    () => (peerQuery === null || !peers?.length ? [] : filterPeerMentionOptions(peers, peerQuery)),
    [peerQuery, peers]
  )
  // Open even without a match, to say that no bot has that name.
  const peerMenuOpen = peerQuery !== null && !!peers?.length && !peerDismissed
  useEffect(() => setPeerDismissed(false), [value])

  // Keep structured agent mentions stable when chips rerender after save, clear, or toggle.

  const agentsKey = useMemo(() => (agents === null ? '\0loading' : agents.map((a) => a.name).join('\0')), [agents])
  // Only what a chip shows: a bot allowed to talk meanwhile must not rebuild the draft under the caret.
  const peersKey = useMemo(
    () =>
      peers
        ? `${serverId}\0${peers
            .map(
              (peer) =>
                `${peer.id}\u0001${peer.name}\u0001${peer.tint}\u0001${peer.avatar ?? ''}\u0001${peer.environment ?? ''}`
            )
            .join('\0')}`
        : '',
    [peers, serverId]
  )

  const structuredMentions = useMemo(
    () => (Array.isArray(structuredAgentMentions) ? structuredAgentMentions : []),
    [structuredAgentMentions]
  )
  useLayoutEffect(() => {
    const el = editorRef.current
    if (!el) return
    const document = el.ownerDocument
    if (value === lastValueRef.current) {
      if (agentsKey === lastAgentsRef.current && peersKey === lastPeersRef.current) return
      // Suggestions use the live catalogs. Rebuild existing chips on blur so a refresh
      // cannot replace the selection, the autocomplete target or an IME composition.
      if (focused || document.activeElement === el) return
    }
    renderValue(t, el, value, agents, structuredMentions, peers, serverId)
    lastValueRef.current = value
    lastAgentsRef.current = agentsKey
    lastPeersRef.current = peersKey

    if (agents !== null) {
      onMentionsChange?.(serializeWithMentions(el).mentions)
    }
    // Move the caret to the end when focused.
    if (document.activeElement === el) {
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      const sel = editorRef.current?.ownerDocument.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }, [value, t, agents, agentsKey, structuredMentions, onMentionsChange, peers, peersKey, serverId, focused])

  const emitChange = () => {
    if (composingRef.current) return
    const el = editorRef.current
    if (!el) return
    const { text, mentions } = serializeWithMentions(el)
    if (text === '' && el.innerHTML !== '') el.replaceChildren()
    lastValueRef.current = text
    onChange(text)

    onMentionsChange?.(mentions)
  }

  const detectMention = () => {
    if (composingRef.current) return
    const sel = editorRef.current?.ownerDocument.getSelection()
    if (!sel?.isCollapsed || !sel.anchorNode || sel.anchorNode.nodeType !== Node.TEXT_NODE) {
      setMention(null)
      return
    }
    const node = sel.anchorNode as Text
    if (!editorRef.current?.contains(node)) {
      setMention(null)
      return
    }
    const before = (node.textContent ?? '').slice(0, sel.anchorOffset)
    const file = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (file && peers) {
      setMention({ kind: 'peer', query: file[1], node, atOffset: before.lastIndexOf('@') })
      return
    }
    if (file) {
      setMention({ kind: 'file', query: file[1], node, atOffset: before.lastIndexOf('@') })
      return
    }

    if (agents !== null) {
      const agent = /(?:^|\s)#([^\s#]*)$/.exec(before)

      if (agent && (agent[1] === '' || /^[A-Za-z]/.test(agent[1]))) {
        setMention({ kind: 'agent', query: agent[1], node, atOffset: before.lastIndexOf('#') })
        return
      }
    }
    setMention(null)
  }

  const mentionFileQuery = mention?.kind === 'file' ? mention.query : null
  useEffect(() => {
    if (mentionFileQuery === null || !onSearchFiles) {
      setHits([])
      return
    }
    let alive = true
    onSearchFiles(mentionFileQuery).then((r) => {
      if (alive) {
        setHits(r)
        setActiveIdx(0)
      }
    })
    return () => {
      alive = false
    }
  }, [mentionFileQuery, onSearchFiles])

  useEffect(() => setActiveIdx(0), [mention?.kind, mention?.query])

  const pickHit = (hit: ChatFileHit | undefined) => {
    if (mention?.kind !== 'file' || !hit) return
    const editor = editorRef.current
    if (!editor || !mention.node.parentNode) {
      setMention(null)
      return
    }

    const chipPath = hit.path.includes('/') || hit.path.includes('.') ? hit.path : './' + hit.path
    insertChipAt(
      editor,
      mention.node,
      mention.atOffset,
      '@',
      makeChip(editor.ownerDocument, t, chipPath, undefined, undefined)
    )
    setMention(null)
    setHits([])
    emitChange()
  }

  const pickAgent = (agent: SubagentAgentDto | undefined) => {
    if (mention?.kind !== 'agent' || !agent) return
    const editor = editorRef.current
    if (!editor || !mention.node.parentNode) {
      setMention(null)
      return
    }

    insertChipAt(
      editor,
      mention.node,
      mention.atOffset,
      '#',
      makeAgentChip(editor.ownerDocument, t, agent, crypto.randomUUID())
    )
    setMention(null)
    emitChange()
  }

  // The owner of the editor may ask first (a bot not allowed to talk yet): the list closes meanwhile, and the chip
  // replaces the `@text` only if it is still where it was.
  const pickPeer = (peer: PeerMentionOption | undefined) => {
    if (mention?.kind !== 'peer' || !peer) return
    const target = mention
    setMention(null)
    const finish = (accepted: boolean) => {
      const editor = editorRef.current
      if (!editor) return
      const { node, atOffset, query } = target
      const inPlace = editor.contains(node) && (node.textContent ?? '')[atOffset] === '@'
      if (accepted && inPlace) {
        insertChipAt(
          editor,
          node,
          atOffset,
          '@',
          makePeerChip(editor.ownerDocument, t, peer, serverId, peers ? isDuplicatePeerName(peers, peer.name) : false)
        )
        emitChange()
        return
      }
      if (!inPlace) {
        focusEditorAtEnd(editor)
        return
      }
      editor.focus()
      const range = editor.ownerDocument.createRange()
      range.setStart(node, Math.min(atOffset + 1 + query.length, node.length))
      range.collapse(true)
      const sel = editor.ownerDocument.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
    const decision = onPickPeer ? onPickPeer(peer) : true
    if (typeof decision === 'boolean') finish(decision)
    else decision.then(finish, () => finish(false))
  }
  useEffect(() => {
    if (!peerMenuOpen) return
    peerMenuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIdx, peerMenuOpen])

  const insertTextAtCaret = (text: string) => {
    const sel = editorRef.current?.ownerDocument.getSelection()
    if (!sel?.rangeCount) return
    const range = sel.getRangeAt(0)
    range.deleteContents()
    const node = range.startContainer.ownerDocument!.createTextNode(text)
    range.insertNode(node)
    range.setStartAfter(node)
    range.collapse(true)
    sel.removeAllRanges()
    sel.addRange(range)
  }

  const insertLineBreak = () => {
    const sel = editorRef.current?.ownerDocument.getSelection()
    if (!sel?.rangeCount) return
    const range = sel.getRangeAt(0)
    range.deleteContents()
    const document = range.startContainer.ownerDocument!
    const br = document.createElement('br')
    range.insertNode(br)
    const next = br.nextSibling
    const atEnd = !next || (next.nodeType === Node.TEXT_NODE && next.textContent === '')
    if (atEnd) {
      const anchor = document.createElement('br')
      br.after(anchor)
      range.setStartBefore(anchor)
    } else {
      range.setStartAfter(br)
    }
    range.collapse(true)
    sel.removeAllRanges()
    sel.addRange(range)
  }

  const onEditorClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement
    const chip = target.closest('[data-mention], [data-agent-mention], [data-peer-mention]') as HTMLElement | null
    if (!chip) return
    e.preventDefault()
    if (target.closest('[data-x]')) {
      const next = chip.nextSibling
      chip.remove()

      if (next && next.nodeType === Node.TEXT_NODE && next.textContent?.startsWith(' ')) {
        next.textContent = next.textContent.slice(1)
      }
      emitChange()
      return
    }
    const p = (chip.dataset.mention ?? '').replace(/\/+$/, '')
    if (p)
      onOpenMention?.(
        p,
        chip.dataset.sl ? Number(chip.dataset.sl) : undefined,
        chip.dataset.el ? Number(chip.dataset.el) : undefined
      )
  }

  useEffect(() => {
    if (!autoFocus) return
    const el = editorRef.current
    if (!el) return
    focusEditorAtEnd(el)
  }, [autoFocus])

  const menuOpen = mention?.kind === 'file' && hits.length > 0

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (menuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIdx((i) => Math.min(i + 1, hits.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIdx((i) => Math.max(i - 1, 0))
        return
      }
      if (
        (e.key === 'Enter' && !e.shiftKey) ||
        (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
      ) {
        e.preventDefault()
        pickHit(hits[activeIdx])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMention(null)
        return
      }
    } else if (agentMenuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIdx((i) => Math.min(i + 1, agentHits.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIdx((i) => Math.max(i - 1, 0))
        return
      }
      if (
        (e.key === 'Enter' && !e.shiftKey) ||
        (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
      ) {
        e.preventDefault()
        pickAgent(agentHits[activeIdx])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMention(null)
        return
      }
    } else if (peerMenuOpen) {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPeerDismissed(true)
        return
      }
      // Without a match, Enter sends what was typed, like any other text.
      if (peerHits.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setActiveIdx((i) => Math.min(i + 1, peerHits.length - 1))
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setActiveIdx((i) => Math.max(i - 1, 0))
          return
        }
        if (
          (e.key === 'Enter' && !e.shiftKey) ||
          (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
        ) {
          e.preventDefault()
          pickPeer(peerHits[activeIdx])
          return
        }
      }
    }

    if (onKeyDown?.(e) === true) return
    if (e.key === 'Enter' && !e.shiftKey && !composingRef.current) {
      e.preventDefault()
      onRequestSubmit?.()
      return
    }
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      insertLineBreak()
      emitChange()
    }
  }

  return (
    <div className="relative">
      {menuOpen && (
        <div className="absolute bottom-full left-3 z-50 mb-1 max-h-64 w-80 overflow-auto rounded-lg border border-white/[0.1] bg-[#161618] p-1 shadow-2xl">
          {hits.map((h, i) => (
            <button
              key={h.path}
              type="button"
              onMouseEnter={() => setActiveIdx(i)}
              onMouseDown={(e) => {
                e.preventDefault()
                pickHit(h)
              }}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left',
                i === activeIdx ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'
              )}
            >
              {h.kind === 'dir' ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-sky-400/70" />
              ) : (
                <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate text-[13px] text-foreground">{h.name}</span>
              <span className="ml-auto shrink-0 truncate text-[11px] text-muted-foreground">{h.path}</span>
            </button>
          ))}
        </div>
      )}

      {agentMenuOpen && (
        <div className="absolute bottom-full left-3 z-50 mb-1 max-h-64 w-80 overflow-auto rounded-lg border border-white/[0.1] bg-[#161618] p-1 shadow-2xl">
          {agentHits.map((agent, i) => (
            <button
              key={agent.name}
              type="button"
              onMouseEnter={() => setActiveIdx(i)}
              onMouseDown={(e) => {
                e.preventDefault()
                pickAgent(agent)
              }}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left',
                i === activeIdx ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'
              )}
            >
              <Bot className="h-3.5 w-3.5 shrink-0 text-indigo-400/70" />
              <span className="truncate text-[13px] text-foreground">{agent.name}</span>
              {agent.virtual && (
                <span className="shrink-0 rounded bg-indigo-400/15 px-1 py-px text-[10px] uppercase tracking-wide text-indigo-300">
                  {t('composer.agentVirtualBadge')}
                </span>
              )}
              <span className="ml-auto max-w-[130px] shrink-0 truncate text-[11px] text-muted-foreground">
                {agent.description}
              </span>
            </button>
          ))}
        </div>
      )}

      {peerMenuOpen && (
        <div
          ref={peerMenuRef}
          role="listbox"
          aria-label={t('composer.peerMenuLabel')}
          className="absolute bottom-full left-3 z-50 mb-1 max-h-72 w-96 max-w-[calc(100%-1.5rem)] overflow-auto rounded-lg border border-white/[0.1] bg-[#161618] p-1 shadow-2xl"
        >
          <div className="px-2 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('composer.peerHeading')}
          </div>
          {peerHits.map((peer, i) => (
            <button
              key={peer.id}
              type="button"
              role="option"
              aria-selected={i === activeIdx}
              onMouseEnter={() => setActiveIdx(i)}
              onMouseDown={(e) => {
                e.preventDefault()
                pickPeer(peer)
              }}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left',
                i === activeIdx ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'
              )}
            >
              <BotAvatar bot={peer} className="size-7 rounded-md text-[12px]" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] text-foreground">
                    <PeerHighlight text={peer.name} query={peerQuery ?? ''} />
                  </span>
                  {peer.environment && (
                    <span
                      title={peer.environment}
                      className="inline-flex max-w-[45%] shrink-0 items-center gap-1 rounded border border-white/[0.08] bg-white/[0.05] px-1.5 py-px text-[10.5px] leading-4 text-muted-foreground"
                    >
                      <Box aria-hidden="true" className="size-2.5 shrink-0 opacity-75" />
                      <span className="truncate">
                        <PeerHighlight text={peer.environment} query={peerQuery ?? ''} />
                      </span>
                    </span>
                  )}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-[11px]">
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5',
                      peer.enabled ? 'text-muted-foreground' : 'text-artifact-warn'
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        peer.enabled ? 'bg-status-ready' : 'border border-artifact-warn'
                      )}
                    />
                    {peer.enabled ? t('composer.peerEnabled') : t('composer.peerDisabled')}
                  </span>
                  {peer.role && (
                    <>
                      <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
                        ·
                      </span>
                      <span className="min-w-0 truncate text-muted-foreground">
                        <PeerHighlight text={peer.role} query={peerQuery ?? ''} />
                      </span>
                    </>
                  )}
                </span>
              </span>
            </button>
          ))}
          {peerHits.length === 0 && (
            <p className="px-2 py-2 text-[12.5px] text-muted-foreground">
              {t('composer.peerEmpty', { query: peerQuery ?? '' })}
            </p>
          )}
        </div>
      )}

      <div
        ref={editorRef}
        role="textbox"
        aria-multiline="true"
        aria-disabled={disabled}
        // Keep focus through a temporary lock without adding a disabled editor to the tab order.
        tabIndex={disabled ? -1 : 0}
        contentEditable={!disabled}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={() => {
          emitChange()
          detectMention()
        }}
        onKeyUp={disabled ? undefined : detectMention}
        onClick={disabled ? undefined : onEditorClick}
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('[data-mention], [data-agent-mention], [data-peer-mention]'))
            e.preventDefault()
        }}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
          emitChange()
          detectMention()
        }}
        onPaste={(e) => {
          if (disabled) return
          const files = Array.from(e.clipboardData?.files ?? [])
          if (files.length && onAddFiles) {
            e.preventDefault()
            onAddFiles(files)
            return
          }
          e.preventDefault()
          insertTextAtCaret(e.clipboardData?.getData('text/plain') ?? '')
          emitChange()
          detectMention()
        }}
        onKeyDown={disabled ? undefined : handleKeyDown}
        className={cn(
          'min-h-[3rem] w-full whitespace-pre-wrap break-words px-1 py-0.5 text-[15px] leading-relaxed text-foreground outline-none',
          disabled && 'opacity-60',
          className
        )}
        style={maxHeight ? { maxHeight } : undefined}
      />
    </div>
  )
})
