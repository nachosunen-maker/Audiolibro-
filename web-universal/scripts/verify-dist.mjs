import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Uso: node scripts/verify-dist.mjs [directorio-dist]
// Sin argumento verifica ../dist (el de Vite/Firebase).
const distDir = process.argv[2]
  ? resolve(process.cwd(), process.argv[2])
  : resolve(__dirname, '../dist');

const EXPECTED_MODELS = [
  { relPath: 'assets/models/v2/es_ES-sharvard-medium.onnx', sizeBytes: 76_682_531 },
  { relPath: 'assets/models/v3/es_ES-davefx-medium.onnx', sizeBytes: 63_149_192 },
];

function fail(message) {
  console.error(`[verify-dist] ERROR: ${message}`);
  process.exit(1);
}

const requiredFiles = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'asset-manifest.json',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'assets/apple-touch-icon.png',
  'assets/img_empty_library.jpg',
  'assets/fonts/lora.ttf',
  'assets/fonts/plus_jakarta_sans.ttf',
  'assets/models/v2/es_ES-sharvard-medium.onnx',
  'assets/models/v2/es_ES-sharvard-medium.onnx.json',
  'assets/models/v3/es_ES-davefx-medium.onnx',
  'assets/models/v3/es_ES-davefx-medium.onnx.json',
  'wasm/v2/piper_phonemize.js',
  'wasm/v2/piper_phonemize.wasm',
  'wasm/v2/piper_phonemize.data',
  'wasm/v2/ort-wasm-simd-threaded.mjs',
  'wasm/v2/ort-wasm-simd-threaded.wasm',
];

for (const rel of requiredFiles) {
  const full = resolve(distDir, rel);
  if (!existsSync(full)) {
    fail(`Falta archivo obligatorio en dist/: ${rel}`);
  }
}

for (const model of EXPECTED_MODELS) {
  const size = statSync(resolve(distDir, model.relPath)).size;
  if (size !== model.sizeBytes) {
    fail(
      `Tamaño inesperado en dist/${model.relPath} (${size} != ${model.sizeBytes}).`,
    );
  }
}
const expectedOnnxPaths = new Set(EXPECTED_MODELS.map((m) => m.relPath));

const indexHtml = readFileSync(resolve(distDir, 'index.html'), 'utf8');
if (!indexHtml.includes('AudioLibreaMe')) {
  fail('dist/index.html no contiene la identidad AudioLibreaMe.');
}

// --- Inventario completo de dist/ -------------------------------------------
function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    // statSync sigue enlaces simbólicos: un duplicado enlazado
    // también debe detectarse.
    if (statSync(full).isDirectory()) {
      files.push(...listFiles(full));
    } else {
      files.push(relative(distDir, full).split(sep).join('/'));
    }
  }
  return files;
}

const allFiles = listFiles(distDir);

// Nada de la variante JSEP (WebGPU): el worker solo usa `wasm` y
// su copia duplicada pesaba ~29 MB en el paquete.
const jsepFiles = allFiles.filter((rel) => /jsep/i.test(rel));
if (jsepFiles.length > 0) {
  fail(
    `Variante JSEP no usada presente en dist/: ${jsepFiles.join(', ')}. ` +
      'Revisa sync-assets (no debe copiarla) y la condición ' +
      'onnxruntime-web-use-extern-wasm en vite.config.ts.',
  );
}

// Runtime solo en rutas versionadas: nada suelto en wasm/ ni en
// assets/models/ fuera de v2/ y v3/, y ningún WASM emitido por Vite en
// assets/ (duplicado del de wasm/v2/).
for (const rel of allFiles) {
  if (rel.startsWith('wasm/') && !rel.startsWith('wasm/v2/')) {
    fail(`Runtime WASM fuera de la ruta versionada wasm/v2/: ${rel}`);
  }
  if (
    rel.startsWith('assets/models/') &&
    !rel.startsWith('assets/models/v2/') &&
    !rel.startsWith('assets/models/v3/')
  ) {
    fail(`Modelo fuera de las rutas versionadas assets/models/v2|v3/: ${rel}`);
  }
  if (rel.endsWith('.wasm') && !rel.startsWith('wasm/v2/')) {
    fail(
      `WASM duplicado fuera de wasm/v2/ (¿emitido por Vite?): ${rel}. ` +
        'Debe existir una sola copia, la de sync-assets.',
    );
  }
  if (rel.endsWith('.onnx') && !expectedOnnxPaths.has(rel)) {
    fail(`Copia extra del modelo ONNX en dist/: ${rel}`);
  }
}

