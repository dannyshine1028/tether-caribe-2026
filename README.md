# Territorio Previene

Herramienta de planeación para la prevención del riesgo por zona: reúne los inmuebles
en amenaza, les asigna un nivel de riesgo explicable y propone un plan de intervención
por zona con medida, orden y meta de reducción.

**Toda la inferencia de IA corre localmente con QVAC (by Tether).** No hay llamadas a
APIs de IA en la nube: la aplicación funciona con la red desconectada.

Reto: *Tether Caribe Hack 2026* — Universidad Americana, Barranquilla.

---

## 1. Qué resuelve

El equipo de prevención del riesgo tiene que decidir **a qué zona ir primero, con qué
medida y por qué**, antes de que ocurra el desastre. Hoy la información está dispersa en
fichas de visita, bases de predios y reportes de eventos. Esta herramienta la unifica y
responde dos preguntas en segundos:

- «¿Qué zonas atiendo primero, con qué medida y por qué?»
- «¿Cuántos inmuebles críticos bajan de nivel si ejecuto el plan?»

Con el sample: **11 inmuebles críticos** (42 personas, de ellas 4 menores de 5 años,
8 adultos mayores y 3 personas con discapacidad). El plan los lleva a **0** con una
inversión estimada de **306.450.000 COP**.

## 2. Arranque rápido

Requisitos: Python 3.10+ (solo biblioteca estándar) y Node.js 20+.

```bash
cd tether-caribe-2026

# 1. Generar los datos derivados (limpieza + puntajes + plan)
python3 pipeline/score.py --data data/sample --out out

# 2. Puente de inferencia local (QVAC) + servidor de la app
cd qvac
npm install
node server.mjs
```

Abrir **http://127.0.0.1:8081**.

El modelo GGUF se carga al arrancar (unos 8 s en GPU). Si no está en `models/`, el
puente descarga `Qwen3-0.6B` del registro de QVAC la primera vez y lo deja en disco.

> **Clon nuevo.** El GGUF no se versiona (365 MB). En un clon recién bajado basta con
> arrancar: el puente detecta que falta el archivo y usa el modelo del catálogo de QVAC.
> Verificado: `modelo listo en 11,6 s` sin archivo local.

### Verificar que la inferencia es local

```bash
# con el servidor arriba
curl -s http://127.0.0.1:8081/api/health
# -> {"modelo_listo":true,...,"backendDevice":"gpu"}
```

La prueba para el jurado: **desconectar la red y usar la aplicación**. El mapa usa
teselas locales (`web/tiles/`), los datos son archivos, y el modelo ya está en disco.
Nada deja de funcionar.

## 3. Estructura

```
tether-caribe-2026/
├── data/
│   ├── make_sample.py        genera un sample sintético con los defectos documentados
│   └── sample/               CSV + GeoJSON del reto
├── pipeline/score.py         limpieza, modelo de riesgo, plan por zona
├── out/                      resultados (ver §4)
├── qvac/server.mjs           puente de inferencia local + servidor de la app
├── web/                      aplicación (HTML/JS, Leaflet local)
├── models/                   pesos GGUF
├── tools/fetch_tiles.py      empaqueta teselas para uso sin internet
└── docs/
    ├── MODELO_RIESGO.md      especificación completa del modelo
    └── ARQUITECTURA.md       arquitectura, interoperabilidad y datos personales
```

## 4. Resultados (`out/`)

| Archivo | Contenido |
|---|---|
| `inmuebles_scored.csv` | `id_inmueble`, `puntaje`, `nivel`, `prioridad` + zona, barrio y factores que explican el puntaje |
| `plan_zonas.csv` | por zona: regla aplicada, medida, cobertura, orden, costo y meta de reducción |
| `indicadores.json` | inmuebles/personas/hogares por nivel, grupos vulnerables en crítico, meta agregada |
| `clean_report.json` | cada reparación aplicada, con conteo |
| `publico.json` | vista pública **agregada por zona** (sin datos por inmueble) |
| `alertas_lluvia.csv` | estaciones que superaron el umbral de su zona |
| `medidas_comparacion.csv` | reubicar vs mitigar, con costo por crítico evitado |
| `notificaciones_cola.csv` | cola de mensajes simulados (solo hogares que aceptan) |
| `map.json` | payload listo para el mapa (zonas + puntos + explicación) |

Reproducibilidad: el pipeline es determinista. Correrlo dos veces produce archivos
idénticos (verificado con `cmp`).

