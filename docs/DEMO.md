# Guion de la demo (2 minutos)

Regla: **no improvisar**. Cada paso tiene un tiempo asignado. Si algo falla, hay un plan B.

Antes de empezar (5 min antes del pitch):

```bash
cd tether-caribe-2026

# 1. Regenerar datos (por si acaso) — 2 s
python3 pipeline/score.py --data data/sample --out out

# 2. Arrancar el servidor y esperar a que cargue el modelo
cd qvac && node server.mjs
#    esperar el mensaje:  ▸ modelo listo en X.X s: <id>

# 3. Confirmar que las explicaciones están en caché
cd .. && python3 tools/prewarm.py --dry-run
#    y comprobar:  ls out/.cache | wc -l   -> debería ser >= 10

# 4. Abrir el navegador en http://127.0.0.1:8081
# 5. Desconectar el WiFi  <-- esto es parte de la demo, no un accidente
```

---

## Guion (2:00)

### 0:00 – 0:15 · El problema

> «Cada temporada de lluvias, el equipo de prevención de Barranquilla tiene que decidir a
> qué zona mandar recursos primero. La información está en fichas de visita, en una base
> de predios y en reportes de emergencias. Nadie los cruza.
>
> Esto es Territorio Previene: convierte esos datos en un plan por zona, con IA que corre
> **en este computador**. Y para probarlo, **ya desconecté el WiFi**.»

*Acción:* mostrar el icono de red desconectada. No decir más. Dejar que el jurado lo vea.

### 0:15 – 0:35 · El tablero

*Acción:* la app ya está cargada. Señalar los cuatro contadores arriba.

> «910 inmuebles evaluados. **11 críticos**, 49 altos, 221 medios, 629 bajos.
>
> Fíjense en la lista de la izquierda: está **priorizada**. El primero es INM-0206, con 83
> sobre 100, en la zona DES-03.»

*Plan B si no carga:* recargar. Los datos son locales; nunca falla por red.

### 0:35 – 0:50 · La explicación (el momento clave)

*Acción:* clic en **INM-0206**. Se abre el panel derecho. Pulsar **«Explicar con IA local»**.

> «Esto es lo que diferencia la herramienta. No dice solo "83". Dice **por qué**:
> amenaza 98, vulnerabilidad física 84, social 86.
>
> Y aquí abajo el modelo local, corriendo en este equipo, lo escribe en lenguaje claro
> para el funcionario: "vivienda en el barrio La Magdalena… pendiente de 24 grados…
> material zinc… estado ruinoso".»

*Si la respuesta aparece en menos de 1 s:* decir **«está en caché, la generamos antes»** —
es honesto y demuestra que entendimos la latencia.

### 0:50 – 1:15 · El plan

*Acción:* bajar al panel «Plan por zona». Señalar el orden 1, 2, 3.

> «Catorce zonas, ordenadas. Siete se mitigan, dos se **reubican**, dos se comunican y
> tres se vigilan.
>
> La zona DES-03 va con **reubicar**, no con mitigar, porque la tenencia es insegura: no
> se puede reforzar una casa que no se puede titular. Esa es la regla R1, y está escrita
> en el CSV — la decisión es auditable.»

### 1:15 – 1:40 · La meta

*Acción:* señalar el indicador de reducción.

> «La meta no es un descuento inventado. Recalculamos el riesgo de cada inmueble
> suponiendo aplicada la medida: reubicar lleva la exposición a cero, mitigar baja la
> amenaza un 10-15 % y sube un escalón material y estado.
>
> Resultado: **11 críticos a 0**. Con **42 personas** en riesgo crítico, entre ellas
> 4 menores de 5 años, 8 adultos mayores y 3 personas con discapacidad.
>
> Inversión estimada: 306 millones de pesos en 14 zonas.»

### 1:40 – 1:55 · Privacidad y roles

*Acción:* cambiar el rol a **público** (selector de rol).

> «El rol público no recibe datos por inmueble. No es que la interfaz los oculte: el
> **servidor se niega a entregarlos** — devuelve solo agregados por zona. Y los mensajes
> a hogares solo se generan si la familia aceptó notificaciones; la demo no envía nada,
> lo simula.»

### 1:55 – 2:00 · Cierre

> «Todo el cálculo es Python determinista: dos ejecuciones dan el mismo archivo. El modelo
> local solo redacta. Por eso el municipio puede defender cada número frente a una
> contraloría.
>
> Territorio Previene: saber qué intervenir, con qué medida y en qué orden — **antes** de
> que ocurra el desastre.»

---

## Preguntas previsibles del jurado

| Pregunta | Respuesta |
|---|---|
| «¿La IA es de verdad local?» | «Desconecté el WiFi al empezar. Y aquí está el health: `backendDevice: gpu`, modelo cargado desde `models/*.gguf` en este disco. Cero APIs externas.» |
| «¿Por qué el LLM no calcula el puntaje?» | «Porque dos ejecuciones darían dos números y la entidad no podría defender la priorización. El cálculo es Python determinista; el modelo redacta.» |
| «¿Cómo sé que no está sobreajustado al sample?» | «No lo está: los subíndices usan anclas fijas, no se re-escalan al dataset. Un 72 significa lo mismo en cualquier barrio y en el tiempo.» |
| «¿Funciona con datos reales?» | «El pipeline lee CSV/GeoJSON con los mismos nombres de columna. El mapeo a catastro y SISBÉN está documentado en `docs/ARQUITECTURA.md`. Lo que falta es la integración, no el modelo.» |
| «¿Los costos son reales?» | «No, son ficticios del sample. Está declarado como límite conocido: deben reemplazarse por tarifas del municipio antes de comprometer presupuesto.» |
| «¿Por qué 0.55 / 0.45?» | «Juicio experto, declarado como tal en `docs/MODELO_RIESGO.md` §10. Con eventos históricos reales debería calibrarse por regresión.» |

---

## Plan B (si algo falla)

| Fallo | Acción |
|---|---|
| El modelo no carga | La app funciona igual: muestra la explicación determinista (componentes + evidencia). Decir «el respaldo determinista es el que manda; el modelo redacta». |
| El navegador se cuelga | `curl -s 127.0.0.1:8081/api/health` en terminal y mostrar el JSON. |
| Se cae el servidor | `python3 -m http.server` en `tether-caribe-2026/` y abrir `/web/`. Todo funciona salvo la redacción del LLM. |
| Preguntan por el video | «Está en Devpost; muestra el mismo recorrido con la red desconectada.» |
