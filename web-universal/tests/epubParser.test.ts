import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  EPUB_IMPORT_LIMITS,
  EpubParseError,
  parseEpubFile,
} from '../src/epub/epubParser';

async function buildSampleEpub(options?: {
  withDrm?: boolean;
  coverBytes?: Uint8Array;
  extraEntry?: { name: string; content: string };
}): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );

  if (options?.withDrm) {
    zip.file(
      'META-INF/encryption.xml',
      `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"/>
      </encryption>`,
    );
  }

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>El Quijote de Prueba</dc:title>
    <dc:creator>Miguel de Cervantes</dc:creator>
    <dc:language>es</dc:language>
    <dc:description>Edición de prueba local.</dc:description>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <nav>
    <ol>
      <li><a href="ch1.xhtml">Capítulo I: Del hidalgo</a></li>
      <li><a href="ch2.xhtml">Capítulo II: Primera salida</a></li>
    </ol>
  </nav>
</body>
</html>`,
  );

  if (options?.coverBytes) {
    zip.file('OEBPS/cover.jpg', options.coverBytes, { compression: 'STORE' });
  } else {
    zip.file('OEBPS/cover.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  }
  if (options?.extraEntry) {
    zip.file(options.extraEntry.name, options.extraEntry.content);
  }

  zip.file(
    'OEBPS/ch1.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>Capítulo I</h1>
      <p>En un lugar de la Mancha, de cuyo nombre no quiero acordarme, no ha mucho tiempo que vivía un hidalgo.</p>
    </body></html>`,
  );

  zip.file(
    'OEBPS/ch2.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>Capítulo II</h1>
      <p>Hechas, pues, estas prevenciones, no quiso aguardar más tiempo a poner en efecto su pensamiento.</p>
    </body></html>`,
  );

  return zip.generateAsync({ type: 'uint8array' });
}

/**
 * Reescribe el tamaño descomprimido DECLARADO de una entrada en las cabeceras
 * local y central del ZIP, sin tocar los datos: simula una zip-bomb cuyo
 * directorio central anuncia una expansión enorme.
 */
function patchDeclaredUncompressedSize(
  zipBytes: Uint8Array,
  entryName: string,
  declaredSize: number,
): Uint8Array {
  const patched = new Uint8Array(zipBytes);
  const view = new DataView(patched.buffer);
  const decoder = new TextDecoder();
  let patchedCount = 0;
  for (let i = 0; i + 50 <= patched.byteLength; i++) {
    const signature = view.getUint32(i, true);
    // Cabecera local PK\x03\x04: tamaño descomprimido en +22, nombre en +30.
    // Directorio central PK\x01\x02: tamaño descomprimido en +24, nombre en +46.
    const layouts = [
      { signature: 0x04034b50, sizeOffset: 22, nameLenOffset: 26, extraLenOffset: 28, nameOffset: 30 },
      { signature: 0x02014b50, sizeOffset: 24, nameLenOffset: 28, extraLenOffset: 30, nameOffset: 46 },
    ];
    for (const layout of layouts) {
      if (signature !== layout.signature) continue;
      const nameLength = view.getUint16(i + layout.nameLenOffset, true);
      const name = decoder.decode(
        patched.subarray(i + layout.nameOffset, i + layout.nameOffset + nameLength),
      );
      if (name === entryName) {
        view.setUint32(i + layout.sizeOffset, declaredSize, true);
        patchedCount++;
      }
    }
  }
  if (patchedCount === 0) throw new Error(`Entrada no encontrada en el ZIP: ${entryName}`);
  return patched;
}

describe('EPUB local parser', () => {
  it('parses metadata, cover, TOC titles, chapters, and deterministic SHA-256', async () => {
    const epubBytes = await buildSampleEpub();
    const parsed = await parseEpubFile(epubBytes, 'quijote.epub');

    expect(parsed.title).toBe('El Quijote de Prueba');
    expect(parsed.author).toBe('Miguel de Cervantes');
    expect(parsed.language).toBe('es');
    expect(parsed.coverBytes).not.toBeNull();
    expect(parsed.coverBytes?.byteLength).toBe(6);
    expect(parsed.chapters).toHaveLength(2);
    expect(parsed.chapters[0].title).toBe('Capítulo I: Del hidalgo');
    expect(parsed.chapters[1].title).toBe('Capítulo II: Primera salida');
    expect(parsed.chapters[0].textContent).toContain('En un lugar de la Mancha');
    expect(parsed.sha256.length).toBeGreaterThanOrEqual(16);

    const parsedAgain = await parseEpubFile(epubBytes, 'quijote.epub');
    expect(parsedAgain.sha256).toBe(parsed.sha256);
  });

  it('rejects DRM-protected EPUB files clearly', async () => {
    const drmEpub = await buildSampleEpub({ withDrm: true });
    await expect(parseEpubFile(drmEpub, 'drm.epub')).rejects.toThrow(EpubParseError);
  });
  it('exposes generous import limits for legitimate illustrated books', () => {
    // Decenas de MB deben caber: el tope no puede ser de libro de texto plano.
    expect(EPUB_IMPORT_LIMITS.maxFileBytes).toBeGreaterThanOrEqual(50 * 1024 * 1024);
    expect(EPUB_IMPORT_LIMITS.maxTotalUncompressedBytes).toBeGreaterThan(
      EPUB_IMPORT_LIMITS.maxFileBytes,
    );
    expect(EPUB_IMPORT_LIMITS.maxCoverBytes).toBeGreaterThanOrEqual(10 * 1024 * 1024);
  });

  it('rejects a text entry whose declared uncompressed size is enormous, before decompressing', async () => {
    const epubBytes = await buildSampleEpub();
    const bomb = patchDeclaredUncompressedSize(
      epubBytes,
      'OEBPS/ch1.xhtml',
      EPUB_IMPORT_LIMITS.maxTextEntryBytes + 1,
    );
    await expect(parseEpubFile(bomb, 'bomba.epub')).rejects.toThrow(EpubParseError);
    await expect(parseEpubFile(bomb, 'bomba.epub')).rejects.toThrow(/demasiado grande/);
  });

  it('rejects a suspicious compression ratio declared in the central directory', async () => {
    const epubBytes = await buildSampleEpub({
      extraEntry: { name: 'OEBPS/datos.bin', content: 'x'.repeat(64) },
    });
    // 20 MiB declarados desde unos pocos bytes comprimidos: ratio >> 100:1,
    // sin superar el total ni ser una entrada de texto relevante.
    const bomb = patchDeclaredUncompressedSize(
      epubBytes,
      'OEBPS/datos.bin',
      20 * 1024 * 1024,
    );
    await expect(parseEpubFile(bomb, 'bomba.epub')).rejects.toThrow(
      /compresión anormalmente alta/,
    );
  });

  it('skips an oversized cover instead of rejecting the whole book', async () => {
    const coverBytes = new Uint8Array(EPUB_IMPORT_LIMITS.maxCoverBytes + 1024);
    for (let i = 0; i < coverBytes.byteLength; i++) coverBytes[i] = i % 251;
    const epubBytes = await buildSampleEpub({ coverBytes });
    const parsed = await parseEpubFile(epubBytes, 'portada-grande.epub');
    expect(parsed.coverBytes).toBeNull();
    expect(parsed.chapters).toHaveLength(2);
  });

});
