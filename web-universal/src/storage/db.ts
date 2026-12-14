import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_USER_PREFERENCES,
  type Book,
  type Chapter,
  type ChapterChunk,
  type NarratorVoiceId,
  type UserPreferences,
} from '../domain/models';
import { EPUB_IMPORT_LIMITS, parseEpubFile } from '../epub/epubParser';

const DB_NAME = 'audiolibreame-web-db';
/**
 * v2: índice `by-sizeBytes` en audioBlobs + relleno de `sizeBytes` en los
 * registros antiguos, para que el resumen de almacenamiento sume tamaños
 * desde un cursor de claves del índice sin cargar ningún blob en RAM.
 * La migración solo añade un índice y un campo numérico; no borra ni
 * transforma audio, libros ni progreso.
 */
const DB_VERSION = 2;

interface StoredBinary {
  id: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Tamaño en bytes; ausente en registros anteriores a la v2. */
  sizeBytes?: number;
  updatedAt: number;
}

export interface StoredAudioBlob {
  key: string; // e.g. "chunk:<chapterId>:<voiceId>:<chunkIndex>" or "chapter:<chapterId>:<voiceId>"
  bookId: string;
  chapterId: string;
  voiceId: NarratorVoiceId;
  kind: 'chunk' | 'chapter';
  chunkIndex: number;
  mimeType: string;
  bytes: Uint8Array;
  /** Rellenado por saveAudioBlob*; ausente solo en registros pre-v2 sin migrar. */
  sizeBytes?: number;
  durationMs: number;
  updatedAt: number;
}

interface AudioLibreaMeSchema extends DBSchema {
  books: {
    key: string;
    value: Book;
    indexes: { 'by-sha256': string; 'by-updated': number };
  };
  epubFiles: {
    key: string; // bookId
    value: StoredBinary;
  };
  covers: {
    key: string; // bookId
    value: StoredBinary;
  };
  chapters: {
    key: string; // chapterId
    value: Chapter;
    indexes: { 'by-book': string };
  };
  chunks: {
    key: string; // chunkId
    value: ChapterChunk;
    indexes: { 'by-chapter': string; 'by-book': string };
  };
  audioBlobs: {
    key: string;
    value: StoredAudioBlob;
    indexes: { 'by-book': string; 'by-chapter': string; 'by-sizeBytes': number };
  };
  settings: {
    key: string;
    value: UserPreferences;
  };
}

let dbPromise: Promise<IDBPDatabase<AudioLibreaMeSchema>> | null = null;

function isValidSizeBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Normaliza un registro de audio rellenando sizeBytes desde sus bytes. */
function withSizeBytes(record: StoredAudioBlob): StoredAudioBlob {
  return { ...record, sizeBytes: record.bytes.byteLength };
}

export function getDb(): Promise<IDBPDatabase<AudioLibreaMeSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<AudioLibreaMeSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        if (!db.objectStoreNames.contains('books')) {
          const bookStore = db.createObjectStore('books', { keyPath: 'id' });
          bookStore.createIndex('by-sha256', 'sha256', { unique: false });
          bookStore.createIndex('by-updated', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('epubFiles')) {
          db.createObjectStore('epubFiles', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('covers')) {
          db.createObjectStore('covers', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('chapters')) {
          const chapterStore = db.createObjectStore('chapters', { keyPath: 'id' });
          chapterStore.createIndex('by-book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains('chunks')) {
          const chunkStore = db.createObjectStore('chunks', { keyPath: 'id' });
          chunkStore.createIndex('by-chapter', 'chapterId', { unique: false });
          chunkStore.createIndex('by-book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains('audioBlobs')) {
          const audioStore = db.createObjectStore('audioBlobs', { keyPath: 'key' });
          audioStore.createIndex('by-book', 'bookId', { unique: false });
          audioStore.createIndex('by-chapter', 'chapterId', { unique: false });
          audioStore.createIndex('by-sizeBytes', 'sizeBytes', { unique: false });
        } else {
          // Migración v1 -> v2 sobre una base ya existente: añadir los
          // índices que falten y rellenar sizeBytes registro a registro con
          // un cursor secuencial (un solo blob en RAM cada vez). No se borra
          // ni se reescribe ningún otro campo.
          const audioStore = tx.objectStore('audioBlobs');
          if (!audioStore.indexNames.contains('by-book')) {
            audioStore.createIndex('by-book', 'bookId', { unique: false });
          }
          if (!audioStore.indexNames.contains('by-chapter')) {
            audioStore.createIndex('by-chapter', 'chapterId', { unique: false });
          }
          if (!audioStore.indexNames.contains('by-sizeBytes')) {
            audioStore.createIndex('by-sizeBytes', 'sizeBytes', { unique: false });
          }
          if (oldVersion < 2) {
            void (async () => {
              let cursor = await audioStore.openCursor();
              while (cursor) {
                const value = cursor.value;
                if (!isValidSizeBytes(value.sizeBytes)) {
                  await cursor.update({
                    ...value,
                    sizeBytes: value.bytes?.byteLength ?? 0,
                  });
                }
                cursor = await cursor.continue();
              }
            })();
          }
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings');
        }
      },
    });
  }
  return dbPromise;
}

