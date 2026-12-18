import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pcmWaveDuration } from '../server/utils/telegram-audio-coverage.ts'

function wave(seconds=1) {
  const data=Buffer.alloc(44+seconds*32000)
  data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVE',8)
  data.write('fmt ',12);data.writeUInt32LE(16,16);data.writeUInt16LE(1,20)
  data.writeUInt16LE(1,22);data.writeUInt32LE(16000,24);data.writeUInt32LE(32000,28)
  data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(data.length-44,40)
  return data
}
test('audio coverage is measured from actual PCM bytes, not the longer video or request duration',()=>{
  assert.equal(pcmWaveDuration(wave(1)),1)
  assert.equal(pcmWaveDuration(wave(3)),3)
})
test('invalid or truncated audio cannot produce a successful coverage claim',()=>{
  for(const data of [Buffer.from('not wave'),wave(0),wave().subarray(0,100)]) assert.throws(()=>pcmWaveDuration(data))
  const invalid=wave();invalid.writeUInt32LE(0,28);assert.throws(()=>pcmWaveDuration(invalid))
})
