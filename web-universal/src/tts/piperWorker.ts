/// <reference lib="webworker" />

// Solo la variante WASM de ONNX Runtime: importar 'onnxruntime-web' a secas
// arrastra también el proveedor JSEP/WebGPU (ort-wasm-simd-threaded.jsep.wasm,
// ~29,5 MB) que esta app no usa; '/wasm' deja únicamente el proveedor wasm.
import * as ort from 'onnxruntime-web/wasm';
import {
  encodePcm16ToWav,
  floatSamplesToPcm16Le,
  getWavDurationMs,
  hasAudibleSignal,
  PIPER_SAMPLE_RATE,
  prepareSpanishNarrationText,
} from '../domain/textPreprocessor';

/**
 * Contrato de caché del modelo con el service worker (public/sw.js)
 * ------------------------------------------------------------------
 * - URLs versionadas: modelo y su JSON en /assets/models/v2/, binarios de
 *   ejecución (ORT + fonemizador) en /wasm/v2/. Al cambiar de versión se
 *   cambia la URL, nunca se sobrescribe el contenido de una URL existente
 *   (se sirven immutable), así que no hace falta invalidar nada.
 * - La caché del modelo es MODEL_CACHE_NAME y la ÚNICA escritura del .onnx
 *   la hace este worker, con cache.put() sobre un clon en streaming de la
 *   respuesta de red (ver loadModelOnnxBytes). El service worker NO debe
 *   hacer cache.put() de respuestas .onnx: si lo hiciera habría doble
 *   escritura de 76,7 MB y carreras entre ambas. El SW sí puede servir el
 *   .onnx desde caché (cache.match) y debe mantener MODEL_CACHE_NAME en su
 *   lista de cachés que sobreviven al activate.
 * - Este worker no depende de que el SW controle la primera visita: antes
 *   de descargar comprueba la caché y, si descarga, cachea él mismo el clon.
 *   Con o sin SW, el modelo queda guardado una sola vez.
 * - La entrada antigua sin versionar (/assets/models/es_ES-...onnx) queda
 *   huérfana tras pasar a v2; borrarla es tarea de integración del SW.
 */
const MODEL_CACHE_NAME = 'audiolibreame-piper-models-v1';
const MODEL_CONFIG_URL = '/assets/models/v2/es_ES-sharvard-medium.onnx.json';
const MODEL_ONNX_URL = '/assets/models/v2/es_ES-sharvard-medium.onnx';
const WASM_BASE_URL = '/wasm/v2/';
const PHONEMIZER_SCRIPT_URL = '/wasm/v2/piper_phonemize.js';

interface PiperConfig {
  audio: { sample_rate: number };
  espeak: { voice: string };
  inference: { noise_scale: number; length_scale: number; noise_w: number };
  num_speakers: number;
  phoneme_id_map: Record<string, number[]>;
  speaker_id_map?: Record<string, number>;
}

interface PiperPhonemizeModule {
  callMain: (args: string[]) => number | void;
  FS: {
    unlink: (path: string) => void;
  };
}

type PhonemizerFactory = (opts: Record<string, unknown>) => Promise<PiperPhonemizeModule>;

interface PhonemizerInstance {
  mod: PiperPhonemizeModule;
  stdoutLines: string[];
  stderrLines: string[];
}

type WorkerRequest =
  | { type: 'WARMUP' }
  | {
      type: 'SYNTHESIZE';
      requestId: string;
      text: string;
      speakerId: number;
    }
  | { type: 'CHECK_CACHE' };

type WorkerResponse =
  | { type: 'DOWNLOAD_PROGRESS'; loaded: number; total: number; fraction: number; message: string }
  | { type: 'READY'; sampleRate: number; modelCached: boolean }
  | { type: 'CACHE_STATUS'; cached: boolean }
  | {
      type: 'SYNTHESIS_RESULT';
      requestId: string;
      wavBuffer: ArrayBuffer;
      durationMs: number;
      synthesisMs: number;
    }
  | { type: 'ERROR'; requestId?: string; message: string };