/** Reinicia el handle en caché (útil para tests con fake-indexeddb). */
export async function resetDbConnectionForTests(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

export async function requestPersistentStorage(): Promise<{
  supported: boolean;
  persisted: boolean;
}> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return { supported: false, persisted: false };
  }
  try {
    const already = await navigator.storage.persisted();
    if (already) return { supported: true, persisted: true };
    const granted = await navigator.storage.persist();
    return { supported: true, persisted: granted };
  } catch {
    return { supported: true, persisted: false };
  }
}

export interface StorageUsageSummary {
  quotaBytes: number | null;
  usageBytes: number | null;
  bookCount: number;
  cachedAudioBytes: number;
}

export async function getStorageUsageSummary(): Promise<StorageUsageSummary> {
  const db = await getDb();
  const bookCount = await db.count('books');

  // Suma de audio en caché SIN cargar los blobs: cursor de claves sobre el
  // índice by-sizeBytes (la clave del índice es el tamaño; el valor, con sus
  // bytes, nunca se deserializa). Solo si algún registro carece de sizeBytes
  // válido (p. ej. escrito por una versión antigua sin migrar) se cae a un
  // cursor secuencial registro a registro, con un solo blob en RAM cada vez
  // y fallback a bytes.byteLength.
  const tx = db.transaction('audioBlobs', 'readonly');
  const audioStore = tx.objectStore('audioBlobs');
  const [totalRecords, indexedRecords] = await Promise.all([
    audioStore.count(),
    audioStore.index('by-sizeBytes').count(),
  ]);
  let cachedAudioBytes = 0;
  if (totalRecords === indexedRecords) {
    let cursor = await audioStore.index('by-sizeBytes').openKeyCursor();
    while (cursor) {
      if (isValidSizeBytes(cursor.key)) cachedAudioBytes += cursor.key;
      cursor = await cursor.continue();
    }
  } else {
    let cursor = await audioStore.openCursor();
    while (cursor) {
      const value = cursor.value;
      cachedAudioBytes += isValidSizeBytes(value.sizeBytes)
        ? value.sizeBytes
        : (value.bytes?.byteLength ?? 0);
      cursor = await cursor.continue();
    }
  }
  await tx.done;

  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = est.quota ?? null;
      usageBytes = est.usage ?? null;
    } catch {
      // Ignorar si el navegador restringe estimate()
    }
  }

  return {
    quotaBytes,
    usageBytes,
    bookCount,
    cachedAudioBytes,
  };
}

/**
 * Versión de la voz masculina en las claves de audio: al cambiar el
 * modelo/tratamiento (sharvard → davefx «4j» + locutor) sube la
 * versión para que los fragmentos antiguos no se mezclen con los
 * nuevos; el orquestador los detecta por clave distinta y
 * resintetiza. Libros y progreso no se tocan. La femenina sigue en
 * su clave histórica.
 */
export function voiceAudioKeyTag(voiceId: NarratorVoiceId): string {
  return voiceId === 'MALE' ? 'MALE-v2' : voiceId;
}

export function makeChunkAudioKey(
  chapterId: string,
  voiceId: NarratorVoiceId,
  chunkIndex: number,
): string {
  return `chunk:${chapterId}:${voiceAudioKeyTag(voiceId)}:${chunkIndex}`;
}

export function makeChapterAudioKey(
  chapterId: string,
  voiceId: NarratorVoiceId,
): string {
  return `chapter:${chapterId}:${voiceAudioKeyTag(voiceId)}`;
}

export interface ImportBookResult {
  book: Book;
  isDuplicate: boolean;
}

