import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pcmWaveDuration } from './telegram-audio-coverage'
import type { MediaFile } from './media'
import type { TelegramAnalysisSource } from './telegram-media-spool'

const run = promisify(execFile)
export interface MediaPreviewOptions { offsetSeconds: number, durationSeconds: number, videoAtSeconds?: number[], transcribe?: boolean, language?: string }
export type MediaPreview = { file: MediaFile, atSeconds?: number, page?: number, durationSeconds?: number,
  transcript?: { text: string, engine: string, language: string, warning: string }, transcriptionError?: string, extractedText?: { text: string, method: 'pdftotext', page: number, truncated: boolean }, kind?: 'video-frame' | 'audio' | 'pdf-page', sourceDurationSeconds?: number, audioPresent?: boolean, sourceAudioStartSeconds?: number, sourceAudioDurationSeconds?: number }

/** Bounded local derivatives only. Originals are never modified or executed.
 * No network protocols, shell, sender-supplied paths, or external AI services. */
export async function telegramMediaPreview(file: MediaFile | TelegramAnalysisSource, options: MediaPreviewOptions): Promise<MediaPreview[]> {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-media-'))
  const input = join(dir, 'source')
  const previews: MediaPreview[] = []
  const requestSignal = requestAbortSignal()
  const signal = AbortSignal.any([AbortSignal.timeout(90_000), ...(requestSignal ? [requestSignal] : [])])
  const allowedFormats = 'mov,matroska,webm,avi,ogg,mp3,wav,flac,aac,amr,mpegts,mpegvideo'
  const command = async (name: string, args: string[], timeout = 20_000) => run(name, args, {
    timeout, maxBuffer: 256 * 1024, signal,
  })
  try {
    const source = 'path' in file ? file.path : input
    if ('data' in file) await writeFile(input, file.data, { mode: 0o600 })
    let duration = NaN
    let audioPresent = file.mimeType.startsWith('audio/')
    let sourceAudioStart = 0
    let sourceAudioDuration = NaN
    if (/^(video|audio)\//.test(file.mimeType)) {
      const probe = await command('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedFormats, '-show_entries', 'format=duration:stream=codec_type,start_time,duration', '-of', 'json', source])
      const info = JSON.parse(probe.stdout)
      duration = Number(info.format?.duration)
      const audio = info.streams?.find((s: { codec_type?: string }) => s.codec_type === 'audio')
      audioPresent = !!audio
      sourceAudioStart = Math.max(0, Number(audio?.start_time) || 0)
      sourceAudioDuration = Number(audio?.duration)
    }
    if (file.mimeType.startsWith('video/')) {
      const start = options.offsetSeconds
      const end = Number.isFinite(duration) ? Math.min(duration, start + options.durationSeconds) : start + options.durationSeconds
      if (end <= start) throw new Error('Requested segment is outside the original.')
      const times = options.videoAtSeconds ?? [start, start + (end-start)/3, start + (end-start)*2/3, Math.max(start, end - 0.25)]
      for (const [index, atSeconds] of times.entries()) {
        const output = join(dir, `${index}.jpg`)
        await command('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedFormats, '-ss', String(atSeconds), '-i', source,
          '-frames:v', '1', '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease', '-threads', '1', '-q:v', '3', '-y', output])
        previews.push({ kind: 'video-frame', atSeconds, audioPresent, sourceAudioStartSeconds: sourceAudioStart, ...(Number.isFinite(sourceAudioDuration) && { sourceAudioDurationSeconds: sourceAudioDuration }), ...(Number.isFinite(duration) && { sourceDurationSeconds: duration }),
          file: { data: await readFile(output), mimeType: 'image/jpeg', fileName: `frame-${atSeconds.toFixed(2)}s.jpg` } })
      }
    }
    if (audioPresent && /^(video|audio)\//.test(file.mimeType)) {
      try {
      const audioStart = Math.max(options.offsetSeconds, sourceAudioStart)
      const audioEnd = Math.min(options.offsetSeconds + options.durationSeconds, Number.isFinite(duration) ? duration : Infinity, Number.isFinite(sourceAudioDuration) ? sourceAudioStart + sourceAudioDuration : Infinity)
      if (audioEnd <= audioStart) {
        if (!previews.length) throw new Error('No audio in the requested interval.')
        return previews
      }
      const output = join(dir, 'audio.wav')
      await command('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedFormats, '-ss', String(audioStart), '-i', source,
        '-t', String(audioEnd - audioStart), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-threads', '1', '-y', output])
      const audioData = await readFile(output)
      const preview: MediaPreview = { kind: 'audio', audioPresent: true, atSeconds: audioStart,
        durationSeconds: pcmWaveDuration(audioData), sourceAudioStartSeconds: sourceAudioStart,
        ...(Number.isFinite(sourceAudioDuration) && { sourceAudioDurationSeconds: sourceAudioDuration }),
        ...(Number.isFinite(duration) && { sourceDurationSeconds: duration }),
        file: { data: audioData, mimeType: 'audio/wav', fileName: 'audio-preview.wav' } }
      if (options.transcribe !== false) {
        try {
          const prefix = join(dir, 'transcript')
          await command('whisper-cli', ['-m', '/opt/whisper/ggml-tiny.bin', '-f', output, '-of', prefix, '-otxt', '-nt', '-l', options.language ?? 'auto', '-t', '2'], 45000)
          preview.transcript = { text: (await readFile(prefix + '.txt', 'utf8')).trim().slice(0, 20000), engine: 'local whisper.cpp tiny', language: options.language ?? 'auto', warning: 'Machine-generated transcript; may mishear names, numbers or language. Covers only the requested audio segment.' }
        }
        catch { preview.transcriptionError = 'Local transcription failed or timed out. Original audio remains downloadable; no transcript was inferred.' }
      }
      previews.push(preview)
      } catch (error) {
        if (!previews.length) throw error
        previews[0]!.transcriptionError = 'Audio extraction failed or timed out; returned frames are sampled visual evidence only.'
      }
    }
    else if (file.mimeType === 'application/pdf') {
      await command('pdftoppm', ['-f', '1', '-l', '3', '-scale-to', '1280', '-jpeg', source, join(dir, 'page')])
      for (const name of (await readdir(dir)).filter(n => /^page-\d+\.jpg$/.test(n)).sort()) {
        const page = Number(name.match(/\d+/)![0])
        let extractedText: MediaPreview['extractedText']
        try {
          const output = join(dir, `text-${page}.txt`)
          await command('pdftotext', ['-f', String(page), '-l', String(page), '-enc', 'UTF-8', '-layout', source, output])
          const text = await readFile(output, 'utf8')
          extractedText = { text: text.slice(0, 20000), method: 'pdftotext', page, truncated: text.length > 20000 }
        } catch { /* A scanned PDF may only have images; never invent text. */ }
        previews.push({ kind: 'pdf-page', page, ...(extractedText && { extractedText }), file: { data: await readFile(join(dir, name)), mimeType: 'image/jpeg', fileName: name } })
      }
    }
    if (previews.reduce((n, p) => n + p.file.data.length, 0) > 20 * 1024 * 1024) throw new Error('Preview exceeds the response budget.')
    // Preserve audio/transcript first; the tool applies the shared inline cap
    // and explicitly reports omitted visual points instead of losing all results.
    return previews.sort((a, b) => Number(b.kind === 'audio') - Number(a.kind === 'audio'))
  }
  finally { await rm(dir, { recursive: true, force: true }) }
}