let configCache: PiperConfig | null = null;
let ortSession: ort.InferenceSession | null = null;
let phonemizerFactory: PhonemizerFactory | null = null;
let phonemizerInstance: PhonemizerInstance | null = null;
let phonemizerInstancePromise: Promise<PhonemizerInstance> | null = null;
let initPromise: Promise<void> | null = null;

function post(msg: WorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    self.postMessage(msg, transfer);
  } else {
    self.postMessage(msg);
  }
}

async function openModelCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

async function isModelCached(): Promise<boolean> {
  const cache = await openModelCache();
  if (!cache) return false;
  try {
    return Boolean(await cache.match(MODEL_ONNX_URL));
  } catch {
    return false;
  }
}

async function loadPiperConfig(): Promise<PiperConfig> {
  if (configCache) return configCache;
  const resp = await fetch(MODEL_CONFIG_URL);
  if (!resp.ok) {
    throw new Error(`No se pudo cargar la configuración del modelo Piper (${resp.status}).`);
  }
  configCache = (await resp.json()) as PiperConfig;
  return configCache;
}

/**
 * Carga los bytes del modelo con una sola copia en RAM de JS (76,7 MB):
 * - Si ya está en Cache API: un único arrayBuffer() para ONNX Runtime.
 * - Si hay que descargarlo: el clon de la respuesta se guarda con
 *   cache.put() en streaming (nunca se lee en JS) mientras el original se
 *   lee una sola vez. Con content-length fiable (sin content-encoding, que
 *   haría que el tamaño descomprimido no coincidiera) se lee sobre un
 *   Uint8Array preasignado con progreso; sin él, un único arrayBuffer().
 *   Nada de array de fragmentos + concatenación + copia para la caché.
 * - Si cache.put() falla (cuota, etc.) la descarga sigue siendo válida para
 *   la sesión: guardar en caché es best-effort, no un requisito.
 */
async function loadModelOnnxBytes(): Promise<Uint8Array> {
  const cache = await openModelCache();
  if (cache) {
    const cachedResp = await cache.match(MODEL_ONNX_URL).catch(() => undefined);
    if (cachedResp) {
      post({
        type: 'DOWNLOAD_PROGRESS',
        loaded: 1,
        total: 1,
        fraction: 1,
        message: 'Modelo de voz local cargado desde caché offline.',
      });
      return new Uint8Array(await cachedResp.arrayBuffer());
    }
  }

  post({
    type: 'DOWNLOAD_PROGRESS',
    loaded: 0,
    total: 0,
    fraction: 0,
    message: 'Descargando voz neural Piper es_ES-sharvard-medium (una sola vez, ~73 MB)…',
  });

  const response = await fetch(MODEL_ONNX_URL);
  if (!response.ok) {
    throw new Error(
      `No se pudo descargar el modelo Piper ONNX (HTTP ${response.status}). Comprueba tu conexión.`,
    );
  }

  // Clonar ANTES de leer el cuerpo: el clon va a la caché en streaming y el
  // original se lee aquí. Es la única escritura del .onnx (ver contrato arriba).
  let cachePutPromise: Promise<void> | null = null;
  if (cache) {
    try {
      cachePutPromise = cache.put(MODEL_ONNX_URL, response.clone()).catch(() => undefined);
    } catch {
      cachePutPromise = null;
    }
  }

  const contentEncoding = response.headers.get('content-encoding');
  const contentLengthHeader = response.headers.get('content-length');
  const parsedTotal = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
  const total =
    Number.isFinite(parsedTotal) && parsedTotal > 0 && (!contentEncoding || contentEncoding === 'identity')
      ? parsedTotal
      : 0;

  let modelBytes: Uint8Array;
  if (response.body && total > 0) {
    modelBytes = await readBodyIntoPreallocated(response.body, total);
  } else {
    // Sin tamaño fiable: una sola lectura completa mientras el clon se
    // cachea en paralelo; sin progreso fino, pero sin copias extra.
    modelBytes = new Uint8Array(await response.arrayBuffer());
  }

  // Esperar a que el clon termine de guardarse para que READY/modelCached
  // reflejen la realidad offline; un fallo de caché no invalida la descarga.
  if (cachePutPromise) await cachePutPromise;

  post({
    type: 'DOWNLOAD_PROGRESS',
    loaded: modelBytes.byteLength,
    total: modelBytes.byteLength,
    fraction: 1,
    message: 'Voz neural guardada en caché local para uso sin conexión.',
  });
  return modelBytes;
}