export async function importEpubToLibrary(
  fileBuffer: ArrayBuffer | Uint8Array,
  fileName: string,
  preferredVoice: NarratorVoiceId = 'MALE',
): Promise<ImportBookResult> {
  const bytes = fileBuffer instanceof Uint8Array ? fileBuffer : new Uint8Array(fileBuffer);
  const parsed = await parseEpubFile(bytes, fileName);
  const db = await getDb();

  // Comprobar duplicado por SHA-256
  const existing = await db.getFromIndex('books', 'by-sha256', parsed.sha256);
  if (existing) {
    return { book: existing, isDuplicate: true };
  }

  const now = Date.now();
  const bookId = `book_${now}_${Math.random().toString(36).slice(2, 8)}`;

  const book: Book = {
    id: bookId,
    title: parsed.title,
    author: parsed.author,
    language: parsed.language,
    description: parsed.description,
    sha256: parsed.sha256,
    fileName,
    fileSizeBytes: bytes.byteLength,
    chapterCount: parsed.chapters.length,
    totalCharCount: parsed.totalCharCount,
    estimatedDurationMs: parsed.estimatedDurationMs,
    hasCover: Boolean(parsed.coverBytes && parsed.coverBytes.byteLength > 0),
    coverMimeType: parsed.coverMimeType ?? undefined,
    preferredVoice,
    lastChapterIndex: 0,
    lastPositionMs: 0,
    playbackSpeed: 1.0,
    status: 'READY',
    createdAt: now,
    updatedAt: now,
  };

  const chapters: Chapter[] = parsed.chapters.map((ch) => ({
    id: `${bookId}_ch_${String(ch.chapterIndex).padStart(4, '0')}`,
    bookId,
    chapterIndex: ch.chapterIndex,
    title: ch.title,
    textContent: ch.textContent,
    charCount: ch.charCount,
    wordCount: ch.wordCount,
    estimatedDurationMs: ch.estimatedDurationMs,
    isSynthesized: false,
    synthesizedDurationMs: 0,
    audioSizeBytes: 0,
  }));

  const tx = db.transaction(['books', 'epubFiles', 'covers', 'chapters'], 'readwrite');
  await tx.objectStore('books').put(book);
  await tx.objectStore('epubFiles').put({
    id: bookId,
    mimeType: 'application/epub+zip',
    bytes,
    sizeBytes: bytes.byteLength,
    updatedAt: now,
  });
  if (parsed.coverBytes && parsed.coverBytes.byteLength > 0) {
    await tx.objectStore('covers').put({
      id: bookId,
      mimeType: parsed.coverMimeType || 'image/jpeg',
      bytes: parsed.coverBytes,
      sizeBytes: parsed.coverBytes.byteLength,
      updatedAt: now,
    });
  }
  const chStore = tx.objectStore('chapters');
  for (const ch of chapters) {
    await chStore.put(ch);
  }
  await tx.done;

  return { book, isDuplicate: false };
}

