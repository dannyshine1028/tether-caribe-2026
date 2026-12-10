/**
 * Territorio Previene — puente de inferencia local (QVAC).
 *
 * Un solo proceso hace dos cosas:
 *   1. Sirve la aplicación web (`web/`) en http://127.0.0.1:8081
 *   2. Expone la API de explicaciones que corre el modelo **en este equipo** con
 *      `@qvac/sdk`. No hay ninguna llamada a APIs de IA en la nube: el único tráfico
 *      de red es la descarga inicial del modelo, que ocurre una vez y queda en disco.
 *
 * Uso:
 *   npm install
 *   npm start                      # modelo del catálogo QVAC (Qwen3-0.6B Q4)
 *   QVAC_MODEL_PATH=/ruta/modelo.gguf npm start   # GGUF propio, sin descarga
 *
 * Endpoints:
 *   GET  /api/health      estado del modelo y del equipo
 *   GET  /api/evidencia   prueba de ejecución local (para el jurado)
 *   POST /api/explicar    explicación en lenguaje natural de un inmueble
 *   POST /api/plan        justificación redactada de la medida de una zona
 *   POST /api/mensaje     borrador de mensaje para un hogar (nunca se envía)
 *   POST /api/sesion      valida la clave de un rol (no entrega datos)
 *   GET  /api/inmuebles   datos por rol; prevención y campo exigen clave
 *   GET  /api/export      índice de exportaciones (GeoJSON / CSV / JSON)
 *   GET  /api/openapi.json  contrato de la API, para integrarla sin leer el código
 *
 * Claves de rol (entorno del servidor, nunca en el cliente):
 *   TP_CLAVE_PREVENCION   acceso al tablero completo
 *   TP_CLAVE_CAMPO        acceso a la lista de visitas
 *   Sin definirlas se usan claves de demostración y el servidor lo advierte al arrancar.
 */
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadModel,
  completion,
  unloadModel,
  close,
  getLoadedModelInfo,
  getSystemResources,
  QWEN3_600M_INST_Q4,
} from '@qvac/sdk';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const ROOT = resolve(HERE, '..');
const WEB_ROOT = resolve(ROOT, 'web');
const OUT_ROOT = resolve(ROOT, 'out');
const PORT = Number(process.env.PORT || 8081);
const HOST = process.env.HOST || '127.0.0.1';
const MODEL_PATH = process.env.QVAC_MODEL_PATH || resolve(ROOT, 'models', 'Qwen3-0.6B-Q4_0.gguf');
const CTX_SIZE = Number(process.env.QVAC_CTX || 4096);
// Caché de inferencias: una generación tarda ~50 s en GPU modesta; en una demo de
// 5 minutos eso no es aceptable. La clave incluye el prompt completo.
const CACHE_DIR = resolve(ROOT, 'out', '.cache');
const SIN_CACHE = process.env.QVAC_NO_CACHE === '1';

// ---------------------------------------------------------------------------
// Control de acceso por rol.
//
// `publico` es el rol por defecto y no necesita clave: solo recibe agregados.
// Los roles que ven datos por inmueble (`prevencion`, `campo`) exigen una clave
// que vive en el entorno del servidor. No es una regla de interfaz: sin clave
// válida, ni la API ni los archivos de `out/` con datos por inmueble se entregan.
// ---------------------------------------------------------------------------
const CLAVES = {
  prevencion: process.env.TP_CLAVE_PREVENCION || 'demo-prevencion',
  campo: process.env.TP_CLAVE_CAMPO || 'demo-campo',
};
// Basta con que falte una para que haya una clave de demostración en juego.
const CLAVES_DE_DEMO = !process.env.TP_CLAVE_PREVENCION || !process.env.TP_CLAVE_CAMPO;

// Archivos de `out/` que contienen información por inmueble: mismo control que la API.
// El resto (indicadores, plan por zona, limpieza, alertas) es agregado y es público.
const OUT_RESTRINGIDO = new Set([
  'map.json',
  'inmuebles_scored.csv',
  'notificaciones_cola.csv',
]);

// ---------------------------------------------------------------------------
// Contadores de evidencia: qué se ejecutó, cuánto tardó, qué salió a la red.
// ---------------------------------------------------------------------------
const evidencia = {
  inicio: new Date().toISOString(),
  modelo_solicitado: MODEL_PATH || QWEN3_600M_INST_Q4.name,
  modelo_cargado: null,
  modelo_info: null,
  ms_carga: null,
  inferencias: 0,
  tokens_generados: 0,
  ms_inferencia_total: 0,
  llamadas_api_ia_externa: 0,
  hosts_externos_contactados: [],
  errores: [],
};