async function readBodyIntoPreallocated(body: ReadableStream<Uint8Array>, total: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(total);
  const reader = body.getReader();
  let loaded = 0;
  // Solo si el servidor miente en content-length y llega más de lo anunciado
  // se acumula el excedente y se concatena una vez; en el camino normal no
  // hay fragmentos sueltos ni copias.
  let overflowChunks: Uint8Array[] | null = null;
  let overflowLoaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    if (overflowChunks) {
      overflowChunks.push(value);
      overflowLoaded += value.byteLength;
    } else if (loaded + value.byteLength <= total) {
      bytes.set(value, loaded);
      loaded += value.byteLength;
    } else {
      const fits = total - loaded;
      if (fits > 0) bytes.set(value.subarray(0, fits), loaded);
      loaded = total;
      overflowChunks = [value.slice(fits)];
      overflowLoaded = overflowChunks[0].byteLength;
    }

    const received = loaded + overflowLoaded;
    const fraction = Math.min(0.99, received / total);
    const loadedMb = (received / (1024 * 1024)).toFixed(1);
    const totalMb = (total / (1024 * 1024)).toFixed(1);
    post({
      type: 'DOWNLOAD_PROGRESS',
      loaded: received,
      total,
      fraction,
      message: `Descargando voz Piper es_ES: ${loadedMb} MB / ${totalMb} MB`,
    });
  }

  if (overflowChunks) {
    const full = new Uint8Array(total + overflowLoaded);
    full.set(bytes, 0);
    let offset = total;
    for (const chunk of overflowChunks) {
      full.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return full;
  }

  // Si llegó menos de lo anunciado, entregar solo lo recibido (vista sin copia).
  return loaded === total ? bytes : bytes.subarray(0, loaded);
}

async function loadPhonemizerFactory(): Promise<PhonemizerFactory> {
  if (phonemizerFactory) return phonemizerFactory;
  const resp = await fetch(PHONEMIZER_SCRIPT_URL);
  if (!resp.ok) {
    throw new Error(`No se pudo cargar piper_phonemize.js (${resp.status}).`);
  }
  const scriptText = await resp.text();
  const factory = new Function(`${scriptText}\nreturn createPiperPhonemize;`)() as PhonemizerFactory;

  if (typeof factory !== 'function') {
    throw new Error('No se pudo inicializar createPiperPhonemize en el Web Worker.');
  }
  phonemizerFactory = factory;
  return factory;
}

/**
 * Instancia reutilizable del fonemizador Emscripten.
 *
 * Evidencia de que callMain se puede repetir sobre la misma instancia
 * (@diffusionstudio/piper-wasm 1.0.0, comprobado en Node el 2026-12-13):
 * - El paquete se compiló con INVOKE_RUN=0 y MODULARIZE=1 (README del
 *   paquete) y el glue fija `noExitRuntime = Module["noExitRuntime"] || true`,
 *   así que al terminar main no se marca ABORT ni se desmonta el runtime;
 *   callMain captura el ExitStatus interno y devuelve el código de salida.
 * - Empíricamente: una sola instancia fonemizó textos distintos en llamadas
 *   sucesivas, repitió un texto con salida idéntica byte a byte y siguió
 *   respondiendo igual tras una llamada fallida (idioma inexistente, que
 *   lanza la excepción C++ como número). Los phoneme_ids devueltos coinciden
 *   con el phoneme_id_map del modelo es_ES-sharvard-medium.
 * - Interfaz real de este fork: no hay --input/--output de archivos; es
 *   `--input '[{"text":"..."}]'` junto al obligatorio
 *   `--espeak_data /espeak-ng-data`, y el resultado sale por stdout (print),
 *   una línea JSON por texto. Sin --espeak_data, main lanza excepción.
 *
 * Aun así, si una llamada falla se descarta la instancia y la siguiente
 * crea una nueva: el coste de recrear (recargar los 18 MB de datos) solo se
 * paga tras un error, no en cada fragmento como antes.
 */