export async function getAllBooks(): Promise<Book[]> {
  const db = await getDb();
  const books = await db.getAll('books');
  return books.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getBookById(bookId: string): Promise<Book | undefined> {
  const db = await getDb();
  return db.get('books', bookId);
}

export async function getBookCoverBlob(bookId: string): Promise<Blob | null> {
  const db = await getDb();
  const record = await db.get('covers', bookId);
  if (!record) return null;
  const copy = new Uint8Array(record.bytes.byteLength);
  copy.set(record.bytes);
  return new Blob([copy.buffer], { type: record.mimeType || 'image/jpeg' });
}

export async function getBookChapters(bookId: string): Promise<Chapter[]> {
  const db = await getDb();
  const chapters = await db.getAllFromIndex('chapters', 'by-book', bookId);
  return chapters.sort((a, b) => a.chapterIndex - b.chapterIndex);
}

export async function getChapterById(chapterId: string): Promise<Chapter | undefined> {
  const db = await getDb();
  return db.get('chapters', chapterId);
}

export async function updateBookProgress(
  bookId: string,
  chapterIndex: number,
  positionMs: number,
  playbackSpeed?: number,
): Promise<void> {
  const db = await getDb();
  const book = await db.get('books', bookId);
  if (!book) return;
  book.lastChapterIndex = Math.max(0, chapterIndex);
  book.lastPositionMs = Math.max(0, Math.floor(positionMs));
  if (typeof playbackSpeed === 'number') {
    book.playbackSpeed = playbackSpeed;
  }
  book.updatedAt = Date.now();
  await db.put('books', book);
}

export async function updateBookPreferredVoice(
  bookId: string,
  voiceId: NarratorVoiceId,
): Promise<void> {
  const db = await getDb();
  const book = await db.get('books', bookId);
  if (!book) return;
  book.preferredVoice = voiceId;
  book.updatedAt = Date.now();
  await db.put('books', book);
}

export async function saveChapterChunks(chunks: ChapterChunk[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('chunks', 'readwrite');
  for (const chunk of chunks) {
    await tx.store.put(chunk);
  }
  await tx.done;
}

export async function getChapterChunks(
  chapterId: string,
  voiceId: NarratorVoiceId,
): Promise<ChapterChunk[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('chunks', 'by-chapter', chapterId);
  return all
    .filter((c) => c.voiceId === voiceId)
    .sort((a, b) => a.chunkIndex - b.chunkIndex);
}

export async function saveAudioBlob(record: StoredAudioBlob): Promise<void> {
  const db = await getDb();
  await db.put('audioBlobs', withSizeBytes(record));
}

/**
 * Guarda un blob de audio solo si su libro sigue existiendo, en una única
 * transacción sobre `books` + `audioBlobs`: si el libro se borró mientras se
 * sintetizaba, no queda ningún huérfano y devuelve `false`.
 */
export async function saveAudioBlobIfBookExists(
  record: StoredAudioBlob,
): Promise<boolean> {
  const db = await getDb();
  const tx = db.transaction(['books', 'audioBlobs'], 'readwrite');
  const book = await tx.objectStore('books').get(record.bookId);
  if (!book) {
    await tx.done;
    return false;
  }
  await tx.objectStore('audioBlobs').put(withSizeBytes(record));
  await tx.done;
  return true;
}

/**
 * Guarda fragmentos solo si su libro (o libros, si vinieran mezclados) sigue
 * existiendo, todo o nada en una única transacción. Con la lista vacía no hay
 * nada que guardar ni huérfano posible: devuelve `true`.
 */
export async function saveChapterChunksIfBookExists(
  chunks: ChapterChunk[],
): Promise<boolean> {
  if (chunks.length === 0) return true;
  const db = await getDb();
  const tx = db.transaction(['books', 'chunks'], 'readwrite');
  const bookIds = [...new Set(chunks.map((chunk) => chunk.bookId))];
  for (const bookId of bookIds) {
    const book = await tx.objectStore('books').get(bookId);
    if (!book) {
      await tx.done;
      return false;
    }
  }
  const chunkStore = tx.objectStore('chunks');
  for (const chunk of chunks) {
    await chunkStore.put(chunk);
  }
  await tx.done;
  return true;
}

/** Borra un blob de audio por su clave (no falla si ya no existe). */
export async function deleteAudioBlob(key: string): Promise<void> {
  const db = await getDb();
  await db.delete('audioBlobs', key);
}

/** Pausa de silencio entre fragmentos en el WAV exportado (como la fusión anterior). */
export const CHAPTER_WAV_PAUSE_MS = 180;

interface WavPcmInfo {
  sampleRate: number;
  /** Desplazamiento del PCM dentro de los bytes del fragmento. */
  dataOffset: number;
  /** Bytes de PCM válidos (recortados a muestras de 16 bits completas). */
  dataBytes: number;
}

/** Localiza fmt/data de un WAV PCM16 mono; null si no es ese formato exacto. */
function parseWavPcm16Mono(bytes: Uint8Array): WavPcmInfo | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, length: number): string => {
    let out = '';
    for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i));
    return out;
  };
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return null;

  let sampleRate: number | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = ascii(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || chunkStart + 16 > bytes.byteLength) return null;
      const audioFormat = view.getUint16(chunkStart, true);
      const channels = view.getUint16(chunkStart + 2, true);
      const bitsPerSample = view.getUint16(chunkStart + 14, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16) return null;
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null;
    } else if (chunkId === 'data') {
      if (sampleRate === null) return null;
      const available = bytes.byteLength - chunkStart;
      const dataBytes = Math.min(chunkSize, available) & ~1;
      if (dataBytes <= 0) return null;
      return { sampleRate, dataOffset: chunkStart, dataBytes };
    }
    // Los subchunks RIFF van alineados a byte par.
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }
  return null;
}

function buildWavHeader(sampleRate: number, dataBytes: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  return header;
}