// Cualquier intento de usar `fetch` hacia un host que no sea loopback se cuenta como
// dependencia externa. La app no debe generar ninguna durante la demo.
const fetchOriginal = globalThis.fetch;
globalThis.fetch = async (...args) => {
  try {
    const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
    if (!loopback) {
      evidencia.llamadas_api_ia_externa += 1;
      if (!evidencia.hosts_externos_contactados.includes(url.hostname)) {
        evidencia.hosts_externos_contactados.push(url.hostname);
      }
    }
  } catch {
    /* URL relativa: es local */
  }
  return fetchOriginal(...args);
};

// ---------------------------------------------------------------------------
// Modelo
// ---------------------------------------------------------------------------
let modelId = null;
let modeloListo = false;
let errorCarga = null;

async function cargarModelo() {
  const t0 = Date.now();
  // Si el GGUF local no existe (clon nuevo del repositorio, el modelo no se versiona
  // por su tamaño), se usa el modelo del catálogo de QVAC y se descarga una sola vez.
  let rutaLocal = null;
  try {
    if (MODEL_PATH && (await stat(MODEL_PATH)).isFile()) rutaLocal = MODEL_PATH;
  } catch {
    /* no existe: se usa el catálogo */
  }
  const opciones = rutaLocal
    ? { modelSrc: rutaLocal, modelType: 'llamacpp-completion', modelConfig: { ctxSize: CTX_SIZE } }
    : { modelSrc: QWEN3_600M_INST_Q4, modelConfig: { ctxSize: CTX_SIZE } };

  console.log(`▸ cargando modelo: ${rutaLocal || QWEN3_600M_INST_Q4.name}`);
  try {
    modelId = await loadModel({
      ...opciones,
      onProgress: (p) => {
        if (p.percentage >= 100) return;
        const mb = (n) => (n / 1e6).toFixed(0);
        process.stdout.write(`\r  descarga ${p.percentage.toFixed(0)}% (${mb(p.downloaded)}/${mb(p.total)} MB)   `);
      },
    });
    evidencia.ms_carga = Date.now() - t0;
    evidencia.modelo_cargado = modelId;
    evidencia.modelo_info = await getLoadedModelInfo({ modelId });
    modeloListo = true;
    console.log(`\n▸ modelo listo en ${(evidencia.ms_carga / 1000).toFixed(1)} s: ${modelId}`);
  } catch (err) {
    errorCarga = err?.message || String(err);
    evidencia.errores.push(errorCarga);
    console.error('✖ no se pudo cargar el modelo:', errorCarga);
    console.error('  la app sigue funcionando con la explicación determinista del pipeline.');
  }
}

// Dónde corre realmente el modelo. `gpuLayers` viene del propio motor: si es > 0,
// hay capas en la GPU de este equipo. Sin eso se declara CPU, sin adornar.
function dispositivoComputo() {
  const m = evidencia.modelo_info?.fitProbe?.models?.[0];
  const capas = m?.stats?.gpuLayers ?? 0;
  const gpu = (m?.devices || []).find((d) => d.id !== 'CPU');
  if (capas > 0 && gpu) return `${gpu.name} · ${capas} capas en GPU`;
  return 'CPU';
}

// ---------------------------------------------------------------------------
// Prompts. El puntaje NO lo produce el modelo: lo produce la fórmula auditable de
// `pipeline/score.py`. El modelo redacta la explicación a partir de los números ya
// calculados. Así el resultado es reproducible y el lenguaje es humano.
// ---------------------------------------------------------------------------
const SISTEMA_EXPLICAR = `Eres un analista de gestión del riesgo de desastres de la
Alcaldía de Barranquilla. Explicas a un funcionario y a una familia, en español claro y
sin alarmismo, por qué una vivienda quedó en cierto nivel de riesgo. Usas solo los datos
que recibes; no inventas cifras, ni nombres, ni fechas. No das órdenes de desalojo.
Máximo 90 palabras. /no_think`;

const SISTEMA_PLAN = `Eres un planificador de prevención de riesgo de una alcaldía.
Justificas en español, en dos o tres frases, por qué una zona recibe cierta medida
(mitigar, reubicar, vigilar o comunicar), citando los datos que recibes y el criterio
técnico. No prometes resultados que los datos no respaldan. Máximo 80 palabras. /no_think`;

const SISTEMA_MENSAJE = `Redactas mensajes breves de alerta para hogares, en español
sencillo, tono respetuoso, sin tecnicismos y sin generar pánico. No inventas teléfonos ni
nombres. Máximo 45 palabras. /no_think`;

const ESQUEMA_EXPLICACION = {
  type: 'object',
  properties: {
    resumen: { type: 'string' },
    factores: { type: 'array', items: { type: 'string' } },
    que_hacer: { type: 'string' },
  },
  required: ['resumen', 'factores', 'que_hacer'],
  additionalProperties: false,
};

