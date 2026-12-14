import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ort from 'onnxruntime-web';
import { describe, expect, it } from 'vitest';
import {
  encodePcm16ToWav,
  floatSamplesToPcm16Le,
  getWavDurationMs,
  hasAudibleSignal,
  isValidWavBytes,
} from '../src/domain/textPreprocessor';

const WEB_ROOT = resolve(__dirname, '..');
// Rutas versionadas e inmutables del runtime (fase 2).
const MODEL_ONNX_PATH = resolve(
  WEB_ROOT,
  'public/assets/models/v2/es_ES-sharvard-medium.onnx',
);
const MODEL_JSON_PATH = resolve(
  WEB_ROOT,
  'public/assets/models/v2/es_ES-sharvard-medium.onnx.json',
);
const EXPECTED_ONNX_SHA256 =
  'b1281e1c9d9ddd2c4c509d85b97f75ac70d28dfc0fc784c6699af7ec21866417';
const DAVEX_ONNX_PATH = resolve(
  WEB_ROOT,
  'public/assets/models/v3/es_ES-davefx-medium.onnx',
);
const DAVEX_JSON_PATH = resolve(
  WEB_ROOT,
  'public/assets/models/v3/es_ES-davefx-medium.onnx.json',
);
const EXPECTED_DAVEX_ONNX_SHA256 =
  '6826f9ac3fb4aac5c89c597f76ff32e84e7a0dea9469a6f18d1d387b696163eb';

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), 'utf8');
}

interface FirebaseHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

function headerValue(
  rules: FirebaseHeaderRule[],
  source: string,
  key: string,
): string | undefined {
  return rules
    .find((rule) => rule.source === source)
    ?.headers.find((header) => header.key === key)?.value;
}

