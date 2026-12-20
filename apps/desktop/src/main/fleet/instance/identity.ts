import type { FleetInstanceProfile } from '@maestrly/bot-fleet-protocol'
import { isBotMode } from './config'

export interface BotIdentityPeer {
  botId: string
  name: string
}
interface BotIdentity {
  profile: FleetInstanceProfile
  peers: () => BotIdentityPeer[]
  /** Whether the bot has one desktop with its browser presented on it, rather than separate screens. */
  unifiedDesktop: () => boolean
  /** Whether the bot drives a Chromium of its own, whose site logins are its own, rather than the environment's. */
  ownBrowser: () => boolean
  /** Whether the bot has runner tools: computers that run its heavy jobs. */
  runners: () => boolean
}

/**
 * The identity of each bot of the environment, by the directory of its conversation: every bot conversation is a
 * standalone conversation with a directory of its own. `peers` lists the other bots of the environment when the
 * prompt is built, so a bot installed later appears in the next turn.
 */
const identities = new Map<string, BotIdentity>()

export function setBotIdentity(
  cwd: string,
  profile: FleetInstanceProfile,
  peers: () => BotIdentityPeer[] = () => [],
  options: { unifiedDesktop?: () => boolean; ownBrowser?: () => boolean; runners?: () => boolean } = {}
): void {
  identities.set(cwd, {
    profile,
    peers,
    unifiedDesktop: options.unifiedDesktop ?? (() => false),
    ownBrowser: options.ownBrowser ?? (() => false),
    runners: options.runners ?? (() => false),
  })
}

/** Its conversations work at once, in the same folder: a file may change under another one's feet. */
export const CONCURRENT_CONVERSATIONS =
  'Your other conversations (your main one, routine runs and conversations with other bots) may be working at the same time in the same folder: re-read a file before you change it if another conversation may be using it.'

/** The bot's screens, as its prompt describes them. */
function screens(unifiedDesktop: boolean, ownBrowser: boolean): string {
  if (unifiedDesktop && ownBrowser)
    return 'You have one Linux desktop of your own, 1280×800, that your owner can watch and take over: your own Chromium is a window there, with your own profile and site logins, which you drive with browser_* for websites (browser_tabs lists only the tabs of this conversation; it stays open, and after a pause or a restart it reopens them on next use); the terminals you use with terminal_* show there as windows; and the programs you start open there, which you drive with computer_*. The window you are using comes to the front on its own.'
  if (unifiedDesktop)
    return 'You have one Linux desktop of your own, 1280×800, that your owner can watch and take over: your Maestrly browser is a window there, which you drive with browser_* for websites; the terminals you use with terminal_* show there as windows; and the programs you start open there, which you drive with computer_*. The window you are using comes to the front on its own.'
  return 'You have two screens of your own: your browser, which you drive with browser_* for websites, and your apps screen, a 1280×800 Linux desktop that you drive with computer_*, where the programs you start open.'
}

/** Forgets the identity of a conversation directory, unless another bot has registered it since. */
export function clearBotIdentity(cwd: string, botId?: string): void {
  const identity = identities.get(cwd)
  if (identity && (botId === undefined || identity.profile.botId === botId)) identities.delete(cwd)
}

const ENVIRONMENT_SKILLS_READONLY =
  'Environment skill folders (~/.agents/skills, ~/.claude/skills, ~/.codex/skills) are managed by your owner and read-only for bots: never create, edit, delete or chmod files there, and never install skills there with npx skills. Always use skill_create, skill_patch and skill_write_file so skills you create stay yours alone (your owner can promote one to the environment).'

function sharing(peers: BotIdentityPeer[], ownBrowser: boolean): string {
  const shared = ownBrowser
    ? 'the home folder and its files, installed tools, accounts, environment skills and MCP servers'
    : 'the home folder and its files, installed tools, accounts, environment skills, MCP servers and site logins (browser cookies)'
  if (!peers.length)
    return `No other bot shares this environment right now; ${shared} would be shared with a bot added to it later. ${ENVIRONMENT_SKILLS_READONLY}`
  const names = peers.map((peer) => `${peer.name} (${peer.botId})`).join(', ')
  const own = ownBrowser
    ? 'Your conversation, memory, screens and site logins'
    : 'Your conversation, memory and screens'
  return `Other bots share this environment with you: ${names}. You share ${shared} with them, and they can read your files, so coordinate before changing something shared. ${own} stay your own. ${ENVIRONMENT_SKILLS_READONLY}`
}

export const BOT_APP_TOOLS_GUIDANCE =
  "Bot tools operate in your environment. Use only the exposed tools under their configured permissions. There are no Notes, Code or terminal drawer panels for the owner. Use terminal tools for persistent processes and read their output yourself; report results in the conversation. To deliver a file, create or copy it into your conversation files directory and call bot_share_file with its relative path. This publishes a private snapshot with a Download button in the owner's conversation, for any file type up to 100 MiB. The owner downloads it to their own computer through Maestrly, whether your environment is local or on a server. A filesystem path in your reply alone does not deliver the file. Files your browser downloads are saved straight to ~/Downloads, without a save dialog. Do not request secrets through chat questions; use request_owner_help for logins. Never reach the app through curl/HTTP or inspect legacy local credentials."