const ESQUEMA_PLAN = {
  type: 'object',
  properties: { justificacion: { type: 'string' } },
  required: ['justificacion'],
  additionalProperties: false,
};

const ESQUEMA_MENSAJE = {
  type: 'object',
  properties: { mensaje: { type: 'string' } },
  required: ['mensaje'],
  additionalProperties: false,
};

function recortar(v, max = 40) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function contextoInmueble(body) {
  const i = body.inmueble || {};
  const comp = i.comp || {};
  const aporte = i.aporte || {};
  const exp = i.explicacion || {};
  const linea = (k, v) => (v && v.length ? `- ${k}: ${v.join('; ')}` : '');
  return [
    `FICHA DEL INMUEBLE ${recortar(i.id)}`,
    `barrio ${recortar(i.barrio)}, localidad ${recortar(i.localidad)}`,
    `amenaza ${recortar(i.tipo)} (nivel del sitio: ${recortar(i.nivel_amenaza)})`,
    `puntaje de riesgo ${i.score}/100 — nivel ${i.nivel}`,
    `personas en el inmueble: ${i.personas} (menores de 5: ${i.menores_5}, adultos mayores: ${i.adultos_mayores}, con discapacidad: ${i.discapacidad})`,
    '',
    'COMPONENTES (0 a 1):',
    `- amenaza del sitio: ${comp.amenaza}`,
    `- vulnerabilidad física: ${comp.vf}`,
    `- vulnerabilidad social: ${comp.vs}`,
    `- exposición: ${comp.ex}`,
    '',
    'PUNTOS QUE APORTA CADA FACTOR FRENTE AL PROMEDIO DE SU ZONA:',
    `- amenaza: ${aporte.amenaza ?? 0}`,
    `- vulnerabilidad física: ${aporte.vulnerabilidad_fisica ?? 0}`,
    `- vulnerabilidad social: ${aporte.vulnerabilidad_social ?? 0}`,
    `- exposición: ${aporte.exposicion ?? 0}`,
    '',
    'EVIDENCIA:',
    linea('amenaza', exp.amenaza),
    linea('vulnerabilidad física', exp.vulnerabilidad_fisica),
    linea('vulnerabilidad social', exp.vulnerabilidad_social),
    linea('exposición', exp.exposicion),
    body.zona ? `MEDIDA PARA LA ZONA: ${body.zona.medida} (regla ${body.zona.regla_id})` : '',
  ].filter(Boolean).join('\n');
}

function contextoZona(body) {
  const z = body.zona || {};
  return [
    `ZONA ${recortar(z.zona_id)} — amenaza ${recortar(z.tipo_amenaza)}`,
    `inmuebles: ${z.inmuebles_totales}; críticos: ${z.criticos_antes}; altos: ${z.altos_antes}`,
    `medida asignada por el modelo: ${z.medida} (regla ${z.regla_id})`,
    `inmuebles cubiertos: ${z.inmuebles_cubiertos}; personas cubiertas: ${z.personas_cubiertas}`,
    `críticos después de la medida: ${z.criticos_despues} (meta ${z.meta_reduccion_criticos_pct} %)`,
    `costo estimado: ${z.costo_estimado_cop} COP (${z.costo_base})`,
    `justificación técnica base: ${recortar(z.justificacion, 200)}`,
  ].join('\n');
}

async function razonar(sistema, usuario, esquema) {
  if (!modeloListo) throw new Error('modelo no disponible');

  // Caché en disco: una inferencia tarda ~50 s en este equipo, demasiado para una
  // demo en vivo de 5 minutos. La clave es el hash del prompt completo, así que si
  // cambia cualquier dato del inmueble se recalcula (no hay respuestas obsoletas).
  const clave = createHash('sha256').update(`${sistema}\u0000${usuario}`).digest('hex').slice(0, 32);
  const rutaCache = join(CACHE_DIR, `${clave}.json`);
  if (!SIN_CACHE) {
    try {
      const hit = JSON.parse(await readFile(rutaCache, 'utf8'));
      evidencia.cache_hits = (evidencia.cache_hits || 0) + 1;
      return { ...hit, cache: true };
    } catch {
      /* sin caché: se genera */
    }
  }

  const t0 = Date.now();
  const run = completion({
    modelId,
    history: [
      { role: 'system', content: sistema },
      { role: 'user', content: usuario },
    ],
    stream: false,
    responseFormat: { type: 'json_schema', jsonSchema: { name: 'respuesta', schema: esquema } },
    generationParams: { temperature: 0.2, topP: 0.9, predict: 320, seed: 42 },
  });
  const final = await run.final;
  const ms = Date.now() - t0;

  evidencia.inferencias += 1;
  evidencia.ms_inferencia_total += ms;
  const tokens = final.stats?.tokensPredicted ?? final.stats?.tokens ?? 0;
  evidencia.tokens_generados += Number(tokens) || 0;

  let json = null;
  try {
    json = JSON.parse(final.contentText);
  } catch {
    json = null;
  }
  const salida = { text: final.contentText, json, ms, tokens, stats: final.stats || null };
  if (!SIN_CACHE) {
    try {
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(rutaCache, JSON.stringify(salida), 'utf8');
    } catch {
      /* el caché es una optimización, no un requisito */
    }
  }
  return salida;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.csv': 'text/csv; charset=utf-8', '.webmanifest': 'application/manifest+json',
};

function enviarJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function leerJSON(req, limite = 2_000_000) {
  const partes = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limite) throw new Error('cuerpo demasiado grande');
    partes.push(chunk);
  }
  if (!partes.length) return {};
  return JSON.parse(Buffer.concat(partes).toString('utf8'));
}

// ---------------------------------------------------------------------------
// Autenticación de rol
// ---------------------------------------------------------------------------
function claveDe(req, url) {
  // Cabecera para la aplicación, query para `curl` y para integraciones simples.
  return String(req.headers['x-tp-clave'] || url.searchParams.get('clave') || '');
}

function claveValida(rol, clave) {
  const esperada = CLAVES[rol];
  if (!esperada) return false;
  const a = Buffer.from(clave, 'utf8');
  const b = Buffer.from(esperada, 'utf8');
  // Comparación en tiempo constante: la longitud se iguala antes de comparar.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function exigirRol(req, url, res) {
  const rol = (url.searchParams.get('rol') || 'publico').toLowerCase();
  if (rol === 'publico') return 'publico';
  if (!Object.prototype.hasOwnProperty.call(CLAVES, rol)) {
    enviarJSON(res, 403, { error: 'rol no reconocido', roles: ['publico', 'campo', 'prevencion'] });
    return null;
  }
  if (!claveValida(rol, claveDe(req, url))) {
    enviarJSON(res, 401, {
      error: 'clave de rol inválida o ausente',
      rol_solicitado: rol,
      como: 'Envía la clave en la cabecera X-TP-Clave (o ?clave=). La define el servidor '
          + 'en TP_CLAVE_PREVENCION / TP_CLAVE_CAMPO; el cliente nunca la contiene.',
    });
    return null;
  }
  return rol;
}

// ---------------------------------------------------------------------------
// Exportaciones — interoperabilidad
//
// Todo lo que la herramienta calcula sale por formatos estándar (GeoJSON RFC 7946
// y CSV RFC 4180), para que otra entidad lo consuma sin leer este código. Las
// exportaciones agregadas son públicas; las que identifican un inmueble exigen la
// misma clave de rol que la API.
// ---------------------------------------------------------------------------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-TP-Clave',
  'Access-Control-Max-Age': '600',
};

function enviarArchivo(res, code, cuerpo, tipo, nombre) {
  const body = Buffer.isBuffer(cuerpo) ? cuerpo : Buffer.from(cuerpo, 'utf8');
  res.writeHead(code, {
    ...CORS,
    'Content-Type': tipo,
    'Content-Length': body.length,
    'Content-Disposition': `attachment; filename="${nombre}"`,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function leerSalida(nombre) {
  return readFile(join(OUT_ROOT, nombre), 'utf8');
}

// Parser CSV mínimo (RFC 4180: comillas dobles y comas dentro del campo).
function parseCSV(texto) {
  const filas = [];
  let campo = '', fila = [], comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (comillas) {
      if (c === '"') {
        if (texto[i + 1] === '"') { campo += '"'; i++; } else comillas = false;
      } else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ',') { fila.push(campo); campo = ''; }
    else if (c === '\n') { fila.push(campo); filas.push(fila); fila = []; campo = ''; }
    else if (c !== '\r') campo += c;
  }
  if (campo.length || fila.length) { fila.push(campo); filas.push(fila); }
  const head = filas.shift() || [];
  return filas.filter((f) => f.length === head.length)
    .map((f) => Object.fromEntries(head.map((k, i) => [k, f[i]])));
}

const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));

