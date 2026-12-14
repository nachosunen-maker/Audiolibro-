/**
 * Service worker de AudioLibreaMe.
 *
 * CONTRATO DE CACHÉ DEL MODELO/WASM (fase 2, acordado con
 * src/tts/piperWorker.ts):
 * - El worker de Piper es el ÚNICO escritor del modelo .onnx:
 *   al descargarlo hace un solo cache.put() con un clon en
 *   streaming de la respuesta. Funciona igual con o sin SW
 *   controlando la primera visita, y conoce el progreso.
 * - Este SW NO hace cache.put() de respuestas .onnx (duplicaría
 *   la escritura de 76,7 MB y crearía carreras con el worker).
 *   Sí sirve el .onnx desde MODEL_CACHE (cache-first) para
 *   offline, y sí escribe una sola vez el resto del runtime
 *   versionado (/wasm/v2/** y el .onnx.json), que el worker no
 *   cachea.
 * - MODEL_CACHE conserva el nombre histórico v1 porque es la
 *   caché que abre el worker (MODEL_CACHE_NAME); en `activate`
 *   se podan de ella las entradas antiguas sin versionar.
 * - El modelo y los WASM NO se precargan en `install` (son
 *   ~110 MB): se cachean bajo demanda la primera vez que se
 *   escucha.
 */

const APP_CACHE = 'audiolibreame-shell-v3';
const MODEL_CACHE = 'audiolibreame-piper-models-v1';
const ASSET_MANIFEST_URL = '/asset-manifest.json';

// Shell estático (sin hash). Los JS/CSS con hash de Vite llegan
// por /asset-manifest.json, generado en build (vite.config.ts).
const STATIC_PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/assets/img_empty_library.jpg',
  '/assets/icon-192.png',
  '/assets/icon-512.png',
  '/assets/apple-touch-icon.png',
  '/assets/fonts/lora.ttf',
  '/assets/fonts/plus_jakarta_sans.ttf',
];

// Configuración de los modelos (pocos KB): se precarga en la caché
// del runtime para que el worker la tenga sin red. Los .onnx no:
// cada uno se descarga bajo demanda solo si se usa su voz
// (v3 davefx masculina, v2 sharvard femenina).
const RUNTIME_PRECACHE_URLS = [
  '/assets/models/v3/es_ES-davefx-medium.onnx.json',
  '/assets/models/v2/es_ES-sharvard-medium.onnx.json',
];

function isVersionedRuntimePath(pathname) {
  return (
    pathname.startsWith('/wasm/v2/') ||
    pathname.startsWith('/assets/models/v2/') ||
    pathname.startsWith('/assets/models/v3/')
  );
}

/**
 * Lee la lista de JS/CSS con hash generada por Vite.
 * En desarrollo (sin build) no existe: se devuelve [] y la
 * precarga se queda con el shell estático.
 */
async function fetchAssetManifestAssets() {
  try {
    const response = await fetch(ASSET_MANIFEST_URL, { cache: 'no-cache' });
    if (!response || !response.ok) return [];
    const manifest = await response.json();
    const assets = Array.isArray(manifest)
      ? manifest
      : Array.isArray(manifest?.assets)
        ? manifest.assets
        : [];
    return assets.filter(
      (url) =>
        typeof url === 'string' &&
        url.startsWith('/') &&
        /\.(?:js|css)$/.test(url),
    );
  } catch {
    return [];
  }
}

/**
 * Precarga resiliente: cada URL se cachea por separado y un fallo
 * individual (404, red) no tumba la instalación del SW, a
 * diferencia del addAll atómico de Cache API.
 */
