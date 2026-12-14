import {
  splitChapterIntoChunks,
  DEFAULT_MAX_CHARS_PER_CHUNK,
  FIRST_CHUNK_MAX_CHARS,
} from '../domain/chunker';
import {
  type Book,
  type Chapter,
  type ChapterChunk,
  type NarratorVoiceId,
  type ProgressiveChapterPhase,
  type ProgressiveChapterState,
} from '../domain/models';
import {
  computeBufferedAheadMs,
  computeChapterProgress,
  resolveAdaptiveWindowConfig,
  updateRealtimeFactorEma,
} from '../domain/progressiveProgress';
import { getWavDurationMs, isValidWavBytes } from '../domain/textPreprocessor';
import {
  deleteAudioBlob,
  getAudioBlob,
  getChapterChunks,
  makeChapterAudioKey,
  makeChunkAudioKey,
  markChapterSynthesized,
  saveAudioBlobIfBookExists,
  saveChapterChunksIfBookExists,
} from '../storage/db';
import { piperClient, type SynthesisChunkResult } from './piperClient';

export interface ChunkSynthesizer {
  synthesizeChunk(text: string, voiceId: NarratorVoiceId): Promise<SynthesisChunkResult>;
}

export interface StartChapterSynthesisOptions {
  /** Fragmento desde el que priorizar la generación (punto de escucha). */
  startChunkIndex?: number;
  /** Posición guardada dentro del capítulo, para reanudar donde se dejó. */
  startPositionMs?: number;
  /**
   * Sintetizar el capítulo entero (acción explícita). Por defecto solo se
   * genera el buffer objetivo por delante del punto de escucha y la
   * generación se pausa hasta que la reproducción avanza.
   */
  fullChapter?: boolean;
  /** Objetivo de buffer explícito; si falta, manda el perfil + RTF medido. */
  targetBufferMs?: number;
}

export const INITIAL_PROGRESSIVE_STATE: ProgressiveChapterState = {
  bookId: null,
  bookTitle: '',
  chapterId: null,
  chapterIndex: 0,
  chapterTitle: '',
  voiceId: 'MALE',
  phase: 'IDLE',
  totalChunks: 0,
  completedChunks: 0,
  totalChapterChars: 0,
  synthesizedChapterChars: 0,
  currentChunkIndex: 0,
  canStartPlayback: false,
  modelDownloadProgress: 0,
  modelDownloadMessage: null,
  statusMessage: '',
  errorMessage: null,
  realtimeFactor: null,
  bufferedAheadMs: 0,
  targetBufferMs: 0,
};

interface SynthesisSession {
  token: number;
  controller: AbortController;
  book: Book;
  chapter: Chapter;
  voiceId: NarratorVoiceId;
  chunks: ChapterChunk[];
  totalChars: number;
  prepared: boolean;
  ended: boolean;
  finalized: boolean;
  phase: ProgressiveChapterPhase;
  anchorChunkIndex: number;
  anchorOffsetMs: number;
  anchorTouchedByPlayback: boolean;
  fullChapter: boolean;
  explicitTargetBufferMs: number | null;
  targetBufferMs: number;
  byteSizeByChunk: Map<number, number>;
  wakeResolvers: Set<() => void>;
  coverageWaiters: Set<() => void>;
  modelDownloadProgress: number;
  modelDownloadMessage: string | null;
  task: Promise<void> | null;
}

/**
 * Orquestador de síntesis progresiva bajo demanda (exclusivamente por capítulo).
 * NO realiza conversión masiva de libros completos (misma regla que Android).
 *
 * Modo por defecto: buffer. Genera por delante del punto de escucha hasta el
 * objetivo adaptativo (90-300 s según perfil y RTF medido), se pausa y se
 * reanuda cuando la reproducción avanza o salta (priorizando el fragmento
 * destino). La promesa de `startChapterSynthesis` se resuelve cuando el
 * buffer inicial está cubierto o el capítulo termina; la generación sigue en
 * segundo plano. Solo con `fullChapter: true` se sintetiza el capítulo
 * entero. Al completar no se guarda ningún WAV fusionado: el capítulo queda
 * como suma de fragmentos y el WAV fusionado legado, si existe, se borra
 * (la exportación lo genera bajo demanda en storage).
 */
