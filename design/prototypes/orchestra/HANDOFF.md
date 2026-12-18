# Maestrly Orchestra

## Screens and states

Open the static entry with a browser server or the design viewer. Without a hash, narrow windows open the chat and larger windows show both panes. Use a fresh load for an independent fixture.

| State | Path | Viewport |
| --- | --- | --- |
| Orquestra | index.html#overview | desktop |
| Novo chat | index.html#new | desktop |
| Chat principal | index.html#work | desktop |
| Conversa do agente | index.html#agent-0 | desktop |
| Revisar código | index.html#diff-0 | desktop |
| Contexto compartilhado | index.html#context | desktop |
| Configurar Maestro | index.html#settings | desktop |
| Trabalho concluído | index.html#complete | desktop |
| Encerrar grupo | index.html#close | desktop |
| Grupo excluído | index.html#deleted | desktop |
| Grupo arquivado | index.html#archived | desktop |
| Chat no celular | index.html#work | mobile |
| Agentes no celular | index.html#overview | mobile |
| Código no celular | index.html#diff-0 | mobile |

## Components

The desktop design package maps these components under apps/desktop/src/renderer.

- Rail and RailButton → components/sidebar/SidebarRail.tsx. SidebarHeader and SearchField → components/sidebar/SidebarHeader.tsx. SidebarItem → components/sidebar/conv-rows.tsx. The group count and activity section are new.
- ViewHeader → DesktopApp.tsx. UserMessage and AssistantMessage → components/chat/ChatMessageList.tsx. ActivityLine → components/chat/AgentActivity.tsx. Composer and SendButton → components/chat/ChatComposer.tsx. ComposerChip → components/chat/ChatModePicker.tsx.
- Drawer and DrawerTab → components/Drawer.tsx. ListGroup → components/settings/AppearanceSections.tsx. TurnChanges → components/chat/TurnChanges.tsx. Dialog → components/ui/dialog.tsx. Button and IconButton → components/ui/button.tsx. Select → components/ui/select.tsx. Toast → components/ui/toaster.tsx.
- OrchestraMap, MaestroNode, WorkspaceNode, AgentRow, AgentDetail, CodeReview and AgentDecision are new compositions. MaestroControl and AgentPool adapt components/chat/MaestroControl.tsx and components/chat/MaestroPoolEditor.tsx to chat routing across workspaces.

## Tokens

Unchanged copy of design/tokens.css. Base styles and attributed Lucide sprite from design/components.html, brand from renderer/assets/brand/mark-white.svg. Surfaces use the window, chat canvas and drawer colors. Status uses warn, tool-running and status-ready. The map and decision use card fills, hairlines, radius-lg, the existing spacing scale and system fonts. No new tokens.

## Real vs. simulated behavior

Hash navigation, workspace filtering, thread conversations, code views, shared instructions, role selections, individual overrides, decision propagation and cleanup selection run locally. Portuguese sample copy illustrates the localized product. The avatar scenario, time, diffs, responses, model names, statuses, archiving and deletion are scripted in memory. Reloading resets edits. The example shortcut loads a populated conversation. The surrounding navigation only exposes prototype actions. No AI, Git, account, payment or file operations occur.

## Implementation notes

Group jobs by root conversation ID across workspaces in production. The demo uses array indices for job IDs with title, repo, branch, state, file and diff. State is derived from the decision and completion step. Individual model overrides win over role defaults. Production needs new routing support for standalone Maestro conversations and separate workspace targets. Keep retained threads accessible independently. Validate pending work before removing any worktree.

Native dialog, labeled controls, distinct status shapes, keyboard focus outlines, Escape, Enter and Shift+Enter are supported. Reduced motion disables animations. Use the existing translation catalogs when integrating. At narrow widths the right pane replaces the chat until dismissed.

## Review

The map links the conversation and agent list without a new navigation level. Dense rows follow the desktop system. Initial tabs overflowed and the narrow default hid the chat. The revised layout keeps tabs visible and starts on the chat. The mobile decision can require scrolling. Keyboard and screen reader coverage still need device testing. Desktop and mobile frames were inspected in the embedded browser. All 14 entry points loaded without document-level horizontal overflow. The scripted exercise covered the example, filtering, agent details, diff, decision, context, model change, completion, selective deletion, retained thread and restart.

## Open questions

Should the panel open automatically on first delegation? Should routing preferences follow the chat or the user? What happens to running or unpublished changes on permanent removal?