## 5. Modelo de riesgo

```
riesgo = amenaza × (0.55 × vuln_física + 0.45 × vuln_social) × exposición
puntaje = round(riesgo × 100)

crítico >= 60 · alto >= 45 · medio >= 28 · bajo < 28
```

Cada subíndice usa anclas fijas (no se re-escala al conjunto de datos), así que un
puntaje significa lo mismo entre barrios y en el tiempo. La especificación completa,
con todas las tablas y los límites conocidos, está en
[`docs/MODELO_RIESGO.md`](docs/MODELO_RIESGO.md).

Cada inmueble guarda **por qué** tiene su puntaje: los cuatro componentes, cuántos
puntos aporta cada uno frente a la mediana de su zona, y las frases de evidencia
(«pendiente 24° (+0.08)», «material zinc (0.85)»).

## 6. Plan por zona

Siete reglas, la primera que aplica gana. El `regla_id` queda en el CSV (y en las
propiedades de `zonas.geojson`) para que la
decisión sea auditable.

| id | Condición | Medida |
|---|---|---|
| R1 | deslizamiento + crítico + tenencia insegura | reubicar |
| R2 | deslizamiento + crítico | mitigar |
| R3 | inundación + 2 críticos | mitigar (obra de zona) |
| R4 | inundación + alto | mitigar |
| R5 | incendio + crítico | mitigar (desmonte) |
| R6 | incendio | comunicar |
| R7 | resto | vigilar |

La **meta de reducción** se obtiene recalculando el riesgo con la medida aplicada, no
con un descuento arbitrario: reubicar lleva la exposición a cero; mitigar baja la
amenaza (×0.85-0.90) y sube un escalón material/estado; vigilar y comunicar no cambian
el puntaje porque miden, no intervienen.

## 7. Roles y control de acceso

La aplicación arranca en **consulta pública**, el rol sin privilegios. Los roles que
ven datos por inmueble exigen una clave que vive en el entorno del servidor:

| Rol | Clave | Recibe |
|---|---|---|
| `publico` | — | **solo agregados por zona y barrio**; `por_inmueble: null` |
| `campo` | `TP_CLAVE_CAMPO` | inmuebles críticos y altos (lista de visitas) |
| `prevencion` | `TP_CLAVE_PREVENCION` | tablero completo |
| otro | — | 403 |

```bash
TP_CLAVE_PREVENCION=… TP_CLAVE_CAMPO=… node server.mjs
```

Sin esas variables el puente arranca con **claves de demostración**, lo imprime al
arrancar y lo declara en `/api/health` (`claves_de_demostracion: true`), para que
nadie confunda la demo con un despliegue.

La clave viaja en la cabecera `X-TP-Clave` y se guarda solo en la pestaña
(`sessionStorage`). **Cambiar `?rol=` en la barra de direcciones no entrega nada:**

```bash
curl -s "http://127.0.0.1:8081/api/inmuebles?rol=prevencion"
# -> HTTP 401 {"error":"clave de rol inválida o ausente", ...}

curl -s -H "X-TP-Clave: $TP_CLAVE_PREVENCION" \
     "http://127.0.0.1:8081/api/inmuebles?rol=prevencion" | head -c 80
```

El mismo control cubre los archivos de `out/`: `map.json`,
`inmuebles_scored.csv` y `notificaciones_cola.csv` también responden 401 sin clave.
De poco serviría proteger la API dejando el archivo al descubierto.

La pestaña **Datos** trae el botón «Probar acceso sin clave», que hace esa petición a
la vista del jurado y muestra el 401 en pantalla.

## 8. Interoperabilidad: exportar y consumir

Todo lo que calcula la herramienta sale en formatos estándar, para que otra entidad
la consuma sin leer este código. Índice en `/api/export`, contrato en
`/api/openapi.json` (OpenAPI 3.1).

| Ruta | Formato | Acceso |
|---|---|---|
| `/api/export/zonas.geojson` | GeoJSON (RFC 7946) | público |
| `/api/export/plan.csv` | CSV (RFC 4180) | público |
| `/api/export/indicadores.json` | JSON | público |
| `/api/export/publico.json` | JSON | público |
| `/api/export/alertas.csv` | CSV | público |
| `/api/export/limpieza.json` | JSON | público |
| `/api/export/inmuebles.geojson` | GeoJSON | clave de rol |
| `/api/export/inmuebles.csv` | CSV | clave de rol |
| `/api/export/notificaciones.csv` | CSV | clave de rol |

