# Texto para Devpost

Copiar y pegar en el formulario de envío. Campos en el orden que pide Devpost.

---

## Project name

Territorio Previene

## Elevator pitch (tagline)

Plan de prevención del riesgo por zona, con IA 100 % local en QVAC.

## About the project

### Inspiration

El equipo de prevención del riesgo decide **antes** del desastre, no después. Pero la
información vive dispersa: fichas de visita en papel, bases de predios en un sistema,
reportes de emergencias en otro, mapas de amenaza en un PDF. Nadie los cruza.

La pregunta que un coordinador hace cada temporada de lluvias es concreta: *¿a qué zona
voy primero, con qué medida, y cuántos inmuebles críticos logro bajar?* Sin una respuesta
defendible, el presupuesto se reparte por presión y no por riesgo.

Construimos la herramienta que responde esa pregunta en segundos, y que puede defenderse
frente a una contraloría porque **cada número tiene una explicación**.

### What it does

1. **Limpia** el sample y registra cada reparación (915 filas → 910, con detalle de
   duplicados, coordenadas invertidas, barrios con variantes de escritura, pendientes
   imposibles).
2. **Puntúa los 910 inmuebles** de 0 a 100 y los clasifica en crítico / alto / medio / bajo.
3. **Los sitúa en un mapa interactivo**: polígonos de amenaza alta y media, cauces e
   inmuebles coloreados por nivel, con una lista priorizada y filtros por localidad,
   barrio, zona y tipo de amenaza.
4. **Explica cada puntaje**: qué variable lo subió, comparado con la mediana de su propia
   zona (comparar contra cero no informa: en una zona de amenaza alta todos tienen amenaza
   alta).
5. **Genera un plan por zona** con 7 reglas auditables: medida, inmuebles y personas
   cubiertas, orden de intervención, costo y meta de reducción **recalculada** aplicando
   la medida — no un descuento inventado.
6. **Separa roles en el servidor**: la aplicación arranca en consulta pública (solo
   agregados por zona y barrio); ver datos por vivienda exige una clave que vive en el
   entorno del servidor. Cambiar `?rol=` en la URL devuelve **401**, y los archivos de
   `out/` con datos por inmueble están protegidos igual.
7. **Exporta en formatos estándar**: GeoJSON (RFC 7946) y CSV (RFC 4180), con el
   contrato de la API publicado en `/api/openapi.json`. `zonas.geojson` sale con la
   medida, el orden y la meta en las propiedades: se abre en QGIS sin transformar nada.

Con el sample: **11 críticos → 0**, 42 personas en riesgo crítico (4 menores de 5 años,
8 adultos mayores, 3 con discapacidad), 306.450.000 COP estimados en 14 zonas.

### How we built it

**Python determinista** para limpieza, modelo y plan (solo biblioteca estándar, 999
líneas en `pipeline/score.py`; 1.321 contando el generador del sample). Corre dos veces y produce archivos idénticos: verificado con `cmp`. Eso importa
para una entidad pública — un indicador que cambia al recalcularlo no sirve para rendir
cuentas.

**Node + `@qvac/sdk`** como puente de inferencia local, sirviendo también la aplicación.

**JS + Leaflet vendorizado** con 558 teselas de **OpenStreetMap** (© colaboradores de
OpenStreetMap, ODbL) empaquetadas en el repositorio: el mapa funciona sin internet, y la
atribución se muestra en el propio mapa.

El modelo de riesgo:

```
riesgo = amenaza × (0.55 × vuln_física + 0.45 × vuln_social) × exposición
puntaje = round(riesgo × 100)
crítico ≥ 60 · alto ≥ 45 · medio ≥ 28 · bajo < 28
```

Tres decisiones que sostienen el resultado:

- **Producto, no suma.** Amenaza alta sin exposición no es riesgo; vulnerabilidad alta sin
  amenaza tampoco.
- **Anclas fijas, sin re-escalar al dataset.** Un 72 significa lo mismo en dos barrios y en
  el tiempo.
- **El LLM no calcula el puntaje.** Lo calcula Python; el modelo local redacta la
  explicación y el mensaje para la familia. Si el modelo generara el número, dos
  ejecuciones darían dos cifras y nadie podría defender la priorización.

### Challenges we ran into

**La tentación de dejar que el LLM puntuara.** Era lo fácil: pasar la ficha al modelo y
pedirle un nivel de riesgo. Lo descartamos porque es indefendible. Un jurado, o un
funcionario, tiene que poder preguntar «¿por qué este predio es 83 y no 71?» y recibir una
respuesta reproducible. Separar cálculo (Python) de redacción (LLM) fue la decisión de
diseño más importante del proyecto.