async function getPhonemizerInstance(): Promise<PhonemizerInstance> {
  if (phonemizerInstance) return phonemizerInstance;
  if (phonemizerInstancePromise) return phonemizerInstancePromise;

  phonemizerInstancePromise = (async () => {
    const factory = await loadPhonemizerFactory();
    const instance: PhonemizerInstance = {
      // Se rellena justo debajo; print/printErr necesitan la referencia antes.
      mod: null as unknown as PiperPhonemizeModule,
      stdoutLines: [],
      stderrLines: [],
    };
    instance.mod = await factory({
      locateFile: (path: string) =>
        path.startsWith('/') || path.startsWith('http') ? path : `${WASM_BASE_URL}${path}`,
      print: (line: string) => {
        instance.stdoutLines.push(line);
      },
      printErr: (line: string) => {
        instance.stderrLines.push(line);
      },
    });
    phonemizerInstance = instance;
    return instance;
  })().catch((err) => {
    phonemizerInstancePromise = null;
    throw err;
  });

  return phonemizerInstancePromise;
}

function invalidatePhonemizerInstance(instance: PhonemizerInstance): void {
  if (phonemizerInstance === instance) {
    phonemizerInstance = null;
    phonemizerInstancePromise = null;
  }
}

// Mutex del fonemizador: callMain es síncrono y comparte stdout/MEMFS de la
// instancia, así que las llamadas se encadenan y nunca se solapan.
let phonemizerQueue: Promise<void> = Promise.resolve();