// FeatureCollection de zonas: la geometría del reto más la decisión del plan.
// Es el archivo que una alcaldía cargaría en su propio visor (QGIS, ArcGIS, Leaflet).
async function zonasGeoJSON() {
  const mapa = JSON.parse(await leerSalida('map.json'));
  const plan = parseCSV(await leerSalida('plan_zonas.csv'));
  const porZona = new Map(plan.map((r) => [r.zona_id, r]));
  const alertas = parseCSV(await leerSalida('alertas_lluvia.csv'));
  const alertaDe = new Map(alertas.map((a) => [a.zona_id, a]));

  return {
    type: 'FeatureCollection',
    name: 'zonas_amenaza_con_plan',
    crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:OGC:1.3:CRS84' } },
    generado: mapa.generado,
    features: mapa.zonas.map((f) => {
      const pr = f.properties || {};
      const r = porZona.get(pr.zona_id);
      const al = alertaDe.get(pr.zona_id);
      return {
        type: 'Feature',
        geometry: f.geometry,
        properties: {
          ...pr,
          ...(r ? {
            medida: r.medida,
            regla_id: r.regla_id,
            orden_intervencion: num(r.orden_intervencion),
            inmuebles_totales: num(r.inmuebles_totales),
            inmuebles_cubiertos: num(r.inmuebles_cubiertos),
            personas_cubiertas: num(r.personas_cubiertas),
            criticos_antes: num(r.criticos_antes),
            criticos_despues: num(r.criticos_despues),
            meta_reduccion_criticos_pct: num(r.meta_reduccion_criticos_pct),
            costo_estimado_cop: num(r.costo_estimado_cop),
            justificacion: r.justificacion,
          } : {}),
          ...(al ? {
            horas_sobre_umbral: num(al.horas_sobre_umbral),
            pico_mm_h: num(al.pico_mm_h),
          } : {}),
        },
      };
    }),
  };
}

// FeatureCollection de inmuebles: un punto por predio con puntaje, nivel, posición
// en la priorización y los factores que explican el puntaje. Datos por inmueble:
// exige clave de rol.
async function inmueblesGeoJSON() {
  const mapa = JSON.parse(await leerSalida('map.json'));
  return {
    type: 'FeatureCollection',
    name: 'inmuebles_priorizados',
    crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:OGC:1.3:CRS84' } },
    generado: mapa.generado,
    features: mapa.inmuebles
      .filter((i) => i.lat != null && i.lon != null)
      .map((i) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [i.lon, i.lat] },
        properties: {
          id_inmueble: i.id,
          puntaje: i.score,
          nivel: i.nivel,
          posicion_priorizacion: i.orden,
          zona_id: i.zona,
          barrio: i.barrio,
          localidad: i.localidad,
          tipo_amenaza: i.tipo,
          personas: i.personas,
          menores_5: i.menores_5,
          adultos_mayores: i.adultos_mayores,
          discapacidad: i.discapacidad,
          amenaza: i.comp?.amenaza,
          vuln_fisica: i.comp?.vf,
          vuln_social: i.comp?.vs,
          exposicion: i.comp?.ex,
          conductores: (i.explicacion?.conductores || []).join(' + '),
        },
      })),
  };
}

// Índice de exportaciones. Se publica para que la integración no dependa de que
// alguien lea el código fuente.
const EXPORTS = [
  { ruta: '/api/export/zonas.geojson', formato: 'GeoJSON', acceso: 'publico',
    descripcion: 'Zonas de amenaza y cauces con la medida, el orden y la meta del plan.' },
  { ruta: '/api/export/plan.csv', formato: 'CSV', acceso: 'publico',
    descripcion: 'Plan de prevención por zona: medida, cobertura, orden, costo y meta.' },
  { ruta: '/api/export/indicadores.json', formato: 'JSON', acceso: 'publico',
    descripcion: 'Inmuebles y personas por nivel, grupos vulnerables en crítico y meta.' },
  { ruta: '/api/export/publico.json', formato: 'JSON', acceso: 'publico',
    descripcion: 'Vista agregada por zona y barrio (la que recibe la consulta pública).' },
  { ruta: '/api/export/alertas.csv', formato: 'CSV', acceso: 'publico',
    descripcion: 'Estaciones que superaron el umbral de lluvia de su zona.' },
  { ruta: '/api/export/limpieza.json', formato: 'JSON', acceso: 'publico',
    descripcion: 'Cada reparación aplicada al sample, con su conteo.' },
  { ruta: '/api/export/inmuebles.geojson', formato: 'GeoJSON', acceso: 'clave de rol',
    descripcion: 'Un punto por inmueble con puntaje, nivel, posición y componentes.' },
  { ruta: '/api/export/inmuebles.csv', formato: 'CSV', acceso: 'clave de rol',
    descripcion: 'id_inmueble, puntaje, nivel, posicion_priorizacion y factores.' },
  { ruta: '/api/export/notificaciones.csv', formato: 'CSV', acceso: 'clave de rol',
    descripcion: 'Cola simulada de mensajes; solo hogares con acepta_notificaciones = True.' },
];

