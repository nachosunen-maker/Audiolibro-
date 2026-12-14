# AudioLibreaMe — Web universal

AudioLibreaMe convierte tus libros **EPUB en audiolibro directamente en tu dispositivo**. Esta es la versión web universal: una sola aplicación web instalable (PWA) pensada para funcionar en Android, iPhone, iPad, Windows, Mac y Linux, sin hacer una versión distinta para cada sistema.

- **Dos voces en español, masculina y femenina**, generadas en el propio aparato con Piper: masculina `es_ES-davefx-medium` con tratamiento anti-metal/nasal y filtro de locutor de radio, femenina `es_ES-sharvard-medium`. No hay voces en la nube.
- **Privacidad sin cuentas:** el EPUB, los capítulos, el audio generado y tu progreso se quedan en tu navegador (IndexedDB). El servidor solo entrega los archivos de la aplicación; tu libro no se sube a ningún sitio.
- **Buffer progresivo, como en la app Android:** no tienes que esperar a que se convierta el libro entero. El capítulo se divide en fragmentos, la reproducción empieza en cuanto el primero está listo y la generación sigue por delante de donde vas escuchando, con una ventana adaptativa (de 90 segundos en aparatos justos a varios minutos en equipos potentes). Si saltas de capítulo, la generación se reorienta a tu nuevo punto.
- Biblioteca con portadas y progreso, lector de capítulos, velocidad de reproducción y temas claro y oscuro.

La app Android original sigue en su propio repositorio: https://github.com/nachosunen-maker/Audiolibro-
Vídeo de presentación: https://youtu.be/Z-AdAvznDEM

## Primera descarga: aviso importante

La voz funciona en local, y eso tiene un precio la primera vez: al escuchar por primera vez se descargan el modelo de la voz que uses (masculina ~63 MB, femenina ~77 MB) y el motor de síntesis; en total, en torno a **97 MB** con la voz masculina o **111 MB** con la femenina. Hazlo con wifi. Solo se descarga el modelo de la voz que escuches. Después queda guardado en la caché del navegador y la aplicación funciona sin conexión.

## Estado actual (honesto)

- Probado en **Chromium real** (importación de EPUB, escucha con las dos voces, buffer, persistencia y reanudación sin conexión) y con 41 tests automatizados.
- **iOS/Safari aún no está probado en un iPhone físico.** Hasta hacer esa prueba no se promete que funcione igual en iPhone: quedan por comprobar la instalación, la síntesis con un solo hilo, la pantalla bloqueada y las cuotas de almacenamiento de iOS.
- El despliegue público en Firebase Hosting está **pendiente de aprobación**; este repositorio no despliega nada automáticamente al hacer push.

## Ejecutar en local

Requiere Node.js 22 (o compatible).

```bash
npm ci            # instala dependencias
npm run dev       # servidor de desarrollo Vite
npm test          # tests Vitest (incluye inferencia real con Piper ONNX)
npm run build     # sincroniza recursos, comprueba tipos y compila en dist/
npm run verify-dist  # verifica que dist/ contiene todo lo necesario
```

`npm run dev`, `npm test` y `npm run build` ejecutan antes `sync-assets`, que descarga los modelos Piper oficiales (davefx y sharvard) y los binarios WASM, verificando su integridad SHA-256, y los coloca en `public/`. Esos artefactos (modelo ONNX y WASM/datos) **no se versionan en git**: están en `.gitignore` y se regeneran en cada máquina.

Los iconos, la imagen de biblioteca vacía y las dos fuentes tampoco se versionan como binarios: la herramienta usada para subir este repositorio solo acepta archivos de texto UTF-8, así que esos seis archivos viven como texto base64 en `assets-src/` (`*.b64`) y `sync-assets` los decodifica a su ruta exacta en `public/assets/`, verificando su SHA-256. El resultado visual es idéntico al binario original. Si cambias alguno, regenera su `.b64` con `base64 -w 76 public/assets/<archivo> > assets-src/<archivo>.b64` y actualiza el hash esperado en `scripts/sync-runtime-assets.mjs`.

## Despliegue

El alojamiento previsto es Firebase Hosting (proyecto `audiolibreame`), con cabeceras COOP/COEP para los hilos WASM y caché larga para el modelo. El workflow de despliegue (`.github/workflows/deploy-firebase.yml`) es **solo manual** (`workflow_dispatch`) y no se ejecutará hasta que se apruebe desplegar y se configure la autenticación OIDC para este repositorio: la condición del proveedor de Workload Identity debe aceptar `nachosunen-maker/AudioLibreaMe-` (la anterior estaba atada a `nachosunen-maker/Audiolibro-`) y debe existir la variable de repositorio `GCP_WORKLOAD_IDENTITY_PROVIDER`. Los tests y la compilación sí corren automáticamente en cada push y pull request (`.github/workflows/ci.yml`).

## Licencias de terceros

Consulta [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Incluye componentes con licencia GPL (eSpeak NG y piper-phonemize); la decisión sobre las obligaciones de distribución está pendiente antes de anunciar la web públicamente. Este proyecto aún no tiene licencia propia elegida.
