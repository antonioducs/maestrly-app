# Cursor subscription

Maestrly's desktop chat supports Cursor through the bundled Cursor SDK 1.3.1.
In **Settings › Maestrly Chat › Accounts**, choose **Add account**, pick
**Cursor**, and complete the browser sign-in flow. Then choose a discovered
Cursor model in the conversation model picker. To connect another Cursor account
with its own label, choose **Add account** again, or **Connect another Cursor
account** in an account's **⋯** menu.
An eligible Cursor account and an internet connection are required. Available
models and account usage limits come from Cursor.

Cursor is available for chat, Maestro, and subagent profiles.

The SDK and native helpers ship with the application; installing the Cursor
editor or a separate Cursor CLI is unnecessary. Supported architectures are
macOS arm64/x64, Linux arm64/x64, and Windows x64. The SDK does not publish a
Windows ARM64 helper in this version; Cursor is unavailable on that architecture
while the rest of Maestrly remains usable.

Cursor credentials and conversation state belong to the selected Maestrly
profile. Credentials use the OS-backed secure store; if persistence is unavailable,
the account card indicates that sign-in lasts only for the current session.
Do not copy tokens into project files or commit them. Signing out
removes the integration's saved credential; it does not erase chat history.
See [Local data](local-data.md) before moving or resetting a profile.

Cursor runs use Maestrly's tool permissions and conversation controls. Model
access, authentication errors, rate limits, and service availability are governed
by Cursor. Token usage reported by the SDK is shown when available; remaining
subscription quota is not inferred. If access fails, check the provider status
and sign in again.

Maestrly supplies local callbacks through `local.customTools`, exposed by the
SDK as the `custom-user-tools` MCP server. The SDK fixes the set for each
send. In chat and subagents, `get_tool_schemas` lists optional app tools and
returns their schemas by name. `call_tool` runs a tool only after that lookup
in the current turn, even when resuming a conversation. The original callback
validates the input and applies hooks and permissions under the tool's own name.

Cursor's SDK has its own license and service terms; see
[Third-party notices](../THIRD_PARTY_NOTICES.md).

Developers can run the [packaged and opt-in live checks](development.md#cursor-sdk-packaging-and-checks)
to verify a local build.
