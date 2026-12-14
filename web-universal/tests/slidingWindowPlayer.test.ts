import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { encodePcm16ToWav, PIPER_SAMPLE_RATE } from '../src/domain/textPreprocessor';
import { SlidingWindowAudioCache, type ObjectUrlAdapter } from '../src/player/slidingWindowCache';
import { ProgressiveChapterOrchestrator } from '../src/tts/chapterOrchestrator';
import {
  exportChapterWavBlob,
  getAudioBlob,
  getChapterChunks,
  getDb,
  makeChapterAudioKey,
  makeChunkAudioKey,
  saveAudioBlob,
  saveChapterChunks,
} from '../src/storage/db';
import type { Book, Chapter } from '../src/domain/models';

function makeDummyWav(durationSec: number): Uint8Array {
  const samples = new Int16Array(Math.round(PIPER_SAMPLE_RATE * durationSec));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(8000 * Math.sin(i * 0.05));
  }
  return encodePcm16ToWav(samples, PIPER_SAMPLE_RATE, 1);
}

describe('SlidingWindowAudioCache RAM eviction & recovery', () => {
  it('immediately revokes played chunks and bounds active forward ObjectURLs', () => {
    const revoked: string[] = [];
    let counter = 0;
    const adapter: ObjectUrlAdapter = {
      createObjectUrl: () => `blob:mock-${++counter}`,
      revokeObjectUrl: (url) => {
        revoked.push(url);
      },
    };

    const cache = new SlidingWindowAudioCache(
      {
        mode: 'CONSTRAINED',
        targetForwardWindowMs: 20_000,
        maxActiveObjectUrls: 2,
        minChunksBeforePlayback: 1,
        realtimeFactor: null,
      },
      adapter,
    );

    const wav12s = makeDummyWav(12);
    cache.putChunk(0, wav12s, 12_000, 0);
    cache.putChunk(1, wav12s, 12_000, 0);
    expect(cache.getActiveCount()).toBe(2);
    expect(cache.canPreloadNext(0)).toBe(false);

    // Avanzar al chunk 1 -> chunk 0 debe liberarse inmediatamente
    const evicted = cache.evictOutsideWindow(1);
    expect(evicted).toContain(0);
    expect(cache.has(0)).toBe(false);
    expect(revoked).toContain('blob:mock-1');

    // Precargar chunk 2 dentro de ventana -> solo [1, 2] en RAM
    cache.putChunk(2, wav12s, 12_000, 1);
    expect(cache.getActiveCount()).toBe(2);
    expect(cache.has(1)).toBe(true);
    expect(cache.has(2)).toBe(true);

    // Saltar atrás al chunk 0 (simula recuperación desde IndexedDB) -> recorta ventana
    cache.putChunk(0, wav12s, 12_000, 0);
    expect(cache.has(0)).toBe(true);
    expect(cache.getActiveCount()).toBeLessThanOrEqual(2);
  });
});

