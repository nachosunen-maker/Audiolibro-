/**
 * Cálculo de progreso ponderado por caracteres y política adaptativa de buffer.
 * Buffer según el diseño web universal: objetivo de 90 s en móvil justo o
 * Safari con un solo hilo, 150-180 s en un aparato normal y hasta 300 s en
 * un equipo potente, gobernado por el factor de tiempo real (RTF) medido.
 */

export interface ChapterProgressMetrics {
  completedChunks: number;
  totalChunks: number;
  synthesizedChars: number;
  totalChars: number;
  fraction: number; // 0..1
  percent: number; // 0..100
}

export function computeChapterProgress(
  completedChunks: number,
  totalChunks: number,
  synthesizedChars: number,
  totalChars: number,
): ChapterProgressMetrics {
  const safeTotalChunks = Math.max(0, totalChunks);
  const safeCompleted = Math.min(Math.max(0, completedChunks), safeTotalChunks);
  const safeTotalChars = Math.max(0, totalChars);
  const safeSynthChars = Math.min(Math.max(0, synthesizedChars), safeTotalChars);

  let fraction = 0;
  if (safeTotalChars > 0) {
    fraction = safeSynthChars / safeTotalChars;
  } else if (safeTotalChunks > 0) {
    fraction = safeCompleted / safeTotalChunks;
  }
  fraction = Math.max(0, Math.min(1, fraction));

  return {
    completedChunks: safeCompleted,
    totalChunks: safeTotalChunks,
    synthesizedChars: safeSynthChars,
    totalChars: safeTotalChars,
    fraction,
    percent: Math.round(fraction * 100),
  };
}

export type AdaptiveWindowMode = 'CONSTRAINED' | 'STANDARD' | 'HIGH';

export interface AdaptiveWindowConfig {
  mode: AdaptiveWindowMode;
  /** Objetivo de audio generado por delante del punto de escucha. */
  targetForwardWindowMs: number;
  /** Tope de ObjectURLs vivos en RAM (el resto del buffer vive en IndexedDB). */
  maxActiveObjectUrls: number;
  minChunksBeforePlayback: number;
  /** RTF (EMA) usado para gobernar el objetivo, si ya se ha medido. */
  realtimeFactor: number | null;
}

export interface AdaptiveWindowInput {
  /** Factor de tiempo real medido (síntesis ms / audio ms); <1 va por delante. */
  realtimeFactor?: number | null;
  deviceMemoryGb?: number;
  hardwareConcurrency?: number;
  isTouchMobile?: boolean;
  /** Safari/WebKit sin aislamiento de origen cruzado: ONNX cae a 1 hilo. */
  isSafariSingleThread?: boolean;
  crossOriginIsolated?: boolean;
  userAgent?: string;
}

interface ProfileLimits {
  baseMs: number;
  capMs: number;
  maxActiveObjectUrls: number;
}

const PROFILE_LIMITS: Record<AdaptiveWindowMode, ProfileLimits> = {
  // Móvil justo / Safari 1 hilo: 90 s base; con RTF alto se estira hasta
  // 150 s (el buffer extra vive en IndexedDB, no en RAM: solo 4 URLs).
  CONSTRAINED: { baseMs: 90_000, capMs: 150_000, maxActiveObjectUrls: 4 },
  // Aparato normal: 150 s base, hasta 180 s.
  STANDARD: { baseMs: 150_000, capMs: 180_000, maxActiveObjectUrls: 6 },
  // Equipo potente: 240 s base y hasta 300 s si el RTF lo permite o lo exige.
  HIGH: { baseMs: 240_000, capMs: 300_000, maxActiveObjectUrls: 8 },
};

function roundToStepMs(ms: number): number {
  return Math.round(ms / 15_000) * 15_000;
}

/**
 * Objetivo de buffer gobernado por el RTF medido:
 * - RTF alto (síntesis lenta, cerca o por encima de tiempo real): objetivo
 *   mayor, hasta el tope seguro del perfil, para sobrevivir pausas de
 *   generación (p. ej. pantalla bloqueada en iOS).
 * - RTF bajo (síntesis rápida): en equipo potente/normal se aprovecha para
 *   generar más por delante (hasta 300 s / 180 s); en móvil justo se mantiene
 *   el objetivo base para no gastar batería ni almacenamiento sin necesidad.
 */