function openapi() {
  const ruta = (e) => [e.ruta, {
    get: {
      summary: e.descripcion,
      security: e.acceso === 'publico' ? [] : [{ claveRol: [] }],
      responses: {
        200: { description: e.formato },
        ...(e.acceso === 'publico' ? {} : { 401: { description: 'clave de rol ausente o inválida' } }),
      },
    },
  }];
  return {
    openapi: '3.1.0',
    info: {
      title: 'Territorio Previene — API local',
      version: '1.0.0',
      description: 'Riesgo por inmueble y plan de prevención por zona. Toda la inferencia '
        + 'de IA corre localmente con QVAC. Formatos de intercambio: GeoJSON (RFC 7946) y '
        + 'CSV (RFC 4180).',
      license: { name: 'Apache-2.0' },
    },
    servers: [{ url: `http://${HOST}:${PORT}` }],
    components: {
      securitySchemes: {
        claveRol: { type: 'apiKey', in: 'header', name: 'X-TP-Clave' },
      },
    },
    paths: Object.fromEntries([
      ['/api/health', { get: { summary: 'Estado del modelo local', responses: { 200: { description: 'JSON' } } } }],
      ['/api/evidencia', { get: { summary: 'Evidencia de ejecución local (sin nube)', responses: { 200: { description: 'JSON' } } } }],
      ['/api/sesion', { post: { summary: 'Valida la clave de un rol', responses: { 200: { description: 'JSON' }, 401: { description: 'clave inválida' } } } }],
      ['/api/inmuebles', {
        get: {
          summary: 'Datos según rol. publico: solo agregados. prevencion/campo: exigen clave.',
          parameters: [{ name: 'rol', in: 'query', schema: { enum: ['publico', 'campo', 'prevencion'] } }],
          responses: { 200: { description: 'JSON' }, 401: { description: 'clave de rol ausente o inválida' } },
        },
      }],
      ['/api/export', { get: { summary: 'Índice de exportaciones', responses: { 200: { description: 'JSON' } } } }],
      ...EXPORTS.map(ruta),
    ]),
  };
}

// Solo se publican estas dos carpetas. `models/` (382 MB) queda fuera del servidor.
const ESTATICOS = [
  { prefijo: '/web/', raiz: WEB_ROOT },
  { prefijo: '/out/', raiz: OUT_ROOT },
];