describe('ProgressiveChapterOrchestrator buffer synthesis', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  function makeBook(id: string): Book {
    return {
      id,
      title: 'Libro Orquestador',
      author: 'Autor Test',
      language: 'es',
      description: '',
      sha256: `sha-${id}`,
      fileName: 'test.epub',
      fileSizeBytes: 1024,
      chapterCount: 1,
      totalCharCount: 6400,
      estimatedDurationMs: 440000,
      hasCover: false,
      preferredVoice: 'MALE',
      lastChapterIndex: 0,
      lastPositionMs: 0,
      playbackSpeed: 1.0,
      status: 'READY',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  function makeChapter(book: Book): Chapter {
    const textContent = 'Esta es una oración narrativa de prueba en español. '.repeat(120);
    return {
      id: `${book.id}_ch_0000`,
      bookId: book.id,
      chapterIndex: 0,
      title: 'Capítulo 1',
      textContent,
      charCount: textContent.length,
      wordCount: 1080,
      estimatedDurationMs: 440000,
      isSynthesized: false,
      synthesizedDurationMs: 0,
      audioSizeBytes: 0,
    };
  }

  async function seed(book: Book, chapter: Chapter): Promise<void> {
    const db = await getDb();
    await db.put('books', book);
    await db.put('chapters', chapter);
  }

  /** Sintetizador falso con duraciones controladas: cada fragmento "dura" 60 s. */
  function fakeSynthesizer(durationMs = 60_000) {
    const texts: string[] = [];
    return {
      texts,
      async synthesizeChunk(text: string) {
        texts.push(text);
        return { wavBytes: makeDummyWav(1.0), durationMs, synthesisMs: 1000 };
      },
    };
  }

  it('pauses generation once the buffer target is covered and resumes on advance', async () => {
    const book = makeBook('book_buffer_pause');
    const chapter = makeChapter(book);
    await seed(book, chapter);
    const synth = fakeSynthesizer();
    const orchestrator = new ProgressiveChapterOrchestrator(synth);

    // Objetivo 90 s con fragmentos de 60 s: bastan 2 fragmentos.
    const chunks = await orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      targetBufferMs: 90_000,
    });
    expect(chunks.length).toBeGreaterThanOrEqual(6);
    expect(chunks[0].charCount).toBeLessThanOrEqual(300);
    expect(synth.texts.length).toBe(2);
    expect(orchestrator.getState().phase).toBe('READY_TO_PLAY');
    expect(orchestrator.getState().canStartPlayback).toBe(true);

    // En pausa de buffer: no sigue sintetizando el capítulo entero.
    await tick();
    expect(synth.texts.length).toBe(2);

    // La reproducción avanza al fragmento 1: el buffer cae a 60 s y se genera
    // un fragmento más, volviendo a pausar al cubrir el objetivo.
    expect(orchestrator.updatePlaybackPosition(chapter.id, 1, 60_000)).toBe(true);
    await vi.waitFor(() => expect(synth.texts.length).toBe(3));
    await tick();
    expect(synth.texts.length).toBe(3);
    expect(orchestrator.getState().phase).toBe('READY_TO_PLAY');

    orchestrator.cancel();
  });

  it('prioritizes the jump target chunk instead of synthesizing from the start', async () => {
    const book = makeBook('book_buffer_jump');
    const chapter = makeChapter(book);
    await seed(book, chapter);
    const synth = fakeSynthesizer();
    const orchestrator = new ProgressiveChapterOrchestrator(synth);

    const chunks = await orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      targetBufferMs: 60_000,
    });
    expect(synth.texts.length).toBe(1);
    await tick();
    expect(synth.texts.length).toBe(1);

    // Salto al fragmento 4: el siguiente sintetizado es ese, no el 1.
    expect(orchestrator.requestBufferAround(chapter.id, 4)).toBe(true);
    await vi.waitFor(() => expect(synth.texts.length).toBe(2));
    expect(synth.texts[1]).toBe(chunks[4].text);
    await tick();
    expect(synth.texts.length).toBe(2);

    const persisted = await getChapterChunks(chapter.id, 'MALE');
    expect(persisted[1].status).toBe('PENDING');
    expect(persisted[4].status).toBe('READY');

    orchestrator.cancel();
  });

  it('fullChapter completes without storing a merged WAV and deletes the legacy one', async () => {
    const book = makeBook('book_full_chapter');
    const chapter = makeChapter(book);
    await seed(book, chapter);
    // WAV fusionado legado de versiones anteriores.
    await saveAudioBlob({
      key: makeChapterAudioKey(chapter.id, 'MALE'),
      bookId: book.id,
      chapterId: chapter.id,
      voiceId: 'MALE',
      kind: 'chapter',
      chunkIndex: -1,
      mimeType: 'audio/wav',
      bytes: makeDummyWav(1.0),
      durationMs: 1000,
      updatedAt: Date.now(),
    });

    const synth = fakeSynthesizer(1000);
    const orchestrator = new ProgressiveChapterOrchestrator(synth);
    const chunks = await orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      fullChapter: true,
    });

    expect(synth.texts.length).toBe(chunks.length);
    expect(orchestrator.getState().phase).toBe('COMPLETED');

    // Sin WAV fusionado almacenado (y el legado borrado).
    expect(await getAudioBlob(makeChapterAudioKey(chapter.id, 'MALE'))).toBeUndefined();

    // Capítulo marcado con duración/tamaño suma de fragmentos.
    const db = await getDb();
    const storedChapter = await db.get('chapters', chapter.id);
    expect(storedChapter?.isSynthesized).toBe(true);
    expect(storedChapter?.synthesizedDurationMs).toBe(chunks.length * 1000);
    let expectedBytes = 0;
    for (const chunk of chunks) {
      const blob = await getAudioBlob(chunk.audioKey);
      expect(blob).toBeDefined();
      expectedBytes += blob!.bytes.byteLength;
    }
    expect(storedChapter?.audioSizeBytes).toBe(expectedBytes);

    // Exportar genera el WAV bajo demanda sin guardar duplicado.
    const exported = await exportChapterWavBlob(chapter.id, 'MALE');
    expect(exported).not.toBeNull();
    expect(exported!.size).toBeGreaterThan(44);
    expect(await getAudioBlob(makeChapterAudioKey(chapter.id, 'MALE'))).toBeUndefined();

    // Reejecutar: reutilización total, 0 síntesis nuevas.
    await orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      fullChapter: true,
    });
    expect(synth.texts.length).toBe(chunks.length);
    expect(orchestrator.getState().phase).toBe('COMPLETED');
    const persistedChunks = await getChapterChunks(chapter.id, 'MALE');
    expect(persistedChunks.every((c) => c.status === 'READY')).toBe(true);
  });

  it('cancellation during synthesis saves nothing after abort', async () => {
    const book = makeBook('book_cancel');
    const chapter = makeChapter(book);
    await seed(book, chapter);

    let resolveSynth: ((value: {
      wavBytes: Uint8Array;
      durationMs: number;
      synthesisMs: number;
    }) => void) | null = null;
    let synthCalls = 0;
    const orchestrator = new ProgressiveChapterOrchestrator({
      synthesizeChunk() {
        synthCalls++;
        return new Promise((resolve) => {
          resolveSynth = resolve;
        });
      },
    });

    const startPromise = orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      fullChapter: true,
    });
    await vi.waitFor(() => expect(synthCalls).toBe(1));
    orchestrator.cancel();
    resolveSynth!({ wavBytes: makeDummyWav(1.0), durationMs: 60_000, synthesisMs: 1000 });
    await startPromise;
    await tick();

    expect(orchestrator.getState().phase).toBe('CANCELLED');
    expect(
      await getAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 0)),
    ).toBeUndefined();
    const persisted = await getChapterChunks(chapter.id, 'MALE');
    expect(persisted[0].status).toBe('PENDING');
  });

  it('does not save audio if the book was deleted while synthesizing', async () => {
    const book = makeBook('book_deleted_mid_synth');
    const chapter = makeChapter(book);
    await seed(book, chapter);

    let resolveSynth: ((value: {
      wavBytes: Uint8Array;
      durationMs: number;
      synthesisMs: number;
    }) => void) | null = null;
    let synthCalls = 0;
    const orchestrator = new ProgressiveChapterOrchestrator({
      synthesizeChunk() {
        synthCalls++;
        return new Promise((resolve) => {
          resolveSynth = resolve;
        });
      },
    });

    const startPromise = orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      fullChapter: true,
    });
    await vi.waitFor(() => expect(synthCalls).toBe(1));
    const db = await getDb();
    await db.delete('books', book.id);
    resolveSynth!({ wavBytes: makeDummyWav(1.0), durationMs: 60_000, synthesisMs: 1000 });
    await startPromise;
    await tick();

    expect(synthCalls).toBe(1);
    expect(
      await getAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 0)),
    ).toBeUndefined();
  });

  it('re-synthesizes persisted chunks whose text no longer matches the chunking', async () => {
    const book = makeBook('book_chunk_migration');
    const chapter = makeChapter(book);
    await seed(book, chapter);

    // Fragmento 0 de la política antigua (900) marcado READY con su audio.
    const oldText = 'Texto antiguo del primer fragmento. '.repeat(20);
    await saveChapterChunks([
      {
        id: `${chapter.id}_MALE_c0000`,
        bookId: book.id,
        chapterId: chapter.id,
        chapterIndex: 0,
        chunkIndex: 0,
        voiceId: 'MALE',
        text: oldText,
        charCount: oldText.length,
        status: 'READY',
        durationMs: 60_000,
        audioKey: makeChunkAudioKey(chapter.id, 'MALE', 0),
        updatedAt: Date.now(),
      },
    ]);
    await saveAudioBlob({
      key: makeChunkAudioKey(chapter.id, 'MALE', 0),
      bookId: book.id,
      chapterId: chapter.id,
      voiceId: 'MALE',
      kind: 'chunk',
      chunkIndex: 0,
      mimeType: 'audio/wav',
      bytes: makeDummyWav(1.0),
      durationMs: 60_000,
      updatedAt: Date.now(),
    });

    const synth = fakeSynthesizer();
    const orchestrator = new ProgressiveChapterOrchestrator(synth);
    const chunks = await orchestrator.startChapterSynthesis(book, chapter, 'MALE', {
      targetBufferMs: 60_000,
    });

    // No se reutiliza el audio desalineado: se resintetiza el primer fragmento
    // corto actual.
    expect(synth.texts.length).toBe(1);
    expect(synth.texts[0]).toBe(chunks[0].text);
    expect(chunks[0].charCount).toBeLessThanOrEqual(300);
    const persisted = await getChapterChunks(chapter.id, 'MALE');
    expect(persisted[0].text).toBe(chunks[0].text);
    expect(persisted[0].status).toBe('READY');

    orchestrator.cancel();
  });
});
