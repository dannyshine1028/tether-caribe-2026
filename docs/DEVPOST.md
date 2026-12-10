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
3. **Explica cada puntaje**: qué variable lo subió, comparado con la mediana de su propia
   zona (comparar contra cero no informa: en una zona de amenaza alta todos tienen amenaza
   alta).
4. **Genera un plan por zona** con 7 reglas auditables: medida, inmuebles y personas
   cubiertas, orden de intervención, costo y meta de reducción **recalculada** aplicando
   la medida — no un descuento inventado.
5. **Separa roles en el servidor**: público solo ve agregados por zona.

Con el sample: **11 críticos → 0**, 42 personas en riesgo crítico (4 menores de 5 años,
8 adultos mayores, 3 con discapacidad), 306.450.000 COP estimados en 14 zonas.

### How we built it

**Python determinista** para limpieza, modelo y plan (solo biblioteca estándar, ~1.500
líneas). Corre dos veces y produce archivos idénticos: verificado con `cmp`. Eso importa
para una entidad pública — un indicador que cambia al recalcularlo no sirve para rendir
cuentas.

**Node + `@qvac/sdk`** como puente de inferencia local, sirviendo también la aplicación.

**JS + Leaflet vendorizado** con 201 teselas locales: el mapa funciona sin internet.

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
se recalcula): la segunda consulta tarda **6 ms**. Las explicaciones de la demo se
pre-generan antes de presentar.

**Los defectos del sample son la evaluación.** El reto dice explícitamente que los errores
intencionales forman parte de la evaluación técnica. Por eso no los corregimos en
silencio: cada reparación queda contada en `clean_report.json`. El jurado puede ver qué
tocamos y por qué.

### Accomplishments that we're proud of

- **11 críticos → 0** con una meta que se recalcula, no se estima. El CSV expone el
  `rule_id` de cada zona, así que la decisión es auditable.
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

`python` `node.js` `qvac` `@qvac/sdk` `gguf` `llama.cpp` `leaflet` `geojson` `javascript`
`csv` `html` `css`

### Try it out

```bash
python3 pipeline/score.py --data data/sample --out out
cd qvac && npm install && node server.mjs
# abrir http://127.0.0.1:8081
```

### Video demo

<!-- PENDIENTE: pegar aquí la URL del video de 2 minutos -->

---

## Checklist del formulario

- [ ] Nombre del proyecto
- [ ] Tagline
- [ ] Descripción (arriba)
- [ ] **URL del repositorio público de GitHub** — crear y subir (ver `.gitignore`)
- [ ] **URL del video (≤ 2 min)**
- [ ] URL del prototipo o instrucciones de ejecución local
- [ ] Todos los integrantes registrados en Devpost y añadidos al proyecto
- [ ] Confirmar que el equipo no supera 4 personas
- [ ] Enviar antes de **2026-12-10 16:30 −05**
