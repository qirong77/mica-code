import { describe, expect, it } from 'vitest';
import { TARGET_SAMPLE_RATE, blobToWav16k, bytesToBase64, encodeWav, pickRecorderMime } from './audio.js';

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

describe('encodeWav', () => {
  it('writes a 16 kHz mono 16-bit PCM header that matches the sample count', () => {
    const samples = new Float32Array([0, 1, -1, 0.5]);
    const wav = encodeWav(samples);
    const view = viewOf(wav);
    expect(readAscii(wav, 0, 4)).toBe('RIFF');
    expect(readAscii(wav, 8, 4)).toBe('WAVE');
    expect(readAscii(wav, 12, 4)).toBe('fmt ');
    expect(readAscii(wav, 36, 4)).toBe('data');
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // 单声道
    expect(view.getUint32(24, true)).toBe(TARGET_SAMPLE_RATE);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(46, true)).toBe(0x7fff);
    expect(view.getInt16(48, true)).toBe(-0x8000);
    expect(view.getInt16(50, true)).toBeGreaterThan(16000);
  });
});

describe('bytesToBase64', () => {
  it('matches the Node base64 encoding for binary payloads', () => {
    const bytes = new Uint8Array(70_000);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 256;
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
  });
});

describe('pickRecorderMime', () => {
  it('prefers opus webm and falls back to mp4 where webm is unsupported', () => {
    const fakeRecorder = (supported: string[]) => ({
      isTypeSupported: (mime: string) => supported.includes(mime),
    });
    expect(pickRecorderMime(fakeRecorder(['audio/webm;codecs=opus', 'audio/mp4']) as never)).toBe(
      'audio/webm;codecs=opus'
    );
    expect(pickRecorderMime(fakeRecorder(['audio/mp4']) as never)).toBe('audio/mp4');
    expect(pickRecorderMime(fakeRecorder([]) as never)).toBe('');
    expect(pickRecorderMime(undefined as never)).toBe('');
  });
});

describe('blobToWav16k', () => {
  it('decodes, resamples to 16 kHz mono and returns WAV bytes', async () => {
    class FakeAudioContext {
      async decodeAudioData() {
        return { duration: 0.5 };
      }
      async close() {}
    }
    class FakeOfflineAudioContext {
      readonly length: number;
      readonly rate: number;
      constructor(_channels: number, length: number, rate: number) {
        this.length = length;
        this.rate = rate;
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      async startRendering() {
        return { getChannelData: () => new Float32Array(this.length).fill(0.25) };
      }
    }
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
    const wav = await blobToWav16k(blob, {
      AudioContextClass: FakeAudioContext as never,
      OfflineAudioContextClass: FakeOfflineAudioContext as never,
    });
    const view = viewOf(wav);
    expect(readAscii(wav, 0, 4)).toBe('RIFF');
    expect(view.getUint32(24, true)).toBe(TARGET_SAMPLE_RATE);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(40, true)).toBe(8000 * 2);
    expect(view.getInt16(44, true)).toBeGreaterThan(8000);
  });

  it('rejects browsers without Web Audio', async () => {
    await expect(blobToWav16k(new Blob(['x']), { AudioContextClass: null, OfflineAudioContextClass: null })).rejects.toThrow(
      '不支持音频解码'
    );
  });
});