/**
 * Fusiona bajo demanda los fragmentos READY de un capítulo en un único WAV,
 * sin almacenar ningún duplicado fusionado en IndexedDB.
 *
 * Devuelve `null` si no hay fragmentos para esa voz, si falta alguno (índices
 * no contiguos desde 0, estado distinto de READY o audio ausente) o si algún
 * fragmento no es WAV PCM16 mono con el mismo sample rate que el resto.
 *
 * Memoria: se lee un fragmento cada vez y su PCM se envuelve en su propio
 * Blob en cuanto se valida, soltando la referencia a los bytes; el Blob final
 * se construye por partes (cabecera + PCM de cada fragmento + silencios de
 * {@link CHAPTER_WAV_PAUSE_MS} ms entre fragmentos), nunca como un
 * Uint8Array fusionado del capítulo entero.
 */
export async function exportChapterWavBlob(
  chapterId: string,
  voiceId: NarratorVoiceId,
): Promise<Blob | null> {
  const chunks = await getChapterChunks(chapterId, voiceId);
  if (chunks.length === 0) return null;

  const pcmParts: Blob[] = [];
  let sampleRate: number | null = null;
  let totalPcmBytes = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    // Contiguos desde 0 y todos READY: si falta un fragmento, no hay WAV.
    if (chunk.chunkIndex !== i || chunk.status !== 'READY') return null;

    const record = await getAudioBlob(
      chunk.audioKey || makeChunkAudioKey(chapterId, voiceId, chunk.chunkIndex),
    );
    if (
      !record ||
      record.chapterId !== chapterId ||
      record.voiceId !== voiceId ||
      record.kind !== 'chunk' ||
      record.chunkIndex !== chunk.chunkIndex
    ) {
      return null;
    }

    const info = parseWavPcm16Mono(record.bytes);
    if (!info) return null;
    if (sampleRate === null) {
      sampleRate = info.sampleRate;
    } else if (info.sampleRate !== sampleRate) {
      return null;
    }

    const pcm = record.bytes.subarray(info.dataOffset, info.dataOffset + info.dataBytes);
    pcmParts.push(new Blob([pcm as BlobPart], { type: 'audio/wav' }));
    totalPcmBytes += info.dataBytes;
  }

  if (sampleRate === null || pcmParts.length === 0) return null;

  const pauseBytes = Math.round((CHAPTER_WAV_PAUSE_MS / 1000) * sampleRate) * 2;
  const silence = new Uint8Array(pauseBytes);
  const totalDataBytes = totalPcmBytes + pauseBytes * (pcmParts.length - 1);
  // La cabecera RIFF clásica no puede declarar más de ~4 GiB de datos.
  if (totalDataBytes > 0xffffffff - 36) return null;

  const parts: BlobPart[] = [buildWavHeader(sampleRate, totalDataBytes) as BlobPart];
  for (let i = 0; i < pcmParts.length; i++) {
    if (i > 0 && pauseBytes > 0) parts.push(silence as BlobPart);
    parts.push(pcmParts[i]);
  }
  return new Blob(parts, { type: 'audio/wav' });
}

export async function getAudioBlob(key: string): Promise<StoredAudioBlob | undefined> {
  const db = await getDb();
  return db.get('audioBlobs', key);
}

export async function markChapterSynthesized(
  chapterId: string,
  voiceId: NarratorVoiceId,
  durationMs: number,
  audioSizeBytes: number,
): Promise<void> {
  const db = await getDb();
  const ch = await db.get('chapters', chapterId);
  if (!ch) return;
  ch.isSynthesized = true;
  ch.synthesizedVoice = voiceId;
  ch.synthesizedDurationMs = durationMs;
  ch.audioSizeBytes = audioSizeBytes;
  await db.put('chapters', ch);
}

export async function clearBookAudioCache(bookId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['audioBlobs', 'chunks', 'chapters'], 'readwrite');

  const audioKeys = await tx.objectStore('audioBlobs').index('by-book').getAllKeys(bookId);
  for (const key of audioKeys) {
    await tx.objectStore('audioBlobs').delete(key);
  }

  const chunkKeys = await tx.objectStore('chunks').index('by-book').getAllKeys(bookId);
  for (const key of chunkKeys) {
    await tx.objectStore('chunks').delete(key);
  }

  const chapters = await tx.objectStore('chapters').index('by-book').getAll(bookId);
  for (const ch of chapters) {
    ch.isSynthesized = false;
    ch.synthesizedVoice = undefined;
    ch.synthesizedDurationMs = 0;
    ch.audioSizeBytes = 0;
    await tx.objectStore('chapters').put(ch);
  }

  await tx.done;
}