export class ProgressiveChapterOrchestrator {
  private state: ProgressiveChapterState = { ...INITIAL_PROGRESSIVE_STATE };
  private listeners = new Set<(state: ProgressiveChapterState) => void>();
  private chunkReadyListeners = new Set<(chapterId: string, chunkIndex: number) => void>();
  private synthesizer: ChunkSynthesizer;
  private session: SynthesisSession | null = null;
  private generation = 0;
  /** RTF medido (EMA) del aparato; persiste entre capítulos. */
  private realtimeFactorEma: number | null = null;

  constructor(synthesizer: ChunkSynthesizer = piperClient) {
    this.synthesizer = synthesizer;

    if (synthesizer === piperClient) {
      piperClient.onDownloadProgress((evt) => {
        const session = this.session;
        if (!session || session.ended || !this.isCurrent(session)) return;
        if (session.phase === 'COMPLETED' || session.phase === 'CANCELLED') return;
        session.modelDownloadProgress = evt.fraction;
        session.modelDownloadMessage = evt.message;
        const anchorReady = this.isAnchorReady(session);
        this.emitSession(
          session,
          evt.fraction < 1
            ? 'DOWNLOADING_MODEL'
            : anchorReady
              ? 'READY_TO_PLAY'
              : 'SYNTHESIZING',
          evt.message,
        );
      });
    }
  }

  getState(): ProgressiveChapterState {
    return this.state;
  }

