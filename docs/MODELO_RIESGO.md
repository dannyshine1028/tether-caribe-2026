# Modelo de riesgo - especificación

Referencia que cita `pipeline/score.py`. Todo parámetro de aquí existe en el código.

Versión del modelo: **1.0**

---

## 1. Fórmula

```
riesgo = amenaza × (w_fis × vulnerabilidad_física + w_soc × vulnerabilidad_social) × exposición

w_fis = 0.55      w_soc = 0.45
puntaje = round(riesgo × 100)          rango 0–100
```

Es la forma que propone el reto. El producto -no la suma- es deliberado: una vivienda en
zona de amenaza alta pero desocupada no tiene riesgo de pérdida humana, y una vivienda
muy vulnerable fuera de la amenaza tampoco. El riesgo exige las tres cosas a la vez.

**Los subíndices usan anclas fijas, no se re-escalan al conjunto de datos.** Un puntaje
de 72 significa lo mismo hoy y después de una actualización de datos. Eso es lo que
permite comparar dos barrios y seguir un indicador en el tiempo.

---

## 2. Amenaza (0-1)

Describe **el sitio**, nunca la vivienda. Es el error más común: `nivel_amenaza` del
sample describe la zona, no el riesgo del predio.

| Componente | Valor |
|---|---|
| Base por `nivel_amenaza` | alta `0.75` · media `0.50` · baja `0.28` · vacío `0.50` |
| Inundación: distancia al cauce | < 50 m `+0.15` · < 100 m `+0.08` |
| Deslizamiento: pendiente | >= 30° `+0.15` · >= 15° `+0.08` |
| Emergencias históricas en la zona | >= 10 `+0.10` · >= 5 `+0.05` |
| Lluvia de septiembre sobre el umbral de la zona | `+0.05` |
| Eventos previos del propio predio | >= 2 `+0.05` |

Se satura en 1.0. Cada incremento queda registrado como evidencia textual, que es lo que
la interfaz muestra al usuario («pendiente 24° (+0.08)»).

## 3. Vulnerabilidad física (0-1)

```
vuln_física = 0.45 × material + 0.45 × estado_estructural + 0.10 × pisos
```

| material | valor | estado | valor |
|---|---|---|---|
| concreto | 0.10 | bueno | 0.05 |
| ladrillo | 0.20 | regular | 0.35 |
| bloque | 0.35 | malo | 0.70 |
| bahareque | 0.75 | ruinoso | 0.95 |
| madera | 0.80 | | |
| zinc | 0.85 | | |

`pisos` aporta `clamp((n-1)/3) × 0.5`: una altura extra agrava el colapso, con
rendimientos decrecientes.

## 4. Vulnerabilidad social (0-1)

Se calcula por **hogar** y se promedia sobre los hogares del inmueble.

```
vuln_social = 0.40 × SISBÉN + 0.25 × tenencia + 0.35 × dependencia
```

| SISBÉN | valor | tenencia | valor |
|---|---|---|---|
| A1 | 1.00 | invasión | 0.90 |
| A2 | 0.92 | posesión | 0.70 |
| A3 | 0.84 | arriendo | 0.45 |
| B1 | 0.70 | propia | 0.15 |
| B2 | 0.58 | | |
| B3 | 0.46 | | |
| C1 | 0.28 | | |
| C2 | 0.16 | | |
| sin SISBÉN | 0.10 | | |

**Dependencia** = (menores de 5 + adultos mayores + personas con discapacidad) / total de
personas, normalizada a 0.5 (la mitad del hogar en dependencia satura el indicador). Es
el término que conecta el modelo con el criterio «poblaciones vulnerables»: no es un
adorno, mueve el puntaje.

## 5. Exposición (0-1)

| ocupación | valor |
|---|---|
| permanente | 1.00 |
| mixta | 0.80 |
| temporal | 0.50 |
| sin dato | 0.80 |

## 6. Niveles

Cortes fijos sobre el puntaje. Están en `LEVELS` y en `indicadores.json`.

| Nivel | Puntaje |
|---|---|
| **crítico** | >= 60 |
| **alto** | >= 45 |
| **medio** | >= 28 |
| **bajo** | < 28 |

Verificación con el sample sintético (`python3 pipeline/score.py --calibrate`):

```
min 4 · p10 9 · p25 14 · mediana 21 · p75 31 · p90 41 · max 83 · media 23.4
crítico 11 · alto 49 · medio 221 · bajo 629
```

La distribución es asimétrica a la derecha, que es lo esperable: la mayoría de predios no
está en riesgo crítico y una minoría concentra el problema. Eso es lo que hace útil una
lista priorizada.

## 7. Explicación por inmueble

El modelo no devuelve solo un número:

- **`comp`** - los cuatro componentes (0-1).
- **`aporte`** - cuántos puntos aporta cada factor frente a la **mediana de su propia
  zona**. Comparar contra cero no sirve: en una zona de amenaza alta todos tienen amenaza
  alta, así que lo informativo es «qué me hace distinto de mi vecino típico».
- **`explicacion`** - las frases de evidencia que produjo cada subíndice.

## 8. Plan por zona y meta de reducción

Siete reglas, evaluadas en orden; la primera que aplica gana (`regla_id` queda en el CSV
para que la decisión sea auditable).

| id | Condición | Medida |
|---|---|---|
| R1 | deslizamiento, >=1 crítico, tenencia insegura >= 0.50 | **reubicar** |
| R2 | deslizamiento, >=1 crítico | mitigar |
| R3 | inundación, >=2 críticos | mitigar (obra hidráulica de zona) |
| R4 | inundación, >=1 alto | mitigar |
| R5 | incendio, >=1 crítico | mitigar (desmonte) |
| R6 | incendio | comunicar |
| R7 | cualquier otra | vigilar |

**La meta no es un descuento arbitrario.** Se recalcula el riesgo de cada inmueble
suponiendo aplicada la medida:

| Medida | Efecto modelado |
|---|---|
| reubicar | exposición -> 0 |
| mitigar (inundación) | amenaza × 0.90, +1 escalón de material y de estado |
| mitigar (deslizamiento) | amenaza × 0.85, +1 escalón |
| mitigar (incendio) | amenaza × 0.85, sin cambio estructural |
| vigilar / comunicar | sin cambio en el puntaje (miden, no intervienen) |

Los factores son conservadores a propósito: una obra de drenaje no convierte una casa de
zinc en concreto, y la amenaza residual nunca llega a cero porque el evento sigue
existiendo.

Resultado en el sample: **11 críticos -> 0**, inversión estimada 306.450.000 COP.

## 9. Costos

`costos_referencia.csv` trae valores ficticios. La base de cálculo se declara por zona
(`costo_base` en el CSV) porque no todas las medidas se costean igual:

- obra hidráulica -> por zona, no por vivienda;
- reubicación -> por inmueble crítico;
- refuerzo estructural -> por vivienda;
- comunicación -> por hogar.

`out/medidas_comparacion.csv` contrasta reubicar vs mitigar por zona con el **costo por
crítico evitado**, que es la cifra con la que un municipio decide.

## 10. Límites conocidos

- Los pesos (0.55/0.45, 0.40/0.25/0.35) son juicio experto, no una regresión sobre
  eventos reales. Con datos históricos suficientes deberían calibrarse.
- El sample es sintético; los puntajes no describen Barranquilla real.
- La lluvia entra como modificador binario sobre el umbral de la zona, no como modelo
  hidrológico.
- El modelo no estima pérdidas económicas, solo prioridad de intervención.