// Duplicados equivalentes: mismo nombre base o mismo contenido
// (SHA-256) entre binarios del runtime, aunque Vite les ponga
// hash al nombre (ort-wasm-simd-threaded-<hash>.wasm).
const runtimeBinaries = allFiles.filter((rel) =>
  /\.(?:wasm|data|onnx)$/.test(rel),
);
const byBasename = new Map();
for (const rel of runtimeBinaries) {
  const base = rel.split('/').pop();
  const previous = byBasename.get(base);
  if (previous) {
    fail(`Binario de runtime duplicado en dist/: ${previous} y ${rel}`);
  }
  byBasename.set(base, rel);
}

const byHash = new Map();
for (const rel of runtimeBinaries.filter((file) => file.endsWith('.wasm'))) {
  const hash = createHash('sha256')
    .update(readFileSync(resolve(distDir, rel)))
    .digest('hex');
  const previous = byHash.get(hash);
  if (previous) {
    fail(
      `WASM duplicado equivalente en dist/ (mismo SHA-256): ${previous} y ${rel}`,
    );
  }
  byHash.set(hash, rel);
}

// --- Manifiesto de precarga del service worker ------------------------------
let assetManifest;
try {
  assetManifest = JSON.parse(
    readFileSync(resolve(distDir, 'asset-manifest.json'), 'utf8'),
  );
} catch (err) {
  fail(`dist/asset-manifest.json no es JSON válido: ${err.message}`);
}
const manifestAssets = Array.isArray(assetManifest)
  ? assetManifest
  : assetManifest?.assets;
if (!Array.isArray(manifestAssets) || manifestAssets.length === 0) {
  fail('dist/asset-manifest.json no contiene la lista `assets` de precarga.');
}
for (const assetUrl of manifestAssets) {
  if (
    typeof assetUrl !== 'string' ||
    !assetUrl.startsWith('/') ||
    !/\.(?:js|css)$/.test(assetUrl)
  ) {
    fail(`Entrada inválida en asset-manifest.json: ${JSON.stringify(assetUrl)}`);
  }
  if (!existsSync(resolve(distDir, assetUrl.slice(1)))) {
    fail(`asset-manifest.json apunta a un archivo que no existe: ${assetUrl}`);
  }
}
const manifestJs = manifestAssets.filter((url) => url.endsWith('.js'));
const manifestCss = manifestAssets.filter((url) => url.endsWith('.css'));
if (manifestJs.length < 2 || manifestCss.length < 1) {
  fail(
    'asset-manifest.json debe precargar al menos el JS de la app, ' +
      `el JS del worker y el CSS (JS: ${manifestJs.length}, CSS: ${manifestCss.length}).`,
  );
}

// El SW publicado debe usar el manifiesto y las rutas versionadas,
// y precargar con fallos individuales tolerados (sin addAll).
const swCode = readFileSync(resolve(distDir, 'sw.js'), 'utf8');
for (const expected of [
  '/asset-manifest.json',
  '/wasm/v2/',
  '/assets/models/v2/',
  '/assets/models/v3/',
  'Promise.allSettled',
]) {
  if (!swCode.includes(expected)) {
    fail(`dist/sw.js no contiene lo esperado: ${expected}`);
  }
}
if (/\.addAll\s*\(/.test(swCode)) {
  fail('dist/sw.js usa cache.addAll (atómico): la precarga debe tolerar fallos individuales.');
}

console.log(
  `[verify-dist] OK: ${requiredFiles.length} recursos obligatorios y ` +
    `${manifestAssets.length} assets de precarga verificados en dist/ ` +
    `(ONNX sharvard ${EXPECTED_MODELS[0].sizeBytes} + davefx ${EXPECTED_MODELS[1].sizeBytes} bytes, sin JSEP ni WASM duplicado).`,
);