  subscribe(listener: (state: ProgressiveChapterState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  onChunkReady(listener: (chapterId: string, chunkIndex: number) => void): () => void {
    this.chunkReadyListeners.add(listener);
    return () => this.chunkReadyListeners.delete(listener);
  }

  /** ¿Hay una sesión viva (generando o en pausa de buffer) para este capítulo? */
  isActiveFor(chapterId: string, voiceId?: NarratorVoiceId): boolean {
    const session = this.session;
    return Boolean(
      session &&
        !session.ended &&
        session.chapter.id === chapterId &&
        (voiceId === undefined || session.voiceId === voiceId),
    );
  }

  /** Promesa de la tarea en segundo plano de la sesión actual (tests/UI). */
  whenBackgroundSettled(): Promise<void> {
    return this.session?.task ?? Promise.resolve();
  }

  private emit(next: ProgressiveChapterState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private isCurrent(session: SynthesisSession): boolean {
    return (
      this.session === session &&
      session.token === this.generation &&
      !session.controller.signal.aborted
    );
  }

  private wake(session: SynthesisSession): void {
    const resolvers = Array.from(session.wakeResolvers);
    session.wakeResolvers.clear();
    for (const resolve of resolvers) resolve();
  }

  private waitForWake(session: SynthesisSession): Promise<void> {
    return new Promise<void>((resolve) => {
      session.wakeResolvers.add(resolve);
    });
  }

  private resolveCoverageWaiters(session: SynthesisSession, force = false): void {
    if (!force && !session.ended) {
      if (!this.isBufferCovered(session)) return;
      // Capítulo entero listo pero aún sin cerrar (marcar sintetizado y
      // borrar el WAV legado): la promesa espera a la finalización.
      if (
        session.prepared &&
        session.chunks.length > 0 &&
        session.chunks.every((c) => c.status === 'READY')
      ) {
        return;
      }
    }
    const waiters = Array.from(session.coverageWaiters);
    session.coverageWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private coveragePromise(session: SynthesisSession): Promise<ChapterChunk[]> {
    return new Promise<ChapterChunk[]>((resolve) => {
      session.coverageWaiters.add(() => resolve(session.chunks));
      this.resolveCoverageWaiters(session);
    });
  }

  /** Invalida la sesión (token + abort) y despierta cualquier espera. */
  private invalidate(session: SynthesisSession): void {
    if (session.token === this.generation) {
      this.generation++;
    }
    session.controller.abort();
    session.ended = true;
    this.wake(session);
    this.resolveCoverageWaiters(session, true);
  }

  cancel(): void {
    const session = this.session;
    if (!session || session.ended) return;
    const wasActive =
      session.phase === 'DOWNLOADING_MODEL' ||
      session.phase === 'PREPARING' ||
      session.phase === 'SYNTHESIZING' ||
      session.phase === 'READY_TO_PLAY';
    this.invalidate(session);
    if (wasActive) {
      this.emitSession(
        session,
        'CANCELLED',
        'Generación del capítulo pausada. Los fragmentos ya creados se conservan.',
      );
    }
  }

  /**
   * Notifica el punto de escucha: despierta el bucle en pausa y prioriza la
   * generación desde ese fragmento hacia adelante (al saltar no se sintetiza
   * desde el principio). Devuelve false si no hay sesión viva para el
   * capítulo, para que el reproductor arranque una si hace falta.
   */
  updatePlaybackPosition(
    chapterId: string,
    chunkIndex: number,
    positionMs?: number,
  ): boolean {
    const session = this.session;
    if (!session || session.ended || session.chapter.id !== chapterId) return false;
    session.anchorTouchedByPlayback = true;
    this.applyAnchor(session, chunkIndex, positionMs);
    this.wake(session);
    if (session.prepared && session.phase !== 'COMPLETED' && session.phase !== 'ERROR') {
      this.emitSession(session, session.phase, this.state.statusMessage);
    }
    return true;
  }

  /** Alias de `updatePlaybackPosition` con semántica de petición de buffer. */
  requestBufferAround(chapterId: string, chunkIndex: number, positionMs?: number): boolean {
    return this.updatePlaybackPosition(chapterId, chunkIndex, positionMs);
  }

  /**
   * Inicia o reanuda la síntesis progresiva de un único capítulo bajo demanda.
   * La promesa se resuelve cuando el buffer inicial desde el punto de escucha
   * está cubierto (o el capítulo termina / falla / se cancela); en modo buffer
   * la generación continúa en segundo plano y se pausa al cubrir el objetivo.
   * El array devuelto es vivo: sus fragmentos cambian de estado según avanza
   * la generación en segundo plano.
   */
  startChapterSynthesis(
    book: Book,
    chapter: Chapter,
    voiceId: NarratorVoiceId,
    options: StartChapterSynthesisOptions = {},
  ): Promise<ChapterChunk[]> {
    const existing = this.session;
    if (
      existing &&
      !existing.ended &&
      existing.book.id === book.id &&
      existing.chapter.id === chapter.id &&
      existing.voiceId === voiceId
    ) {
      // Misma sesión viva: actualizar ancla/objetivo y despertar el bucle.
      if (options.fullChapter) existing.fullChapter = true;
      if (options.targetBufferMs !== undefined) {
        existing.explicitTargetBufferMs = options.targetBufferMs;
        existing.targetBufferMs = options.targetBufferMs;
      }
      if (options.startChunkIndex !== undefined || options.startPositionMs !== undefined) {
        existing.anchorTouchedByPlayback = true;
        this.applyAnchor(existing, options.startChunkIndex, options.startPositionMs);
      }
      this.wake(existing);
      return this.coveragePromise(existing);
    }

    if (existing && !existing.ended) {
      this.invalidate(existing);
    }

    const slices = splitChapterIntoChunks(chapter.textContent, DEFAULT_MAX_CHARS_PER_CHUNK, {
      firstChunkMaxChars: FIRST_CHUNK_MAX_CHARS,
    });
    if (slices.length === 0) {
      this.session = null;
      this.emit({
        ...INITIAL_PROGRESSIVE_STATE,
        bookId: book.id,
        bookTitle: book.title,
        chapterId: chapter.id,
        chapterIndex: chapter.chapterIndex,
        chapterTitle: chapter.title,
        voiceId,
        phase: 'ERROR',
        errorMessage: 'Este capítulo no contiene texto narrable.',
        statusMessage: 'Este capítulo no contiene texto narrable.',
      });
      return Promise.resolve([]);
    }

    const session: SynthesisSession = {
      token: ++this.generation,
      controller: new AbortController(),
      book,
      chapter,
      voiceId,
      chunks: [],
      totalChars: slices.reduce((acc, s) => acc + s.charCount, 0),
      prepared: false,
      ended: false,
      finalized: false,
      phase: 'PREPARING',
      anchorChunkIndex: Math.max(0, options.startChunkIndex ?? 0),
      anchorOffsetMs: 0,
      anchorTouchedByPlayback: false,
      fullChapter: Boolean(options.fullChapter),
      explicitTargetBufferMs: options.targetBufferMs ?? null,
      targetBufferMs:
        options.targetBufferMs ??
        resolveAdaptiveWindowConfig({ realtimeFactor: this.realtimeFactorEma })
          .targetForwardWindowMs,
      byteSizeByChunk: new Map(),
      wakeResolvers: new Set(),
      coverageWaiters: new Set(),
      modelDownloadProgress: 0,
      modelDownloadMessage: null,
      task: null,
    };
    this.session = session;

    const promise = this.coveragePromise(session);
    session.task = this.runSession(session, slices, options).catch((err) => {
      // Red de seguridad: runSession ya gestiona sus errores conocidos.
      if (this.isCurrent(session)) {
        const message =
          err instanceof Error ? err.message : 'Error durante la síntesis local.';
        session.ended = true;
        this.emitSession(session, 'ERROR', 'Error en la síntesis local.', message);
        this.resolveCoverageWaiters(session, true);
      }
    });
    return promise;
  }

  private async runSession(
    session: SynthesisSession,
    slices: ReturnType<typeof splitChapterIntoChunks>,
    options: StartChapterSynthesisOptions,
  ): Promise<void> {
    const { book, chapter, voiceId } = session;
    this.emitSession(session, 'PREPARING', 'Preparando síntesis neural local Piper VITS…');

    // Cargar estado persistido para reanudación exacta. Un fragmento solo se
    // da por READY si el texto persistido coincide con el troceo actual: así
    // los capítulos troceados con la política antigua (primer fragmento de
    // 900) se migran resintetizando en vez de reutilizar audio desalineado.
    const existingChunks = await getChapterChunks(chapter.id, voiceId);
    if (!this.isCurrent(session)) return;
    const existingByIndex = new Map(existingChunks.map((c) => [c.chunkIndex, c]));

    const chunks: ChapterChunk[] = [];
    for (const slice of slices) {
      const audioKey = makeChunkAudioKey(chapter.id, voiceId, slice.index);
      const prev = existingByIndex.get(slice.index);
      let isAlreadyReady = false;
      let existingDuration = 0;

      if (
        prev &&
        prev.status === 'READY' &&
        prev.text === slice.text &&
        prev.charCount === slice.charCount &&
        prev.audioKey === audioKey
      ) {
        const blob = await getAudioBlob(audioKey);
        if (!this.isCurrent(session)) return;
        if (blob && isValidWavBytes(blob.bytes)) {
          isAlreadyReady = true;
          existingDuration = blob.durationMs || getWavDurationMs(blob.bytes);
          session.byteSizeByChunk.set(slice.index, blob.bytes.byteLength);
        }
      }

      chunks.push({
        id: `${chapter.id}_${voiceId}_c${String(slice.index).padStart(4, '0')}`,
        bookId: book.id,
        chapterId: chapter.id,
        chapterIndex: chapter.chapterIndex,
        chunkIndex: slice.index,
        voiceId,
        text: slice.text,
        charCount: slice.charCount,
        status: isAlreadyReady ? 'READY' : 'PENDING',
        durationMs: existingDuration,
        audioKey,
        updatedAt: Date.now(),
      });
    }

    if (!this.isCurrent(session)) return;
    const savedChunks = await saveChapterChunksIfBookExists(chunks);
    if (!this.isCurrent(session)) return;
    if (!savedChunks) {
      this.endAsBookGone(session);
      return;
    }

    session.chunks = chunks;
    session.prepared = true;
    if (!session.anchorTouchedByPlayback) {
      this.applyAnchor(session, options.startChunkIndex, options.startPositionMs);
    } else {
      // La reproducción ya movió el ancla durante la preparación: revalidarla
      // ahora que se conocen duraciones y total de fragmentos.
      this.applyAnchor(session, session.anchorChunkIndex, undefined);
    }

    this.emitSession(
      session,
      this.isAnchorReady(session) ? 'READY_TO_PLAY' : 'PREPARING',
      this.isAnchorReady(session)
        ? 'Reproducción disponible · generando buffer por delante…'
        : 'Preparando síntesis neural local Piper VITS…',
    );
    this.resolveCoverageWaiters(session);

    // Bucle de buffer: genera hasta cubrir el objetivo desde el ancla, se
    // pausa esperando a que la reproducción avance y despierta al saltar.
    while (this.isCurrent(session)) {
      if (chunks.every((c) => c.status === 'READY')) {
        await this.finalizeCompletedChapter(session);
        return;
      }

      const next = this.pickNextChunk(session);
      if (!next) {
        // Buffer cubierto (o todo lo que queda desde el ancla ya existe):
        // pausa sin gastar batería/almacenamiento hasta el próximo aviso.
        this.emitSession(
          session,
          'READY_TO_PLAY',
          `Buffer listo (${Math.round(this.bufferedAheadMs(session) / 1000)} s por delante) · la generación se reanudará al avanzar.`,
        );
        this.resolveCoverageWaiters(session);
        await this.waitForWake(session);
        continue;
      }

      const outcome = await this.synthesizeOneChunk(session, next);
      if (outcome === 'stale' || outcome === 'error') return;
      if (outcome === 'book-gone') {
        this.endAsBookGone(session);
        return;
      }
      this.resolveCoverageWaiters(session);
    }
  }

  private endAsBookGone(session: SynthesisSession): void {
    session.ended = true;
    this.emitSession(
      session,
      'CANCELLED',
      'El libro ya no está en la biblioteca; no se ha guardado audio nuevo.',
    );
    this.resolveCoverageWaiters(session, true);
    this.wake(session);
  }

  /**
   * Siguiente fragmento a sintetizar. En modo buffer: el primer hueco desde
   * el ancla hacia adelante (nunca desde el principio si se saltó). En modo
   * capítulo completo: desde el ancla hacia adelante y luego el resto.
   * Devuelve null si el buffer ya está cubierto.
   */
  private pickNextChunk(session: SynthesisSession): ChapterChunk | null {
    const { chunks } = session;
    if (!session.fullChapter && this.isBufferCovered(session)) return null;
    for (let i = session.anchorChunkIndex; i < chunks.length; i++) {
      if (chunks[i].status !== 'READY') return chunks[i];
    }
    if (session.fullChapter) {
      for (let i = 0; i < session.anchorChunkIndex; i++) {
        if (chunks[i].status !== 'READY') return chunks[i];
      }
    }
    return null;
  }

  private isBufferCovered(session: SynthesisSession): boolean {
    if (!session.prepared || session.chunks.length === 0) return false;
    if (session.fullChapter) {
      return session.chunks.every((c) => c.status === 'READY');
    }
    // Si desde el ancla hasta el final ya está todo, el buffer está cubierto
    // aunque dure menos que el objetivo: no queda nada por delante.
    const restReady = session.chunks
      .slice(session.anchorChunkIndex)
      .every((c) => c.status === 'READY');
    if (restReady) return true;
    return this.bufferedAheadMs(session) >= session.targetBufferMs;
  }

  private bufferedAheadMs(session: SynthesisSession): number {
    return computeBufferedAheadMs(
      session.chunks,
      session.anchorChunkIndex,
      session.anchorOffsetMs,
    );
  }

  private isAnchorReady(session: SynthesisSession): boolean {
    return session.chunks[session.anchorChunkIndex]?.status === 'READY';
  }

  private durationOrEstimateMs(chunk: ChapterChunk): number {
    return chunk.durationMs > 0
      ? chunk.durationMs
      : Math.round((chunk.charCount / 14.5) * 1000);
  }

  private chunkStartOffsetMs(session: SynthesisSession, chunkIndex: number): number {
    let offset = 0;
    for (let i = 0; i < chunkIndex && i < session.chunks.length; i++) {
      offset += this.durationOrEstimateMs(session.chunks[i]);
    }
    return offset;
  }

  private applyAnchor(
    session: SynthesisSession,
    chunkIndex: number | undefined,
    positionMs: number | undefined,
  ): void {
    const total = session.chunks.length;
    if (chunkIndex !== undefined) {
      session.anchorChunkIndex =
        total > 0
          ? Math.min(Math.max(0, Math.floor(chunkIndex)), total - 1)
          : Math.max(0, Math.floor(chunkIndex));
      session.anchorOffsetMs =
        positionMs !== undefined && total > 0
          ? Math.min(
              Math.max(0, positionMs - this.chunkStartOffsetMs(session, session.anchorChunkIndex)),
              this.durationOrEstimateMs(session.chunks[session.anchorChunkIndex]),
            )
          : 0;
      return;
    }
    if (positionMs !== undefined && total > 0) {
      let acc = 0;
      for (let i = 0; i < total; i++) {
        const dur = this.durationOrEstimateMs(session.chunks[i]);
        if (positionMs < acc + dur || i === total - 1) {
          session.anchorChunkIndex = i;
          session.anchorOffsetMs = Math.min(Math.max(0, positionMs - acc), dur);
          return;
        }
        acc += dur;
      }
    }
  }

  private async synthesizeOneChunk(
    session: SynthesisSession,
    chunk: ChapterChunk,
  ): Promise<'saved' | 'stale' | 'book-gone' | 'error'> {
    const { book, chapter, voiceId } = session;
    const completed = session.chunks.filter((c) => c.status === 'READY').length;
    const synthesizedChars = session.chunks
      .filter((c) => c.status === 'READY')
      .reduce((acc, c) => acc + c.charCount, 0);
    const progress = computeChapterProgress(
      completed,
      session.chunks.length,
      synthesizedChars,
      session.totalChars,
    );
    this.emitSession(
      session,
      this.isAnchorReady(session) ? 'READY_TO_PLAY' : 'SYNTHESIZING',
      `Sintetizando fragmento ${chunk.chunkIndex + 1} de ${session.chunks.length} (${progress.percent}%)…`,
    );

    try {
      const result = await this.synthesizer.synthesizeChunk(chunk.text, voiceId);
      // Token de sesión tras cada await: si se canceló o se sustituyó la
      // sesión mientras sintetizaba, no se guarda nada.
      if (!this.isCurrent(session)) return 'stale';

      if (!isValidWavBytes(result.wavBytes)) {
        throw new Error('El fragmento generado no contiene un archivo WAV PCM válido.');
      }

      const durationMs = result.durationMs || getWavDurationMs(result.wavBytes);
      const savedAudio = await saveAudioBlobIfBookExists({
        key: chunk.audioKey,
        bookId: book.id,
        chapterId: chapter.id,
        voiceId,
        kind: 'chunk',
        chunkIndex: chunk.chunkIndex,
        mimeType: 'audio/wav',
        bytes: result.wavBytes,
        durationMs,
        updatedAt: Date.now(),
      });
      if (!this.isCurrent(session)) return 'stale';
      if (!savedAudio) return 'book-gone';

      chunk.status = 'READY';
      chunk.durationMs = durationMs;
      chunk.updatedAt = Date.now();
      const savedChunk = await saveChapterChunksIfBookExists([chunk]);
      if (!this.isCurrent(session)) return 'stale';
      if (!savedChunk) {
        // El libro desapareció entre ambos guardados: retirar el audio para
        // no dejar huérfanos.
        await deleteAudioBlob(chunk.audioKey).catch(() => undefined);
        return 'book-gone';
      }

      session.byteSizeByChunk.set(chunk.chunkIndex, result.wavBytes.byteLength);

      // RTF medido (EMA) gobernando el objetivo de buffer, salvo objetivo
      // explícito del llamante.
      if (durationMs > 0 && result.synthesisMs > 0) {
        // Muestra acotada: la primera síntesis puede incluir inicialización
        // del modelo y no debe disparar el objetivo de buffer durante rato.
        this.realtimeFactorEma = updateRealtimeFactorEma(
          this.realtimeFactorEma,
          Math.min(2, result.synthesisMs / durationMs),
        );
        if (session.explicitTargetBufferMs === null) {
          session.targetBufferMs = resolveAdaptiveWindowConfig({
            realtimeFactor: this.realtimeFactorEma,
          }).targetForwardWindowMs;
        }
      }

      for (const listener of this.chunkReadyListeners) {
        listener(chapter.id, chunk.chunkIndex);
      }

      const updatedCompleted = session.chunks.filter((c) => c.status === 'READY').length;
      const updatedProgress = computeChapterProgress(
        updatedCompleted,
        session.chunks.length,
        session.chunks
          .filter((c) => c.status === 'READY')
          .reduce((acc, c) => acc + c.charCount, 0),
        session.totalChars,
      );
      const allReady = updatedCompleted === session.chunks.length;
      this.emitSession(
        session,
        'READY_TO_PLAY',
        allReady
          ? 'Capítulo listo y guardado en caché local.'
          : `Reproducción disponible · ${updatedProgress.percent}% sintetizado (${updatedCompleted}/${session.chunks.length})`,
      );
      return 'saved';
    } catch (err) {
      if (!this.isCurrent(session)) return 'stale';
      const message =
        err instanceof Error ? err.message : 'Error durante la síntesis local del fragmento.';
      chunk.status = 'FAILED';
      chunk.updatedAt = Date.now();
      const savedFailure = await saveChapterChunksIfBookExists([chunk]).catch(() => true);
      if (!this.isCurrent(session)) return 'stale';
      if (!savedFailure) return 'book-gone';
      session.ended = true;
      this.emitSession(session, 'ERROR', 'Error en la síntesis local.', message);
      this.resolveCoverageWaiters(session, true);
      return 'error';
    }
  }

  /**
   * Cierre de capítulo completo: se marca sintetizado con la duración y el
   * tamaño suma de fragmentos, sin crear ni guardar un WAV fusionado, y se
   * borra el fusionado legado si existía de versiones anteriores.
   */
  private async finalizeCompletedChapter(session: SynthesisSession): Promise<void> {
    if (session.finalized) return;
    session.finalized = true;
    const { chapter, voiceId, chunks } = session;

    let totalDurationMs = 0;
    let totalSizeBytes = 0;
    for (const chunk of chunks) {
      totalDurationMs += chunk.durationMs;
      let byteSize = session.byteSizeByChunk.get(chunk.chunkIndex);
      if (byteSize === undefined) {
        const blob = await getAudioBlob(chunk.audioKey);
        if (!this.isCurrent(session)) return;
        byteSize = blob?.bytes.byteLength;
        if (byteSize !== undefined) {
          session.byteSizeByChunk.set(chunk.chunkIndex, byteSize);
        }
      }
      // Respaldo PCM16 mono 22050 Hz si faltara el tamaño exacto.
      totalSizeBytes += byteSize ?? Math.round(chunk.durationMs * 44.1);
    }

    if (!this.isCurrent(session)) return;
    await deleteAudioBlob(makeChapterAudioKey(chapter.id, voiceId));
    if (!this.isCurrent(session)) return;
    await markChapterSynthesized(chapter.id, voiceId, totalDurationMs, totalSizeBytes);
    if (!this.isCurrent(session)) return;

    session.ended = true;
    this.emitSession(
      session,
      'COMPLETED',
      'Capítulo completamente sintetizado y disponible sin conexión.',
    );
    this.resolveCoverageWaiters(session, true);
  }

  private emitSession(
    session: SynthesisSession,
    phase: ProgressiveChapterPhase,
    statusMessage: string,
    errorMessage: string | null = null,
  ): void {
    session.phase = phase;
    const completedChunks = session.chunks.filter((c) => c.status === 'READY').length;
    const synthesizedChapterChars = session.chunks
      .filter((c) => c.status === 'READY')
      .reduce((acc, c) => acc + c.charCount, 0);
    this.emit({
      bookId: session.book.id,
      bookTitle: session.book.title,
      chapterId: session.chapter.id,
      chapterIndex: session.chapter.chapterIndex,
      chapterTitle: session.chapter.title,
      voiceId: session.voiceId,
      phase,
      totalChunks: session.chunks.length,
      completedChunks,
      totalChapterChars: session.totalChars,
      synthesizedChapterChars,
      currentChunkIndex: session.anchorChunkIndex,
      canStartPlayback: this.isAnchorReady(session),
      modelDownloadProgress: session.modelDownloadProgress,
      modelDownloadMessage: session.modelDownloadMessage,
      statusMessage,
      errorMessage,
      realtimeFactor: this.realtimeFactorEma,
      bufferedAheadMs: session.prepared ? this.bufferedAheadMs(session) : 0,
      targetBufferMs: session.targetBufferMs,
    });
  }
}

export const chapterOrchestrator = new ProgressiveChapterOrchestrator();