function targetForProfile(mode: AdaptiveWindowMode, rtf: number | null): number {
  const { baseMs, capMs } = PROFILE_LIMITS[mode];
  if (rtf === null || !Number.isFinite(rtf) || rtf < 0) return baseMs;

  let targetMs = baseMs;
  if (rtf >= 0.85) {
    targetMs = capMs;
  } else if (rtf >= 0.6) {
    targetMs = Math.min(capMs, roundToStepMs(baseMs * 1.25));
  } else if (rtf <= 0.3) {
    targetMs = mode === 'CONSTRAINED' ? baseMs : capMs;
  } else if (rtf <= 0.45) {
    targetMs =
      mode === 'CONSTRAINED'
        ? baseMs
        : Math.min(capMs, roundToStepMs(baseMs * 1.125));
  }
  return Math.max(baseMs, Math.min(capMs, targetMs));
}

function detectSafariSingleThread(userAgent: string, crossOriginIsolated?: boolean): boolean {
  if (crossOriginIsolated === true) return false;
  const isIosWebKit = /iPhone|iPad|iPod/i.test(userAgent);
  const isSafari =
    /Safari/i.test(userAgent) && !/Chrome|Chromium|CriOS|Edg|OPR|Android/i.test(userAgent);
  return isIosWebKit || isSafari;
}

/**
 * Política adaptativa de buffer y ventana RAM. Sin argumentos detecta el
 * aparato desde `navigator`; los tests y el orquestador pueden inyectar el
 * perfil y el RTF medido (EMA) para gobernar el objetivo.
 */
export function resolveAdaptiveWindowConfig(
  input: AdaptiveWindowInput = {},
): AdaptiveWindowConfig {
  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { deviceMemory?: number })
      : undefined;
  const userAgent = input.userAgent ?? nav?.userAgent ?? '';
  const deviceMemoryGb = input.deviceMemoryGb ?? nav?.deviceMemory;
  const hardwareConcurrency = input.hardwareConcurrency ?? nav?.hardwareConcurrency;
  const crossOriginIsolated =
    input.crossOriginIsolated ??
    (typeof globalThis !== 'undefined' &&
    typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === 'boolean'
      ? (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
      : undefined);
  const isTouchMobile =
    input.isTouchMobile ?? /iPhone|iPad|iPod|Android/i.test(userAgent);
  const isSafariSingleThread =
    input.isSafariSingleThread ?? detectSafariSingleThread(userAgent, crossOriginIsolated);

  const rtf =
    typeof input.realtimeFactor === 'number' && Number.isFinite(input.realtimeFactor)
      ? input.realtimeFactor
      : null;

  let mode: AdaptiveWindowMode;
  if (
    isSafariSingleThread ||
    isTouchMobile ||
    (typeof deviceMemoryGb === 'number' && deviceMemoryGb <= 4)
  ) {
    mode = 'CONSTRAINED';
  } else if (
    typeof hardwareConcurrency === 'number' &&
    hardwareConcurrency >= 8 &&
    (deviceMemoryGb === undefined || deviceMemoryGb >= 8)
  ) {
    mode = 'HIGH';
  } else {
    mode = 'STANDARD';
  }

  return {
    mode,
    targetForwardWindowMs: targetForProfile(mode, rtf),
    maxActiveObjectUrls: PROFILE_LIMITS[mode].maxActiveObjectUrls,
    minChunksBeforePlayback: 1,
    realtimeFactor: rtf,
  };
}

/**
 * Media móvil exponencial del RTF: la primera muestra manda y las siguientes
 * mueven la estimación sin que un fragmento atípico dispare el objetivo.
 */
export function updateRealtimeFactorEma(
  previous: number | null,
  sample: number,
  alpha = 0.35,
): number | null {
  if (!Number.isFinite(sample) || sample < 0) return previous;
  if (previous === null || !Number.isFinite(previous)) return sample;
  const weight = Math.min(1, Math.max(0, alpha));
  return previous + weight * (sample - previous);
}

/**
 * Milisegundos de audio contiguos ya generados desde un fragmento ancla,
 * descontando lo ya escuchado dentro del fragmento ancla. Se detiene en el
 * primer fragmento no listo: un hueco rompe el buffer aunque haya audio
 * generado más adelante.
 */
export function computeBufferedAheadMs(
  chunks: ReadonlyArray<{ status: string; durationMs: number }>,
  anchorChunkIndex: number,
  offsetWithinAnchorMs = 0,
): number {
  let bufferedMs = 0;
  for (let i = Math.max(0, anchorChunkIndex); i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk.status !== 'READY' || chunk.durationMs <= 0) break;
    bufferedMs += chunk.durationMs;
  }
  return Math.max(0, bufferedMs - Math.max(0, offsetWithinAnchorMs));
}
