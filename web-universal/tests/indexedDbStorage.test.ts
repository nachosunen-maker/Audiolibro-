import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { encodePcm16ToWav } from '../src/domain/textPreprocessor';
import type { ChapterChunk } from '../src/domain/models';
import {
  CHAPTER_WAV_PAUSE_MS,
  clearBookAudioCache,
  deleteAudioBlob,
  deleteBookCompletely,
  exportChapterWavBlob,
  exportLibraryBackup,
  getAllBooks,
  getAudioBlob,
  getBookById,
  getBookChapters,
  getChapterChunks,
  getStorageUsageSummary,
  importEpubToLibrary,
  makeChunkAudioKey,
  resetDbConnectionForTests,
  restoreLibraryBackup,
  saveAudioBlob,
  saveAudioBlobIfBookExists,
  saveChapterChunks,
  saveChapterChunksIfBookExists,
  updateBookPreferredVoice,
  updateBookProgress,
  type StoredAudioBlob,
} from '../src/storage/db';

async function createMinimalEpub(title: string, body: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    'META-INF/container.xml',
    `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`,
  );
  zip.file(
    'content.opf',
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>${title}</dc:title>
        <dc:creator>Autor Local</dc:creator>
        <dc:language>es</dc:language>
      </metadata>
      <manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="c1"/></spine>
    </package>`,
  );
  zip.file('c1.xhtml', `<html><body><h1>Inicio</h1><p>${body}</p></body></html>`);
  return zip.generateAsync({ type: 'uint8array' });
}

function makeWav(sampleValue: number, sampleCount: number): Uint8Array {
  return encodePcm16ToWav(new Int16Array(sampleCount).fill(sampleValue), 22050);
}

function chunkAudioRecord(
  bookId: string,
  chapterId: string,
  chunkIndex: number,
  bytes: Uint8Array,
): StoredAudioBlob {
  return {
    key: makeChunkAudioKey(chapterId, 'MALE', chunkIndex),
    bookId,
    chapterId,
    voiceId: 'MALE',
    kind: 'chunk',
    chunkIndex,
    mimeType: 'audio/wav',
    bytes,
    durationMs: 1000,
    updatedAt: Date.now(),
  };
}

function readyChunk(
  bookId: string,
  chapterId: string,
  chunkIndex: number,
  status: ChapterChunk['status'] = 'READY',
): ChapterChunk {
  return {
    id: `${chapterId}_MALE_c${String(chunkIndex).padStart(4, '0')}`,
    bookId,
    chapterId,
    chapterIndex: 0,
    chunkIndex,
    voiceId: 'MALE',
    text: `Fragmento ${chunkIndex}`,
    charCount: 12,
    status,
    durationMs: 1000,
    audioKey: makeChunkAudioKey(chapterId, 'MALE', chunkIndex),
    updatedAt: Date.now(),
  };
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

async function readBlobText(blob: Blob): Promise<string> {
  const bytes = await readBlobBytes(blob);
  return new TextDecoder().decode(bytes);
}

async function importSampleBook() {
  const epub = await createMinimalEpub(
    'Libro de Almacenamiento',
    'Este es un texto suficientemente largo para ser aceptado como capítulo narrable en español.',
  );
  const { book } = await importEpubToLibrary(epub, 'almacenamiento.epub', 'MALE');
  const chapters = await getBookChapters(book.id);
  return { book, chapter: chapters[0] };
}

describe('IndexedDB persistence & backup/restore', () => {
  beforeEach(async () => {
    await resetDbConnectionForTests();
    const books = await getAllBooks();
    for (const b of books) {
      await deleteBookCompletely(b.id);
    }
  });

  it('imports EPUB, deduplicates by SHA-256, persists progress and voice, and restores backup', async () => {
    const epub = await createMinimalEpub(
      'Novela de Prueba',
      'Este es un texto suficientemente largo para ser aceptado como capítulo narrable en español.',
    );

    const first = await importEpubToLibrary(epub, 'novela.epub', 'MALE');
    expect(first.isDuplicate).toBe(false);
    expect(first.book.title).toBe('Novela de Prueba');

    const second = await importEpubToLibrary(epub, 'novela-copia.epub', 'MALE');
    expect(second.isDuplicate).toBe(true);
    expect(second.book.id).toBe(first.book.id);

    await updateBookPreferredVoice(first.book.id, 'FEMALE');
    await updateBookProgress(first.book.id, 0, 42500, 1.25);

    const reloaded = await getBookById(first.book.id);
    expect(reloaded?.preferredVoice).toBe('FEMALE');
    expect(reloaded?.lastPositionMs).toBe(42500);
    expect(reloaded?.playbackSpeed).toBe(1.25);

    const chapters = await getBookChapters(first.book.id);
    expect(chapters).toHaveLength(1);

    // Exportar copia de seguridad, borrar todo y restaurar
    const backupBlob = await exportLibraryBackup();
    const backupJson = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(backupBlob);
    });

    await clearBookAudioCache(first.book.id);
    await deleteBookCompletely(first.book.id);
    expect(await getAllBooks()).toHaveLength(0);

    const restored = await restoreLibraryBackup(backupJson);
    expect(restored.imported).toBe(1);
    expect(restored.skippedDuplicates).toBe(0);

    const restoredBooks = await getAllBooks();
    expect(restoredBooks).toHaveLength(1);
    expect(restoredBooks[0].title).toBe('Novela de Prueba');
    expect(restoredBooks[0].lastPositionMs).toBe(42500);
    expect(restoredBooks[0].preferredVoice).toBe('FEMALE');
  });
  it('summarizes cached audio from sizeBytes across several blobs', async () => {
    const { book, chapter } = await importSampleBook();
    const sizes = [1000, 2500, 400];
    for (let i = 0; i < sizes.length; i++) {
      await saveAudioBlob(
        chunkAudioRecord(book.id, chapter.id, i, new Uint8Array(sizes[i])),
      );
    }

    // saveAudioBlob rellena sizeBytes aunque el llamante no lo pase.
    const stored = await getAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 1));
    expect(stored?.sizeBytes).toBe(2500);

    const summary = await getStorageUsageSummary();
    expect(summary.bookCount).toBe(1);
    expect(summary.cachedAudioBytes).toBe(3900);

    await deleteAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 1));
    const afterDelete = await getStorageUsageSummary();
    expect(afterDelete.cachedAudioBytes).toBe(1400);
    // Borrar una clave inexistente no falla.
    await deleteAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 99));
  });

  it('does not leave orphans when saving audio or chunks for a deleted book', async () => {
    const { book, chapter } = await importSampleBook();

    // Con el libro presente, ambas guardan y devuelven true.
    expect(
      await saveChapterChunksIfBookExists([readyChunk(book.id, chapter.id, 0)]),
    ).toBe(true);
    expect(
      await saveAudioBlobIfBookExists(
        chunkAudioRecord(book.id, chapter.id, 0, makeWav(100, 100)),
      ),
    ).toBe(true);

    await deleteBookCompletely(book.id);

    // El libro ya no existe: no se guarda nada y se devuelve false.
    expect(
      await saveAudioBlobIfBookExists(
        chunkAudioRecord(book.id, chapter.id, 1, makeWav(100, 100)),
      ),
    ).toBe(false);
    expect(await getAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 1))).toBeUndefined();

    expect(
      await saveChapterChunksIfBookExists([readyChunk(book.id, chapter.id, 1)]),
    ).toBe(false);
    expect(await getChapterChunks(chapter.id, 'MALE')).toHaveLength(0);

    const summary = await getStorageUsageSummary();
    expect(summary.cachedAudioBytes).toBe(0);
  });

  it('exports a complete chapter WAV from READY chunks and null when incomplete', async () => {
    const { book, chapter } = await importSampleBook();
    const wavA = makeWav(1000, 2205); // 100 ms de PCM
    const wavB = makeWav(-1000, 4410); // 200 ms de PCM
    await saveChapterChunks([
      readyChunk(book.id, chapter.id, 0),
      readyChunk(book.id, chapter.id, 1),
    ]);
    await saveAudioBlob(chunkAudioRecord(book.id, chapter.id, 0, wavA));
    await saveAudioBlob(chunkAudioRecord(book.id, chapter.id, 1, wavB));

    const blob = await exportChapterWavBlob(chapter.id, 'MALE');
    expect(blob).not.toBeNull();
    expect(blob?.type).toBe('audio/wav');

    const pauseBytes = Math.round((CHAPTER_WAV_PAUSE_MS / 1000) * 22050) * 2;
    const expectedDataBytes = 2205 * 2 + pauseBytes + 4410 * 2;
    const bytes = await readBlobBytes(blob as Blob);
    expect(bytes.byteLength).toBe(44 + expectedDataBytes);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(40, true)).toBe(expectedDataBytes);
    expect(view.getUint32(24, true)).toBe(22050);
    // PCM del primer fragmento, silencio y PCM del segundo, en orden.
    expect(view.getInt16(44, true)).toBe(1000);
    const silenceStart = 44 + 2205 * 2;
    expect(bytes.subarray(silenceStart, silenceStart + pauseBytes).every((b) => b === 0)).toBe(true);
    expect(view.getInt16(silenceStart + pauseBytes, true)).toBe(-1000);

    // Sin duplicado fusionado almacenado: solo existen los dos fragmentos.
    const summary = await getStorageUsageSummary();
    expect(summary.cachedAudioBytes).toBe(wavA.byteLength + wavB.byteLength);

    // Falta el audio de un fragmento READY -> null.
    await deleteAudioBlob(makeChunkAudioKey(chapter.id, 'MALE', 1));
    expect(await exportChapterWavBlob(chapter.id, 'MALE')).toBeNull();

    // Fragmento aún no READY -> null aunque su audio exista.
    await saveAudioBlob(chunkAudioRecord(book.id, chapter.id, 1, wavB));
    await saveChapterChunks([readyChunk(book.id, chapter.id, 1, 'PENDING')]);
    expect(await exportChapterWavBlob(chapter.id, 'MALE')).toBeNull();

    // Voz sin fragmentos -> null.
    expect(await exportChapterWavBlob(chapter.id, 'FEMALE')).toBeNull();
  });

  it('rejects invalid backups without touching the library', async () => {
    const { book } = await importSampleBook();
    await updateBookProgress(book.id, 0, 7777, 1.0);
    const backupJson = await readBlobText(await exportLibraryBackup());

    const badBase64 = JSON.parse(backupJson) as { books: Array<{ epubBase64: string }> };
    badBase64.books[0].epubBase64 = '####';
    await expect(restoreLibraryBackup(JSON.stringify(badBase64))).rejects.toThrow(
      /copia de seguridad no válido/,
    );

    const badSpeed = JSON.parse(backupJson) as {
      books: Array<{ book: { playbackSpeed: unknown } }>;
    };
    badSpeed.books[0].book.playbackSpeed = 'muy rápido';
    await expect(restoreLibraryBackup(JSON.stringify(badSpeed))).rejects.toThrow(
      /copia de seguridad no válido/,
    );

    const badPreferences = JSON.parse(backupJson) as {
      preferences: { defaultVoice: string };
    };
    badPreferences.preferences.defaultVoice = 'ROBOT';
    await expect(restoreLibraryBackup(JSON.stringify(badPreferences))).rejects.toThrow(
      /copia de seguridad no válido/,
    );

    await expect(restoreLibraryBackup('esto no es json')).rejects.toThrow(
      /copia de seguridad no válido/,
    );

    // Nada se ha importado ni sobrescrito.
    const books = await getAllBooks();
    expect(books).toHaveLength(1);
    expect(books[0].lastPositionMs).toBe(7777);
  });

  it('restores progress, voice and speed onto an already existing duplicate', async () => {
    const { book } = await importSampleBook();
    await updateBookPreferredVoice(book.id, 'MALE');
    await updateBookProgress(book.id, 0, 1111, 1.0);
    const backupJson = await readBlobText(await exportLibraryBackup());

    // El usuario sigue escuchando y cambia voz/velocidad tras la copia.
    await updateBookPreferredVoice(book.id, 'FEMALE');
    await updateBookProgress(book.id, 0, 9999, 1.5);

    const restored = await restoreLibraryBackup(backupJson);
    expect(restored.imported).toBe(0);
    expect(restored.skippedDuplicates).toBe(1);

    const reloaded = await getBookById(book.id);
    expect(reloaded?.lastPositionMs).toBe(1111);
    expect(reloaded?.preferredVoice).toBe('MALE');
    expect(reloaded?.playbackSpeed).toBe(1.0);
  });

  it('migrates a v1 database: backfills sizeBytes and summarizes without blobs', async () => {
    await resetDbConnectionForTests();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('audiolibreame-web-db');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('deleteDatabase bloqueado'));
    });

    // Base v1 tal como la creaba la versión anterior: sin sizeBytes ni índice.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('audiolibreame-web-db', 1);
      request.onupgradeneeded = () => {
        const v1 = request.result;
        const books = v1.createObjectStore('books', { keyPath: 'id' });
        books.createIndex('by-sha256', 'sha256', { unique: false });
        books.createIndex('by-updated', 'updatedAt', { unique: false });
        v1.createObjectStore('epubFiles', { keyPath: 'id' });
        v1.createObjectStore('covers', { keyPath: 'id' });
        const chapters = v1.createObjectStore('chapters', { keyPath: 'id' });
        chapters.createIndex('by-book', 'bookId', { unique: false });
        const chunks = v1.createObjectStore('chunks', { keyPath: 'id' });
        chunks.createIndex('by-chapter', 'chapterId', { unique: false });
        chunks.createIndex('by-book', 'bookId', { unique: false });
        const audio = v1.createObjectStore('audioBlobs', { keyPath: 'key' });
        audio.createIndex('by-book', 'bookId', { unique: false });
        audio.createIndex('by-chapter', 'chapterId', { unique: false });
        v1.createObjectStore('settings');
      };
      request.onsuccess = () => {
        const v1 = request.result;
        const tx = v1.transaction(['books', 'audioBlobs'], 'readwrite');
        tx.objectStore('books').put({ id: 'book_v1', sha256: 'abc', updatedAt: 1 });
        tx.objectStore('audioBlobs').put({
          key: 'chunk:ch_v1:MALE:0',
          bookId: 'book_v1',
          chapterId: 'ch_v1',
          voiceId: 'MALE',
          kind: 'chunk',
          chunkIndex: 0,
          mimeType: 'audio/wav',
          bytes: new Uint8Array(1234),
          durationMs: 1000,
          updatedAt: 1,
        });
        tx.oncomplete = () => {
          v1.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });

    // Al abrir con el código actual (v2) se migra y el resumen ya suma.
    const summary = await getStorageUsageSummary();
    expect(summary.bookCount).toBe(1);
    expect(summary.cachedAudioBytes).toBe(1234);

    const migrated = await getAudioBlob('chunk:ch_v1:MALE:0');
    expect(migrated?.sizeBytes).toBe(1234);
    expect(migrated?.bytes.byteLength).toBe(1234);
  });

});
