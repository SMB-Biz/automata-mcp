import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MediaFile } from './media'

const run = promisify(execFile)
export interface MediaPreviewOptions { offsetSeconds: number, durationSeconds: number, videoAtSeconds?: number[], transcribe?: boolean, language?: string }
export type MediaPreview = { file: MediaFile, atSeconds?: number, page?: number, durationSeconds?: number,
  transcript?: { text: string, engine: string, language: string, warning: string }, transcriptionError?: string }

/** Bounded local derivatives only. Originals are never modified or executed.
 * No network protocols, shell, sender-supplied paths, or external AI services. */
export async function telegramMediaPreview(file: MediaFile, options: MediaPreviewOptions): Promise<MediaPreview[]> {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-media-'))
  const input = join(dir, 'source')
  const previews: MediaPreview[] = []
  const command = async (name: string, args: string[], timeout = 20_000) => run(name, args, {
    timeout, maxBuffer: 256 * 1024, signal: requestAbortSignal(),
  })
  try {
    await writeFile(input, file.data, { mode: 0o600 })
    if (file.mimeType.startsWith('video/')) {
      const probe = await command('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries', 'format=duration', '-of', 'json', input])
      const duration = Number(JSON.parse(probe.stdout).format?.duration)
      const times = options.videoAtSeconds ?? (Number.isFinite(duration) && duration > 0
        ? [0, duration / 3, duration * 2 / 3, Math.max(0, duration - 0.25)] : [0])
      for (const [index, atSeconds] of times.entries()) {
        const output = join(dir, `${index}.jpg`)
        await command('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-protocol_whitelist', 'file,pipe', '-ss', String(atSeconds), '-i', input,
          '-frames:v', '1', '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease', '-threads', '1', '-q:v', '3', '-y', output])
        previews.push({ atSeconds, ...(Number.isFinite(duration) && { durationSeconds: duration }),
          file: { data: await readFile(output), mimeType: 'image/jpeg', fileName: `frame-${atSeconds.toFixed(2)}s.jpg` } })
      }
    }
    else if (file.mimeType.startsWith('audio/')) {
      const output = join(dir, 'audio.wav')
      await command('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-protocol_whitelist', 'file,pipe', '-ss', String(options.offsetSeconds), '-i', input,
        '-t', String(options.durationSeconds), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-threads', '1', '-y', output])
      const preview: MediaPreview = { atSeconds: options.offsetSeconds, durationSeconds: options.durationSeconds,
        file: { data: await readFile(output), mimeType: 'audio/wav', fileName: 'audio-preview.wav' } }
      if (options.transcribe !== false) {
        try {
          const prefix = join(dir, 'transcript')
          await command('whisper-cli', ['-m', '/opt/whisper/ggml-tiny.bin', '-f', output, '-of', prefix, '-otxt', '-nt', '-l', options.language ?? 'auto', '-t', '2'], 45000)
          preview.transcript = { text: (await readFile(prefix + '.txt', 'utf8')).trim().slice(0, 20000), engine: 'local whisper.cpp tiny', language: options.language ?? 'auto', warning: 'Machine-generated transcript; may mishear names, numbers or language. Covers only the requested audio segment.' }
        }
        catch { preview.transcriptionError = 'Local transcription failed or timed out. Original audio remains downloadable; no transcript was inferred.' }
      }
      previews.push(preview)
    }
    else if (file.mimeType === 'application/pdf') {
      await command('pdftoppm', ['-f', '1', '-l', '3', '-scale-to', '1280', '-jpeg', input, join(dir, 'page')])
      for (const name of (await readdir(dir)).filter(n => /^page-\d+\.jpg$/.test(n)).sort()) {
        previews.push({ page: Number(name.match(/\d+/)![0]), file: { data: await readFile(join(dir, name)), mimeType: 'image/jpeg', fileName: name } })
      }
    }
    if (previews.reduce((n, p) => n + p.file.data.length, 0) > 5 * 1024 * 1024) throw new Error('Preview exceeds the response budget.')
    return previews
  }
  finally { await rm(dir, { recursive: true, force: true }) }
}