describe('Firebase-only hosting, Service Worker & real Piper ONNX model verification', () => {
  it('verifies davefx male model SHA-256 and metadata (single speaker)', () => {
    const onnxBytes = readFileSync(DAVEX_ONNX_PATH);
    const sha256 = createHash('sha256').update(onnxBytes).digest('hex');
    expect(onnxBytes.byteLength).toBe(63_149_192);
    expect(sha256).toBe(EXPECTED_DAVEX_ONNX_SHA256);
    const cfg = JSON.parse(readFileSync(DAVEX_JSON_PATH, 'utf8')) as {
      audio: { sample_rate: number };
      num_speakers: number;
      dataset: string;
    };
    expect(cfg.audio.sample_rate).toBe(22050);
    expect(cfg.num_speakers).toBe(1);
    expect(cfg.dataset).toBe('davefx');
  });

  it('verifies local Piper ONNX model SHA-256, metadata, and speaker_id_map (M=0, F=1)', () => {
    const onnxBytes = readFileSync(MODEL_ONNX_PATH);
    const sha256 = createHash('sha256').update(onnxBytes).digest('hex');
    expect(onnxBytes.byteLength).toBe(76_682_531);
    expect(sha256).toBe(EXPECTED_ONNX_SHA256);

    const cfg = JSON.parse(readFileSync(MODEL_JSON_PATH, 'utf8')) as {
      audio: { sample_rate: number };
      num_speakers: number;
      speaker_id_map: Record<string, number>;
    };
    expect(cfg.audio.sample_rate).toBe(22050);
    expect(cfg.num_speakers).toBe(2);
    expect(cfg.speaker_id_map.M).toBe(0);
    expect(cfg.speaker_id_map.F).toBe(1);
  });

  it('verifies Firebase Hosting config (.firebaserc, firebase.json) and zero external runtime URLs', () => {
    const firebaserc = JSON.parse(readWebFile('.firebaserc')) as {
      projects: { default: string };
    };
    expect(firebaserc.projects.default).toBe('audiolibreame');

    const firebaseJson = JSON.parse(readWebFile('firebase.json')) as {
      hosting: {
        public: string;
        headers: FirebaseHeaderRule[];
        rewrites: Array<{ source: string; destination: string }>;
      };
    };
    expect(firebaseJson.hosting.public).toBe('dist');
    expect(firebaseJson.hosting.rewrites).toContainEqual({
      source: '**',
      destination: '/index.html',
    });

    const rules = firebaseJson.hosting.headers;
    const sources = rules.map((rule) => rule.source);
    expect(sources).toContain('/sw.js');
    expect(sources).toContain('/asset-manifest.json');
    expect(sources).toContain('/wasm/v2/**');
    expect(sources).toContain('/assets/models/v2/**');
    expect(sources).toContain('/assets/models/v3/**');
    // Sin reglas genéricas de runtime sin versionar.
    expect(sources).not.toContain('**/*.wasm');
    expect(sources).not.toContain('**/*.onnx');
    expect(sources).not.toContain('**/*.data');
    expect(sources).not.toContain('/assets/**');
    expect(sources).not.toContain('/wasm/**');

    // Aislamiento de origen cruzado compatible con Safari: todo
    // es del mismo origen, así que require-corp (no credentialless).
    expect(headerValue(rules, '**', 'Cross-Origin-Opener-Policy')).toBe(
      'same-origin',
    );
    expect(headerValue(rules, '**', 'Cross-Origin-Embedder-Policy')).toBe(
      'require-corp',
    );
    expect(headerValue(rules, '**', 'Cross-Origin-Resource-Policy')).toBe(
      'same-origin',
    );
    expect(headerValue(rules, '**', 'X-Content-Type-Options')).toBe(
      'nosniff',
    );
    expect(headerValue(rules, '**', 'Referrer-Policy')).toBe('no-referrer');
    expect(headerValue(rules, '**', 'Permissions-Policy')).toContain(
      'camera=()',
    );
    expect(headerValue(rules, '**', 'Permissions-Policy')).toContain(
      'microphone=()',
    );

    // immutable solo en rutas versionadas (v2) o con hash de Vite.
    const immutableSources = rules
      .filter((rule) =>
        rule.headers.some(
          (header) =>
            header.key === 'Cache-Control' &&
            header.value.includes('immutable'),
        ),
      )
      .map((rule) => rule.source)
      .sort();
    expect(immutableSources).toEqual(
      [
        '/assets/*.css',
        '/assets/*.js',
        '/assets/models/v2/**',
        '/assets/models/v3/**',
        '/wasm/v2/**',
      ].sort(),
    );

    // Tipos MIME explícitos: con nosniff, el .mjs del runtime y
    // el .wasm necesitan su Content-Type correcto.
    expect(headerValue(rules, '/wasm/v2/*.wasm', 'Content-Type')).toBe(
      'application/wasm',
    );
    expect(headerValue(rules, '/wasm/v2/*.mjs', 'Content-Type')).toContain(
      'text/javascript',
    );
    expect(headerValue(rules, '/wasm/v2/*.js', 'Content-Type')).toContain(
      'text/javascript',
    );
    expect(headerValue(rules, '/wasm/v2/*.data', 'Content-Type')).toBe(
      'application/octet-stream',
    );
    expect(
      headerValue(rules, '/assets/models/v2/*.onnx', 'Content-Type'),
    ).toBe('application/octet-stream');
    expect(
      headerValue(rules, '/assets/models/v2/*.onnx.json', 'Content-Type'),
    ).toContain('application/json');
    expect(
      headerValue(rules, '/assets/models/v3/*.onnx', 'Content-Type'),
    ).toBe('application/octet-stream');
    expect(
      headerValue(rules, '/assets/models/v3/*.onnx.json', 'Content-Type'),
    ).toContain('application/json');

    // SW, manifiesto de precarga e index siempre frescos.
    for (const source of ['/sw.js', '/asset-manifest.json', '/index.html']) {
      expect(headerValue(rules, source, 'Cache-Control')).toContain(
        'no-store',
      );
    }

    const workerCode = readWebFile('src/tts/piperWorker.ts');
    const swCode = readWebFile('public/sw.js');
    const combined = `${workerCode}\n${swCode}`;

    expect(combined).not.toMatch(/huggingface\.co/i);
    expect(combined).not.toMatch(/vercel/i);
    expect(combined).not.toMatch(/netlify/i);
    expect(combined).not.toMatch(/cloudflare/i);
    // URLs versionadas del runtime en worker y service worker.
    expect(workerCode).toContain('/assets/models/v2/');
    expect(workerCode).toContain('es_ES-sharvard-medium.onnx');
    // Voz masculina davefx en v3, con parámetros 4j y tratamiento.
    expect(workerCode).toContain('/assets/models/v3/es_ES-davefx-medium.onnx');
    expect(workerCode).toContain('noise_scale: 0.35');
    expect(workerCode).toContain('length_scale: 1.05');
    expect(workerCode).toContain('noise_w: 0.5');
    expect(workerCode).toContain('applyMaleVoiceTreatment');
    // Una sola sesión ONNX viva: se libera al cambiar de voz.
    expect(workerCode).toContain('previous.release()');
    expect(workerCode).toContain('/wasm/v2/');
    expect(workerCode).not.toContain("'/assets/models/es_ES");
    expect(workerCode).not.toContain('`/assets/models/es_ES');
    expect(workerCode).not.toContain("'/wasm/piper_phonemize.js'");
    expect(workerCode).not.toContain('`/wasm/${');
    // Contrato de caché: misma caché del runtime en SW y worker;
    // el worker es el único que escribe el .onnx y el SW no lo
    // vuelve a cachear (sin doble escritura de 76,7 MB).
    expect(swCode).toContain('audiolibreame-piper-models-v1');
    expect(workerCode).toContain('audiolibreame-piper-models-v1');
    expect(swCode).toContain("const isModelOnnx = url.pathname.endsWith('.onnx')");
    expect(swCode).toContain('if (!isModelOnnx && response');
    expect(swCode).toContain("pathname.startsWith('/wasm/v2/')");
    expect(swCode).toContain("pathname.startsWith('/assets/models/v2/')");
    expect(swCode).toContain("pathname.startsWith('/assets/models/v3/')");
    expect(swCode).toContain('url.origin !== self.location.origin');
    // El modelo no se precarga en install (solo su config JSON).
    expect(swCode).not.toContain(
      "'/assets/models/v2/es_ES-sharvard-medium.onnx'",
    );
    expect(swCode).toContain(
      "'/assets/models/v2/es_ES-sharvard-medium.onnx.json'",
    );
    expect(swCode).not.toContain(
      "'/assets/models/v3/es_ES-davefx-medium.onnx'",
    );
    expect(swCode).toContain(
      "'/assets/models/v3/es_ES-davefx-medium.onnx.json'",
    );
  });

  it('precaches the hashed shell via asset-manifest with per-URL failure tolerance', () => {
    const swCode = readWebFile('public/sw.js');
    // Manifiesto generado por Vite, leído en install.
    expect(swCode).toContain("'/asset-manifest.json'");
    expect(swCode).toContain('fetchAssetManifestAssets');
    // Precarga resiliente: sin addAll atómico.
    expect(swCode).not.toMatch(/\.addAll\s*\(/);
    expect(swCode).toContain('Promise.allSettled');
    expect(swCode).toContain('cache.add(url)');
    // Shell estático sigue precargado.
    expect(swCode).toContain("'/index.html'");
    expect(swCode).toContain("'/manifest.webmanifest'");

    const viteConfig = readWebFile('vite.config.ts');
    // Plugin que emite el manifiesto con JS/CSS con hash.
    expect(viteConfig).toContain('asset-manifest.json');
    expect(viteConfig).toContain('generateBundle');
    expect(viteConfig).toContain('emitFile');
    // COEP require-corp también en dev/preview.
    expect(viteConfig).toContain("'Cross-Origin-Embedder-Policy': 'require-corp'");
    expect(viteConfig).toContain('server:');
    expect(viteConfig).toContain('preview:');
    expect(viteConfig).not.toContain(": 'credentialless'");
  });

  it('ships no JSEP variant: sync, Vite extern-wasm condition and verify-dist guard', () => {
    const syncCode = readWebFile('scripts/sync-runtime-assets.mjs');
    // Destinos versionados y sin copia JSEP.
    expect(syncCode).toContain("'public/wasm/v2'");
    expect(syncCode).toContain("'public/assets/models/v2'");
    expect(syncCode).toContain("'public/assets/models/v3'");
    expect(syncCode).toContain('vits-piper-es_ES-davefx-medium.tar.bz2');
    expect(syncCode).toContain(EXPECTED_DAVEX_ONNX_SHA256);
    expect(syncCode).not.toContain('.jsep.');
    expect(syncCode).toContain('ort-wasm-simd-threaded.wasm');
    expect(syncCode).toContain('ort-wasm-simd-threaded.mjs');
    // Poda de copias obsoletas (sin versionar/JSEP) en public/wasm.
    expect(syncCode).toContain('pruneObsoleteWasmAssets');
    expect(syncCode).toContain('pruneLegacyModelAssets');

    const viteConfig = readWebFile('vite.config.ts');
    // Vite no emite WASM de ONNX en dist/assets.
    expect(viteConfig).toContain('onnxruntime-web-use-extern-wasm');

    const verifyCode = readWebFile('scripts/verify-dist.mjs');
    // verify-dist falla si aparece JSEP o WASM duplicado/fuera de v2.
    expect(verifyCode).toContain('/jsep/i');
    expect(verifyCode).toContain('wasm/v2/ort-wasm-simd-threaded.wasm');
    expect(verifyCode).toContain(
      'assets/models/v2/es_ES-sharvard-medium.onnx',
    );
    expect(verifyCode).toContain(
      'assets/models/v3/es_ES-davefx-medium.onnx',
    );
    expect(verifyCode).toContain('asset-manifest.json');
    expect(verifyCode).toContain('duplicado');
  });

  it('chains sync-assets before dev, build and test for clean checkouts', () => {
    const packageJson = JSON.parse(readWebFile('package.json')) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts['sync-assets']).toBe(
      'node scripts/sync-runtime-assets.mjs',
    );
    expect(packageJson.scripts.predev).toContain('sync-assets');
    expect(packageJson.scripts.prebuild).toContain('sync-assets');
    expect(packageJson.scripts.pretest).toContain('sync-assets');
  });

  it(
    'runs real ONNX Runtime Web inference with es_ES-sharvard-medium.onnx for BOTH speakers (M=0 and F=1)',
    async () => {
      const cfg = JSON.parse(readFileSync(MODEL_JSON_PATH, 'utf8')) as {
        audio: { sample_rate: number };
        inference: { noise_scale: number; length_scale: number; noise_w: number };
        phoneme_id_map: Record<string, number[]>;
      };

      const onnxBytes = readFileSync(MODEL_ONNX_PATH);
      ort.env.wasm.numThreads = 1;
      const session = await ort.InferenceSession.create(new Uint8Array(onnxBytes), {
        executionProviders: ['wasm'],
      });

      // Secuencia fonémica española válida para "hola" (^ _ o _ l _ a _ $)
      const bos = cfg.phoneme_id_map['^'][0];
      const pad = cfg.phoneme_id_map['_'][0];
      const eos = cfg.phoneme_id_map['$'][0];
      const oId = cfg.phoneme_id_map['o'][0];
      const lId = cfg.phoneme_id_map['l'][0];
      const aId = cfg.phoneme_id_map['a'][0];
      const phonemeIds = [bos, pad, oId, pad, lId, pad, aId, pad, eos];

      const runForSpeaker = async (speakerId: number) => {
        const feeds: Record<string, ort.Tensor> = {
          input: new ort.Tensor(
            'int64',
            BigInt64Array.from(phonemeIds.map((n) => BigInt(n))),
            [1, phonemeIds.length],
          ),
          input_lengths: new ort.Tensor(
            'int64',
            BigInt64Array.from([BigInt(phonemeIds.length)]),
            [1],
          ),
          scales: new ort.Tensor(
            'float32',
            Float32Array.from([
              cfg.inference.noise_scale,
              cfg.inference.length_scale,
              cfg.inference.noise_w,
            ]),
            [3],
          ),
          sid: new ort.Tensor('int64', BigInt64Array.from([BigInt(speakerId)]), [1]),
        };

        const out = await session.run(feeds);
        const tensor = out.output || Object.values(out)[0];
        const floats = tensor.data as Float32Array;
        const wav = encodePcm16ToWav(
          floatSamplesToPcm16Le(floats),
          cfg.audio.sample_rate,
          1,
        );
        return { floats, wav, durationMs: getWavDurationMs(wav) };
      };

      const male = await runForSpeaker(0);
      const female = await runForSpeaker(1);

      expect(male.floats.length).toBeGreaterThan(2000);
      expect(female.floats.length).toBeGreaterThan(2000);
      expect(hasAudibleSignal(male.floats)).toBe(true);
      expect(hasAudibleSignal(female.floats)).toBe(true);
      expect(isValidWavBytes(male.wav)).toBe(true);
      expect(isValidWavBytes(female.wav)).toBe(true);
      expect(male.durationMs).toBeGreaterThan(150);
      expect(female.durationMs).toBeGreaterThan(150);

      // Confirmar que M=0 y F=1 producen ondas distintas
      const sameLength = male.floats.length === female.floats.length;
      let diffSamples = 0;
      const compareLen = Math.min(male.floats.length, female.floats.length, 4000);
      for (let i = 0; i < compareLen; i++) {
        if (Math.abs(male.floats[i] - female.floats[i]) > 0.001) {
          diffSamples++;
        }
      }
      expect(!sameLength || diffSamples > 500).toBe(true);

      await session.release();
    },
    30_000,
  );

  it(
    'runs real ONNX inference with es_ES-davefx-medium.onnx (male voice, 4j scales)',
    async () => {
      const cfg = JSON.parse(readFileSync(DAVEX_JSON_PATH, 'utf8')) as {
        audio: { sample_rate: number };
        phoneme_id_map: Record<string, number[]>;
      };
      const onnxBytes = readFileSync(DAVEX_ONNX_PATH);
      ort.env.wasm.numThreads = 1;
      const session = await ort.InferenceSession.create(new Uint8Array(onnxBytes), {
        executionProviders: ['wasm'],
      });
      const bos = cfg.phoneme_id_map['^'][0];
      const pad = cfg.phoneme_id_map['_'][0];
      const eos = cfg.phoneme_id_map['$'][0];
      const phonemeIds = [
        bos, pad,
        cfg.phoneme_id_map['o'][0], pad,
        cfg.phoneme_id_map['l'][0], pad,
        cfg.phoneme_id_map['a'][0], pad,
        eos,
      ];
      const out = await session.run({
        input: new ort.Tensor(
          'int64',
          BigInt64Array.from(phonemeIds.map((n) => BigInt(n))),
          [1, phonemeIds.length],
        ),
        input_lengths: new ort.Tensor(
          'int64',
          BigInt64Array.from([BigInt(phonemeIds.length)]),
          [1],
        ),
        // Parámetros 4j aprobados.
        scales: new ort.Tensor('float32', Float32Array.from([0.35, 1.05, 0.5]), [3]),
      });
      const tensor = out.output || Object.values(out)[0];
      const floats = tensor.data as Float32Array;
      expect(floats.length).toBeGreaterThan(2000);
      expect(hasAudibleSignal(floats)).toBe(true);
      await session.release();
    },
    30_000,
  );
});