function enqueuePhonemize<T>(task: () => Promise<T>): Promise<T> {
  const run = phonemizerQueue.then(task, task);
  phonemizerQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function ensureInitialized(): Promise<void> {
  if (ortSession && configCache && phonemizerInstance) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const config = await loadPiperConfig();

    // El fonemizador (wasm + 18 MB de datos) se instancia en paralelo a la
    // descarga del modelo; si falla, el error se propaga al esperarlo abajo.
    const phonemizerReady = getPhonemizerInstance();
    phonemizerReady.catch(() => undefined);

    ort.env.wasm.wasmPaths = WASM_BASE_URL;
    // En Safari/iOS sin crossOriginIsolated, usar 1 hilo WASM evita fallos de SharedArrayBuffer.
    ort.env.wasm.numThreads =
      typeof self.crossOriginIsolated === 'boolean' && self.crossOriginIsolated
        ? Math.min(4, navigator.hardwareConcurrency || 2)
        : 1;

    if (!ortSession) {
      const modelBytes = await loadModelOnnxBytes();
      // ORT se queda con su copia interna; modelBytes queda sin referencias
      // al salir de aquí y el GC puede liberar los 76,7 MB de JS.
      ortSession = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    }

    await phonemizerReady;

    post({
      type: 'READY',
      sampleRate: config.audio?.sample_rate || PIPER_SAMPLE_RATE,
      modelCached: await isModelCached(),
    });
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

async function phonemizeSpanishToIds(text: string, config: PiperConfig): Promise<number[][]> {
  return enqueuePhonemize(async () => {
    const instance = await getPhonemizerInstance();
    instance.stdoutLines.length = 0;
    instance.stderrLines.length = 0;

    try {
      const exitCode = instance.mod.callMain([
        '-l',
        config.espeak?.voice || 'es',
        '--espeak_data',
        '/espeak-ng-data',
        '--input',
        JSON.stringify([{ text }]),
      ]);
      if (typeof exitCode === 'number' && exitCode !== 0) {
        throw new Error(`piper_phonemize terminó con código ${exitCode}.`);
      }
    } catch (err) {
      // Las excepciones C++ no capturadas llegan como un número (puntero),
      // no como Error. La instancia queda descartada: la próxima llamada
      // crea una nueva en vez de reutilizar un runtime posiblemente tocado.
      invalidatePhonemizerInstance(instance);
      const detail =
        err instanceof Error ? err.message : `excepción del módulo WASM (${String(err)})`;
      const stderr = instance.stderrLines.filter((l) => l.trim().length > 0).join(' ');
      throw new Error(
        `eSpeak NG no pudo fonemizar el fragmento: ${detail}${stderr ? ` — ${stderr}` : ''}`,
      );
    } finally {
      // La interfaz actual no usa archivos MEMFS (argv + stdout), pero se
      // limpian por si una versión anterior dejó /input.json u /output.json.
      for (const path of ['/input.json', '/output.json']) {
        try {
          instance.mod.FS.unlink(path);
        } catch {
          // No existía: nada que limpiar.
        }
      }
    }

    const lines = instance.stdoutLines.map((l) => l.trim()).filter((l) => l.length > 0);
    instance.stdoutLines.length = 0;
    instance.stderrLines.length = 0;

    const sentencePhonemeIds: number[][] = [];
    const bosId = config.phoneme_id_map['^']?.[0] ?? 1;
    const eosId = config.phoneme_id_map['$']?.[0] ?? 2;
    const padId = config.phoneme_id_map['_']?.[0] ?? 0;

    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as { phoneme_ids?: number[]; phonemes?: string[] };
        if (Array.isArray(parsed.phoneme_ids) && parsed.phoneme_ids.length > 0) {
          sentencePhonemeIds.push(parsed.phoneme_ids);
        } else if (Array.isArray(parsed.phonemes) && parsed.phonemes.length > 0) {
          const ids: number[] = [bosId, padId];
          for (const ph of parsed.phonemes) {
            const mapped = config.phoneme_id_map[ph];
            if (mapped && mapped.length > 0) {
              ids.push(...mapped, padId);
            }
          }
          ids.push(eosId);
          sentencePhonemeIds.push(ids);
        }
      } catch {
        // Ignorar líneas no JSON
      }
    }

    if (sentencePhonemeIds.length === 0) {
      // Salida vacía sin error explícito: no fiarse de esta instancia.
      invalidatePhonemizerInstance(instance);
      throw new Error('eSpeak NG no pudo generar fonemas para este fragmento.');
    }

    return sentencePhonemeIds;
  });
}

