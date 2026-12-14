/**
 * Tratamiento de la voz masculina (muestra «4j» aprobada por Nacho +
 * filtro de micrófono de locutor de radio).
 *
 * Cadena de referencia con la que se generó la muestra 4j (ffmpeg):
 *   1. Generación Piper davefx: noise_scale 0.35, length_scale 1.05,
 *      noise_w 0.5, silencio entre frases 0.35 s (muestra 4f).
 *   2. lowpass 7000 Hz + EQ peaking 3500 Hz (Q 1.2, −4 dB)  [anti-metal]
 *   3. rubberband pitch 0.96                                  [más grave]
 *   4. EQ peaking 1000 Hz (Q 1, −2 dB)                        [anti-nasal]
 *      + lowpass 6800 Hz + EQ peaking 220 Hz (Q 1, +1.5 dB)
 *   5. Filtro de locutor de radio (añadido posterior):
 *      - realce de proximidad: low-shelf ~200 Hz, +2 dB;
 *      - presencia suave: peaking ~3.5 kHz, +1.5 dB (neto −2.5 dB con el
 *        recorte anti-metal del paso 2: no reintroduce el metal);
 *      - compresión suave de dinámica: umbral −18 dBFS, ratio 2.5:1,
 *        rodilla suave, ataque/liberación cortos y makeup gain +2 dB,
 *        con limitador final para que nunca haya clipping.
 *
 * Esto es una aproximación fiel en el worker: biquads RBJ (Audio EQ
 * Cookbook) sobre las muestras float y pitch-down por remuestreo con
 * interpolación lineal (factor 0.96 ⇒ duración ×1/0.96 ≈ +4,2 %; a
 * diferencia de rubberband, también alarga ligeramente el ritmo, que es
 * parte del carácter pausado de la muestra aprobada).
 *
 * Solo se aplica a la voz masculina (davefx). La femenina (sharvard)
 * no lleva este tratamiento.
 */

interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function lowpassCoefficients(sampleRate: number, frequencyHz: number, q: number): BiquadCoefficients {
  const w0 = (2 * Math.PI * frequencyHz) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cos) / 2) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function peakingCoefficients(
  sampleRate: number,
  frequencyHz: number,
  q: number,
  gainDb: number,
): BiquadCoefficients {
  const a = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * frequencyHz) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha / a;
  return {
    b0: (1 + alpha * a) / a0,
    b1: (-2 * cos) / a0,
    b2: (1 - alpha * a) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha / a) / a0,
  };
}

function lowShelfCoefficients(
  sampleRate: number,
  frequencyHz: number,
  q: number,
  gainDb: number,
): BiquadCoefficients {
  const a = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * frequencyHz) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const sqrtA = Math.sqrt(a);
  const a0 = a + 1 + (a - 1) * cos + 2 * sqrtA * alpha;
  return {
    b0: (a * (a + 1 - (a - 1) * cos + 2 * sqrtA * alpha)) / a0,
    b1: (2 * a * (a - 1 - (a + 1) * cos)) / a0,
    b2: (a * (a + 1 - (a - 1) * cos - 2 * sqrtA * alpha)) / a0,
    a1: (-2 * (a - 1 + (a + 1) * cos)) / a0,
    a2: (a + 1 + (a - 1) * cos - 2 * sqrtA * alpha) / a0,
  };
}