async function precacheUrls(cacheName, urls) {
  const cache = await caches.open(cacheName);
  const results = await Promise.allSettled(
    urls.map((url) => cache.add(url)),
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(
        `[sw] No se pudo precargar ${urls[index]}:`,
        result.reason,
      );
    }
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const hashedAssets = await fetchAssetManifestAssets();
      await precacheUrls(APP_CACHE, [
        ...STATIC_PRECACHE_URLS,
        ...hashedAssets,
      ]);
      await precacheUrls(MODEL_CACHE, RUNTIME_PRECACHE_URLS);
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== APP_CACHE && key !== MODEL_CACHE)
          .map((key) => caches.delete(key)),
      );

      // Poda de JS/CSS con hash de despliegues anteriores que ya
      // no están en el manifiesto actual. Si el manifiesto no se
      // puede leer (sin red), no se borra nada.
      const hashedAssets = await fetchAssetManifestAssets();
      if (hashedAssets.length > 0) {
        const keep = new Set(
          [...STATIC_PRECACHE_URLS, ...hashedAssets].map(
            (url) => new URL(url, self.location.origin).pathname,
          ),
        );
        const cache = await caches.open(APP_CACHE);
        const requests = await cache.keys();
        await Promise.all(
          requests
            .filter((request) => {
              const { pathname } = new URL(request.url);
              return (
                pathname.startsWith('/assets/') &&
                /\.(?:js|css)$/.test(pathname) &&
                !keep.has(pathname)
              );
            })
            .map((request) => cache.delete(request)),
        );
      }

      // Poda de entradas antiguas sin versionar en la caché del
      // modelo (p. ej. /assets/models/*.onnx o /wasm/* de antes
      // de v2): quedan huérfanas y ocupan decenas de MB.
      const modelCache = await caches.open(MODEL_CACHE);
      const modelRequests = await modelCache.keys();
      await Promise.all(
        modelRequests
          .filter(
            (request) =>
              !isVersionedRuntimePath(new URL(request.url).pathname),
          )
          .map((request) => modelCache.delete(request)),
      );

      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  // Peticiones por rangos: directas a red, sin pasar por caché.
  if (req.headers.has('range')) return;

  const url = new URL(req.url);
  // Solo gestionar recursos del mismo dominio (Firebase Hosting)
  if (url.origin !== self.location.origin) return;

  // Runtime versionado (modelo Piper + WASM): cache-first.
  // El .onnx lo escribe solo el worker (ver contrato arriba):
  // aquí se sirve de caché si está y, si no, se deja pasar la
  // respuesta de red intacta para que el worker la clone y la
  // guarde él. El resto del runtime lo escribe este SW una vez.
  if (isVersionedRuntimePath(url.pathname)) {
    const isModelOnnx = url.pathname.endsWith('.onnx');
    event.respondWith(
      (async () => {
        const cache = await caches.open(MODEL_CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        const response = await fetch(req);
        if (!isModelOnnx && response && response.status === 200) {
          const copy = response.clone();
          event.waitUntil(
            cache.put(req, copy).catch((err) => {
              // Cuota llena u otro límite: la respuesta ya se ha
              // entregado; solo se pierde la copia offline.
              console.warn(
                `[sw] No se pudo guardar en caché ${url.pathname}:`,
                err,
              );
            }),
          );
        }
        return response;
      })(),
    );
    return;
  }

  // El propio SW y el manifiesto de assets: siempre de red,
  // nunca desde caché, para que las actualizaciones lleguen.
  if (url.pathname === '/sw.js' || url.pathname === ASSET_MANIFEST_URL) {
    event.respondWith(fetch(req));
    return;
  }

  // Navegación SPA: network-first con respaldo offline en
  // index.html para evitar versiones antiguas.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            event.waitUntil(
              caches
                .open(APP_CACHE)
                .then((cache) => cache.put('/index.html', copy))
                .catch(() => {}),
            );
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match('/index.html');
          return cached || Response.error();
        }),
    );
    return;
  }

  // Resto de recursos propios (JS/CSS con hash, iconos, fuentes):
  // stale-while-revalidate.
  const networkPromise = fetch(req)
    .then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        event.waitUntil(
          caches
            .open(APP_CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => {}),
        );
      }
      return res;
    })
    .catch(() => undefined);
  // Mantiene vivo el SW hasta que la revalidación termina,
  // aunque la respuesta ya se haya servido desde caché.
  event.waitUntil(networkPromise);
  event.respondWith(
    caches
      .open(APP_CACHE)
      .then((cache) => cache.match(req))
      .then(
        (cached) =>
          cached ||
          networkPromise.then((res) => res || Response.error()),
      ),
  );
});