async function synthesizeText(
  rawText: string,
  speakerId: number,
): Promise<{ wavBytes: Uint8Array; durationMs: number; synthesisMs: number }> {
  const startedAt = performance.now();
  await ensureInitialized();

  if (!ortSession || !configCache) {
    throw new Error('El motor Piper VITS no está inicializado.');
  }

  const prepared = prepareSpanishNarrationText(rawText);
  if (!prepared) {
    throw new Error('El fragmento no contiene texto narrable.');
  }

  const sentences = await phonemizeSpanishToIds(prepared, configCache);
  if (sentences.length === 0) {
    throw new Error('eSpeak NG no pudo generar fonemas para este fragmento.');
  }

  const sampleRate = configCache.audio?.sample_rate || PIPER_SAMPLE_RATE;
  const noiseScale = configCache.inference?.noise_scale ?? 0.667;
  const lengthScale = configCache.inference?.length_scale ?? 1.0;
  const noiseW = configCache.inference?.noise_w ?? 0.8;
  const safeSpeakerId = speakerId === 1 ? 1 : 0;

  const pcmSegments: Int16Array[] = [];
  const interSentenceSilence = new Int16Array(Math.round(sampleRate * 0.12));

  for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
    const ids = sentences[sIdx];
    if (ids.length === 0) continue;

    const inputBigInts = BigInt64Array.from(ids.map((id) => BigInt(id)));
    const feeds: Record<string, ort.Tensor> = {
      input: new ort.Tensor('int64', inputBigInts, [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([noiseScale, lengthScale, noiseW]), [3]),
    };

    if (configCache.num_speakers > 1) {
      feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(safeSpeakerId)]), [1]);
    }

    const outputs = await ortSession.run(feeds);
    const outputTensor = outputs.output || Object.values(outputs)[0];
    if (!outputTensor) {
      throw new Error('Piper ONNX no devolvió tensor de audio.');
    }

    const floatSamples = outputTensor.data as Float32Array;
    if (floatSamples.length > 0 && hasAudibleSignal(floatSamples, 0.0005)) {
      pcmSegments.push(floatSamplesToPcm16Le(floatSamples));
      if (sIdx < sentences.length - 1) {
        pcmSegments.push(interSentenceSilence);
      }
    }
  }

  const totalSamples = pcmSegments.reduce((acc, seg) => acc + seg.length, 0);
  if (totalSamples === 0) {
    throw new Error('La síntesis local produjo audio vacío.');
  }

  const mergedPcm = new Int16Array(totalSamples);
  let offset = 0;
  for (const seg of pcmSegments) {
    mergedPcm.set(seg, offset);
    offset += seg.length;
  }

  const wavBytes = encodePcm16ToWav(mergedPcm, sampleRate, 1);
  const durationMs = getWavDurationMs(wavBytes);
  const synthesisMs = Math.round(performance.now() - startedAt);

  return { wavBytes, durationMs, synthesisMs };
}

// Cola de síntesis del worker: los mensajes SYNTHESIZE se procesan de uno en
// uno, en orden de llegada, para que nunca se solapen dos inferencias sobre
// la misma sesión ONNX ni dos llamadas al fonemizador. CHECK_CACHE y WARMUP
// no entran en la cola: la inicialización está deduplicada por initPromise y
// el fonemizador por su mutex, así que no pueden romperla.
let synthesisQueue: Promise<void> = Promise.resolve();

function enqueueSynthesis(task: () => Promise<void>): void {
  synthesisQueue = synthesisQueue.then(task, task);
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'CHECK_CACHE') {
    void isModelCached().then((cached) => post({ type: 'CACHE_STATUS', cached }));
    return;
  }

  if (msg.type === 'WARMUP') {
    ensureInitialized().catch((error: unknown) => {
      const message =
        error instanceof Error ? error.message : 'Error inesperado al preparar el motor Piper.';
      // Sin requestId: es un aviso de inicialización, no el fallo de un
      // fragmento concreto (cada SYNTHESIZE recibe su propio ERROR).
      post({ type: 'ERROR', message });
    });
    return;
  }

  if (msg.type === 'SYNTHESIZE') {
    const { requestId, text, speakerId } = msg;
    enqueueSynthesis(async () => {
      try {
        const result = await synthesizeText(text, speakerId);
        // Transferir el buffer del WAV sin copiarlo si la vista lo cubre
        // entero (encodePcm16ToWav siempre devuelve una vista exacta); solo
        // se copia si alguna vez dejara de serlo.
        const wavBuffer =
          result.wavBytes.byteOffset === 0 &&
          result.wavBytes.byteLength === result.wavBytes.buffer.byteLength
            ? (result.wavBytes.buffer as ArrayBuffer)
            : (result.wavBytes.slice().buffer as ArrayBuffer);
        post(
          {
            type: 'SYNTHESIS_RESULT',
            requestId,
            wavBuffer,
            durationMs: result.durationMs,
            synthesisMs: result.synthesisMs,
          },
          [wavBuffer],
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'Error inesperado en el motor de voz local Piper.';
        post({ type: 'ERROR', requestId, message });
      }
    });
  }
};