```bash
# zonas con la medida, el orden y la meta del plan: se abre en QGIS tal cual
curl -s http://127.0.0.1:8081/api/export/zonas.geojson -o zonas.geojson

# puntos por inmueble (requiere clave)
curl -s -H "X-TP-Clave: $TP_CLAVE_PREVENCION" \
     http://127.0.0.1:8081/api/export/inmuebles.geojson -o inmuebles.geojson
```

`zonas.geojson` no es la geometría pelada: cada polígono lleva la medida asignada,
la regla que la justifica, el orden de intervención, la cobertura, el costo y la meta
de reducción. Es el archivo que un municipio cargaría en su propio visor.

Las respuestas llevan `Access-Control-Allow-Origin: *`, así que otra herramienta del
municipio puede consultarlas desde el navegador. Las rutas con datos por inmueble
siguen exigiendo la clave.

## 9. Datos personales

- Solo se usa el sample sintético o datos abiertos publicados. **Nunca datos reales.**
- Los teléfonos del sample están enmascarados (`***-***-1234`). No hay números reales.
- Los mensajes a un hogar se generan **solo si `acepta_notificaciones = True`**, y la
  demo **no envía**: simula el envío y deja constancia (`simulado: True`).
- La vista pública es agregada por zona/barrio.
- Detalle en [`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md).

## 10. Limpieza de datos

El sample trae defectos intencionales. El pipeline los repara y **registra cada
reparación** en `clean_report.json`, porque ese registro es parte de la evaluación
técnica:

| Defecto | Tratamiento |
|---|---|
| 5 filas duplicadas | eliminadas por huella completa |
| 12 coordenadas invertidas (lat/lon) | detectadas por rango y reintercambiadas |
| Direcciones fuera de la ventana de Barranquilla | marcadas, sin coordenada |
| 561 variantes de escritura de barrio | normalizadas a la forma más frecuente |
| Pendientes vacías o > 90° | puestas a 0 y contadas |
| Material/estado vacíos o desconocidos | valor neutro documentado |

## 11. Bonus implementados

- Alertas por zona cuando la lluvia supera el umbral (`alertas_lluvia.csv`).
- Costeo del plan y comparación mitigar vs reubicar por costo por crítico evitado.
- Cola de notificaciones respetando `acepta_notificaciones`.
- Ficha del inmueble con explicación legible.
- Interfaz con roles diferenciados y filtros por localidad, barrio, zona y amenaza.
- Exportación en GeoJSON y CSV con contrato OpenAPI publicado.

## 12. Sin conexión

La aplicación no depende de internet:

- Leaflet y sus estilos están en `web/vendor/`.
- Las teselas del mapa están en `web/tiles/`: 558 archivos, zoom 12 a 15,
  descargadas de **OpenStreetMap** (© colaboradores de OpenStreetMap, ODbL) y
  empaquetadas para poder trabajar sin red; la atribución se muestra en el mapa.
  Abarcan la ventana de Barranquilla donde cae todo el sample. `tools/fetch_tiles.py`
  las regenera. El mapa se limita a esa ventana (`maxBounds`) y reescala el zoom 15
  más allá de z15, así que nunca pide una tesela que no esté empaquetada.
- Los datos son archivos locales.
- La inferencia es local vía QVAC.

## 13. Grabar la demo

El video de la demo se regenera con un comando. Recorre la aplicación real, lleva los
subtítulos quemados (no hace falta audio) y dura **1:48**, por debajo del límite de 2
minutos del reto:

```bash
cd qvac && node server.mjs          # dejarlo corriendo en otra terminal
python3 tools/prewarm.py            # llena el caché de explicaciones
python3 tools/record_demo.py --comprobar   # verifica antes de gastar 2 minutos
python3 tools/record_demo.py               # -> docs/demo.webm y docs/demo.mp4
```

Con la red desconectada, `--sin-red` rotula el video como tal. El script **verifica** la
afirmación: si el equipo todavía tiene salida a internet, aborta en vez de rotular algo
que no es cierto.

Antes de grabar fuerza una inferencia real, para que el panel «Evidencia IA» muestre
trabajo del equipo y no los contadores en cero del caché. Si un paso no encuentra su
botón, falla en voz alta: es preferible a publicar un video incompleto sin notarlo.

## 14. Licencia

Apache-2.0. Ver [`LICENSE`](LICENSE).