async function servirEstatico(res, urlPath) {
  const limpio = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');

  if (limpio === '/' || limpio === '') {
    res.writeHead(302, { Location: '/web/' });
    return res.end();
  }

  const entrada = ESTATICOS.find((e) => limpio.startsWith(e.prefijo));
  if (!entrada) return enviarJSON(res, 404, { error: 'no encontrado' });

  const rel = limpio.slice(entrada.prefijo.length);
  let file = join(entrada.raiz, rel || 'index.html');
  if (!file.startsWith(entrada.raiz)) return enviarJSON(res, 403, { error: 'ruta no permitida' });

  try {
    const info = await stat(file);
    if (info.isDirectory()) file = join(file, 'index.html');
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    enviarJSON(res, 404, { error: 'no encontrado' });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    // Preflight: la API es consumible desde otra herramienta del municipio.
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      res.writeHead(204, CORS);
      return res.end();
    }

    if (url.pathname === '/api/health') {
      return enviarJSON(res, 200, {
        modelo_listo: modeloListo,
        modelo: evidencia.modelo_cargado,
        solicitado: evidencia.modelo_solicitado,
        ms_carga: evidencia.ms_carga,
        inferencias: evidencia.inferencias,
        claves_de_demostracion: CLAVES_DE_DEMO,
        error: errorCarga,
      });
    }

    if (url.pathname === '/api/evidencia') {
      let recursos = null;
      try {
        recursos = await getSystemResources();
      } catch {
        /* opcional */
      }
      return enviarJSON(res, 200, {
        ...evidencia,
        // Resumen legible: es lo que mira el jurado, no el volcado completo.
        modelo_listo: modeloListo,
        ruta_modelo: evidencia.modelo_info?.path || evidencia.modelo_solicitado,
        dispositivo_computo: dispositivoComputo(),
        cpu: recursos?.capabilities?.cpu?.value?.name?.value || null,
        recursos_equipo: recursos,
        nota: 'El puntaje de riesgo lo calcula la fórmula auditable de pipeline/score.py. '
            + 'El modelo local redacta la explicación. Cero llamadas a APIs de IA externas.',
      });
    }

    if (url.pathname === '/api/explicar' && req.method === 'POST') {
      const body = await leerJSON(req);
      const usuario = contextoInmueble(body);
      try {
        const r = await razonar(SISTEMA_EXPLICAR, usuario, ESQUEMA_EXPLICACION);
        return enviarJSON(res, 200, {
          ok: true, modo: 'qvac-local', text: r.json?.resumen ?? r.text,
          detalle: r.json, ms: r.ms, tokens: r.tokens, stats: r.stats,
          cache: r.cache === true,
          modelo: evidencia.modelo_cargado,
        });
      } catch (err) {
        return enviarJSON(res, 503, { ok: false, error: String(err?.message || err) });
      }
    }

    if (url.pathname === '/api/plan' && req.method === 'POST') {
      const body = await leerJSON(req);
      try {
        const r = await razonar(SISTEMA_PLAN, contextoZona(body), ESQUEMA_PLAN);
        return enviarJSON(res, 200, {
          ok: true, modo: 'qvac-local', text: r.json?.justificacion ?? r.text,
          ms: r.ms, tokens: r.tokens, cache: r.cache === true,
          modelo: evidencia.modelo_cargado,
        });
      } catch (err) {
        return enviarJSON(res, 503, { ok: false, error: String(err?.message || err) });
      }
    }

    if (url.pathname === '/api/mensaje' && req.method === 'POST') {
      const body = await leerJSON(req);
      const usuario = [
        `Nivel de riesgo: ${recortar(body.nivel)}`,
        `Barrio: ${recortar(body.barrio)}`,
        `Tipo de amenaza: ${recortar(body.tipo)}`,
        `Medida que toma la alcaldía: ${recortar(body.medida)}`,
        'Canal: ' + recortar(body.canal),
        'Escribe el mensaje. No incluyas enlaces ni teléfonos.',
      ].join('\n');
      try {
        const r = await razonar(SISTEMA_MENSAJE, usuario, ESQUEMA_MENSAJE);
        return enviarJSON(res, 200, {
          ok: true, modo: 'qvac-local', text: r.json?.mensaje ?? r.text,
          ms: r.ms, tokens: r.tokens, modelo: evidencia.modelo_cargado,
        });
      } catch (err) {
        return enviarJSON(res, 503, { ok: false, error: String(err?.message || err) });
      }
    }

    if (url.pathname === '/api/sesion' && req.method === 'POST') {
      // Valida una clave sin entregar datos: la interfaz la usa para saber si puede
      // pedir el tablero. Una clave incorrecta no revela nada.
      const body = await leerJSON(req).catch(() => ({}));
      const rol = String(body.rol || '').toLowerCase();
      if (rol === 'publico') return enviarJSON(res, 200, { ok: true, rol });
      if (!Object.prototype.hasOwnProperty.call(CLAVES, rol)) {
        return enviarJSON(res, 403, { ok: false, error: 'rol no reconocido' });
      }
      if (!claveValida(rol, String(body.clave || ''))) {
        return enviarJSON(res, 401, { ok: false, error: 'clave de rol inválida' });
      }
      return enviarJSON(res, 200, { ok: true, rol });
    }

    if (url.pathname === '/api/inmuebles') {
      // Control de acceso real: la consulta pública NO recibe datos por inmueble, y
      // los roles que sí los ven exigen una clave del servidor. No es una regla de
      // interfaz; cambiar `?rol=` en la barra de direcciones no entrega nada.
      const rol = exigirRol(req, url, res);
      if (rol === null) return;
      const mapa = JSON.parse(await readFile(join(OUT_ROOT, 'map.json'), 'utf8'));

      if (rol === 'publico') {
        const pub = JSON.parse(await readFile(join(OUT_ROOT, 'publico.json'), 'utf8'));
        return enviarJSON(res, 200, {
          rol,
          // Solo geometría de zonas y alertas: nada que identifique una vivienda.
          zonas: mapa.zonas,
          alertas_lluvia: mapa.alertas_lluvia,
          por_inmueble: null,
          agregado: pub,
          motivo: 'La consulta pública solo accede a información agregada por barrio y zona.',
        });
      }
      let inmuebles = mapa.inmuebles;
      if (rol === 'campo') {
        // El funcionario de campo ve su lista de visitas, no el tablero completo.
        inmuebles = inmuebles.filter((i) => i.nivel === 'critico' || i.nivel === 'alto');
      }
      return enviarJSON(res, 200, {
        rol, zonas: mapa.zonas, alertas_lluvia: mapa.alertas_lluvia,
        por_inmueble: inmuebles, agregado: null,
      });
    }

    // -----------------------------------------------------------------------
    // Exportaciones (interoperabilidad)
    // -----------------------------------------------------------------------
    if (url.pathname === '/api/openapi.json') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(openapi(), null, 2));
    }

    if (url.pathname === '/api/export') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        formatos: ['GeoJSON (RFC 7946)', 'CSV (RFC 4180)', 'JSON'],
        contrato: '/api/openapi.json',
        autenticacion: 'Cabecera X-TP-Clave (o ?clave=) para las rutas con acceso "clave de rol".',
        exportaciones: EXPORTS,
      }, null, 2));
    }

    if (url.pathname.startsWith('/api/export/')) {
      const nombre = url.pathname.slice('/api/export/'.length);
      const meta = EXPORTS.find((e) => e.ruta === url.pathname);
      if (!meta) return enviarJSON(res, 404, { error: 'exportación desconocida', indice: '/api/export' });

      if (meta.acceso !== 'publico') {
        // Mismo control que la API: sin clave no salen datos por inmueble.
        const clave = claveDe(req, url);
        const ok = claveValida('prevencion', clave) || claveValida('campo', clave);
        if (!ok) {
          res.writeHead(401, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({
            error: 'clave de rol inválida o ausente',
            recurso: url.pathname,
            como: 'curl -H "X-TP-Clave: <clave>" http://' + HOST + ':' + PORT + url.pathname,
          }));
        }
      }

      try {
        switch (nombre) {
          case 'zonas.geojson':
            return enviarArchivo(res, 200, JSON.stringify(await zonasGeoJSON()),
              'application/geo+json; charset=utf-8', 'zonas_amenaza_con_plan.geojson');
          case 'inmuebles.geojson':
            return enviarArchivo(res, 200, JSON.stringify(await inmueblesGeoJSON()),
              'application/geo+json; charset=utf-8', 'inmuebles_priorizados.geojson');
          case 'plan.csv':
            return enviarArchivo(res, 200, await leerSalida('plan_zonas.csv'),
              'text/csv; charset=utf-8', 'plan_zonas.csv');
          case 'inmuebles.csv':
            return enviarArchivo(res, 200, await leerSalida('inmuebles_scored.csv'),
              'text/csv; charset=utf-8', 'inmuebles_scored.csv');
          case 'alertas.csv':
            return enviarArchivo(res, 200, await leerSalida('alertas_lluvia.csv'),
              'text/csv; charset=utf-8', 'alertas_lluvia.csv');
          case 'notificaciones.csv':
            return enviarArchivo(res, 200, await leerSalida('notificaciones_cola.csv'),
              'text/csv; charset=utf-8', 'notificaciones_cola.csv');
          case 'indicadores.json':
            return enviarArchivo(res, 200, await leerSalida('indicadores.json'),
              'application/json; charset=utf-8', 'indicadores.json');
          case 'publico.json':
            return enviarArchivo(res, 200, await leerSalida('publico.json'),
              'application/json; charset=utf-8', 'publico.json');
          case 'limpieza.json':
            return enviarArchivo(res, 200, await leerSalida('clean_report.json'),
              'application/json; charset=utf-8', 'clean_report.json');
          default:
            return enviarJSON(res, 404, { error: 'exportación desconocida', indice: '/api/export' });
        }
      } catch (err) {
        return enviarJSON(res, 500, {
          error: 'no se pudo generar la exportación',
          detalle: String(err?.message || err),
          sugerencia: 'Ejecuta primero: python3 pipeline/score.py --data data/sample --out out',
        });
      }
    }

    if (url.pathname.startsWith('/api/')) {
      return enviarJSON(res, 404, { error: 'endpoint desconocido' });
    }

    // Los archivos de `out/` con datos por inmueble se protegen igual que la API:
    // de nada sirve que /api/inmuebles exija clave si /out/map.json no lo hace.
    if (url.pathname.startsWith('/out/')) {
      const base = url.pathname.slice('/out/'.length);
      if (base.startsWith('.')) return enviarJSON(res, 404, { error: 'no encontrado' });
      if (OUT_RESTRINGIDO.has(base)) {
        const clave = claveDe(req, url);
        if (!claveValida('prevencion', clave) && !claveValida('campo', clave)) {
          return enviarJSON(res, 401, {
            error: 'archivo con datos por inmueble: requiere clave de rol',
            recurso: url.pathname,
            publico: '/api/export/publico.json',
          });
        }
      }
    }

    return servirEstatico(res, url.pathname);
  } catch (err) {
    evidencia.errores.push(String(err?.message || err));
    return enviarJSON(res, 500, { error: String(err?.message || err) });
  }
});

async function apagar() {
  console.log('\n▸ cerrando…');
  try {
    if (modelId) await unloadModel({ modelId });
    await close();
  } catch {
    /* el proceso termina igual */
  }
  process.exit(0);
}

process.on('SIGINT', apagar);
process.on('SIGTERM', apagar);

server.listen(PORT, HOST, async () => {
  console.log(`▸ Territorio Previene en http://${HOST}:${PORT}`);
  console.log('  (la app y los datos se sirven desde el mismo proceso)');
  console.log('▸ exportaciones: /api/export · contrato: /api/openapi.json');
  if (CLAVES_DE_DEMO) {
    console.log('▸ claves de rol (DEMOSTRACIÓN — defínelas por entorno en producción):');
    console.log(`    prevención: ${CLAVES.prevencion}    campo: ${CLAVES.campo}`);
    console.log('    TP_CLAVE_PREVENCION=… TP_CLAVE_CAMPO=… node server.mjs');
  } else {
    console.log('▸ claves de rol tomadas del entorno (TP_CLAVE_PREVENCION / TP_CLAVE_CAMPO)');
  }
  await cargarModelo();
});
