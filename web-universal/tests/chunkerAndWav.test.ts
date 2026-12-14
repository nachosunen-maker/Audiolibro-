import { describe, expect, it } from 'vitest';
import { FIRST_CHUNK_MAX_CHARS, splitChapterIntoChunks } from '../src/domain/chunker';
import {
  computeBufferedAheadMs,
  computeChapterProgress,
  resolveAdaptiveWindowConfig,
  updateRealtimeFactorEma,
} from '../src/domain/progressiveProgress';
import {
  encodePcm16ToWav,
  floatSamplesToPcm16Le,
  getWavDurationMs,
  hasAudibleSignal,
  isValidWavBytes,
  mergeWavBuffers,
  PIPER_SAMPLE_RATE,
  prepareSpanishNarrationText,
} from '../src/domain/textPreprocessor';

function createSineWaveWav(durationSec: number, freqHz = 440): Uint8Array {
  const numSamples = Math.round(PIPER_SAMPLE_RATE * durationSec);
  const floats = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    floats[i] = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / PIPER_SAMPLE_RATE);
  }
  const pcm = floatSamplesToPcm16Le(floats);
  return encodePcm16ToWav(pcm, PIPER_SAMPLE_RATE, 1);
}

describe('ChapterTextChunker & WAV utilities', () => {
  it('splits long Spanish chapters respecting paragraphs and max length', () => {
    const p1 = 'En un lugar de la Mancha, de cuyo nombre no quiero acordarme. '.repeat(12);
    const p2 = 'No ha mucho tiempo que vivía un hidalgo de los de lanza en astillero. '.repeat(12);
    const chunks = splitChapterIntoChunks(`${p1}\n\n${p2}`, 900);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(900);
      expect(chunk.charCount).toBe(chunk.text.length);
    }
  });

  it('normalizes Spanish typography and guarantees closing punctuation', () => {
    const cleaned = prepareSpanishNarrationText('  «Hola   mundo»\n—dijo ella  ');
    expect(cleaned).toBe('"Hola mundo". — dijo ella.');
  });

  it('encodes, validates, measures and merges PCM16 WAV buffers accurately', () => {
    const wavA = createSineWaveWav(0.5, 440);
    const wavB = createSineWaveWav(0.5, 520);

    expect(isValidWavBytes(wavA)).toBe(true);
    expect(getWavDurationMs(wavA)).toBeGreaterThanOrEqual(495);
    expect(getWavDurationMs(wavA)).toBeLessThanOrEqual(505);

    const merged = mergeWavBuffers([wavA, wavB], 200);
    expect(isValidWavBytes(merged)).toBe(true);
    // 500ms + 200ms pause + 500ms = ~1200ms
    expect(getWavDurationMs(merged)).toBeGreaterThanOrEqual(1190);
    expect(getWavDurationMs(merged)).toBeLessThanOrEqual(1210);
  });

  it('detects silence vs audible signal', () => {
    const silence = new Float32Array(2205);
    expect(hasAudibleSignal(silence)).toBe(false);

    const tone = new Float32Array(2205);
    for (let i = 0; i < tone.length; i++) tone[i] = 0.2 * Math.sin(i * 0.1);
    expect(hasAudibleSignal(tone)).toBe(true);
  });

  it('makes the first chunk short (250-300 chars) and keeps the rest at 900', () => {
    const text = 'Esta es una oración narrativa de prueba en español. '.repeat(80);
    const chunks = splitChapterIntoChunks(text, 900, {
      firstChunkMaxChars: FIRST_CHUNK_MAX_CHARS,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0].charCount).toBeLessThanOrEqual(300);
    expect(chunks[0].charCount).toBeGreaterThanOrEqual(200);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.charCount).toBeLessThanOrEqual(900);
    }
    // El resto sigue aprovechando el tamaño normal, no el corto.
    expect(chunks.slice(1).some((c) => c.charCount > 300)).toBe(true);

    // Sin la opción se conserva el troceo histórico (todo a 900).
    const legacy = splitChapterIntoChunks(text, 900);
    expect(legacy[0].charCount).toBeGreaterThan(300);
    expect(legacy[0].charCount).toBeLessThanOrEqual(900);
  });

  it('governs the buffer target by profile and measured RTF', () => {
    // Móvil justo / Safari 1 hilo: 90 s base, 4 URLs.
    const constrained = resolveAdaptiveWindowConfig({ isTouchMobile: true });
    expect(constrained.mode).toBe('CONSTRAINED');
    expect(constrained.targetForwardWindowMs).toBe(90_000);
    expect(constrained.maxActiveObjectUrls).toBe(4);

    const safari = resolveAdaptiveWindowConfig({
      isTouchMobile: false,
      isSafariSingleThread: true,
      deviceMemoryGb: 16,
      hardwareConcurrency: 16,
    });
    expect(safari.mode).toBe('CONSTRAINED');
    expect(safari.targetForwardWindowMs).toBe(90_000);

    // RTF alto en móvil justo: objetivo mayor dentro del tope seguro.
    expect(
      resolveAdaptiveWindowConfig({ isTouchMobile: true, realtimeFactor: 0.95 })
        .targetForwardWindowMs,
    ).toBe(150_000);
    // RTF bajo en móvil justo: no se estira (batería/almacenamiento).
    expect(
      resolveAdaptiveWindowConfig({ isTouchMobile: true, realtimeFactor: 0.2 })
        .targetForwardWindowMs,
    ).toBe(90_000);

    // Aparato normal: 150 s base, hasta 180 s, 6 URLs.
    const standardInput = {
      isTouchMobile: false,
      isSafariSingleThread: false,
      deviceMemoryGb: 8,
      hardwareConcurrency: 4,
    };
    const standard = resolveAdaptiveWindowConfig(standardInput);
    expect(standard.mode).toBe('STANDARD');
    expect(standard.targetForwardWindowMs).toBe(150_000);
    expect(standard.maxActiveObjectUrls).toBe(6);
    expect(
      resolveAdaptiveWindowConfig({ ...standardInput, realtimeFactor: 0.95 })
        .targetForwardWindowMs,
    ).toBe(180_000);
    expect(
      resolveAdaptiveWindowConfig({ ...standardInput, realtimeFactor: 0.5 })
        .targetForwardWindowMs,
    ).toBe(150_000);

    // Equipo potente: 240 s base y hasta 300 s con RTF bajo, 8 URLs.
    const highInput = {
      isTouchMobile: false,
      isSafariSingleThread: false,
      deviceMemoryGb: 16,
      hardwareConcurrency: 16,
    };
    const high = resolveAdaptiveWindowConfig(highInput);
    expect(high.mode).toBe('HIGH');
    expect(high.targetForwardWindowMs).toBe(240_000);
    expect(high.maxActiveObjectUrls).toBe(8);
    expect(
      resolveAdaptiveWindowConfig({ ...highInput, realtimeFactor: 0.2 })
        .targetForwardWindowMs,
    ).toBe(300_000);
    expect(
      resolveAdaptiveWindowConfig({ ...highInput, realtimeFactor: 0.95 })
        .targetForwardWindowMs,
    ).toBe(300_000);
  });

  it('smooths RTF with an EMA and measures contiguous buffered audio', () => {
    expect(updateRealtimeFactorEma(null, 0.8)).toBeCloseTo(0.8);
    expect(updateRealtimeFactorEma(0.8, 0.4)).toBeCloseTo(0.66);
    expect(updateRealtimeFactorEma(0.8, Number.NaN)).toBeCloseTo(0.8);

    const chunks = [
      { status: 'READY', durationMs: 60_000 },
      { status: 'READY', durationMs: 60_000 },
      { status: 'PENDING', durationMs: 0 },
      { status: 'READY', durationMs: 60_000 },
    ];
    expect(computeBufferedAheadMs(chunks, 0, 10_000)).toBe(110_000);
    // Un hueco rompe el buffer aunque haya audio más adelante.
    expect(computeBufferedAheadMs(chunks, 2)).toBe(0);
    expect(computeBufferedAheadMs(chunks, 3)).toBe(60_000);
  });

  it('computes character-weighted chapter progress accurately', () => {
    const metrics = computeChapterProgress(1, 3, 250, 1000);
    expect(metrics.percent).toBe(25);
    expect(metrics.fraction).toBeCloseTo(0.25);
  });
});