/** Aplica un biquad en forma directa I, en el sitio sobre una copia. */
function applyBiquad(samples: Float32Array, c: BiquadCoefficients): Float32Array {
  const out = new Float32Array(samples.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return out;
}

/**
 * Pitch-down por remuestreo: leer la señal a factor `pitchFactor`
 * (0.96) baja el tono y alarga la duración en 1/0.96.
 * Interpolación lineal; suficiente tras los lowpass anti-metal, que ya
 * han retirado el contenido donde el aliasing se notaría.
 */
export function pitchDownResample(samples: Float32Array, pitchFactor: number): Float32Array {
  if (samples.length === 0 || pitchFactor <= 0 || pitchFactor === 1) {
    return samples.slice();
  }
  const outLength = Math.max(1, Math.round(samples.length / pitchFactor));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * pitchFactor;
    const index = Math.floor(pos);
    const frac = pos - index;
    const current = samples[Math.min(index, samples.length - 1)];
    const next = samples[Math.min(index + 1, samples.length - 1)];
    out[i] = current + (next - current) * frac;
  }
  return out;
}

/**
 * Compresor suave de locutor: detector de envolvente (ataque ~3 ms,
 * liberación ~120 ms), umbral −18 dBFS, ratio 2.5:1 con rodilla suave
 * de 6 dB, makeup gain +2 dB y limitador tanh final (techo 0.98) para
 * que la salida nunca clipee al pasar a PCM16.
 */
export function applyRadioCompressor(samples: Float32Array, sampleRate: number): Float32Array {
  const thresholdDb = -18;
  const ratio = 2.5;
  const kneeDb = 6;
  const makeupGain = Math.pow(10, 2 / 20);
  const attackCoeff = Math.exp(-1 / (0.003 * sampleRate));
  const releaseCoeff = Math.exp(-1 / (0.12 * sampleRate));

  const out = new Float32Array(samples.length);
  let envelope = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const level = Math.abs(x);
    const coeff = level > envelope ? attackCoeff : releaseCoeff;
    envelope = coeff * envelope + (1 - coeff) * level;

    const envelopeDb = 20 * Math.log10(Math.max(envelope, 1e-8));
    const overDb = envelopeDb - thresholdDb;
    let gainReductionDb = 0;
    if (overDb > kneeDb / 2) {
      gainReductionDb = overDb * (1 - 1 / ratio);
    } else if (overDb > -kneeDb / 2) {
      const t = overDb + kneeDb / 2;
      gainReductionDb = ((1 - 1 / ratio) * t * t) / (2 * kneeDb);
    }
    const gain = Math.pow(10, -gainReductionDb / 20) * makeupGain;
    // Limitador suave: tanh satura sin recorte duro; techo 0.98.
    out[i] = 0.98 * Math.tanh((x * gain) / 0.98);
  }
  return out;
}

/** Factor de pitch de la muestra 4j aprobada. */
export const MALE_VOICE_PITCH_FACTOR = 0.96;

/**
 * Cadena completa 4j + locutor de radio para la voz masculina.
 * Entrada/salida: muestras float mono a `sampleRate` (22.050 Hz).
 */
export function applyMaleVoiceTreatment(
  samples: Float32Array,
  sampleRate: number,
): Float32Array {
  if (samples.length === 0) return samples.slice();
  // 4f: anti-metal.
  let out = applyBiquad(samples, lowpassCoefficients(sampleRate, 7000, Math.SQRT1_2));
  out = applyBiquad(out, peakingCoefficients(sampleRate, 3500, 1.2, -4));
  // 4j: pitch 0.96 + anti-nasal + lowpass + cuerpo.
  out = pitchDownResample(out, MALE_VOICE_PITCH_FACTOR);
  out = applyBiquad(out, peakingCoefficients(sampleRate, 1000, 1, -2));
  out = applyBiquad(out, lowpassCoefficients(sampleRate, 6800, Math.SQRT1_2));
  out = applyBiquad(out, peakingCoefficients(sampleRate, 220, 1, 1.5));
  // Locutor de radio: proximidad en graves + presencia suave.
  out = applyBiquad(out, lowShelfCoefficients(sampleRate, 200, Math.SQRT1_2, 2));
  out = applyBiquad(out, peakingCoefficients(sampleRate, 3500, 1, 1.5));
  // Compresión suave + limitador (sin clipping).
  out = applyRadioCompressor(out, sampleRate);
  return out;
}
