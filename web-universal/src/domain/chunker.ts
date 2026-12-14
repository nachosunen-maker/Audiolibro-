/**
 * Fragmentación determinista de capítulos en bloques narrables.
 * Réplica fiel de ChapterTextChunker.kt de Android, con la opción de un
 * primer fragmento corto para que la primera escucha arranque antes
 * (diseño web universal: primer fragmento de 250-300 caracteres, resto 900).
 */

export const DEFAULT_MAX_CHARS_PER_CHUNK = 900;

/** Tamaño objetivo del primer fragmento cuando se pide arranque rápido. */
export const FIRST_CHUNK_MAX_CHARS = 280;

export interface TextChunkSlice {
  index: number;
  text: string;
  charCount: number;
}

export interface SplitChapterOptions {
  /**
   * Si se indica, el primer fragmento no supera este tamaño (se acota a
   * 180..maxCharsPerChunk) y el resto usa `maxCharsPerChunk`. Sin esta
   * opción se conserva el comportamiento histórico (todos a 900).
   */
  firstChunkMaxChars?: number;
}

/**
 * Divide un capítulo en fragmentos naturales respetando párrafos, oraciones y límites
 * de longitud para mantener latencia inicial baja y prosodia natural en Piper VITS.
 */
export function splitChapterIntoChunks(
  rawText: string,
  maxCharsPerChunk: number = DEFAULT_MAX_CHARS_PER_CHUNK,
  options?: SplitChapterOptions,
): TextChunkSlice[] {
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!normalized) return [];

  const maxChars = Math.max(180, maxCharsPerChunk);
  const firstMaxChars =
    options?.firstChunkMaxChars !== undefined
      ? Math.min(maxChars, Math.max(180, Math.floor(options.firstChunkMaxChars)))
      : maxChars;

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);

  const chunks: string[] = [];
  let current = '';

  // El límite vigente depende de si ya se emitió el primer fragmento:
  // mientras se construye el primero manda firstMaxChars; después, maxChars.
  const currentLimit = () => (chunks.length === 0 ? firstMaxChars : maxChars);

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      chunks.push(trimmed);
    }
    current = '';
  };

  const appendLongSentence = (sentence: string): void => {
    // La primera subpieza respeta el límite del primer fragmento si aún no
    // se emitió ninguno; el resto usa el límite normal.
    const subSlices = splitLongSentenceByWords(sentence, currentLimit, maxChars);
    for (const sub of subSlices) {
      chunks.push(sub);
    }
  };

  const appendParagraphBySentences = (paragraph: string): void => {
    // Párrafo largo: dividir por oraciones conservando puntuación final.
    const sentences = splitIntoSentences(paragraph);
    for (const sentence of sentences) {
      if (sentence.length <= currentLimit()) {
        if (!current) {
          current = sentence;
        } else if (current.length + 1 + sentence.length <= currentLimit()) {
          current = `${current} ${sentence}`;
        } else {
          flushCurrent();
          // Tras vaciar, el límite puede haber crecido (primer fragmento ya
          // emitido); si la oración aún no cabe, se trocea por palabras.
          if (sentence.length <= currentLimit()) {
            current = sentence;
          } else {
            appendLongSentence(sentence);
          }
        }
      } else {
        flushCurrent();
        appendLongSentence(sentence);
      }
    }
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length <= currentLimit()) {
      if (!current) {
        current = paragraph;
      } else if (current.length + 2 + paragraph.length <= currentLimit()) {
        current = `${current}\n\n${paragraph}`;
      } else {
        flushCurrent();
        if (paragraph.length <= currentLimit()) {
          current = paragraph;
        } else {
          appendParagraphBySentences(paragraph);
        }
      }
      continue;
    }

    appendParagraphBySentences(paragraph);
  }

  flushCurrent();

  return chunks.map((text, index) => ({
    index,
    text,
    charCount: text.length,
  }));
}

function splitIntoSentences(paragraph: string): string[] {
  const matches = paragraph.match(/[^.!?…]+[.!?…]+["»”)]*|[^.!?…]+$/g);
  if (!matches) return [paragraph];
  return matches.map((s) => s.trim()).filter((s) => s.length > 0);
}

function splitLongSentenceByWords(
  sentence: string,
  firstLimit: () => number,
  maxChars: number,
): string[] {
  const words = sentence.split(/\s+/).filter(Boolean);
  const result: string[] = [];
  let buffer = '';

  // La primera pieza usa el límite vigente al empezar (corto si es el primer
  // fragmento del capítulo); las siguientes, el límite normal.
  const limitForPiece = () => (result.length === 0 ? firstLimit() : maxChars);

  for (const word of words) {
    if (word.length > limitForPiece()) {
      if (buffer) {
        result.push(buffer);
        buffer = '';
      }
      // Palabra más larga que el límite: se corta por caracteres respetando
      // el límite corto solo en la primera pieza.
      let rest = word;
      while (rest.length > limitForPiece()) {
        const limit = limitForPiece();
        result.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      buffer = rest;
      continue;
    }

    if (!buffer) {
      buffer = word;
    } else if (buffer.length + 1 + word.length <= limitForPiece()) {
      buffer = `${buffer} ${word}`;
    } else {
      result.push(buffer);
      buffer = word;
    }
  }

  if (buffer) {
    result.push(buffer);
  }
  return result;
}