export async function deleteBookCompletely(bookId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(
    ['books', 'epubFiles', 'covers', 'chapters', 'chunks', 'audioBlobs'],
    'readwrite',
  );

  await tx.objectStore('books').delete(bookId);
  await tx.objectStore('epubFiles').delete(bookId);
  await tx.objectStore('covers').delete(bookId);

  const chapterKeys = await tx.objectStore('chapters').index('by-book').getAllKeys(bookId);
  for (const key of chapterKeys) {
    await tx.objectStore('chapters').delete(key);
  }

  const chunkKeys = await tx.objectStore('chunks').index('by-book').getAllKeys(bookId);
  for (const key of chunkKeys) {
    await tx.objectStore('chunks').delete(key);
  }

  const audioKeys = await tx.objectStore('audioBlobs').index('by-book').getAllKeys(bookId);
  for (const key of audioKeys) {
    await tx.objectStore('audioBlobs').delete(key);
  }

  await tx.done;
}

export async function getUserPreferences(): Promise<UserPreferences> {
  const db = await getDb();
  const stored = await db.get('settings', 'preferences');
  return stored ? { ...DEFAULT_USER_PREFERENCES, ...stored } : { ...DEFAULT_USER_PREFERENCES };
}

export async function saveUserPreferences(prefs: UserPreferences): Promise<void> {
  const db = await getDb();
  await db.put('settings', prefs, 'preferences');
}

export interface LibraryBackupPayload {
  version: 1;
  exportedAt: number;
  preferences: UserPreferences;
  books: Array<{
    book: Book;
    epubBase64: string;
  }>;
}

/**
 * Límites de la copia de seguridad. El formato v1 es un único JSON con cada
 * EPUB en base64, así que exportar/restaurar carga el JSON entero en memoria
 * por diseño; estos topes acotan ese pico y rechazan archivos manipulados
 * antes de tocar la biblioteca:
 *
 * - `maxJsonChars`: tamaño total del texto JSON (512 M caracteres).
 * - `maxBooks`: libros por copia.
 * - `maxEpubBase64Chars`: base64 de un EPUB, derivado del límite de
 *   importación de EPUB (100 MiB -> ~140 M caracteres base64).
 * - El resto acota cadenas y números de cada libro/preferencia (ver
 *   `validateLibraryBackup`).
 *
 * La decodificación base64 se hace por bloques sobre el Uint8Array final, sin
 * crear además la cadena binaria completa del EPUB.
 */
export const LIBRARY_BACKUP_LIMITS = {
  maxJsonChars: 512 * 1024 * 1024,
  maxBooks: 500,
  maxEpubBase64Chars: Math.ceil(EPUB_IMPORT_LIMITS.maxFileBytes / 3) * 4,
  maxTitleChars: 1000,
  maxAuthorChars: 1000,
  maxDescriptionChars: 20_000,
  maxFileNameChars: 512,
  maxLastPositionMs: 7 * 24 * 60 * 60 * 1000,
  minPlaybackSpeed: 0.5,
  maxPlaybackSpeed: 3,
} as const;

export async function exportLibraryBackup(): Promise<Blob> {
  const db = await getDb();
  const books = await getAllBooks();
  const preferences = await getUserPreferences();
  const payload: LibraryBackupPayload = {
    version: 1,
    exportedAt: Date.now(),
    preferences,
    books: [],
  };

  for (const book of books) {
    const epub = await db.get('epubFiles', book.id);
    if (!epub) continue;
    payload.books.push({
      book,
      epubBase64: uint8ToBase64(epub.bytes),
    });
  }

  return new Blob([JSON.stringify(payload)], { type: 'application/json' });
}

