/**
 * tts-worker.js
 * Runs entirely in a Web Worker thread.
 * Messages in:  { type: 'init', device, dtype, voice }
 *               { type: 'generate', id, text, voice }
 * Messages out: { type: 'load_progress', loaded, total, file }
 *               { type: 'ready' }
 *               { type: 'audio', id, wav }         — wav is Uint8Array (WAV bytes)
 *               { type: 'init_error', message }
 *               { type: 'audio_error', id, message }
 */

import { KokoroTTS } from 'kokoro-js';

let tts = null;
let defaultVoice = 'af_heart';

self.onmessage = async (e) => {
  const { type, ...data } = e.data;

  // ── init ──────────────────────────────────────────────────────────────────
  if (type === 'init') {
    const { device, dtype, voice } = data;
    defaultVoice = voice ?? 'af_heart';

    try {
      tts = await KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        {
          dtype,
          device,
          progress_callback: (info) => {
            // info shape varies by transformer.js version; normalise it
            const loaded = info.loaded ?? info.progress ?? 0;
            const total  = info.total  ?? 1;
            const file   = info.file  ?? info.name ?? '';
            self.postMessage({ type: 'load_progress', loaded, total, file });
          },
        }
      );
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'init_error', message: err.message });
    }
    return;
  }

  // ── generate ──────────────────────────────────────────────────────────────
  if (type === 'generate') {
    const { id, text, voice } = data;
    if (!tts) {
      self.postMessage({ type: 'audio_error', id, message: 'Model not loaded.' });
      return;
    }
    if (!text || !text.trim()) {
      // Return empty sentinel so the caller knows to skip
      self.postMessage({ type: 'audio_skip', id });
      return;
    }
    try {
      const audio = await tts.generate(text.trim(), { voice: voice ?? defaultVoice });
      const wav   = audio.toWav(); // Uint8Array
      // Transfer the underlying buffer for zero-copy transfer
      self.postMessage({ type: 'audio', id, wav }, [wav.buffer]);
    } catch (err) {
      self.postMessage({ type: 'audio_error', id, message: err.message });
    }
    return;
  }

  // ── set_voice (update default mid-run) ───────────────────────────────────
  if (type === 'set_voice') {
    defaultVoice = data.voice;
  }
};