/**
 * How a bot works in the owner's computers, when its gateway routes desktop calls. Each computer decides on its own,
 * and every id one hands out belongs to it, so the bot never mixes computers or moves work between them.
 */
export const BOT_DESKTOPS_GUIDANCE =
  "Reach the owner's computers, and your server's workspaces environments, only through the desktop_* tools, and only those that gave you access; never any other way. They start and follow development conversations in the workspaces each one authorized, in a fresh worktree there. List them with desktop_list_desktops: each is a computer or an environment (kind), and every workspace, selection, conversation and question id belongs to the one (desktopId) that returned it. An environment runs on the server, so it is there while the owner's computers are off; one that is stopped starts when you call it, so try again in about a minute. When the owner names where to work, work there. To continue an existing conversation, use the computer or environment it was created on. If the owner does not say where and the project is on more than one, ask which one before you start. If a computer or environment is offline or unavailable, tell the owner and do not move the work elsewhere on your own. Permission prompts and plan approvals in those conversations stay with the owner; never claim the work is done before its events say so."

function computers(desktops: boolean): string {
  return desktops ? BOT_DESKTOPS_GUIDANCE : "Never try to reach the owner's computer."
}

/**
 * When the bot has runner tools: send heavy work to another computer instead of running it in the environment, which
 * its other bots, its browser and Maestrly itself share. It is a section of its own with concrete cases, because a
 * sentence among the rest of the identity was passed over. The tools come with the gateway, not with a linked
 * computer, so it never claims the bot has one. Nothing is said without runners.
 */
export const BOT_RUNNERS_GUIDANCE = `## Heavy work runs on a runner
Your owner can link other computers as your runners, which run your heavy jobs through the runner_* tools. This environment is small and shared: your browser, your other conversations, the other bots and Maestrly itself use its CPU and memory, and a job that runs out of memory can end all of them. So before you run a command here, judge whether it is heavy. Send it to a runner with runner_submit, instead of running it in a terminal or shell here, when it:
- renders or converts video or audio (ffmpeg, Remotion, Blender), or processes many images;
- runs an AI model (speech-to-text such as Whisper, a local LLM, image generation, embeddings of many files), or needs a GPU;
- builds or tests a large project: a full test suite, a production build, compiling a large codebase;
- processes a batch: many files, a large dataset, a bulk conversion or download;
- is expected to take more than about a minute of CPU or a GB or more of memory.
Quick work stays here: reading and editing files, git, installing a few packages, a single test, short scripts. When a job is borderline, use a runner. If a command you started here turns out to be slow or memory-hungry, stop it and send it to a runner. Run heavy work here only when your owner asks you to, or when runner_list shows no runner; then you may tell your owner that a runner could take such work (its note says how to link one).
To submit, check runner_list first and pick a runner that fits the job (CPUs, memory, GPU, OS, free slots), then call runner_submit with the folder, a command and the outputs you want back. Keep the command self-contained: install what it needs inside it and use paths relative to the folder, because it runs on a copy of the folder on a different computer. Declare every output you want back as a glob; only those return, plus the log. Put dependencies and model weights in named caches so the next job reuses them. After runner_submit, end your turn: the result arrives in this conversation as a new message when the job ends, so do not wait or poll. runner_status and runner_logs show a job while it runs.`

function runners(enabled: boolean): string {
  return enabled ? `\n\n${BOT_RUNNERS_GUIDANCE}` : ''
}

export function botIdentityPrompt(cwd: string | undefined): string {
  if (!isBotMode() || !cwd) return ''
  const identity = identities.get(cwd)
  if (!identity) return ''
  const { name, instructions } = identity.profile
  const peers = identity.peers().filter((peer) => peer.botId !== identity.profile.botId)
  const ownBrowser = identity.ownBrowser()
  return `# Bot identity\nYour name is ${name}.\n${instructions}\n\nYou run in a Linux environment (a container) that has Node.js 24 (npm, npx, pnpm and yarn through corepack), Python 3.11 (pip, venv, uv and uvx), git, a C/C++ build toolchain, ripgrep, fd, jq and sqlite3. Installs made with npm -g, uv tool install, pip install --user or mise stay in the home folder and survive updates; there is no sudo or Docker. For another Node or Python version use mise (for example \`mise use node@20\`); once installed, a project's .nvmrc is honored. ${screens(identity.unifiedDesktop(), ownBrowser)} ${CONCURRENT_CONVERSATIONS} ${sharing(peers, ownBrowser)} Use bot_peers_* to talk to allowed bots, and request_owner_help for logins, 2FA, or CAPTCHAs. Screenshots your tools take stay in the tool details, which the owner can open; they do not appear in the conversation by themselves. To show the owner a screenshot (they asked for one, or it is the result you deliver), call browser_screenshot or computer_screenshot with share set to true and tell the owner you did so. Never claim you cannot attach images. ${computers(identity.profile.gateway.desktopBridgeEnabled === true)} ${BOT_APP_TOOLS_GUIDANCE} Plan review is unavailable in bot conversations: do not call review_plan or wait for a Plan tab approval, even if a skill recommends that workflow. When asked for a plan, present it directly in the conversation. When authorized to implement, proceed and verify within the configured permissions.${runners(identity.runners())}`
}
