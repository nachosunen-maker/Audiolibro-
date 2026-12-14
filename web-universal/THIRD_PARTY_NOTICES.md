# Avisos legales y licencias de terceros — AudioLibreaMe (web)

La versión web de AudioLibreaMe realiza toda la generación y reproducción de audiolibros **en el propio dispositivo**, sin conexión y sin cuentas, integrando los siguientes componentes y modelos de terceros.

> **Decisión pendiente:** varios componentes son GPL (eSpeak NG y piper-phonemize). Antes de anunciar públicamente la web hay que decidir cómo se cumplen las obligaciones de esa licencia al servir estos componentes (código fuente correspondiente, avisos y licencia del conjunto). Este documento recoge los avisos; no sustituye esa decisión. El proyecto AudioLibreaMe aún no tiene licencia propia elegida.

---

## 1. Aviso sobre voces sintéticas

Las narraciones generadas por AudioLibreaMe se producen de forma sintética en el dispositivo mediante un modelo neuronal de texto a voz entrenado con grabaciones humanas. No constituyen grabaciones literales ni actuaciones directas de los locutores originales del corpus de entrenamiento.

---

## 2. Modelos de voz Piper

### 2.1 Voz masculina `es_ES-davefx-medium`

- **Artefacto:** `vits-piper-es_ES-davefx-medium` (Piper VITS, 22.050 Hz, 1 locutor en español peninsular).
- **Proyecto Piper:** https://github.com/rhasspy/piper
- **Datos de entrenamiento:** https://github.com/NabuCasa/voice-datasets — licencia **CC0** (dominio público), según la MODEL_CARD del modelo.
- **Uso en esta web:** voz masculina por defecto, con parámetros de inferencia propios y tratamiento de audio local (anti-metal/nasal, pitch y filtro de locutor). El modelo solo se descarga si se escucha esta voz, se guarda en la caché del navegador y se ejecuta localmente; no se versiona en este repositorio.

### 2.2 Voz femenina `es_ES-sharvard-medium`

- **Artefacto:** `vits-piper-es_ES-sharvard-medium` (Piper VITS, 22.050 Hz, 2 locutores en español peninsular; en esta web se usa la locutora ID `1`).
- **Proyecto Piper:** https://github.com/rhasspy/piper
- **Licencia de los pesos y configuración** (`es_ES-sharvard-medium.onnx`, `es_ES-sharvard-medium.onnx.json`): MIT License, según los avisos del proyecto original.
- **Uso en esta web:** voz femenina. El modelo solo se descarga si se escucha esta voz, se guarda en la caché del navegador y se ejecuta localmente; no se versiona en este repositorio.

---

## 3. Corpus SHARVARD

- **Autores:** Vincent Aubanel, María Luisa García Lecumberri y Martin Cooke.
- **Referencia:** Aubanel, V., García Lecumberri, M. L., & Cooke, M. (2014). *The SHARVARD Corpus: A phonemically-balanced Spanish sentence resource for audiology*. International Journal of Audiology, 53(9), 633–638. DOI: `10.3109/14992027.2014.907507`
- **Origen:** University of Edinburgh DataShare (`http://hdl.handle.net/10283/2743`)
- **Licencia:** Creative Commons Attribution (CC BY 3.0 / CC BY 4.0).

---

## 4. eSpeak NG (`espeak-ng-data`)

- **Proyecto:** https://github.com/espeak-ng/espeak-ng
- **Licencia:** GNU General Public License v3.0 or later (`GPLv3+`).
- **Uso en esta web:** datos fonéticos y conversión texto-a-fonemas para español, ejecutados en el navegador durante la síntesis Piper VITS (dentro de `piper_phonemize.data`).

---

## 5. piper-phonemize / piper-wasm

- **Proyectos:** https://github.com/rhasspy/piper-phonemize y el paquete `@diffusionstudio/piper-wasm` usado para compilarlo a WebAssembly.
- **Licencia:** GNU General Public License v3.0 (`GPLv3`) para piper-phonemize.
- **Uso en esta web:** puente WebAssembly que enlaza eSpeak NG con el navegador para producir los fonemas que consume el modelo Piper.

---

## 6. ONNX Runtime Web

- **Proyecto:** https://github.com/microsoft/onnxruntime (`onnxruntime-web`)
- **Licencia:** MIT License.
- **Uso en esta web:** motor de inferencia en el navegador (WebAssembly) que ejecuta el modelo Piper VITS sin conexión.

---

## 7. Otros componentes

Bibliotecas de código abierto usadas por la interfaz y el almacenamiento local, cada una con su licencia (MIT en su mayoría): React, Vite, TypeScript, Vitest, JSZip, idb y Lucide. Las fuentes Lora y Plus Jakarta Sans se sirven desde el propio dominio y están bajo la SIL Open Font License 1.1.
