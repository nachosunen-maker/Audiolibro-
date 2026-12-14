import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(__dirname, '..');

// Rutas versionadas e inmutables (fase 2): el runtime se sirve
// desde /wasm/v2/ y /assets/models/v2/ con Cache-Control immutable.
// Si el motor o el modelo cambian, se sube la versión del
// directorio (v3, ...) en vez de reutilizar la URL.
const wasmRoot = resolve(webRoot, 'public/wasm');
const wasmDest = resolve(webRoot, 'public/wasm/v2');
const modelsRoot = resolve(webRoot, 'public/assets/models');
const modelsDest = resolve(webRoot, 'public/assets/models/v2');

const MODEL_ARCHIVE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_ES-sharvard-medium.tar.bz2';
const EXPECTED_ARCHIVE_SHA256 =
  'b30a7a83df0518f0ee1c7039506648cade99f1f9b498fc49ed2ced2e2536bb5a';
const EXPECTED_ONNX_SHA256 =
  'b1281e1c9d9ddd2c4c509d85b97f75ac70d28dfc0fc784c6699af7ec21866417';
const EXPECTED_ONNX_SIZE_BYTES = 76_682_531;

const ONNX_FILENAME = 'es_ES-sharvard-medium.onnx';
const CONFIG_FILENAME = 'es_ES-sharvard-medium.onnx.json';

// Solo la variante WASM que usa el worker (proveedor `wasm`).
// La variante JSEP (WebGPU, ~29 MB) no se copia: nadie la pide y
// duplicaba el paquete. Vite tampoco la emite gracias a la
// condición `onnxruntime-web-use-extern-wasm` (vite.config.ts).
const WASM_COPIES = [
  ['node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.js', 'piper_phonemize.js'],
  ['node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.wasm', 'piper_phonemize.wasm'],
  ['node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.data', 'piper_phonemize.data'],
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.mjs'],
  ['node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.wasm'],
];

// Binarios propios (iconos, imagen y fuentes) versionados como
// texto base64 en assets-src/: la herramienta de subida del
// repositorio solo acepta UTF-8. sync-assets los decodifica a su
// ruta pública exacta y verifica el SHA-256 del original.
const BASE64_ASSETS = [
  [
    'assets-src/apple-touch-icon.png.b64',
    'public/assets/apple-touch-icon.png',
    'a2563f04c457ddbdc246842ec927249a4e4d0a5c929ef2f5f1cb358287939299',
  ],
  [
    'assets-src/icon-192.png.b64',
    'public/assets/icon-192.png',
    '08b8efe03b85b16a416dc2852d3bccf84452744e9c44307de1bc9d12322c8097',
  ],
  [
    'assets-src/icon-512.png.b64',
    'public/assets/icon-512.png',
    'cbf2771f1eeb17520a2c2192626c7c2de7e40c52c28a66a99ca9d422d3ae2637',
  ],
  [
    'assets-src/img_empty_library.jpg.b64',
    'public/assets/img_empty_library.jpg',
    'fc8491a8d839e19f2b50182465f2454db36fd310f22324ac443ead0041f937f2',
  ],
  [
    'assets-src/lora.ttf.b64',
    'public/assets/fonts/lora.ttf',
    '76aed5c1cd113d023a0392348a923ac9d18923d7c20feb8373329e809952a6af',
  ],
  [
    'assets-src/plus_jakarta_sans.ttf.b64',
    'public/assets/fonts/plus_jakarta_sans.ttf',
    '3632e5fe3fbece3917f7347ba91fbb6fa06d120af55b387f1e2067c170f92faf',
  ],
];

