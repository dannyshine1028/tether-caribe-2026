# Arquitectura e integración

Documento de integración exigido por el reto (máx. 3 páginas).

---

## 1. Ruta de datos e inferencia

```
 data/sample/                  pipeline/score.py                 out/
 ─────────────                 ─────────────────                 ────
 inmuebles.csv  ─┐
 hogares.csv     │             limpieza (7 defectos)             inmuebles_scored.csv
 zonas.geojson   ├──────────►  modelo de riesgo  ───────────►    plan_zonas.csv
 eventos.csv     │             plan por zona (R1..R7)            indicadores.json
 lluvia.csv      │             costeo + comparación              publico.json (agregado)
 costos.csv     ─┘                                             map.json
```

**El pipeline es Python de biblioteca estándar, determinista y sin red.** Corre dos
veces y produce archivos idénticos (verificado con `cmp`). Esto importa para una entidad
pública: un indicador que cambia al recalcularlo no sirve para rendir cuentas.

```
navegador  ──HTTP──►  qvac/server.mjs  ──►  @qvac/sdk  ──►  GGUF en disco
   (web/)             (sirve web/ y out/)     (worker local)   (models/*.gguf)
```

**Un solo proceso Node** sirve la aplicación y expone la API de inferencia. El modelo se
carga una vez al arrancar (8 s en GPU) y queda residente. No hay llamadas a APIs de IA
externas: el único tráfico saliente posible es la descarga inicial del modelo, que ocurre
una vez y queda en disco.

### Endpoints

| Método | Ruta | Acceso | Función |
|---|---|---|---|
| GET | `/api/health` | público | estado del modelo, backend (gpu/cpu), tiempo de carga |
| GET | `/api/evidencia` | público | prueba de ejecución local para el jurado |
| POST | `/api/sesion` | público | valida la clave de un rol sin entregar datos |
| GET | `/api/inmuebles?rol=` | según rol | datos **según rol**, autorizados en el servidor |
| POST | `/api/explicar` | público | explicación en lenguaje natural de un inmueble |
| POST | `/api/plan` | público | justificación redactada de la medida de una zona |
| POST | `/api/mensaje` | público | borrador de mensaje para un hogar (**nunca se envía**) |
| GET | `/api/export` | público | índice de exportaciones |
| GET | `/api/openapi.json` | público | contrato OpenAPI 3.1 de toda la API |
| GET | `/api/export/*.geojson\|csv\|json` | mixto | exportaciones (ver §4) |

### Configuración

| Variable | Defecto | Uso |
|---|---|---|
| `PORT` / `HOST` | `8081` / `127.0.0.1` | solo escucha en loopback por defecto |
| `QVAC_MODEL_PATH` | `models/Qwen3-0.6B-Q4_0.gguf` | permite apuntar a otro GGUF |
| `QVAC_CTX` | `4096` | ventana de contexto |
| `TP_CLAVE_PREVENCION` | clave de demostración | autoriza el tablero completo |
| `TP_CLAVE_CAMPO` | clave de demostración | autoriza la lista de visitas |

Sin `TP_CLAVE_*` el puente usa claves de demostración, lo imprime al arrancar y lo
declara en `/api/health`. En una entidad las fija el despliegue y nunca viajan al cliente.

---

## 2. Por qué la IA es local (y cómo se demuestra)

El requisito del reto es explícito: la inferencia debe correr en el dispositivo o en un
equipo propio expuesto vía API. La arquitectura usa `@qvac/sdk` con un GGUF local.

**Verificación en vivo, sin pedir confianza:**

```bash
curl -s http://127.0.0.1:8081/api/health
# {"modelo_listo":true,"ms_carga":7649,"backendDevice":"gpu", ...}
```

Medición real: carga **7,6 s**, primera respuesta **7,4 s**, **3,5 tok/s**, backend GPU.

**La prueba definitiva es apagar la red.** Teselas locales (`web/tiles/`), Leaflet
vendorizado, datos en archivos y el modelo en disco: con la red desconectada la
aplicación sigue completa.

---

## 3. Dónde entra la IA y dónde no

Decisión de diseño deliberada: **el puntaje no lo produce el modelo de lenguaje.**

| Capa | Tecnología | Por qué |
|---|---|---|
| Limpieza, puntaje, plan, costos | Python determinista | auditable, reproducible, explicable número por número |
| Redacción de explicaciones y mensajes | QVAC (LLM local) | lenguaje natural para el funcionario y la familia |

Si el LLM generara el puntaje, dos ejecuciones darían dos números y la entidad no podría
defender la priorización. El modelo aporta lo que un cálculo no puede: lenguaje claro.

El prompt recibe la ficha completa (componentes, aporte frente a la mediana de la zona,
evidencia textual) y devuelve un JSON validado contra un esquema. La interfaz muestra la
explicación determinista como respaldo si el modelo no está disponible.

---

## 4. Conexión con sistemas institucionales

La herramienta no se integra en producción con estos sistemas (está fuera del alcance
del reto), pero el modelo de datos está pensado para absorberlos.

