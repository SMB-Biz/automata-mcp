/** Inspect our own FFmpeg-generated PCM WAV, not a sender-supplied filename
 * or container duration. A video's audio track may be shorter than its picture. */
export function pcmWaveDuration(data: Buffer): number {
  if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Invalid analysis WAV.')
  let byteRate = 0
  for (let offset = 12; offset + 8 <= data.length;) {
    const name = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    if (offset + 8 + size > data.length) throw new Error('Truncated analysis WAV.')
    if (name === 'fmt ') {
      if (size < 16 || data.readUInt16LE(offset + 8) !== 1) throw new Error('Analysis WAV is not PCM.')
      byteRate = data.readUInt32LE(offset + 16)
    }
    if (name === 'data') {
      if (!byteRate || !size) throw new Error('Analysis WAV has no sample data or byte rate.')
      return size / byteRate
    }
    offset += 8 + size + (size & 1)
  }
  throw new Error('Analysis WAV has no audio data.')
}