function syncBase64Assets() {
  for (const [relSrc, relDest, expectedSha256] of BASE64_ASSETS) {
    const src = resolve(webRoot, relSrc);
    const dest = resolve(webRoot, relDest);
    const encoded = readFileSync(src, 'utf8').replace(/\s+/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Integridad SHA-256 inválida para ${relSrc}. Esperado: ${expectedSha256}, obtenido: ${actualSha256}`,
      );
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
  }
  console.log(
    '[sync-runtime-assets] Iconos, imagen y fuentes decodificados desde assets-src/*.b64 (SHA-256 OK).',
  );
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolvePromise);
    stream.on('error', rejectPromise);
  });
  return hash.digest('hex');
}

async function isValidLocalOnnx(filePath) {
  if (!existsSync(filePath)) return false;
  const stats = statSync(filePath);
  if (stats.size !== EXPECTED_ONNX_SIZE_BYTES) return false;
  const actualSha = await sha256File(filePath);
  return actualSha === EXPECTED_ONNX_SHA256;
}

/**
 * Borra copias obsoletas del runtime: todo lo que haya en
 * public/wasm fuera de v2/ (rutas sin versionar y la variante
 * JSEP) y cualquier archivo inesperado dentro de v2/. Así una
 * copia local antigua no acaba duplicada en dist/.
 * public/wasm está ignorado por git: es territorio de este script.
 */
function pruneObsoleteWasmAssets() {
  if (!existsSync(wasmRoot)) return;
  const expected = new Set(WASM_COPIES.map(([, fileName]) => fileName));

  for (const entry of readdirSync(wasmRoot, { withFileTypes: true })) {
    const entryPath = resolve(wasmRoot, entry.name);
    if (entry.name !== 'v2' || !entry.isDirectory()) {
      rmSync(entryPath, { recursive: true, force: true });
      console.log(`[sync-runtime-assets] Obsoleto eliminado: public/wasm/${entry.name}`);
    }
  }

  if (existsSync(wasmDest)) {
    for (const entry of readdirSync(wasmDest, { withFileTypes: true })) {
      if (!expected.has(entry.name)) {
        rmSync(resolve(wasmDest, entry.name), { recursive: true, force: true });
        console.log(
          `[sync-runtime-assets] Obsoleto eliminado: public/wasm/v2/${entry.name}`,
        );
      }
    }
  }
}

function syncWasmAssets() {
  pruneObsoleteWasmAssets();
  mkdirSync(wasmDest, { recursive: true });

  for (const [relSrc, fileName] of WASM_COPIES) {
    const src = resolve(webRoot, relSrc);
    const dest = resolve(wasmDest, fileName);
    if (existsSync(src)) {
      copyFileSync(src, dest);
    } else if (!existsSync(dest)) {
      throw new Error(`Falta recurso WASM obligatorio: ${src}`);
    }
  }
}

/**
 * Borra el modelo/config de la ruta antigua sin versionar
 * (public/assets/models/*.onnx[.json]) una vez que la copia
 * válida vive en v2/, para que no se duplique en dist/.
 */
function pruneLegacyModelAssets() {
  for (const fileName of [ONNX_FILENAME, CONFIG_FILENAME]) {
    const legacyPath = resolve(modelsRoot, fileName);
    if (existsSync(legacyPath)) {
      rmSync(legacyPath, { force: true });
      console.log(
        `[sync-runtime-assets] Obsoleto eliminado: public/assets/models/${fileName}`,
      );
    }
  }
}

async function ensureOfficialPiperModel() {
  mkdirSync(modelsDest, { recursive: true });

  const onnxDest = resolve(modelsDest, ONNX_FILENAME);
  const configDest = resolve(modelsDest, CONFIG_FILENAME);
  const legacyOnnx = resolve(modelsRoot, ONNX_FILENAME);
  const legacyConfig = resolve(modelsRoot, CONFIG_FILENAME);

  // Migración desde la ruta sin versionar: reutilizar la copia
  // local ya verificada en vez de volver a descargar 76,7 MB.
  if (!(await isValidLocalOnnx(onnxDest)) && (await isValidLocalOnnx(legacyOnnx))) {
    copyFileSync(legacyOnnx, onnxDest);
    console.log(
      '[sync-runtime-assets] Modelo Piper migrado a public/assets/models/v2/ desde la ruta antigua.',
    );
  }
  if (!existsSync(configDest) && existsSync(legacyConfig)) {
    copyFileSync(legacyConfig, configDest);
  }

  if ((await isValidLocalOnnx(onnxDest)) && existsSync(configDest)) {
    pruneLegacyModelAssets();
    console.log(
      `[sync-runtime-assets] Modelo Piper ONNX ya verificado en v2/ (${EXPECTED_ONNX_SIZE_BYTES} bytes, SHA-256 OK). Se omite la descarga.`,
    );
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'audiolibreame-piper-'));
  const archivePath = join(workDir, 'vits-piper-es_ES-sharvard-medium.tar.bz2');

  try {
    console.log(`[sync-runtime-assets] Descargando archivo oficial de Piper: ${MODEL_ARCHIVE_URL}`);
    const response = await fetch(MODEL_ARCHIVE_URL, {
      redirect: 'follow',
      headers: { 'User-Agent': 'AudioLibreaMe-Web-Build' },
    });

    if (!response.ok || !response.body) {
      throw new Error(
        `Error al descargar el archivo oficial de Piper (HTTP ${response.status} ${response.statusText}).`,
      );
    }

    await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));

    const archiveSha256 = await sha256File(archivePath);
    if (archiveSha256 !== EXPECTED_ARCHIVE_SHA256) {
      throw new Error(
        `Integridad SHA-256 inválida para el archivo comprimido. Esperado: ${EXPECTED_ARCHIVE_SHA256}, obtenido: ${archiveSha256}`,
      );
    }
    console.log(`[sync-runtime-assets] SHA-256 del archivo comprimido verificado (${archiveSha256}).`);

    // Extraer únicamente el modelo ONNX y su JSON usando tarfile (r:bz2) de Python 3 (disponible en Ubuntu runner y contenedores mínimos sin binario bzip2)
    const archivePrefix = 'vits-piper-es_ES-sharvard-medium';
    const pyExtract = [
      'import sys, tarfile',
      'archive, dest, prefix, onnx_name, cfg_name = sys.argv[1:6]',
      'targets = {f"{prefix}/{onnx_name}", f"{prefix}/{cfg_name}"}',
      'with tarfile.open(archive, "r:bz2") as tf:',
      '    members = [m for m in tf.getmembers() if m.name in targets]',
      '    if len(members) != len(targets):',
      '        raise RuntimeError(f"Faltan archivos esperados en el tar.bz2: {sorted(targets)}")',
      '    tf.extractall(dest, members=members)',
    ].join('\n');

    execFileSync(
      'python3',
      ['-c', pyExtract, archivePath, workDir, archivePrefix, ONNX_FILENAME, CONFIG_FILENAME],
      { stdio: 'pipe' },
    );

    const extractedOnnx = join(workDir, archivePrefix, ONNX_FILENAME);
    const extractedConfig = join(workDir, archivePrefix, CONFIG_FILENAME);

    if (!existsSync(extractedOnnx) || !existsSync(extractedConfig)) {
      throw new Error(
        'La extracción del archivo oficial no generó es_ES-sharvard-medium.onnx y es_ES-sharvard-medium.onnx.json.',
      );
    }

    const onnxSize = statSync(extractedOnnx).size;
    if (onnxSize !== EXPECTED_ONNX_SIZE_BYTES) {
      throw new Error(
        `Tamaño inválido para ${ONNX_FILENAME}. Esperado: ${EXPECTED_ONNX_SIZE_BYTES} bytes, obtenido: ${onnxSize} bytes.`,
      );
    }

    const onnxSha256 = await sha256File(extractedOnnx);
    if (onnxSha256 !== EXPECTED_ONNX_SHA256) {
      throw new Error(
        `Integridad SHA-256 inválida para ${ONNX_FILENAME}. Esperado: ${EXPECTED_ONNX_SHA256}, obtenido: ${onnxSha256}`,
      );
    }

    copyFileSync(extractedOnnx, onnxDest);
    copyFileSync(extractedConfig, configDest);
    pruneLegacyModelAssets();

    console.log(
      `[sync-runtime-assets] Modelo Piper ONNX y JSON verificados y copiados a v2/ (${onnxSize} bytes, SHA-256 ${onnxSha256}).`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  syncBase64Assets();
  syncWasmAssets();
  await ensureOfficialPiperModel();
  console.log(
    '[sync-runtime-assets] Recursos WASM (public/wasm/v2/) y modelo Piper (public/assets/models/v2/) listos.',
  );
}

main().catch((err) => {
  console.error('[sync-runtime-assets] ERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});
