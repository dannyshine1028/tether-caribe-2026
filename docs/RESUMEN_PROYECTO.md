# Territorio Previene — resumen del proyecto

Documento de una página para el formulario de Devpost y para entregar al jurado.

---

## Nombre

**Territorio Previene** — planeación de la prevención del riesgo por zona.

## Una frase

Convierte los datos dispersos de amenaza, inmuebles y hogares en un **plan de prevención
por zona**: qué predios intervenir, con qué medida, en qué orden y cuánto baja el riesgo —
con toda la IA corriendo **localmente** con QVAC.

## Problema

El equipo de prevención del riesgo decide antes del desastre, no después. Hoy la
información está en fichas de visita, bases de predios y reportes de eventos que nadie
cruza. La pregunta operativa es concreta y urgente: *¿a qué zona voy primero, con qué
medida, y cuántos inmuebles críticos logro bajar?* Sin una respuesta defendible, el
presupuesto se reparte por presión política y no por riesgo.

## Solución

Una aplicación web que:

1. **Limpia** el sample y **registra cada reparación** (915 filas → 910, con el detalle).
2. **Puntúa cada inmueble** de 0 a 100 con un modelo explicable y lo clasifica en
   crítico / alto / medio / bajo.
3. **Explica el puntaje**: qué variable lo subió, comparado con la mediana de su zona.
4. **Propone un plan por zona** con 7 reglas auditables: medida, cobertura, orden, costo
   y meta de reducción **recalculada**, no estimada a ojo.
5. **Respeta los roles en el servidor**: el público solo ve agregados por zona.

## Resultado con el sample

| Indicador | Valor |
|---|---|
| Inmuebles evaluados | **910** (de 915 filas: 5 duplicados eliminados) |
| Personas / hogares | 4.006 / 1.220 |
| **Críticos** | **11 inmuebles — 14 hogares — 42 personas** |
| Altos / medios / bajos | 49 / 221 / 629 |
| Grupos vulnerables en crítico | **4 menores de 5 años, 8 adultos mayores, 3 con discapacidad** |
| Zonas con plan | 14 (7 mitigar · 2 reubicar · 2 comunicar · 3 vigilar) |
| **Meta del plan** | **11 críticos → 0 (100 %)** |
| Inversión estimada | 306.450.000 COP |

## Cómo funciona el modelo

```
riesgo = amenaza × (0.55 × vuln_física + 0.45 × vuln_social) × exposición
puntaje = round(riesgo × 100)        crítico ≥ 60 · alto ≥ 45 · medio ≥ 28 · bajo < 28
```

Tres decisiones que sostienen el resultado:

- **Producto, no suma.** Amenaza alta sin exposición no es riesgo; vulnerabilidad alta sin
  amenaza tampoco.
- **Anclas fijas, sin re-escalar al dataset.** Un 72 significa lo mismo en dos barrios y
  en el tiempo. Es lo que permite rendir cuentas con el indicador.
- **El LLM no calcula el puntaje.** El puntaje lo produce Python determinista. El modelo
  local redacta la explicación y el mensaje para la familia. Si el modelo generara el
  número, dos ejecuciones darían dos cifras y nadie podría defender la priorización.

## IA 100 % local (QVAC)

`@qvac/sdk` con GGUF en disco. Medido en el equipo de desarrollo:

| Métrica | Valor |
|---|---|
| Carga del modelo | **3,3 – 7,6 s** |
| Backend | **GPU** (cae a CPU sin GPU) |
| Generación | 152 tokens a ~3,5 tok/s |
| APIs de IA externas | **0** |

**Prueba para el jurado:** apagar el WiFi y usar la app. Las teselas del mapa son locales
(558 archivos), Leaflet está vendorizado, los datos son archivos y el modelo ya está en
disco. Nada deja de funcionar porque nada dependía de la red.

Las explicaciones de los inmuebles de la demo están **pre-generadas en caché**: la primera
tarda ~50 s, las siguientes **6 ms**. El pitch no espera a la GPU.

## Datos y privacidad (Ley 1581)

- Solo sample sintético o datos abiertos. **Cero datos reales.**
- Teléfonos enmascarados; **la demo no envía mensajes**, los simula y lo marca.
- Mensajes solo a hogares con `acepta_notificaciones = True` (39 hogares bloqueados
  quedaron contados, no contactados).
- La vista pública **no recibe datos por inmueble**: el servidor devuelve
  `por_inmueble: null`. No es una regla de interfaz.

## Interoperabilidad

| Estándar | Uso |
|---|---|
| **GeoJSON** | zonas y cauces, entrada y salida |
| **REST + JSON** | API `/api/*` |
| **CSV** | puntajes, plan, costos, alertas — abribles en Excel |
| **WGS84** | todas las coordenadas |

Mapeo listo para catastro (número predial), SISBÉN (ya en el modelo, peso 0.40), POT
(tratamiento por zona), atención de emergencias (frecuencia histórica → amenaza) e IDEAM
(lluvia → alerta por umbral).

## Stack

| Capa | Tecnología | Líneas |
|---|---|---|
| Limpieza + modelo + plan | Python 3 (solo biblioteca estándar) | ~1.500 |
| Puente QVAC + servidor | Node 20 + `@qvac/sdk` | ~485 |
| Aplicación | JS + Leaflet local | ~1.800 |
| Documentación | Markdown | ~540 |

Sin dependencias de Python. Determinista: correr el pipeline dos veces produce archivos
idénticos (verificado con `cmp`).

## Cómo se ejecuta

```bash
python3 pipeline/score.py --data data/sample --out out
cd qvac && npm install && node server.mjs
# http://127.0.0.1:8081
```

## Qué está fuera de alcance (y se declara)

- No hay integración real con catastro ni SISBÉN: el mapeo está descrito, no ejecutado.
- Los costos son ficticios y deben reemplazarse por tarifas del municipio.
- El modelo local es pequeño (0,6 B): redacta bien textos cortos, no se le pide cálculo.
- La lluvia entra como umbral binario por zona, no como modelo hidrológico.
- El sample es sintético: los puntajes **no** describen Barranquilla real.

---

## English summary (for the Devpost form)

**Territorio Previene** turns scattered hazard, property and household data into a
**per-zone prevention plan**: which properties to intervene, with what measure, in what
order, and how much risk drops — with all AI inference running **locally** on QVAC.

With the sample: 910 properties scored, **11 critical** (42 people, including 4 children
under 5, 8 elderly, 3 with disabilities). The plan takes them to **0** for an estimated
306,450,000 COP across 14 zones (7 mitigate, 2 relocate, 2 communicate, 3 monitor).

Risk model: `hazard × (0.55 × physical_vuln + 0.45 × social_vuln) × exposure`, with fixed
anchors so a score means the same across neighbourhoods and over time. The score is
computed by deterministic Python, never by the LLM — the local model writes the
explanation and the household message. That separation is what makes the prioritisation
defensible to an auditor.

Privacy: synthetic data only, masked phone numbers, no messages actually sent, and the
public role receives **aggregated data only** — enforced by the server, not the UI.

Zero external AI APIs. Proven by disconnecting the network: the map tiles, Leaflet, the
data files and the GGUF model are all on disk.