**La latencia.** Una explicación tarda ~50 s en GPU modesta. En un pitch de 5 minutos eso
es fatal. Añadimos caché en disco con clave = hash del prompt completo (si cambia un dato,
se recalcula): la segunda consulta se sirve en **milisegundos**. La interfaz dice las dos
cosas por separado — «servida en 4 ms desde caché · generada en este equipo en 48,9 s» —
porque enseñar solo el tiempo guardado haría parecer lento al modelo sobre una respuesta
instantánea. Las explicaciones de la demo se pre-generan antes de presentar.

**Los defectos del sample son la evaluación.** El reto dice explícitamente que los errores
intencionales forman parte de la evaluación técnica. Por eso no los corregimos en
silencio: cada reparación queda contada en `clean_report.json`. El jurado puede ver qué
tocamos y por qué.

### Accomplishments that we're proud of

- **11 críticos → 0** con una meta que se recalcula, no se estima. El CSV expone el
  `regla_id` de cada zona —y `zonas.geojson` lo lleva en sus propiedades—, así que la
  decisión es auditable.
- **Cero llamadas a APIs de IA en la nube**, demostrable apagando la red en vivo.
- La **explicación por inmueble** compara contra la mediana de la zona, que es lo que
  convierte «tiene 83» en «tiene 10 puntos más que su vecino típico por el material y la
  pendiente».
- **Determinismo verificado**, no prometido.

### What we learned

Que en un sistema público la explicabilidad no es un adorno de la interfaz: es el
requisito. Un modelo opaco que acierta es inservible si la entidad no puede justificar por
qué intervino una casa y no otra. Y que la IA local no es una limitación técnica cuando el
dato es sensible: es la razón por la que el municipio puede usarla.

### What's next

- Reemplazar los costos ficticios por tarifas reales del municipio.
- Conectar catastro (número predial) y SISBÉN por API en lugar de CSV.
- Calibrar los pesos con eventos históricos reales en vez de juicio experto.
- Modelo hidrológico en lugar de umbral binario de lluvia.
- Móvil para el funcionario de campo: la lista de visitas ya está separada por rol.

### Built with

`python` `node.js` `qvac` `@qvac/sdk` `gguf` `llama.cpp` `leaflet` `geojson` `openapi`
`rest-api` `javascript` `csv` `html` `css`

### Try it out

```bash
python3 pipeline/score.py --data data/sample --out out
cd qvac && npm install && node server.mjs
# abrir http://127.0.0.1:8081
#
# La app arranca en «consulta pública». Para el tablero completo hace falta la clave
# del rol: el servidor la imprime al arrancar (o se fija con TP_CLAVE_PREVENCION).
```

Comprobar sin abrir el navegador:

```bash
curl -s http://127.0.0.1:8081/api/health     # modelo cargado, tiempo de carga, tipo de claves
curl -s http://127.0.0.1:8081/api/evidencia  # dispositivo de cómputo y llamadas a IA externa: 0
curl -s http://127.0.0.1:8081/api/export     # exportaciones disponibles
curl -s "http://127.0.0.1:8081/api/inmuebles?rol=prevencion"   # -> 401 sin clave
```

### Imagen de portada

Devpost no deja enviar un proyecto sin al menos una imagen. Ya están generadas en el
repositorio, en la proporción que pide la galería:

| Archivo | Uso |
|---|---|
| `docs/thumbnail-3x2.png` | **portada** (3:2, el formato que recorta Devpost) |
| `docs/thumbnail.png` | alternativa cuadrada |

Se regeneran con `python3 tools/make_thumbnail.py`.

### Video demo

<!-- PENDIENTE: pegar aquí la URL del video de 2 minutos -->

El video se regenera con un solo comando (≈ 1:50, subtítulos quemados, sin audio):

```bash
python3 tools/record_demo.py --comprobar   # verifica que todo está listo
python3 tools/record_demo.py               # graba docs/demo.webm y docs/demo.mp4
```

---

## Checklist del formulario

- [ ] Nombre del proyecto
- [ ] Tagline
- [ ] Descripción (arriba)
- [ ] **Imagen de portada** — `docs/thumbnail-3x2.png`. Sin imagen, Devpost no deja enviar
- [ ] **Built with** — etiquetas sueltas, sin comillas ni formato: python, node.js, qvac,
      gguf, llama.cpp, leaflet, geojson, openapi, javascript, html, css
- [ ] **Categorías / premios** — marcar las dos: «Mayor impacto y potencial de
      implementación real» y «Mejor implementación tecnológica (Tether)»
- [ ] **URL del repositorio público de GitHub** — crear y subir (ver `.gitignore`)
- [ ] **URL del video (≤ 2 min)** — subir `docs/demo.mp4` a YouTube/Vimeo como «no listado»
- [ ] URL del prototipo o instrucciones de ejecución local
- [ ] Todos los integrantes registrados en **Luma** y en **Devpost**, y añadidos al proyecto
- [ ] Confirmar que el equipo no supera 4 personas
- [ ] Enviar antes de **2026-12-10 16:30 −05**
