import { describe, expect, it } from 'vitest';
import {
  applyMaleVoiceTreatment,
  applyRadioCompressor,
  MALE_VOICE_PITCH_FACTOR,
  pitchDownResample,
} from '../src/domain/audioTreatment';
import { NARRATOR_VOICES } from '../src/domain/models';
import { hasAudibleSignal } from '../src/domain/textPreprocessor';
import { makeChapterAudioKey, makeChunkAudioKey } from '../src/storage/db';

const SAMPLE_RATE = 22050;

/** Señal tipo voz: fundamental 120 Hz + armónicos con envolvente. */
function syntheticVoice(seconds: number, amplitude = 0.6): Float32Array {
  const samples = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let i = 0; i < samples.length; i++) {
    const t = i / SAMPLE_RATE;
    const envelope = 0.6 + 0.4 * Math.sin(2 * Math.PI * 2 * t);
    samples[i] =
      amplitude *
      envelope *
      (Math.sin(2 * Math.PI * 120 * t) +
        0.5 * Math.sin(2 * Math.PI * 240 * t) +
        0.35 * Math.sin(2 * Math.PI * 1000 * t) +
        0.25 * Math.sin(2 * Math.PI * 3500 * t));
  }
  return samples;
}

function peak(samples: Float32Array): number {
  let max = 0;
  for (const sample of samples) max = Math.max(max, Math.abs(sample));
  return max;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

describe('Tratamiento de voz masculina 4j + locutor de radio', () => {
  it('pitch 0.96 alarga la duración ~4,2 %', () => {
    const input = syntheticVoice(1);
    const out = pitchDownResample(input, MALE_VOICE_PITCH_FACTOR);
    expect(out.length).toBe(Math.round(input.length / 0.96));
    expect(out.length / input.length).toBeGreaterThan(1.04);
    expect(out.length / input.length).toBeLessThan(1.045);
  });

  it('la cadena completa no clipea, se oye y dura lo que manda el pitch', () => {
    const input = syntheticVoice(1.5, 0.9);
    const out = applyMaleVoiceTreatment(input, SAMPLE_RATE);
    expect(out.length).toBe(Math.round(input.length / MALE_VOICE_PITCH_FACTOR));
    expect(peak(out)).toBeLessThanOrEqual(0.98);
    expect(hasAudibleSignal(out)).toBe(true);
    expect(rms(out)).toBeGreaterThan(0.05);
  });

  it('el compresor de locutor contiene picos sin clipping y da cuerpo', () => {
    const loud = syntheticVoice(1, 1.4);
    const out = applyRadioCompressor(loud, SAMPLE_RATE);
    expect(peak(out)).toBeLessThanOrEqual(0.98);
    expect(hasAudibleSignal(out)).toBe(true);
    // Contiene el pico de entrada (>1) sin aplastar la señal.
    expect(peak(loud)).toBeGreaterThan(1);
    expect(rms(out)).toBeGreaterThan(0.1);
  });

  it('entrada vacía o silencio no rompe la cadena', () => {
    expect(applyMaleVoiceTreatment(new Float32Array(0), SAMPLE_RATE)).toHaveLength(0);
    const silence = applyMaleVoiceTreatment(new Float32Array(2205), SAMPLE_RATE);
    expect(peak(silence)).toBe(0);
  });
});

describe('Selección de modelo por voz y claves de audio', () => {
  it('MALE es davefx y FEMALE sigue sharvard locutora 1', () => {
    expect(NARRATOR_VOICES.MALE.modelId).toBe('es_ES-davefx-medium');
    expect(NARRATOR_VOICES.MALE.speakerId).toBe(0);
    expect(NARRATOR_VOICES.FEMALE.modelId).toBe('es_ES-sharvard-medium');
    expect(NARRATOR_VOICES.FEMALE.speakerId).toBe(1);
  });

  it('la clave masculina está versionada y la femenina no cambia', () => {
    expect(makeChunkAudioKey('cap1', 'MALE', 3)).toBe('chunk:cap1:MALE-v2:3');
    expect(makeChapterAudioKey('cap1', 'MALE')).toBe('chapter:cap1:MALE-v2');
    expect(makeChunkAudioKey('cap1', 'FEMALE', 3)).toBe('chunk:cap1:FEMALE:3');
    expect(makeChapterAudioKey('cap1', 'FEMALE')).toBe('chapter:cap1:FEMALE');
  });
});
