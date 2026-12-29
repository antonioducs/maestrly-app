# Third-Party Notices

Maestrly App source is licensed under the repository's [MIT License](LICENSE).
Packaged applications include that license and this notice. Dependencies,
downloadable runtimes, models, and provider services retain their own licenses
and terms.

## Kenney Interface Sounds

The Maestrly alert palette includes eight unmodified WAV files from
[Kenney — Interface Sounds 1.0](https://kenney.nl/assets/interface-sounds),
released under
[CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).

The packaged
[`apps/desktop/resources/sounds/README.md`](apps/desktop/resources/sounds/README.md) records the approved
voice mapping, pinned source commit, archive and file hashes, and confirms that
Maestrly applies no normalization or other transformation. The source license is
distributed beside it as
[`apps/desktop/resources/sounds/LICENSE.txt`](apps/desktop/resources/sounds/LICENSE.txt).

## noVNC

The desktop app includes the npm package [`@novnc/novnc`](https://www.npmjs.com/package/@novnc/novnc)
1.7.0 from [noVNC](https://github.com/novnc/noVNC) for the keyboard input of bot
screens: its keyboard module turns key events into X keysyms. Its core is
licensed under MPL-2.0.
The upstream notice, authors, and license are distributed in
[`novnc-NOTICE.txt`](apps/desktop/resources/licenses/novnc-NOTICE.txt),
[`novnc-AUTHORS.txt`](apps/desktop/resources/licenses/novnc-AUTHORS.txt), and
[`novnc-MPL-2.0.txt`](apps/desktop/resources/licenses/novnc-MPL-2.0.txt).
The bundled pako code's MIT license is in
[`novnc-pako-MIT.txt`](apps/desktop/resources/licenses/novnc-pako-MIT.txt).
The other upstream texts are
[`novnc-BSD-2-Clause.txt`](apps/desktop/resources/licenses/novnc-BSD-2-Clause.txt),
[`novnc-BSD-3-Clause.txt`](apps/desktop/resources/licenses/novnc-BSD-3-Clause.txt),
and [`novnc-OFL-1.1.txt`](apps/desktop/resources/licenses/novnc-OFL-1.1.txt).

## Browser screenshots

The desktop app encodes screenshots using [fast-png](https://github.com/image-js/fast-png)
8.0.0, [iobuffer](https://github.com/image-js/iobuffer) 6.0.2, and
[fflate](https://github.com/101arrowz/fflate) 0.8.3 under the MIT License.

```text
MIT License

Copyright (c) 2015 Michaël Zasso (fast-png and iobuffer)
Copyright (c) 2026 Arjun Barrett (fflate)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## ELK

The desktop app draws Mermaid diagrams with [Mermaid](https://github.com/mermaid-js/mermaid)
12, which lays out flowcharts and other diagrams with
[elkjs](https://github.com/kieler/elkjs) 0.9.3, the JavaScript build of the
[Eclipse Layout Kernel](https://github.com/eclipse/elk). elkjs is licensed under
the Eclipse Public License 2.0, and its source code is available from those
repositories. The license is distributed in
[`elkjs-EPL-2.0.txt`](apps/desktop/resources/licenses/elkjs-EPL-2.0.txt).

## Bot screen encoder

The bot server's environment image runs `maestrly-screen-encoder`, a separate
program that captures each bot screen and encodes it as H.264. Maestrly talks to
it over pipes and does not link it. It runs in a Python virtual environment at
`/opt/maestrly/screen`, installed from the published wheels below, pinned by
hash:

- [pixelflux](https://github.com/selkies-project/pixelflux) 2.1.0, licensed
  under MPL-2.0. Its wheel bundles native libraries under their own licenses:
  x264 (`libx264`, GPL-2.0-or-later); FFmpeg's `libavcodec`, `libavfilter`,
  `libavformat`, `libavutil`, `libswresample` and `libswscale`, built with
  `--enable-gpl` (GPL-2.0-or-later); x265 (GPL-2.0-or-later); kvazaar
  (BSD-3-Clause); libvpx (BSD-3-Clause); SVT-AV1 (BSD-3-Clause-Clear, with the
  Alliance for Open Media patent license); and dav1d (BSD-2-Clause). The
  encoder uses x264 for H.264.
- [python-xlib](https://github.com/python-xlib/python-xlib) 0.33, licensed under
  LGPL-2.1-or-later, for XTEST input and clipboard notifications.
- [six](https://github.com/benjaminp/six) 1.17.0, MIT License, which python-xlib
  requires.

Each package's license is distributed with it in the image, under
`/opt/maestrly/screen/lib/python3.11/site-packages/<package>.dist-info/`.
pixelflux's `licenses/LICENSES.md` there inventories every bundled library and
its license.

## restic

The bot server's environment image includes the unmodified
[restic](https://github.com/restic/restic) 0.19.1 executable from its
[release](https://github.com/restic/restic/releases/tag/v0.19.1), pinned by
hash. It is a separate program: the gateway runs it in a short-lived helper
container to back up and restore environments, and Maestrly does not link it.
restic is licensed under BSD-2-Clause:

```text
BSD 2-Clause License

Copyright (c) 2014, Alexander Neumann <alexander@bumpern.de>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## rclone

The bot server's environment image includes the unmodified
[rclone](https://github.com/rclone/rclone) 1.76.0 executable from its
[release](https://downloads.rclone.org/v1.76.0/), pinned by hash. It is a
separate program: restic starts it in the gateway's helper container to reach
Google Drive and Google Cloud Storage, and Maestrly does not link it. rclone is
licensed under MIT:

```text
Copyright (C) 2012 by Nick Craig-Wood http://www.craig-wood.com/nick/

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Excalidraw

The bot gateway image includes the whiteboard viewer, built from the npm package
[`@excalidraw/excalidraw`](https://www.npmjs.com/package/@excalidraw/excalidraw)
0.18.1 from [Excalidraw](https://github.com/excalidraw/excalidraw). It is
licensed under the MIT License.

Copyright (c) 2020 Excalidraw

The viewer also ships the fonts of that package unmodified: Excalifont, Virgil,
Xiaolai, Nunito, Lilita One, Assistant, Cascadia Code, and Liberation Sans under
the SIL Open Font License 1.1, and Comic Shanns under the MIT License. The
Excalidraw license and a list of each font family with its license and upstream
project are distributed in the `licenses/` directory of the viewer, inside the
gateway image, from
[`packages/whiteboard/viewer/licenses/`](packages/whiteboard/viewer/licenses/).
Maestrly replaces the package's Mermaid conversion with a stub, so no Mermaid
code ships with the viewer.

## ws

The bot gateway and the desktop app include [ws](https://github.com/websockets/ws)
8.22.0 for WebSocket communication: the gateway for screens and bridges, the
desktop app for the bridge to a workspaces host. It is licensed under the MIT
License.

Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
Copyright (c) 2013 Arnout Kazemier and contributors
Copyright (c) 2016 Luigi Pinca and contributors

The complete license and attribution are distributed with the `ws` package in
`node_modules/ws/LICENSE`, inside the gateway image and inside the packaged
desktop app.

## noble-curves

The desktop app includes [noble-curves](https://github.com/paulmillr/noble-curves)
2.4.0 for the P-256 arithmetic of the pairing code exchange between the owner's
computers, with its dependency [noble-hashes](https://github.com/paulmillr/noble-hashes)
2.4.0. Both are licensed under the MIT License, Copyright (c) 2022 Paul Miller.
The complete licenses are distributed with the packages in
`node_modules/@noble/curves/LICENSE` and `node_modules/@noble/hashes/LICENSE`.

## node-forge

The desktop app includes [node-forge](https://github.com/digitalbazaar/forge)
1.4.3 to sign the self-signed certificate a computer presents to the owner's
other computers. It is dual-licensed under the BSD-3-Clause License and the GNU
GPL 2.0; Maestrly uses it under the BSD-3-Clause License, Copyright (c) 2010,
Digital Bazaar, Inc. The complete license is distributed with the package in
`node_modules/node-forge/LICENSE`.

## uqr

The desktop app includes [uqr](https://github.com/unjs/uqr) 0.1.3 to draw the QR
code that pairs a phone with the bot server. It is licensed under the MIT
License, Copyright (c) Project Nayuki and Copyright (c) 2023 Anthony Fu. The
complete license is distributed with the package in `node_modules/uqr/LICENSE`.

## Lobe Icons

The desktop app's account settings draw provider marks (OpenAI, Anthropic,
Claude, GitHub Copilot, Grok, Cursor, Gemini, OpenRouter, DeepSeek, Groq,
Together AI and Mistral AI) with SVG art copied from
[Lobe Icons](https://github.com/lobehub/lobe-icons) 1.95.1
(`@lobehub/icons-static-svg`) into
[`ProviderGlyph.tsx`](apps/desktop/src/renderer/components/chat/accounts/ProviderGlyph.tsx).
The Xiaomi mark in the same file comes from
[Simple Icons](https://github.com/simple-icons/simple-icons) 16.35.0, released
under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).
The marks are trademarks of their owners, who do not endorse Maestrly; the app
uses them only to name the service an account connects to. Lobe Icons is
licensed under the MIT License:

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Lucide

The desktop design system package copies the SVG drawings of the icons its
components use from [Lucide](https://lucide.dev) 1.72.0 (`lucide-react`, the
icon set of the desktop app) into an inline sprite in
[`design/components.html`](design/components.html), which also carries this
notice. Lucide is licensed under the ISC License; the Lucide icons derived from
the [Feather](https://github.com/feathericons/feather) project are also
licensed under the MIT License:

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Mobile app

The mobile app (`apps/mobile`) is built with [Expo](https://expo.dev) SDK 58
(`expo` 58.0.25 and the `expo-*` modules, such as `expo-video` 58.0.14,
`expo-audio` 58.0.12 and `expo-sharing` 58.0.23, Expo Router 58.0.31) and
[React Native](https://reactnative.dev) 0.88.1, both under the MIT License. It
also includes, under the MIT License,
[react-native-marked](https://github.com/gmsgowtham/react-native-marked) 8.3.2
with [marked](https://github.com/markedjs/marked) 18.0.14,
[react-native-svg](https://github.com/software-mansion/react-native-svg) 15.16.0,
[react-native-webview](https://github.com/react-native-webview/react-native-webview)
14.0.1,
[AsyncStorage](https://github.com/react-native-async-storage/async-storage)
2.2.0, and
[expo-speech-recognition](https://github.com/jamsch/expo-speech-recognition)
58.0.0 (Copyright (c) 2024 jamsch). Their complete licenses are distributed with
each package.

The app bundles three font families through `@expo-google-fonts` (MIT): Bricolage
Grotesque (Copyright 2022 The Bricolage Grotesque Project Authors), Instrument
Sans (Copyright 2022 The Instrument Sans Project Authors) and JetBrains Mono
(Copyright 2020 The JetBrains Mono Project Authors). The fonts are licensed under
the SIL Open Font License 1.1; the licenses are in
[`BricolageGrotesque-OFL.txt`](apps/mobile/assets/licenses/BricolageGrotesque-OFL.txt),
[`InstrumentSans-OFL.txt`](apps/mobile/assets/licenses/InstrumentSans-OFL.txt), and
[`JetBrainsMono-OFL.txt`](apps/mobile/assets/licenses/JetBrainsMono-OFL.txt).

## ssh2

The desktop app includes [ssh2](https://github.com/mscdex/ssh2) 1.17.0 to install
and reach a bot server on a VPS over SSH. It is licensed under the MIT License,
Copyright Brian White. Its dependencies are:

- [asn1](https://github.com/joyent/node-asn1) 0.2.6, MIT License, Copyright (c)
  2011 Mark Cavage;
- [bcrypt-pbkdf](https://github.com/joyent/node-bcrypt-pbkdf) 1.0.2, BSD-3-Clause
  License, Copyright 1997 Niels Provos, Copyright (c) 2013 Ted Unangst, and
  Copyright 2016 Joyent Inc;
- [tweetnacl](https://github.com/dchest/tweetnacl-js) 0.14.5, dedicated to the
  public domain under the Unlicense;
- [safer-buffer](https://github.com/ChALkeR/safer-buffer) 2.1.2, MIT License,
  Copyright (c) 2018 Nikita Skovoroda.

Where they build, it also uses the optional native modules
[cpu-features](https://github.com/mscdex/cpu-features) 0.0.10 and
[buildcheck](https://github.com/mscdex/buildcheck) 0.0.7 (MIT License, Copyright
Brian White) and [nan](https://github.com/nodejs/nan) 2.29.0 (MIT License,
Copyright (c) 2018 NAN contributors). The complete licenses are distributed with
each package under `node_modules` in the packaged app.

## OpenAI Codex-derived source

Portions of the OpenAI-specific chat harness are adapted from
[OpenAI Codex](https://github.com/openai/codex), including the pinned model
instructions in `apps/desktop/src/main/chat/harness/profiles/gpt-5.6-sol/prompt.md` (provenance,
hashes and adaptations in the adjacent `config.json`) and the V4A apply-patch parser
used by the native patch tool.

Copyright 2025 OpenAI

Licensed under the Apache License, Version 2.0.

The complete license from the pinned Codex source, upstream attribution, source
paths, and Maestrly-specific modifications are distributed in
[`apps/desktop/resources/licenses/openai-codex-apache-2.0.txt`](apps/desktop/resources/licenses/openai-codex-apache-2.0.txt).
The remainder of Maestrly is not relicensed by this notice.

## OpenAI Codex runtime

The optional Codex subscription integration downloads the pinned, unmodified
`@openai/codex` 0.155.1 target runtime directly from npm when the user enables
it. That version is the reference and minimum for this build; the user can also
install later unmodified stable releases of the same official package from the
app settings. The lean application package does not contain any of these
runtimes. Their Apache 2.0 license and attribution are recorded in
[`apps/desktop/resources/licenses/openai-codex-runtime-NOTICE.txt`](apps/desktop/resources/licenses/openai-codex-runtime-NOTICE.txt)
and
[`apps/desktop/resources/licenses/openai-codex-runtime-apache-2.0.txt`](apps/desktop/resources/licenses/openai-codex-runtime-apache-2.0.txt).

## GitHub Copilot

Maestrly integrates `@github/copilot-sdk` 1.0.7 and supports the optional
`@github/copilot` 1.0.71 target runtime. The target runtime is downloaded
directly from npm when the user enables it and is not included in the lean
application package. The SDK license, CLI license, redistribution conditions,
and attribution are distributed in:

- [`apps/desktop/resources/licenses/github-copilot-sdk-MIT.txt`](apps/desktop/resources/licenses/github-copilot-sdk-MIT.txt)
- [`apps/desktop/resources/licenses/github-copilot-cli-license.txt`](apps/desktop/resources/licenses/github-copilot-cli-license.txt)
- [`apps/desktop/resources/licenses/github-copilot-runtime-NOTICE.txt`](apps/desktop/resources/licenses/github-copilot-runtime-NOTICE.txt)

Use of GitHub Copilot services remains subject to the applicable GitHub terms.
Maestrly is not affiliated with or endorsed by GitHub.

## Anthropic Claude Agent SDK

Maestrly integrates `@anthropic-ai/claude-agent-sdk` 0.3.354 to communicate
with a separately installed and authenticated Claude Code runtime. The package
declares `SEE LICENSE IN README.md`; its distributed README links Anthropic's
[Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms),
[Privacy Policy](https://www.anthropic.com/legal/privacy), and
[data usage policies](https://code.claude.com/docs/en/data-usage).

Maestrly does not redistribute the optional platform-specific Claude Code
binaries shipped as SDK convenience dependencies. Users install Claude Code
separately and authenticate their own Claude subscription. Fleet bots can also
download newer official `@anthropic-ai/claude-code-linux-<arch>` packages from
the npm registry into their own environment, under the same terms.

## Local ML runtime

Native packages include a target-specific Local ML archive containing
Transformers.js, ONNX Runtime, Sharp, and their production dependency closure.
The archive preserves the license files shipped by those upstream packages.
Models are obtained separately and remain subject to their own model-card
licenses and terms. See
[`apps/desktop/runtime-assets/local-ml/README.md`](apps/desktop/runtime-assets/local-ml/README.md).

For voice dictation the archive also contains:

- the [whisper.cpp](https://github.com/ggml-org/whisper.cpp) N-API addon from
  [`@fugood/node-whisper-<platform>-<arch>`](https://www.npmjs.com/package/@fugood/whisper.node)
  1.1.3, MIT License, Copyright (c) 2025 ggml / whisper.cpp contributors, Jhen-Jie
  Hong, and Hans Chen. It statically links whisper.cpp and ggml, MIT License,
  Copyright (c) 2023-2026 The ggml authors. The platform packages ship no license
  file, so the texts are distributed as
  [`whisper-node-MIT.txt`](apps/desktop/resources/licenses/whisper-node-MIT.txt) and
  [`whisper-cpp-MIT.txt`](apps/desktop/resources/licenses/whisper-cpp-MIT.txt);
- the [Silero VAD](https://github.com/snakers4/silero-vad) v6.2.0 model in GGML
  format (`ggml-silero-v6.2.0.bin` from
  [ggml-org/whisper-vad](https://huggingface.co/ggml-org/whisper-vad)), MIT
  License, Copyright (c) 2020-present Silero Team, distributed as
  [`silero-vad-MIT.txt`](apps/desktop/resources/licenses/silero-vad-MIT.txt).

The speech models, OpenAI Whisper large-v3-turbo and Whisper small (`ggml-small-q5_1.bin`,
MIT License, Copyright (c) 2022 OpenAI) in the GGML format published by
[ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp), are not
distributed with Maestrly. They are downloaded from Hugging Face only when the user
chooses to install them for dictation or Open by voice.

## unpdf and PDF.js

Maestrly packages [`unpdf`](https://github.com/unjs/unpdf) 1.8.1 (MIT,
Copyright (c) 2023-PRESENT Johann Schopplich) to extract text from PDF chat
attachments in an isolated utility process. unpdf bundles a serverless build of
[PDF.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist` 6.1.200, Copyright
2012 Mozilla Foundation), licensed under Apache 2.0. The unpdf license ships in
its package directory; the PDF.js attribution and the complete Apache 2.0 text
are in
[`apps/desktop/resources/licenses/pdfjs-apache-2.0.txt`](apps/desktop/resources/licenses/pdfjs-apache-2.0.txt).

## Cursor SDK

Maestrly packages `@cursor/sdk` 1.3.1 and one matching supported native helper
package. These are proprietary Anysphere components, separate from Maestrly's
MIT-licensed source. The upstream license is reproduced verbatim in
[`cursor-sdk-LICENSE.md`](apps/desktop/resources/licenses/cursor-sdk-LICENSE.md);
component attribution is in
[`cursor-sdk-NOTICE.txt`](apps/desktop/resources/licenses/cursor-sdk-NOTICE.txt).
Use of Cursor services remains subject to Cursor's terms. Maestrly is not
affiliated with or endorsed by Anysphere or Cursor.

## Google Antigravity CLI

The optional Google AI subscription integration downloads Google's unmodified
Antigravity CLI directly from Google Cloud Storage (`storage.googleapis.com/antigravity-public/antigravity-cli/`)
on first sign-in and launches it in ACP mode (`antigravity acp --process-per-session`).
Version 1.5.29 is the reference and minimum; newer official releases discovered
through Google's auto-updater manifests (verified by SHA-512) can be installed
after compatibility validation. Bot environments update installed runtimes
automatically by default. The lean application package and bot image do not
contain the binary. It is a proprietary Google component, separate from
Maestrly's MIT-licensed source, and its use and the Google AI services it reaches
remain subject to Google's terms. Maestrly is not affiliated with or endorsed by
Google.

## Tool-call robustness designs

The tool-call repair, loop guard, repetition watch and schema dialects in
`apps/desktop/src/main/chat/tool-robustness/` adapt designs from the following
projects. No source code is copied; each file names the design it follows.

- [OpenCode](https://github.com/anomalyco/opencode): MIT License, Copyright (c)
  2025 opencode.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent): MIT License,
  Copyright (c) 2025 Nous Research.
- [OpenClaw](https://github.com/openclaw/openclaw): MIT License, Copyright (c)
  2026 OpenClaw Foundation.