function backupError(detail: string): Error {
  return new Error(`Archivo de copia de seguridad no válido: ${detail}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  value: unknown,
  field: string,
  maxChars: number,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): string {
  if (
    typeof value !== 'string' ||
    value.length > maxChars ||
    (!allowEmpty && value.trim().length === 0)
  ) {
    throw backupError(`el campo «${field}» no es un texto válido.`);
  }
  return value;
}

function requireFiniteNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    throw backupError(`el campo «${field}» no es un número válido.`);
  }
  return value;
}

function requireInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  const num = requireFiniteNumber(value, field, min, max);
  if (!Number.isInteger(num)) {
    throw backupError(`el campo «${field}» no es un número entero válido.`);
  }
  return num;
}

function requireVoice(value: unknown, field: string): NarratorVoiceId {
  if (value !== 'MALE' && value !== 'FEMALE') {
    throw backupError(`el campo «${field}» no es una voz válida.`);
  }
  return value;
}

function validateBackupPreferences(value: unknown): UserPreferences {
  if (value === undefined) return { ...DEFAULT_USER_PREFERENCES };
  if (!isPlainObject(value)) {
    throw backupError('las preferencias no son válidas.');
  }
  const themeMode = value.themeMode ?? DEFAULT_USER_PREFERENCES.themeMode;
  if (themeMode !== 'system' && themeMode !== 'light' && themeMode !== 'dark') {
    throw backupError('el tema de las preferencias no es válido.');
  }
  return {
    themeMode,
    readerFontSizeSp: requireFiniteNumber(
      value.readerFontSizeSp ?? DEFAULT_USER_PREFERENCES.readerFontSizeSp,
      'readerFontSizeSp',
      10,
      40,
    ),
    defaultVoice: requireVoice(
      value.defaultVoice ?? DEFAULT_USER_PREFERENCES.defaultVoice,
      'defaultVoice',
    ),
    defaultPlaybackSpeed: requireFiniteNumber(
      value.defaultPlaybackSpeed ?? DEFAULT_USER_PREFERENCES.defaultPlaybackSpeed,
      'defaultPlaybackSpeed',
      LIBRARY_BACKUP_LIMITS.minPlaybackSpeed,
      LIBRARY_BACKUP_LIMITS.maxPlaybackSpeed,
    ),
  };
}

interface ValidatedBackupBook {
  fileName: string;
  preferredVoice: NarratorVoiceId;
  lastChapterIndex: number;
  lastPositionMs: number;
  playbackSpeed: number;
  epubBase64: string;
}

function validateBackupBook(value: unknown, index: number): ValidatedBackupBook {
  const where = `el libro ${index + 1}`;
  if (!isPlainObject(value) || !isPlainObject(value.book)) {
    throw backupError(`${where} no tiene el formato esperado.`);
  }
  const book = value.book;

  requireString(book.id, 'id', 200);
  const title = requireString(book.title, 'title', LIBRARY_BACKUP_LIMITS.maxTitleChars);
  requireString(book.author, 'author', LIBRARY_BACKUP_LIMITS.maxAuthorChars, {
    allowEmpty: true,
  });
  requireString(book.language, 'language', 35, { allowEmpty: true });
  requireString(book.description, 'description', LIBRARY_BACKUP_LIMITS.maxDescriptionChars, {
    allowEmpty: true,
  });
  const sha256 = requireString(book.sha256, 'sha256', 64);
  if (!/^[0-9a-f]{16,64}$/i.test(sha256)) {
    throw backupError(`la huella de ${where} no es válida.`);
  }
  const fileName = requireString(
    book.fileName,
    'fileName',
    LIBRARY_BACKUP_LIMITS.maxFileNameChars,
    { allowEmpty: true },
  );
  requireFiniteNumber(book.fileSizeBytes, 'fileSizeBytes', 0, EPUB_IMPORT_LIMITS.maxFileBytes);
  requireInteger(book.chapterCount, 'chapterCount', 0, EPUB_IMPORT_LIMITS.maxChapters);
  requireInteger(
    book.totalCharCount,
    'totalCharCount',
    0,
    EPUB_IMPORT_LIMITS.maxTotalNarratableChars,
  );
  requireFiniteNumber(book.estimatedDurationMs, 'estimatedDurationMs', 0, Number.MAX_SAFE_INTEGER);
  if (typeof book.hasCover !== 'boolean') {
    throw backupError(`el campo «hasCover» de ${where} no es válido.`);
  }
  if (book.coverMimeType !== undefined) {
    requireString(book.coverMimeType, 'coverMimeType', 128, { allowEmpty: true });
  }
  if (
    book.status !== undefined &&
    book.status !== 'IMPORTED' &&
    book.status !== 'READY' &&
    book.status !== 'ERROR'
  ) {
    throw backupError(`el estado de ${where} no es válido.`);
  }
  requireFiniteNumber(book.createdAt, 'createdAt', 0, Number.MAX_SAFE_INTEGER);
  requireFiniteNumber(book.updatedAt, 'updatedAt', 0, Number.MAX_SAFE_INTEGER);

  const epubBase64 = value.epubBase64;
  if (
    typeof epubBase64 !== 'string' ||
    epubBase64.length === 0 ||
    epubBase64.length > LIBRARY_BACKUP_LIMITS.maxEpubBase64Chars ||
    epubBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(epubBase64)
  ) {
    throw backupError(`el EPUB de ${where} no está en base64 válido o es demasiado grande.`);
  }

  return {
    fileName: fileName || `${title}.epub`,
    preferredVoice: requireVoice(book.preferredVoice, 'preferredVoice'),
    lastChapterIndex: requireInteger(
      book.lastChapterIndex,
      'lastChapterIndex',
      0,
      EPUB_IMPORT_LIMITS.maxChapters,
    ),
    lastPositionMs: requireFiniteNumber(
      book.lastPositionMs,
      'lastPositionMs',
      0,
      LIBRARY_BACKUP_LIMITS.maxLastPositionMs,
    ),
    playbackSpeed: requireFiniteNumber(
      book.playbackSpeed,
      'playbackSpeed',
      LIBRARY_BACKUP_LIMITS.minPlaybackSpeed,
      LIBRARY_BACKUP_LIMITS.maxPlaybackSpeed,
    ),
    epubBase64,
  };
}

/**
 * Valida la copia entera (tipos, rangos, tamaños y base64) ANTES de escribir
 * nada: una copia inválida no deja la biblioteca a medio restaurar.
 */
function validateLibraryBackup(jsonText: string): {
  preferences: UserPreferences;
  books: ValidatedBackupBook[];
} {
  if (typeof jsonText !== 'string' || jsonText.length === 0) {
    throw backupError('el archivo está vacío.');
  }
  if (jsonText.length > LIBRARY_BACKUP_LIMITS.maxJsonChars) {
    throw backupError('el archivo es demasiado grande.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw backupError('no es un archivo JSON válido.');
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.books)) {
    throw backupError('la versión o la lista de libros no son válidas.');
  }
  requireFiniteNumber(parsed.exportedAt, 'exportedAt', 0, Number.MAX_SAFE_INTEGER);
  if (parsed.books.length > LIBRARY_BACKUP_LIMITS.maxBooks) {
    throw backupError('contiene demasiados libros.');
  }
  return {
    preferences: validateBackupPreferences(parsed.preferences),
    books: parsed.books.map((item, index) => validateBackupBook(item, index)),
  };
}

export async function restoreLibraryBackup(
  jsonText: string,
): Promise<{ imported: number; skippedDuplicates: number }> {
  const { preferences, books } = validateLibraryBackup(jsonText);

  await saveUserPreferences(preferences);

  let imported = 0;
  let skippedDuplicates = 0;

  for (const item of books) {
    const epubBytes = base64ToUint8(item.epubBase64);
    const res = await importEpubToLibrary(epubBytes, item.fileName, item.preferredVoice);
    if (res.isDuplicate) {
      skippedDuplicates++;
    } else {
      imported++;
    }
    // Tanto si es nuevo como si ya existía, la copia manda sobre el progreso,
    // la voz y la velocidad guardados (antes el duplicado se ignoraba).
    const clampedChapterIndex = Math.min(
      item.lastChapterIndex,
      Math.max(0, res.book.chapterCount - 1),
    );
    await updateBookPreferredVoice(res.book.id, item.preferredVoice);
    await updateBookProgress(
      res.book.id,
      clampedChapterIndex,
      item.lastPositionMs,
      item.playbackSpeed,
    );
  }

  return { imported, skippedDuplicates };
}

function uint8ToBase64(bytes: Uint8Array): string {
  // Por bloques múltiplos de 3 para no crear la cadena binaria completa.
  const parts: string[] = [];
  const chunkSize = 0x8000 - (0x8000 % 3);
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    let binary = '';
    for (let j = 0; j < sub.byteLength; j++) {
      binary += String.fromCharCode(sub[j]);
    }
    parts.push(btoa(binary));
  }
  return parts.join('');
}

function base64ToUint8(base64: string): Uint8Array {
  // Decodifica por bloques de 4 caracteres directamente sobre el destino,
  // sin materializar la cadena binaria completa que devolvería atob().
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((base64.length / 4) * 3 - padding);
  const blockChars = 4 * 8192;
  let offset = 0;
  for (let i = 0; i < base64.length; i += blockChars) {
    const binary = atob(base64.slice(i, i + blockChars));
    for (let j = 0; j < binary.length; j++) {
      bytes[offset++] = binary.charCodeAt(j);
    }
  }
  return bytes;
}
