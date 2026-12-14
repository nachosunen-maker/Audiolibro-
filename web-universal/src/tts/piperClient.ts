import type { NarratorVoiceId } from '../domain/models';

export interface ModelDownloadEvent {
  loaded: number;
  total: number;
  fraction: number;
  message: string;
}

export interface SynthesisChunkResult {
  wavBytes: Uint8Array;
  durationMs: number;
  synthesisMs: number;
}

interface QueuedJob {
  requestId: string;
  text: string;
  voiceId: NarratorVoiceId;
  resolve: (result: SynthesisChunkResult) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  /** El llamante ya recibió respuesta (éxito, error o aborto). */
  settled: boolean;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('Síntesis cancelada.');
  err.name = 'AbortError';
  return err;
}

/**
 * Cliente principal del motor neuronal local Piper VITS (Web Worker).
 * Mantiene una única instancia del worker para reutilizar la sesión ONNX en RAM.
 *
 * Cola y cancelación:
 * - Las síntesis se serializan en FIFO: al worker solo se le manda un
 *   SYNTHESIZE cada vez, así que nunca se solapan dos inferencias (el worker
 *   además serializa por su lado como segunda barrera).
 * - synthesizeChunk acepta un AbortSignal opcional. Abortar un trabajo aún
 *   en cola lo elimina y nunca llega al worker. Abortar el que está en curso
 *   rechaza al llamante al instante, pero el worker no se puede interrumpir:
 *   su resultado tardío se ignora y el siguiente trabajo espera a que el
 *   worker responda, para no solapar inferencias.
 * - warmup()/checkCache() se mandan directamente sin tocar la cola.
 */
export class PiperLocalClient {
  private worker: Worker | null = null;
  private queue: QueuedJob[] = [];
  private running: QueuedJob | null = null;
  private requestCounter = 0;
  private downloadListeners = new Set<(event: ModelDownloadEvent) => void>();
  private readyListeners = new Set<(cached: boolean) => void>();
  private isReady = false;
  private modelCached = false;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./piperWorker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as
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

      if (data.type === 'DOWNLOAD_PROGRESS') {
        for (const listener of this.downloadListeners) {
          listener({
            loaded: data.loaded,
            total: data.total,
            fraction: data.fraction,
            message: data.message,
          });
        }
        return;
      }

      if (data.type === 'READY') {
        this.isReady = true;
        this.modelCached = data.modelCached;
        for (const listener of this.readyListeners) {
          listener(data.modelCached);
        }
        return;
      }

      if (data.type === 'CACHE_STATUS') {
        this.modelCached = data.cached;
        return;
      }

      if (data.type === 'SYNTHESIS_RESULT') {
        this.finishRunning(data.requestId, (job) =>
          job.resolve({
            wavBytes: new Uint8Array(data.wavBuffer),
            durationMs: data.durationMs,
            synthesisMs: data.synthesisMs,
          }),
        );
        return;
      }

      if (data.type === 'ERROR') {
        if (data.requestId) {
          const err = new Error(data.message);
          this.finishRunning(data.requestId, (job) => job.reject(err));
        }
        // Sin requestId es un fallo de warmup/inicialización: no rechaza la
        // cola, porque cada síntesis en curso o en espera recibirá su propio
        // ERROR con su requestId si la inicialización sigue fallando.
      }
    };

    worker.onerror = (err) => {
      const error = new Error(err.message || 'Fallo crítico en el worker de voz Piper.');
      this.failAllJobs(error);
      try {
        worker.terminate();
      } catch {
        // El worker ya estaba muerto.
      }
      if (this.worker === worker) {
        this.worker = null;
        this.isReady = false;
      }
    };

    this.worker = worker;
    return worker;
  }

  /** Cierra el trabajo en curso (si es el esperado) y arranca el siguiente. */
  private finishRunning(requestId: string, settle: (job: QueuedJob) => void): void {
    const job = this.running;
    if (!job || job.requestId !== requestId) {
      // Respuesta tardía o desconocida: se ignora sin tocar la cola.
      return;
    }
    this.running = null;
    this.detachAbortListener(job);
    if (!job.settled) {
      job.settled = true;
      settle(job);
    }
    // Si el llamante había abortado, el resultado tardío se descarta aquí y
    // recién ahora puede empezar el siguiente trabajo.
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.running) return;
    let job = this.queue.shift();
    while (job && job.settled) {
      // Abortado mientras esperaba (defensa extra; el aborto ya lo retira).
      job = this.queue.shift();
    }
    if (!job) return;

    this.running = job;
    try {
      this.ensureWorker().postMessage({
        type: 'SYNTHESIZE',
        requestId: job.requestId,
        text: job.text,
        voiceId: job.voiceId,
      });
    } catch (err) {
      this.finishRunning(job.requestId, (j) =>
        j.reject(err instanceof Error ? err : new Error('No se pudo enviar la síntesis al worker.')),
      );
    }
  }

  private detachAbortListener(job: QueuedJob): void {
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    job.onAbort = undefined;
  }

  private failAllJobs(error: Error): void {
    const jobs = [...(this.running ? [this.running] : []), ...this.queue];
    this.running = null;
    this.queue = [];
    for (const job of jobs) {
      this.detachAbortListener(job);
      if (!job.settled) {
        job.settled = true;
        job.reject(error);
      }
    }
  }

  onDownloadProgress(listener: (event: ModelDownloadEvent) => void): () => void {
    this.downloadListeners.add(listener);
    return () => this.downloadListeners.delete(listener);
  }

  onReady(listener: (cached: boolean) => void): () => void {
    this.readyListeners.add(listener);
    if (this.isReady) listener(this.modelCached);
    return () => this.readyListeners.delete(listener);
  }

  getModelCached(): boolean {
    return this.modelCached;
  }

  async checkCache(voiceId: NarratorVoiceId = 'MALE'): Promise<void> {
    if (typeof Worker === 'undefined') return;
    this.ensureWorker().postMessage({ type: 'CHECK_CACHE', voiceId });
  }

  async warmup(voiceId: NarratorVoiceId = 'MALE'): Promise<void> {
    if (typeof Worker === 'undefined') {
      throw new Error('Este navegador no soporta Web Workers para síntesis local.');
    }
    this.ensureWorker().postMessage({ type: 'WARMUP', voiceId });
  }

  synthesizeChunk(
    text: string,
    voiceId: NarratorVoiceId,
    signal?: AbortSignal,
  ): Promise<SynthesisChunkResult> {
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }
    if (typeof Worker === 'undefined') {
      return Promise.reject(
        new Error('Este navegador no soporta Web Workers para síntesis neuronal local.'),
      );
    }

    this.requestCounter += 1;
    const requestId = `req_${Date.now()}_${this.requestCounter}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    return new Promise<SynthesisChunkResult>((resolve, reject) => {
      const job: QueuedJob = {
        requestId,
        text,
        voiceId,
        resolve,
        reject,
        signal,
        settled: false,
      };

      if (signal) {
        job.onAbort = () => {
          if (job.settled) return;
          job.settled = true;
          if (this.running !== job) {
            // Aún en cola: se elimina y nunca llega al worker.
            this.queue = this.queue.filter((queued) => queued !== job);
          }
          // Si está en curso, sigue ocupando el worker hasta que responda;
          // finishRunning descartará su resultado tardío.
          reject(abortError(signal));
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }

      this.queue.push(job);
      this.pumpQueue();
    });
  }

  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.isReady = false;
    }
    this.failAllJobs(new Error('Síntesis cancelada por el usuario.'));
  }
}

export const piperClient = new PiperLocalClient();
