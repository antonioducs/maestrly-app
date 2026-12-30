import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { harnessValidationPlugin } from './build/harness-validation-plugin'
import { NOVNC_KEYBOARD, novncKeyboardPath } from './build/novnc-keyboard'

export default defineConfig({
  main: {
    // The harness catalog is validated before bundling: an invalid profile never reaches a build.
    plugins: [externalizeDepsPlugin(), harnessValidationPlugin()],
    build: {
      rollupOptions: {
        // Keep ML inference in utility processes so it does not block the main process.

        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'browser-screenshot-worker': resolve(__dirname, 'src/main/browser-screenshot-worker.ts'),
          'ml-worker': resolve(__dirname, 'src/main/ml-worker.ts'),
          'asr-worker': resolve(__dirname, 'src/main/asr-worker.ts'),
          'wake-worker': resolve(__dirname, 'src/main/wake-worker.ts'),
          // Untrusted PDF parsing for chat attachments runs in a short-lived utility process per document.
          'pdf-worker': resolve(__dirname, 'src/main/pdf-worker.ts'),
          // The artifact host serves agent-generated pages over HTTP; keep it out of the main process.
          'artifact-host-worker': resolve(__dirname, 'src/main/artifact-host-worker.ts'),
        },
        // Modules find the workers, the preload and the renderer from their own folder (import.meta.dirname), so a
        // shared chunk sits beside the entries: in chunks/, pdf-text would look for out/main/chunks/pdf-worker.js.
        output: { chunkFileNames: '[name]-[hash].js' },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer'),
        [NOVNC_KEYBOARD]: novncKeyboardPath(resolve(__dirname, 'package.json')),
      },
    },
    build: {
      rollupOptions: {
        // The panel entry serves drawer tabs hosted in a WebContentsView; the assistant entry, the floating
        // assistant window.

        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          panel: resolve(__dirname, 'src/renderer/panel.html'),
          assistant: resolve(__dirname, 'src/renderer/assistant.html'),
        },
      },
    },
  },
})