| Sistema | Qué aportaría | Cómo entra |
|---|---|---|
| **Catastro** (IGAC / catastro municipal) | número predial, área, avalúo, uso del suelo | nueva columna `numero_predial` en `inmuebles.csv`; el `id_inmueble` actúa como clave de correlación |
| **SISBÉN** | grupo y puntaje por hogar | ya modelado: `grupo_sisben` entra en la vulnerabilidad social con peso 0.40 |
| **POT / POT moderno** | clasificación del suelo, riesgo no mitigable, tratamientos | tabla de tratamientos por zona; una zona declarada de riesgo no mitigable fuerza `reubicar` (regla R1) |
| **Atención de emergencias** (línea 123, CMGRD) | reportes de eventos, tiempos de respuesta | `eventos_historicos.csv` ya alimenta la amenaza: la frecuencia histórica por zona suma hasta +0.10 |
| **IDEAM / estaciones** | lluvia horaria | `lluvia_horaria_sep2026.csv` ya dispara la alerta por umbral |
| **Registro de visitas** | ficha de campo | el rol `campo` recibe solo críticos y altos: es la lista de visitas |

### Estándares

- **GeoJSON (RFC 7946)** para geometría. `zonas_amenaza.geojson` se lee tal cual, y
  `/api/export/zonas.geojson` devuelve los mismos polígonos **con la decisión del plan
  en las propiedades** (medida, regla, orden, cobertura, costo, meta): se abre en QGIS
  o ArcGIS sin transformar nada.
- **CSV (RFC 4180)** para lo que un funcionario abre en Excel: puntajes, plan, costos,
  alertas, cola de notificaciones.
- **REST + JSON** para la API (`/api/*`), con contrato **OpenAPI 3.1** publicado en
  `/api/openapi.json`: la integración no depende de que alguien lea el código fuente.
- **CORS** abierto en lectura, para que otra herramienta del municipio consulte desde
  el navegador; las rutas con datos por inmueble siguen exigiendo `X-TP-Clave`.
- **WGS84 / CRS84** en todas las coordenadas, declarado en los FeatureCollection.

Las exportaciones agregadas son públicas; las que identifican un inmueble exigen
la clave de rol. Lista completa en `/api/export`.

### Actualización de datos

El pipeline es idempotente: reemplazar los CSV y volver a correr `score.py` regenera todo.
Como los subíndices usan anclas fijas y no se re-escalan al conjunto, un puntaje de 72
sigue significando lo mismo después de la actualización, y los indicadores son
comparables en el tiempo.

---

## 5. Protección de datos personales (Ley 1581 de 2012)

| Requisito del reto | Implementación |
|---|---|
| Solo sample o datos abiertos | el proyecto usa exclusivamente el sample sintético; no se incorporan datos reales |
| Sin teléfonos reales | los del sample están enmascarados (`***-***-1234`); la demo **no envía** mensajes: los simula y marca `simulado: True` |
| Vistas públicas solo agregadas | `/api/inmuebles?rol=publico` devuelve `por_inmueble: null` y solo agregados por zona; la negativa es del **servidor**, no de la interfaz |
| Mensajes solo con consentimiento | la cola filtra `acepta_notificaciones = True`; los hogares que no aceptan quedan contados como bloqueados, no contactados |
| Mínimo privilegio | la aplicación arranca en el rol sin privilegios; `campo` y `prevencion` exigen una clave del entorno del servidor (`X-TP-Clave`), comparada en tiempo constante. Sin clave: **401**. Rol desconocido: **403** |
| Protección también de los archivos | `out/map.json`, `out/inmuebles_scored.csv` y `out/notificaciones_cola.csv` responden 401 sin clave: no tendría sentido proteger la API dejando el archivo servido al descubierto |

Minimización adicional: la vista pública no expone coordenadas de viviendas ni
identificadores de inmueble. El principio de finalidad se respeta porque el dato personal
no es necesario para priorizar: el modelo puntúa el **predio**, y la composición del
hogar solo entra como indicador agregado de dependencia.

---

## 6. Despliegue

| Escenario | Cómo |
|---|---|
| Demo local (recomendado para el jurado) | `python3 pipeline/score.py` + `node qvac/server.mjs`, abrir `127.0.0.1:8081` |
| Equipo del municipio | mismo par, con `HOST=0.0.0.0` detrás de un proxy interno |
| Sin GPU | el SDK cae a CPU; la latencia sube pero el resultado es el mismo |

Requisitos: Python 3.10+ (sin dependencias externas) y Node 20+. El GGUF ocupa 365 MB.

---

## 7. Límites

- No hay integración real con catastro ni SISBÉN: el mapeo está descrito, no ejecutado.
- El modelo de lenguaje local es pequeño (0,6 B). Redacta bien explicaciones cortas y
  mensajes; no se le pide razonamiento numérico.
- Los costos son ficticios (`costos_referencia.csv`) y deben reemplazarse por tarifas
  reales del municipio antes de comprometer presupuesto.
- La lluvia entra como umbral binario por zona, no como modelo hidrológico.
