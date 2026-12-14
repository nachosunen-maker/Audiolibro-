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

// Rutas versionadas e inmutables: el runtime se sirve desde
// /wasm/v2/ y cada modelo desde su directorio versionado
// (/assets/models/v2/ sharvard femenina, /assets/models/v3/ davefx
// masculina) con Cache-Control immutable. Si un modelo cambia, se
// sube la versión de su directorio en vez de reutilizar la URL.
const wasmRoot = resolve(webRoot, 'public/wasm');
const wasmDest = resolve(webRoot, 'public/wasm/v2');
const modelsRoot = resolve(webRoot, 'public/assets/models');

// Un modelo Piper por voz, desde los archivos oficiales de
// sherpa-onnx (tts-models), con SHA-256 fijado de archivo y ONNX.
// Los .onnx no se versionan en git (ver .gitignore): se descargan y
// verifican aquí, y en el navegador solo se baja el de la voz usada.
const PIPER_MODELS = [
  {
    voice: 'FEMALE (sharvard, locutora 1)',
    destDir: 'public/assets/models/v2',
    archiveUrl:
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_ES-sharvard-medium.tar.bz2',
    archivePrefix: 'vits-piper-es_ES-sharvard-medium',
    archiveSha256:
      'b30a7a83df0518f0ee1c7039506648cade99f1f9b498fc49ed2ced2e2536bb5a',
    onnxFilename: 'es_ES-sharvard-medium.onnx',
    configFilename: 'es_ES-sharvard-medium.onnx.json',
    onnxSha256:
      'b1281e1c9d9ddd2c4c509d85b97f75ac70d28dfc0fc784c6699af7ec21866417',
    onnxSizeBytes: 76_682_531,
  },
  {
    voice: 'MALE (davefx)',
    destDir: 'public/assets/models/v3',
    archiveUrl:
      'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_ES-davefx-medium.tar.bz2',
    archivePrefix: 'vits-piper-es_ES-davefx-medium',
    archiveSha256:
      'a3f6beb54a9cb893279f72978a22f807a4d9fc9c7848157b524d5cc7b7f58b22',
    onnxFilename: 'es_ES-davefx-medium.onnx',
    configFilename: 'es_ES-davefx-medium.onnx.json',
    onnxSha256:
      '6826f9ac3fb4aac5c89c597f76ff32e84e7a0dea9469a6f18d1d387b696163eb',
    onnxSizeBytes: 63_149_192,
  },
];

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

async function isValidLocalOnnx(filePath, model) {
  if (!existsSync(filePath)) return false;
  const stats = statSync(filePath);
  if (stats.size !== model.onnxSizeBytes) return false;
  const actualSha = await sha256File(filePath);
  return actualSha === model.onnxSha256;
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
 * válida vive en su directorio versionado, para que no se
 * duplique en dist/.
 */
function pruneLegacyModelAssets(model) {
  for (const fileName of [model.onnxFilename, model.configFilename]) {
    const legacyPath = resolve(modelsRoot, fileName);
    if (existsSync(legacyPath)) {
      rmSync(legacyPath, { force: true });
      console.log(
        `[sync-runtime-assets] Obsoleto eliminado: public/assets/models/${fileName}`,
      );
    }
  }
}

async function ensureOfficialPiperModel(model) {
  const modelsDest = resolve(webRoot, model.destDir);
  mkdirSync(modelsDest, { recursive: true });

  const onnxDest = resolve(modelsDest, model.onnxFilename);
  const configDest = resolve(modelsDest, model.configFilename);
  const legacyOnnx = resolve(modelsRoot, model.onnxFilename);
  const legacyConfig = resolve(modelsRoot, model.configFilename);

  // Migración desde la ruta sin versionar: reutilizar la copia
  // local ya verificada en vez de volver a descargar decenas de MB.
  if (!(await isValidLocalOnnx(onnxDest, model)) && (await isValidLocalOnnx(legacyOnnx, model))) {
    copyFileSync(legacyOnnx, onnxDest);
    console.log(
      `[sync-runtime-assets] Modelo ${model.onnxFilename} migrado a ${model.destDir}/ desde la ruta antigua.`,
    );
  }
  if (!existsSync(configDest) && existsSync(legacyConfig)) {
    copyFileSync(legacyConfig, configDest);
  }

  if ((await isValidLocalOnnx(onnxDest, model)) && existsSync(configDest)) {
    pruneLegacyModelAssets(model);
    console.log(
      `[sync-runtime-assets] Modelo ${model.voice} ya verificado en ${model.destDir}/ (${model.onnxSizeBytes} bytes, SHA-256 OK). Se omite la descarga.`,
    );
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'audiolibreame-piper-'));
  const archivePath = join(workDir, `${model.archivePrefix}.tar.bz2`);

  try {
    console.log(`[sync-runtime-assets] Descargando archivo oficial de Piper (${model.voice}): ${model.archiveUrl}`);
    const response = await fetch(model.archiveUrl, {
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
    if (archiveSha256 !== model.archiveSha256) {
      throw new Error(
        `Integridad SHA-256 inválida para el archivo comprimido. Esperado: ${model.archiveSha256}, obtenido: ${archiveSha256}`,
      );
    }
    console.log(`[sync-runtime-assets] SHA-256 del archivo comprimido verificado (${archiveSha256}).`);

    // Extraer únicamente el modelo ONNX y su JSON usando tarfile (r:bz2) de Python 3 (disponible en Ubuntu runner y contenedores mínimos sin binario bzip2)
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
      ['-c', pyExtract, archivePath, workDir, model.archivePrefix, model.onnxFilename, model.configFilename],
      { stdio: 'pipe' },
    );

    const extractedOnnx = join(workDir, model.archivePrefix, model.onnxFilename);
    const extractedConfig = join(workDir, model.archivePrefix, model.configFilename);

    if (!existsSync(extractedOnnx) || !existsSync(extractedConfig)) {
      throw new Error(
        `La extracción del archivo oficial no generó ${model.onnxFilename} y ${model.configFilename}.`,
      );
    }

    const onnxSize = statSync(extractedOnnx).size;
    if (onnxSize !== model.onnxSizeBytes) {
      throw new Error(
        `Tamaño inválido para ${model.onnxFilename}. Esperado: ${model.onnxSizeBytes} bytes, obtenido: ${onnxSize} bytes.`,
      );
    }

    const onnxSha256 = await sha256File(extractedOnnx);
    if (onnxSha256 !== model.onnxSha256) {
      throw new Error(
        `Integridad SHA-256 inválida para ${model.onnxFilename}. Esperado: ${model.onnxSha256}, obtenido: ${onnxSha256}`,
      );
    }

    copyFileSync(extractedOnnx, onnxDest);
    copyFileSync(extractedConfig, configDest);
    pruneLegacyModelAssets(model);

    console.log(
      `[sync-runtime-assets] Modelo ${model.voice} ONNX y JSON verificados y copiados a ${model.destDir}/ (${onnxSize} bytes, SHA-256 ${onnxSha256}).`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  syncBase64Assets();
  syncWasmAssets();
  for (const model of PIPER_MODELS) {
    await ensureOfficialPiperModel(model);
  }
  console.log(
    '[sync-runtime-assets] Recursos WASM (public/wasm/v2/) y modelos Piper (v2 sharvard femenina, v3 davefx masculina) listos.',
  );
}

main().catch((err) => {
  console.error('[sync-runtime-assets] ERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});
