import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Cabeceras de aislamiento y seguridad para dev/preview.
 * Deben coincidir con las de firebase.json: todo el runtime
 * (modelo, WASM, fonemizador) es del mismo origen, así que
 * COEP `require-corp` es viable y da aislamiento de origen
 * cruzado también en Safari (a diferencia de `credentialless`).
 */
const securityHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy':
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
};

/**
 * Genera dist/asset-manifest.json con los JS/CSS con hash que emite
 * Vite (app + worker de Piper). El service worker (public/sw.js) lo
 * lee en su evento `install` para precargar el shell completo sin
 * depender de una segunda visita, tolerando fallos individuales.
 * No incluye WASM/modelo: esos se cachean bajo demanda en las rutas
 * versionadas /wasm/v2/ y /assets/models/v2/.
 */
function assetManifestPlugin(): Plugin {
  return {
    name: 'audiolibreame-asset-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter((fileName) => /\.(?:js|css)$/.test(fileName))
        .sort()
        .map((fileName) => `/${fileName}`);
      this.emitFile({
        type: 'asset',
        fileName: 'asset-manifest.json',
        source: `${JSON.stringify({ version: 1, assets }, null, 2)}\n`,
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), assetManifestPlugin()],
  worker: {
    format: 'es',
  },
  resolve: {
    // onnxruntime-web: usar la variante "extern wasm" para que Vite
    // NO emita ninguna copia del WASM de ONNX en dist/assets/.
    // El único WASM servido es el de public/wasm/v2/ (sync-assets),
    // al que apunta ort.env.wasm.wasmPaths en el worker.
    // Sin esta condición, el bundle incluye la variante JSEP
    // (ort-wasm-simd-threaded.jsep.wasm, ~29 MB duplicados).
    conditions: ['onnxruntime-web-use-extern-wasm'],
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web', '@diffusionstudio/piper-wasm'],
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
  },
  server: {
    headers: securityHeaders,
  },
  preview: {
    headers: securityHeaders,
  },
});
