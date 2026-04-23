import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  // sql.js ships its own WASM; exclude from pre-bundling so Vite
  // doesn't try to inline it and instead lets it load from the CDN
  optimizeDeps: {
    exclude: ['sql.js'],
  },
  build: {
    target: 'esnext',
    rollupOptions: {
      output: {
        // Keep the TTS worker as a separate chunk so it can be
        // instantiated with `new Worker(url, { type: 'module' })`
        manualChunks(id) {
          if (id.includes('kokoro-js') || id.includes('@huggingface')) {
            return 'tts-vendor';
          }
        },
      },
    },
  },
});
