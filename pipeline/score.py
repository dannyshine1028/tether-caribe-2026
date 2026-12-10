#!/usr/bin/env python3
"""Territorio Previene — limpieza de datos, modelo de riesgo explicable y plan por zona.

Reto Tether Caribe Hack 2026. Toda la inferencia de IA se ejecuta localmente con
QVAC (ver `qvac/`); este script es determinista, auditable y sin red.

    riesgo = amenaza * (w_fis * vuln_fisica + w_soc * vuln_social) * exposicion

Cada sub-índice se calcula con anclas fijas (no se re-escala al conjunto de datos),
de modo que un puntaje de 72 significa lo mismo hoy y después de una actualización
de datos. Los umbrales de nivel son constantes publicadas en docs/MODELO_RIESGO.md.

Uso:
    python3 pipeline/score.py --data data/sample --out out
    python3 pipeline/score.py --calibrate        # distribución, para auditar umbrales
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

# ---------------------------------------------------------------------------
# Parámetros del modelo (públicos, citados en la documentación)
# ---------------------------------------------------------------------------
W_FISICA = 0.55
W_SOCIAL = 0.45

# Niveles: cortes fijos sobre el puntaje 0-100 (ver docs/MODELO_RIESGO.md §5)
LEVELS = [(60, "critico"), (45, "alto"), (28, "medio"), (0, "bajo")]

AMENAZA_BASE = {"alta": 0.75, "media": 0.50, "baja": 0.28, "": 0.50}

MATERIAL_SCORE = {          # vulnerabilidad física por material de construcción
    "concreto": 0.10, "ladrillo": 0.20, "bloque": 0.35,
    "bahareque": 0.75, "madera": 0.80, "zinc": 0.85,
}
ESTADO_SCORE = {            # estado estructural observado
    "bueno": 0.05, "regular": 0.35, "malo": 0.70, "ruinoso": 0.95,
}
SISBEN_SCORE = {            # grupo SISBÉN (A = mayor pobreza monetaria)
    "a1": 1.00, "a2": 0.92, "a3": 0.84, "b1": 0.70, "b2": 0.58,
    "b3": 0.46, "c1": 0.28, "c2": 0.16, "sin_sisben": 0.10, "": 0.40,
}
TENENCIA_SCORE = {          # tenencia insegura -> difícil reubicar/invertir
    "invasion": 0.90, "posesion": 0.70, "arriendo": 0.45, "propia": 0.15, "": 0.45,
}
OCUPACION_SCORE = {"permanente": 1.00, "mixta": 0.80, "temporal": 0.50, "": 0.80}

# Reglas del plan por zona. `id` se cita en docs y en la interfaz.
MEASURE_RULES = [
    # (id, condición, medida, costos_referencia.tipo preferido, justificación)
    ("R1",
     lambda z: z["tipo"] == "deslizamiento" and z["criticos"] >= 1
     and z["tenencia_insegura"] >= 0.50,
     "reubicar", "reubicar",
     "Ladera con vivienda estructuralmente vulnerable y tenencia insegura: la "
     "exposición debe llevarse a cero, no se puede reforzar lo que no se puede titular."),
    ("R2",
     lambda z: z["tipo"] == "deslizamiento" and z["criticos"] >= 1,
     "mitigar", "mitigar",
     "Ladera con inmuebles críticos: obra de contención y refuerzo estructural reducen "
     "la amenaza y la vulnerabilidad física de forma permanente."),
    ("R3",
     lambda z: z["tipo"] == "inundacion" and z["criticos"] >= 2,
     "mitigar", "mitigar",
     "Varios inmuebles críticos junto al cauce: obra hidráulica reduce la amenaza para "
     "toda la zona, no solo para el predio intervenido."),
    ("R4",
     lambda z: z["tipo"] == "inundacion" and z["altos"] >= 1,
     "mitigar", "mitigar",
     "Riesgo alto concentrado en el cauce: canales y sumideros bajan el nivel de "
     "amenaza con costo bajo por inmueble cubierto."),
    ("R5",
     lambda z: z["tipo"] == "incendio" and z["criticos"] >= 1,
     "mitigar", "mitigar",
     "Vegetación colindante con vivienda: el desmonte reduce la amenaza de propagación "
     "de forma inmediata y de bajo costo."),
    ("R6",
     lambda z: z["tipo"] == "incendio",
     "comunicar", "comunicar",
     "Amenaza estacional sin inmuebles críticos: la medida costo-efectiva es informar "
     "y preparar a las familias, no invertir en obra."),
    ("R7",
     lambda z: True,
     "vigilar", "vigilar",
     "Riesgo medio o bajo: monitoreo de lluvia y visita técnica antes de comprometer "
     "inversión. Se reevalúa cuando la lluvia supera el umbral de la zona."),
]

# Efecto de cada medida sobre los componentes del riesgo, para recalcular la meta de
# reducción. No son "descuentos" arbitrarios: se modela qué cambia en la práctica.
#   - amenaza: la obra actúa sobre el evento (drenaje, contención, desmonte de combustible)
#   - vuln_fisica: el refuerzo mejora material y estado estructural un escalón
#   - exposicion: la reubicación lleva la exposición a cero
MEASURE_EFFECT = {
    # medida -> factor de amenaza y escalones de mejora estructural
    "reubicar":  {"amenaza": 1.00, "escalones": 0, "exposicion": 0.0},
    "vigilar":   {"amenaza": 1.00, "escalones": 0, "exposicion": 1.0},
    "comunicar": {"amenaza": 1.00, "escalones": 0, "exposicion": 1.0},
}
MITIGAR_EFFECT = {
    # tipo de amenaza -> (factor de amenaza, escalones de mejora de vulnerabilidad física)
    # Un escalón = una categoría en MATERIAL_ORDER y ESTADO_ORDER. Es deliberadamente
    # conservador: una obra de drenaje o un refuerzo no convierten una casa de zinc en
    # concreto, y la amenaza residual nunca llega a cero (el evento sigue existiendo).
    "inundacion":    (0.90, 1),   # canales y sumideros bajan frecuencia; refuerzo de muros/cubierta
    "deslizamiento": (0.85, 1),   # obra de contención; refuerzo estructural parcial
    "incendio":      (0.85, 0),   # desmonte retira combustible; no cambia la vivienda
}

MATERIAL_ORDER = ["zinc", "madera", "bahareque", "bloque", "ladrillo", "concreto"]
ESTADO_ORDER = ["ruinoso", "malo", "regular", "bueno"]


def improve(value: str, order: list[str], steps: int) -> str:
    """Sube `steps` escalones en una escala ordenada, sin salirse."""
    i = order.index(value) if value in order else 0
    return order[min(len(order) - 1, i + steps)]


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def norm_text(v) -> str:
    """Minúsculas, sin acentos, sin espacios repetidos."""
    v = unicodedata.normalize("NFKD", str(v or ""))
    v = "".join(c for c in v if not unicodedata.combining(c))
    return " ".join(v.lower().strip().split())


def key_text(v) -> str:
    """Clave de comparación de barrios: sin acentos, sin espacios."""
    return norm_text(v).replace(" ", "").replace("-", "")


def to_float(v, default=None):
    try:
        f = float(str(v).strip())
    except (TypeError, ValueError):
        return default
    return f if math.isfinite(f) else default


def to_int(v, default=0) -> int:
    f = to_float(v)
    return default if f is None else int(f)


def clamp(x: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def level_of(score: float) -> str:
    for cutoff, name in LEVELS:
        if score >= cutoff:
            return name
    return "bajo"


def load_rows(path: Path) -> list[dict]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


# ---------------------------------------------------------------------------
# Limpieza
# ---------------------------------------------------------------------------
def build_barrio_index(rows: list[dict]) -> dict[str, str]:
    """Elige la escritura más frecuente como forma canónica de cada barrio."""
    freq: dict[str, Counter] = defaultdict(Counter)
    for r in rows:
        raw = (r.get("barrio") or "").strip()
        if raw:
            freq[key_text(raw)][raw] += 1
    return {k: c.most_common(1)[0][0] for k, c in freq.items()}


def clean_inmuebles(rows: list[dict], log: dict) -> list[dict]:
    """Repara los defectos documentados del sample y registra cada reparación."""
    seen: set[tuple] = set()
    out: list[dict] = []
    canon = build_barrio_index(rows)

    for r in rows:
        rid = (r.get("id_inmueble") or "").strip()

        # 1. Duplicados exactos (misma fila repetida)
        fingerprint = tuple((k, (v or "").strip()) for k, v in r.items())
        if fingerprint in seen:
            log["duplicados_eliminados"] += 1
            log["duplicados_ids"].append(rid)
            continue
        seen.add(fingerprint)

        # 2. Coordenadas invertidas (lat/lon intercambiados)
        lat = to_float(r.get("latitud"))
        lon = to_float(r.get("longitud"))
        if lat is None or lon is None:
            log["coordenadas_faltantes"] += 1
        elif abs(lat) > 30 and abs(lon) < 30:
            lat, lon = lon, lat
            log["coordenadas_invertidas"] += 1
        # 3. Fuera de la ventana geográfica de Barranquilla -> no ubicable
        if lat is not None and lon is not None and not (10.80 <= lat <= 11.15 and -75.00 <= lon <= -74.65):
            log["coordenadas_fuera_de_ciudad"] += 1
            log["fuera_de_ciudad_ids"].append(rid)
            lat = lon = None
        r["latitud_f"], r["longitud_f"] = lat, lon

        # 4. Barrios con variantes de escritura
        raw_barrio = (r.get("barrio") or "").strip()
        fixed = canon.get(key_text(raw_barrio))
        if fixed is None:
            if raw_barrio:
                log["barrio_desconocido"] += 1
            fixed = raw_barrio or "SIN BARRIO"
        elif fixed != raw_barrio:
            log["barrio_normalizado"] += 1
        r["barrio_f"] = fixed

        # 5. Pendiente: vacía o imposible (> 90°)
        slope = to_float(r.get("pendiente_grados"))
        if slope is None:
            log["pendiente_faltante"] += 1
            slope = 0.0
        elif slope < 0 or slope > 90:
            log["pendiente_fuera_de_rango"] += 1
            slope = 0.0
        r["pendiente_f"] = slope

        # 6. Categorías vacías o desconocidas -> valor neutro documentado
        mat = norm_text(r.get("material"))
        if mat not in MATERIAL_SCORE:
            log["material_vacio_o_desconocido"] += 1
            r["material_f"] = "bloque"
        else:
            r["material_f"] = mat

        est = norm_text(r.get("estado_estructural"))
        if est not in ESTADO_SCORE:
            log["estado_vacio_o_desconocido"] += 1
            r["estado_f"] = "regular"
        else:
            r["estado_f"] = est

        r["pisos_f"] = to_int(r.get("num_pisos"), 1) or 1
        r["ocupacion_f"] = norm_text(r.get("ocupacion"))
        r["distancia_f"] = to_float(r.get("distancia_cauce_m"))
        r["eventos_previos_f"] = to_int(r.get("eventos_previos"), 0)
        out.append(r)

    log["filas_entrada"] = len(rows)
    log["filas_salida"] = len(out)
    return out


def clean_hogares(rows: list[dict], valid_ids: set[str], log: dict) -> list[dict]:
    """Descarta hogares huérfanos y normaliza campos de vulnerabilidad social."""
    out = []
    for h in rows:
        if h.get("id_inmueble") not in valid_ids:
            log["hogares_huerfanos"] += 1
            continue
        h["miembros_f"] = max(0, to_int(h.get("miembros"), 0))
        h["menores_5_f"] = max(0, to_int(h.get("menores_5"), 0))
        h["adultos_mayores_f"] = max(0, to_int(h.get("adultos_mayores"), 0))
        h["discapacidad_f"] = max(0, to_int(h.get("discapacidad"), 0))
        h["sisben_f"] = norm_text(h.get("grupo_sisben"))
        h["tenencia_f"] = norm_text(h.get("tenencia"))
        h["acepta_f"] = norm_text(h.get("acepta_notificaciones")) in ("true", "1", "si", "sí", "verdadero")
        # Coherencia: la suma de grupos no puede exceder el tamaño del hogar
        suma = h["menores_5_f"] + h["adultos_mayores_f"] + h["discapacidad_f"]
        if suma > h["miembros_f"]:
            log["hogares_inconsistentes"] += 1
            factor = h["miembros_f"] / suma
            for k in ("menores_5_f", "adultos_mayores_f", "discapacidad_f"):
                h[k] = int(h[k] * factor)
        out.append(h)
    return out


# ---------------------------------------------------------------------------
# Sub-índices del modelo
# ---------------------------------------------------------------------------
def build_zone_meta(zones: list[dict]) -> dict[str, dict]:
    idx = {}
    for f in zones:
        p = f.get("properties") or {}
        zid = p.get("zona_id")
        if zid:
            idx[zid] = p
    return idx


def zone_event_history(eventos: list[dict]) -> dict[str, int]:
    hist = Counter()
    for e in eventos:
        hist[e.get("zona_id")] += 1
    return hist


def zona_supera_umbral(zid: str, zones_meta: dict, lluvia: list[dict]) -> tuple[bool, float]:
    """¿La lluvia horaria observada de septiembre 2026 superó el umbral de la zona?"""
    umbral = to_float((zones_meta.get(zid) or {}).get("umbral_lluvia_mm_h"))
    if not umbral:
        return False, 0.0
    estaciones = {r["id_estacion"]: r["zona_id"] for r in ESTACIONES}
    pico = 0.0
    for row in lluvia:
        if estaciones.get(row.get("id_estacion")) != zid:
            continue
        mm = to_float(row.get("mm_h"), 0.0) or 0.0
        pico = max(pico, mm)
    return pico >= umbral, pico


ESTACIONES: list[dict] = []  # se carga en main()


def amenaza_score(row: dict, zone: dict, hist_count: int, lluvia_excede: bool,
                  pico_lluvia: float) -> tuple[float, list[str]]:
    """Amenaza del sitio (0-1) con sus evidencias. Nunca es el riesgo por sí sola."""
    tipo = norm_text(zone.get("tipo_amenaza") or row.get("tipo_amenaza"))
    base = AMENAZA_BASE.get(norm_text(row.get("nivel_amenaza")), 0.55)
    ev = [f"nivel de amenaza {norm_text(row.get('nivel_amenaza')) or 'sin dato'} ({base:.2f})"]

    # Evidencia geométrica del propio predio
    d = row.get("distancia_f")
    if tipo == "inundacion" and d is not None:
        if d < 50:
            base += 0.15
            ev.append(f"a {d:.0f} m del cauce (+0.15)")
        elif d < 100:
            base += 0.08
            ev.append(f"a {d:.0f} m del cauce (+0.08)")
        else:
            ev.append(f"a {d:.0f} m del cauce")

    p = row.get("pendiente_f", 0.0)
    if tipo == "deslizamiento":
        if p >= 30:
            base += 0.15
            ev.append(f"pendiente {p:.0f}° (+0.15)")
        elif p >= 15:
            base += 0.08
            ev.append(f"pendiente {p:.0f}° (+0.08)")
        else:
            ev.append(f"pendiente {p:.0f}°")

    # Frecuencia histórica de la zona
    if hist_count >= 10:
        base += 0.10
        ev.append(f"{hist_count} emergencias históricas en la zona (+0.10)")
    elif hist_count >= 5:
        base += 0.05
        ev.append(f"{hist_count} emergencias históricas en la zona (+0.05)")

    # Lluvia observada por encima del umbral de la zona
    if lluvia_excede:
        base += 0.05
        ev.append(f"lluvia de septiembre superó el umbral ({pico_lluvia:.1f} mm/h) (+0.05)")

    # Eventos previos del predio: evidencia directa de que el sitio se inunda/falla
    if row.get("eventos_previos_f", 0) >= 2:
        base += 0.05
        ev.append(f"{row['eventos_previos_f']} eventos previos en el predio (+0.05)")

    return clamp(base), ev


def vuln_fisica(row: dict) -> tuple[float, list[str]]:
    m = MATERIAL_SCORE[row["material_f"]]
    e = ESTADO_SCORE[row["estado_f"]]
    pisos = row["pisos_f"]
    f_pisos = clamp((pisos - 1) / 3.0) * 0.5
    v = 0.45 * m + 0.45 * e + 0.10 * f_pisos
    ev = [f"material {row['material_f']} ({m:.2f})",
          f"estado {row['estado_f']} ({e:.2f})",
          f"{pisos} piso(s) ({f_pisos:.2f})"]
    return clamp(v), ev


def vuln_fisica_from(score_row: dict, escalones: int) -> float:
    """Vulnerabilidad física si la vivienda sube N escalones de material y estado."""
    r = score_row["_r"]
    if not escalones:
        return score_row["vuln_fisica"]
    mat = improve(r["material_f"], MATERIAL_ORDER, escalones)
    est = improve(r["estado_f"], ESTADO_ORDER, escalones)
    f_pisos = clamp((r["pisos_f"] - 1) / 3.0) * 0.5
    return clamp(0.45 * MATERIAL_SCORE[mat] + 0.45 * ESTADO_SCORE[est] + 0.10 * f_pisos)


def vuln_social(hogares: list[dict], personas: dict) -> tuple[float, list[str]]:
    if not hogares:
        return 0.35, ["sin hogares registrados (valor neutro 0.35)"]

    sis = statistics.fmean(SISBEN_SCORE.get(h["sisben_f"], 0.40) for h in hogares)
    ten = statistics.fmean(TENENCIA_SCORE.get(h["tenencia_f"], 0.45) for h in hogares)
    total = max(1, personas["personas"])
    dep_raw = (personas["menores_5"] + personas["adultos_mayores"] + personas["discapacidad"]) / total
    dep = clamp(dep_raw / 0.5)          # 50 % del hogar en dependencia = 1.0
    v = 0.40 * sis + 0.25 * ten + 0.35 * dep
    ev = [f"SISBÉN promedio ({sis:.2f})",
          f"tenencia promedio ({ten:.2f})",
          f"{dep_raw*100:.0f}% dependencia ({dep:.2f})"]
    return clamp(v), ev


def exposicion(row: dict) -> tuple[float, list[str]]:
    occ = row.get("ocupacion_f") or ""
    e = OCUPACION_SCORE.get(occ, 0.80)
    return e, [f"ocupación {occ or 'sin dato'} ({e:.2f})"]


def combine(a: float, vf: float, vs: float, ex: float) -> float:
    return clamp(a * (W_FISICA * vf + W_SOCIAL * vs) * ex)


# ---------------------------------------------------------------------------
# Puntaje por inmueble
# ---------------------------------------------------------------------------
def score_all(inmuebles, hogares_by_prop, zones_meta, hist, lluvia) -> list[dict]:
    umbral_cache: dict[str, tuple[bool, float]] = {}
    raw = []

    # ---- pasada 1: componentes crudos --------------------------------------
    for r in inmuebles:
        zid = r.get("zona_id")
        hs = hogares_by_prop.get(r.get("id_inmueble"), [])
        personas = {
            "personas": sum(h["miembros_f"] for h in hs),
            "menores_5": sum(h["menores_5_f"] for h in hs),
            "adultos_mayores": sum(h["adultos_mayores_f"] for h in hs),
            "discapacidad": sum(h["discapacidad_f"] for h in hs),
        }
        if zid not in umbral_cache:
            umbral_cache[zid] = zona_supera_umbral(zid, zones_meta, lluvia)
        excede, pico = umbral_cache[zid]

        a, ev_a = amenaza_score(r, zones_meta.get(zid, {}), hist.get(zid, 0), excede, pico)
        vf, ev_vf = vuln_fisica(r)
        vs, ev_vs = vuln_social(hs, personas)
        ex, ev_ex = exposicion(r)
        raw.append({"r": r, "hs": hs, "personas": personas, "zid": zid,
                    "a": a, "vf": vf, "vs": vs, "ex": ex,
                    "ev_a": ev_a, "ev_vf": ev_vf, "ev_vs": ev_vs, "ev_ex": ev_ex})

    # ---- referencia: la mediana de la zona ---------------------------------
    # "¿Qué variables subieron MI puntaje?" se responde comparando el inmueble con un
    # vecino típico de su misma zona. Comparar contra cero no sirve: en una zona de
    # ladera todos tienen pendiente alta, así que la pendiente no distingue a nadie.
    por_zona: dict[str, list[dict]] = defaultdict(list)
    for x in raw:
        por_zona[x["zid"]].append(x)
    ref: dict[str, dict] = {}
    for zid, xs in por_zona.items():
        ref[zid] = {k: statistics.median(x[k] for x in xs) for k in ("a", "vf", "vs", "ex")}

    # ---- pasada 2: puntaje, contribución y priorización --------------------
    scored = []
    for x in raw:
        r, personas = x["r"], x["personas"]
        a, vf, vs, ex = x["a"], x["vf"], x["vs"], x["ex"]
        base = ref[x["zid"]]

        score = int(round(combine(a, vf, vs, ex) * 100))
        score_ref = int(round(combine(base["a"], base["vf"], base["vs"], base["ex"]) * 100))

        # Contribución = puntos de diferencia frente al vecino típico de la zona,
        # moviendo un solo factor a la vez (análisis de sensibilidad de una variable).
        contrib = {
            "amenaza": int(round(combine(a, base["vf"], base["vs"], base["ex"]) * 100)) - score_ref,
            "vulnerabilidad_fisica": int(round(combine(base["a"], vf, base["vs"], base["ex"]) * 100)) - score_ref,
            "vulnerabilidad_social": int(round(combine(base["a"], base["vf"], vs, base["ex"]) * 100)) - score_ref,
            "exposicion": int(round(combine(base["a"], base["vf"], base["vs"], ex) * 100)) - score_ref,
        }
        conductores = [k for k, v in sorted(contrib.items(), key=lambda kv: kv[1], reverse=True)
                       if v > 0][:2]

        # Prioridad: el puntaje manda, pero un inmueble con población dependiente
        # sube hasta 8 puntos (impacto en poblaciones vulnerables, 25 % de la nota).
        vuln_personas = personas["menores_5"] + personas["adultos_mayores"] + personas["discapacidad"]
        prioridad_puntaje = score + min(8, 2 * vuln_personas)

        scored.append({
            "id_inmueble": r.get("id_inmueble"),
            "barrio": r["barrio_f"],
            "localidad": r.get("localidad", ""),
            "zona_id": x["zid"],
            "tipo_amenaza": r.get("tipo_amenaza"),
            "nivel_amenaza": norm_text(r.get("nivel_amenaza")),
            "puntaje": score,
            "nivel": level_of(score),
            "prioridad_puntaje": prioridad_puntaje,
            "amenaza": round(a, 3),
            "vuln_fisica": round(vf, 3),
            "vuln_social": round(vs, 3),
            "exposicion": round(ex, 3),
            "contribucion_puntos": contrib,
            "referencia_zona": {k: round(v, 3) for k, v in base.items()},
            "personas": personas["personas"],
            "hogares": len(x["hs"]),
            "menores_5": personas["menores_5"],
            "adultos_mayores": personas["adultos_mayores"],
            "discapacidad": personas["discapacidad"],
            "explicacion": {
                "amenaza": x["ev_a"],
                "vulnerabilidad_fisica": x["ev_vf"],
                "vulnerabilidad_social": x["ev_vs"],
                "exposicion": x["ev_ex"],
                "conductores": conductores,
            },
            "latitud": r["latitud_f"],
            "longitud": r["longitud_f"],
            "_r": r,
        })

    # Orden final de la priorización
    scored.sort(key=lambda s: (-s["prioridad_puntaje"], -s["puntaje"], -s["personas"], str(s["id_inmueble"])))
    for i, s in enumerate(scored, 1):
        s["posicion_priorizacion"] = i
    return scored


def unit_cost(measure: str, tipo: str, costos: list[dict]) -> tuple[int, str]:
    """Elige la referencia de costo del sample que corresponde a la medida y amenaza."""
    by_id = {str(c.get("medida_id")).strip(): c for c in costos}
    pick = {
        ("reubicar", "*"): "M-05",
        ("mitigar", "deslizamiento"): "M-02",
        ("mitigar", "inundacion"): "M-03",
        ("mitigar", "incendio"): "M-04",
        ("vigilar", "*"): "M-06",
        ("comunicar", "*"): "M-08",
    }.get((measure, tipo)) or {"mitigar": "M-01", "vigilar": "M-06",
                               "comunicar": "M-08", "reubicar": "M-05"}[measure]
    row = by_id.get(pick, {})
    return to_int(row.get("costo_cop"), 0), pick


# ---------------------------------------------------------------------------
# Plan de prevención por zona
# ---------------------------------------------------------------------------
def build_plan(scored: list[dict], zones: list[dict], costos: list[dict],
               hogares_by_prop: dict) -> list[dict]:
    cost_by_type: dict[str, list[dict]] = defaultdict(list)
    for c in costos:
        cost_by_type[norm_text(c.get("tipo"))].append(c)

    by_zone: dict[str, list[dict]] = defaultdict(list)
    for s in scored:
        by_zone[s["zona_id"]].append(s)

    meta = {f["properties"].get("zona_id"): (f.get("properties") or {}) for f in zones}

    # % de hogares con tenencia insegura por zona (criterio de reubicación)
    tenencia_insegura: dict[str, float] = {}
    for zid, items in by_zone.items():
        total = inseg = 0
        for s in items:
            for h in hogares_by_prop.get(s["id_inmueble"], []):
                total += 1
                if h["tenencia_f"] in ("invasion", "posesion"):
                    inseg += 1
        tenencia_insegura[zid] = inseg / total if total else 0.0

    plan = []
    for zid, items in by_zone.items():
        z = {
            "zona_id": zid,
            "tipo": norm_text((meta.get(zid) or {}).get("tipo_amenaza") or items[0]["tipo_amenaza"]),
            "criticos": sum(1 for i in items if i["nivel"] == "critico"),
            "altos": sum(1 for i in items if i["nivel"] == "alto"),
            "tenencia_insegura": tenencia_insegura.get(zid, 0.0),
        }
        rule_id, measure, cost_type = "R7", "vigilar", "vigilar"
        why = "Sin regla específica: vigilancia por defecto."
        for rid, cond, m, ctype, r in MEASURE_RULES:
            if cond(z):
                rule_id, measure, cost_type, why = rid, m, ctype, r
                break

        cubiertos = [i for i in items if i["nivel"] in ("critico", "alto")]
        personas = sum(i["personas"] for i in cubiertos)
        criticos_antes = z["criticos"]
        altos_antes = z["altos"]

        # Meta de reducción: se recalcula el riesgo con la medida aplicada, usando el
        # mismo modelo. No es un porcentaje declarado a mano.
        despues = []
        if measure == "reubicar":
            eff_a, escalones, eff_ex = 1.0, 0, 0.0
        elif measure == "mitigar":
            eff_a, escalones = MITIGAR_EFFECT.get(z["tipo"], (0.85, 1))
            eff_ex = 1.0
        else:
            eff_a, escalones, eff_ex = 1.0, 0, 1.0

        for i in items:
            a_new = clamp(i["amenaza"] * eff_a)
            vf_new = vuln_fisica_from(i, escalones)
            ex_new = i["exposicion"] * eff_ex
            despues.append((i, level_of(round(combine(a_new, vf_new, i["vuln_social"], ex_new) * 100))))
        criticos_despues = sum(1 for _, lv in despues if lv == "critico")
        altos_despues = sum(1 for _, lv in despues if lv == "alto")
        bajan = sum(1 for i, lv in despues if LEVELS_INDEX[lv] < LEVELS_INDEX[i["nivel"]])

        # Costeo: cada medida tiene una base de cálculo distinta y explícita,
        # porque una obra hidráulica es por zona y un refuerzo estructural es por casa.
        cubiertos_crit = [i for i in cubiertos if i["nivel"] == "critico"]
        if measure == "reubicar":
            base, base_nombre = len(cubiertos_crit), "por inmueble crítico reubicado"
            costo = 30_000_000 * base
        elif measure == "mitigar" and z["tipo"] == "inundacion":
            # Obra hidráulica de zona (canales y sumideros), no por vivienda.
            base, base_nombre = 1, "por zona (obra hidráulica)"
            costo = 9_500_000
        elif measure == "mitigar" and z["tipo"] == "deslizamiento":
            base, base_nombre = max(1, len(cubiertos)), "por inmueble intervenido"
            costo = 12_000_000 * base
        elif measure == "mitigar" and z["tipo"] == "incendio":
            base, base_nombre = max(1, len(cubiertos)), "por inmueble intervenido"
            costo = 2_500_000 * base
        elif measure == "comunicar":
            base, base_nombre = len(items), "por hogar informado"
            costo = 120_000 * base
        else:  # vigilar
            base, base_nombre = len(items), "por inmueble vigilado + sensor de zona"
            costo = 350_000 * base + 1_200_000

        plan.append({
            "zona_id": zid,
            "tipo_amenaza": (meta.get(zid) or {}).get("tipo_amenaza") or items[0]["tipo_amenaza"],
            "regla_id": rule_id,
            "medida": measure,
            "inmuebles_totales": len(items),
            "criticos_antes": criticos_antes,
            "altos_antes": altos_antes,
            "inmuebles_cubiertos": len(cubiertos),
            "personas_cubiertas": personas,
            "inmuebles_que_bajan": bajan,
            "criticos_despues": criticos_despues,
            "meta_reduccion_criticos_pct": round(100 * (criticos_antes - criticos_despues) / criticos_antes)
                                          if criticos_antes else 0,
            "costo_estimado_cop": costo,
            "costo_base": base_nombre,
            "costo_por_inmueble_cop": round(costo / len(cubiertos)) if cubiertos else 0,
            "justificacion": why,
        })

    # Orden de intervención: criticidad primero, luego personas cubiertas, luego costo
    plan.sort(key=lambda p: (-p["criticos_antes"], -p["personas_cubiertas"],
                             p["costo_por_inmueble_cop"] or 10**12))
    for i, p in enumerate(plan, 1):
        p["orden_intervencion"] = i
    return plan


LEVELS_INDEX = {"bajo": 0, "medio": 1, "alto": 2, "critico": 3}
MEASURE_RULES_COST = {"mitigar": "mitigar", "reubicar": "reubicar",
                      "vigilar": "vigilar", "comunicar": "comunicar"}


# ---------------------------------------------------------------------------
# Comparación mitigar vs reubicar (bonus)
# ---------------------------------------------------------------------------
def compare_measures(scored: list[dict], plan: list[dict]) -> list[dict]:
    rows = []
    for p in plan:
        zid = p["zona_id"]
        items = [s for s in scored if s["zona_id"] == zid]
        crit = [s for s in items if s["nivel"] == "critico"]
        if not crit:
            continue
        # Costo real por crítico reducido en cada escenario
        mit_factor, mit_escalones = MITIGAR_EFFECT.get(norm_text(p["tipo_amenaza"]), (0.85, 1))
        mitigar_restantes = sum(
            1 for s in crit
            if level_of(round(combine(clamp(s["amenaza"] * mit_factor),
                                      vuln_fisica_from(s, mit_escalones),
                                      s["vuln_social"], s["exposicion"]) * 100)) == "critico")
        rows.append({
            "zona_id": zid,
            "tipo_amenaza": p["tipo_amenaza"],
            "criticos": len(crit),
            "reubicar_costo_cop": 30_000_000 * len(crit),
            "reubicar_criticos_restantes": 0,
            "mitigar_costo_cop": 12_000_000 * max(1, len([s for s in items if s["nivel"] in ("critico", "alto")])),
            "mitigar_criticos_restantes": mitigar_restantes,
        })
    for r in rows:
        r["mitigar_costo_por_critico_evitado_cop"] = (
            round(r["mitigar_costo_cop"] / max(1, r["criticos"] - r["mitigar_criticos_restantes"])))
        r["reubicar_costo_por_critico_evitado_cop"] = (
            round(r["reubicar_costo_cop"] / max(1, r["criticos"] - r["reubicar_criticos_restantes"])))
    return rows


# ---------------------------------------------------------------------------
# Alertas de lluvia y notificaciones (bonus)
# ---------------------------------------------------------------------------
def build_rain_alerts(zones: list[dict], lluvia: list[dict]) -> list[dict]:
    meta = {f["properties"].get("zona_id"): f["properties"] for f in zones}
    est_zone = {e["id_estacion"]: e["zona_id"] for e in ESTACIONES}
    out = []
    for est, zid in est_zone.items():
        umbral = to_float((meta.get(zid) or {}).get("umbral_lluvia_mm_h"))
        if not umbral:
            continue
        horas = [r for r in lluvia if r.get("id_estacion") == est]
        exceden = [(r["fecha_hora"], to_float(r["mm_h"], 0.0) or 0.0) for r in horas
                   if (to_float(r["mm_h"], 0.0) or 0.0) >= umbral]
        pico = max((v for _, v in exceden), default=0.0)
        out.append({
            "id_estacion": est,
            "zona_id": zid,
            "umbral_mm_h": umbral,
            "pico_mm_h": round(pico, 2),
            "horas_sobre_umbral": len(exceden),
            "horas_totales": len(horas),
            "primer_evento": exceden[0][0] if exceden else None,
            "ultimo_evento": exceden[-1][0] if exceden else None,
        })
    return out


def build_notification_plan(scored: list[dict], hogares_by_prop: dict) -> tuple[list[dict], dict]:
    """Cola de notificación respetando `acepta_notificaciones` y sin teléfonos reales."""
    por_canal: Counter = Counter()
    bloqueados = 0
    cola = []
    for s in scored:
        if s["nivel"] not in ("critico", "alto"):
            continue
        for h in hogares_by_prop.get(s["id_inmueble"], []):
            if not h["acepta_f"]:
                bloqueados += 1
                continue
            canal = norm_text(h.get("canal_contacto")) or "ninguno"
            if canal == "ninguno":
                continue
            por_canal[canal] += 1
            cola.append({
                "id_hogar": h.get("id_hogar"),
                "id_inmueble": s["id_inmueble"],
                "nivel": s["nivel"],
                "canal": canal,
                "destino": h.get("telefono_enmascarado") or "(sin destino)",
                "simulado": True,
                "plantilla": f"alerta_{s['nivel']}",
            })
    resumen = {
        "mensajes_en_cola": len(cola),
        "hogares_bloqueados_por_no_aceptar": bloqueados,
        "por_canal": dict(por_canal),
        "nota": "Ningún mensaje se envía: la demo simula el envío. Los destinos son "
                "teléfonos enmascarados del sample sintético, nunca números reales.",
    }
    return cola, resumen


# ---------------------------------------------------------------------------
# Indicadores
# ---------------------------------------------------------------------------
def build_indicators(scored: list[dict], plan: list[dict]) -> dict:
    by_level = Counter(s["nivel"] for s in scored)
    people = defaultdict(int)
    for s in scored:
        people[s["nivel"]] += s["personas"]
    crit = [s for s in scored if s["nivel"] == "critico"]

    criticos_antes = len(crit)
    criticos_despues = sum(p["criticos_despues"] for p in plan)

    return {
        "inmuebles_por_nivel": {k: by_level.get(k, 0) for _, k in LEVELS},
        "personas_por_nivel": {k: people.get(k, 0) for _, k in LEVELS},
        "hogares_por_nivel": {},
        "grupos_vulnerables_en_critico": {
            "menores_5": sum(s["menores_5"] for s in crit),
            "adultos_mayores": sum(s["adultos_mayores"] for s in crit),
            "discapacidad": sum(s["discapacidad"] for s in crit),
            "total_personas": sum(s["personas"] for s in crit),
        },
        "meta_reduccion": {
            "criticos_antes": criticos_antes,
            "criticos_despues_si_se_aplica_el_plan": criticos_despues,
            "criticos_evitados": max(0, criticos_antes - criticos_despues),
            "pct": round(100 * max(0, criticos_antes - criticos_despues) / criticos_antes)
                   if criticos_antes else 0,
            "inversion_total_cop": sum(p["costo_estimado_cop"] for p in plan),
        },
        "modelo": {
            "formula": "riesgo = amenaza * (w_fis * vulnerabilidad_fisica + w_soc * vulnerabilidad_social) * exposicion",
            "w_fisica": W_FISICA,
            "w_social": W_SOCIAL,
            "niveles": {name: f">= {cut}" for cut, name in LEVELS},
            "version": "1.0",
        },
    }


def _agregados_barrio(scored: list[dict]) -> dict[tuple[str, str], tuple[int, int, int, int]]:
    """Agregado por barrio para la vista pública: (inmuebles, críticos, altos, personas)."""
    agg: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0, 0, 0])
    for s in scored:
        k = (s["barrio"], s["localidad"])
        a = agg[k]
        a[0] += 1
        a[3] += s["personas"]
        if s["nivel"] == "critico":
            a[1] += 1
        elif s["nivel"] == "alto":
            a[2] += 1
    return {k: tuple(v) for k, v in agg.items()}


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------
def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/sample")
    ap.add_argument("--out", default="out")
    ap.add_argument("--calibrate", action="store_true", help="imprime la distribución de puntajes")
    args = ap.parse_args()

    global ESTACIONES
    data_dir, out_dir = Path(args.data), Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    log: Counter = Counter()
    log["duplicados_ids"] = []
    log["fuera_de_ciudad_ids"] = []

    inmuebles = clean_inmuebles(load_rows(data_dir / "inmuebles.csv"), log)
    valid_ids = {r["id_inmueble"] for r in inmuebles}
    hogares = clean_hogares(load_rows(data_dir / "hogares.csv"), valid_ids, log)
    eventos = load_rows(data_dir / "eventos_historicos.csv")
    costos = load_rows(data_dir / "costos_referencia.csv")
    lluvia = load_rows(data_dir / "lluvia_horaria_sep2026.csv")
    ESTACIONES = load_rows(data_dir / "estaciones_lluvia.csv")
    zones = json.loads((data_dir / "zonas_amenaza.geojson").read_text(encoding="utf-8"))["features"]
    zones_meta = build_zone_meta(zones)
    hist = zone_event_history(eventos)

    hogares_by_prop = defaultdict(list)
    for h in hogares:
        hogares_by_prop[h["id_inmueble"]].append(h)

    scored = score_all(inmuebles, hogares_by_prop, zones_meta, hist, lluvia)
    plan = build_plan(scored, zones, costos, hogares_by_prop)
    indic = build_indicators(scored, plan)
    comparacion = compare_measures(scored, plan)
    alertas = build_rain_alerts(zones, lluvia)
    cola, notif_resumen = build_notification_plan(scored, hogares_by_prop)
    indic["hogares_por_nivel"] = {
        lv: sum(s["hogares"] for s in scored if s["nivel"] == lv) for _, lv in LEVELS
    }
    indic["notificaciones"] = notif_resumen

    if args.calibrate:
        scores = sorted(s["puntaje"] for s in scored)
        n = len(scores)
        q = lambda p: scores[min(n - 1, int(p * n))]
        print("distribución de puntajes")
        for label, v in (("min", scores[0]), ("p10", q(.10)), ("p25", q(.25)),
                         ("mediana", q(.50)), ("p75", q(.75)), ("p90", q(.90)),
                         ("max", scores[-1]), ("media", round(statistics.fmean(scores), 1))):
            print(f"  {label:8s} {v}")
        print("conteo por nivel:", indic["inmuebles_por_nivel"])
        return

    # ---- escritura de entregables ----
    with (out_dir / "inmuebles_scored.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id_inmueble", "puntaje", "nivel", "posicion_priorizacion",
                    "prioridad_puntaje", "zona_id", "barrio", "localidad", "tipo_amenaza",
                    "personas", "menores_5", "adultos_mayores", "discapacidad",
                    "amenaza", "vuln_fisica", "vuln_social", "exposicion",
                    "conductores_principales"])
        for s in scored:
            w.writerow([s["id_inmueble"], s["puntaje"], s["nivel"], s["posicion_priorizacion"],
                        s["prioridad_puntaje"], s["zona_id"], s["barrio"], s["localidad"],
                        s["tipo_amenaza"], s["personas"], s["menores_5"],
                        s["adultos_mayores"], s["discapacidad"], s["amenaza"],
                        s["vuln_fisica"], s["vuln_social"], s["exposicion"],
                        " + ".join(s["explicacion"]["conductores"])])

    with (out_dir / "plan_zonas.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["orden_intervencion", "zona_id", "tipo_amenaza", "regla_id", "medida",
                    "inmuebles_totales", "criticos_antes", "altos_antes",
                    "inmuebles_cubiertos", "personas_cubiertas", "inmuebles_que_bajan",
                    "criticos_despues", "meta_reduccion_criticos_pct",
                    "costo_estimado_cop", "costo_por_inmueble_cop", "justificacion"])
        for p in plan:
            w.writerow([p["orden_intervencion"], p["zona_id"], p["tipo_amenaza"], p["regla_id"],
                        p["medida"], p["inmuebles_totales"], p["criticos_antes"], p["altos_antes"],
                        p["inmuebles_cubiertos"], p["personas_cubiertas"], p["inmuebles_que_bajan"],
                        p["criticos_despues"], p["meta_reduccion_criticos_pct"],
                        p["costo_estimado_cop"], p["costo_por_inmueble_cop"], p["justificacion"]])

    with (out_dir / "medidas_comparacion.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["zona_id", "tipo_amenaza", "criticos", "reubicar_costo_cop",
                    "reubicar_criticos_restantes", "reubicar_costo_por_critico_evitado_cop",
                    "mitigar_costo_cop", "mitigar_criticos_restantes",
                    "mitigar_costo_por_critico_evitado_cop"])
        for r in comparacion:
            w.writerow([r["zona_id"], r["tipo_amenaza"], r["criticos"], r["reubicar_costo_cop"],
                        r["reubicar_criticos_restantes"], r["reubicar_costo_por_critico_evitado_cop"],
                        r["mitigar_costo_cop"], r["mitigar_criticos_restantes"],
                        r["mitigar_costo_por_critico_evitado_cop"]])

    with (out_dir / "alertas_lluvia.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id_estacion", "zona_id", "umbral_mm_h", "pico_mm_h",
                    "horas_sobre_umbral", "horas_totales", "primer_evento", "ultimo_evento"])
        for a in alertas:
            w.writerow([a["id_estacion"], a["zona_id"], a["umbral_mm_h"], a["pico_mm_h"],
                        a["horas_sobre_umbral"], a["horas_totales"], a["primer_evento"],
                        a["ultimo_evento"]])

    with (out_dir / "notificaciones_cola.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id_hogar", "id_inmueble", "nivel", "canal", "destino", "plantilla", "simulado"])
        for c in cola:
            w.writerow([c["id_hogar"], c["id_inmueble"], c["nivel"], c["canal"],
                        c["destino"], c["plantilla"], c["simulado"]])

    (out_dir / "indicadores.json").write_text(json.dumps(indic, indent=2, ensure_ascii=False),
                                              encoding="utf-8")
    clean_report = {k: (len(v) if isinstance(v, list) else v) for k, v in log.items()}
    (out_dir / "clean_report.json").write_text(json.dumps(clean_report, indent=2, ensure_ascii=False),
                                               encoding="utf-8")

    # Vista pública: SOLO agregados por barrio y por zona (regla del reto). No contiene
    # ids de inmueble ni de hogar, ni coordenadas exactas, ni datos de contacto.
    (out_dir / "publico.json").write_text(json.dumps({
        "generado_por": "pipeline/score.py",
        "aviso": "Vista pública agregada por barrio y zona. No contiene datos por inmueble.",
        "por_zona": [{
            "zona_id": p["zona_id"], "tipo_amenaza": p["tipo_amenaza"], "medida": p["medida"],
            "orden_intervencion": p["orden_intervencion"],
            "inmuebles": p["inmuebles_totales"], "criticos": p["criticos_antes"],
            "altos": p["altos_antes"], "personas_cubiertas": p["personas_cubiertas"],
            "meta_reduccion_criticos_pct": p["meta_reduccion_criticos_pct"],
        } for p in plan],
        "por_barrio": [
            {"barrio": b, "localidad": loc, "inmuebles": n,
             "criticos": c, "altos": a, "personas": pp}
            for (b, loc), (n, c, a, pp) in sorted(
                _agregados_barrio(scored).items(), key=lambda kv: (-kv[1][1], kv[0][0]))
        ],
        "resumen": {
            "inmuebles": len(scored),
            "criticos": indic["inmuebles_por_nivel"]["critico"],
            "personas_en_critico": indic["personas_por_nivel"]["critico"],
            "grupos_vulnerables_en_critico": indic["grupos_vulnerables_en_critico"],
            "meta_reduccion": indic["meta_reduccion"],
        },
    }, indent=2, ensure_ascii=False), encoding="utf-8")

    # Payload para la capa web (detalle; el servidor decide qué exponer a cada rol)
    (out_dir / "map.json").write_text(json.dumps({
        "generado": "pipeline/score.py",
        "zonas": zones,
        "alertas_lluvia": alertas,
        "inmuebles": [{
            "id": s["id_inmueble"], "score": s["puntaje"], "nivel": s["nivel"],
            "orden": s["posicion_priorizacion"], "lat": s["latitud"], "lon": s["longitud"],
            "zona": s["zona_id"], "barrio": s["barrio"], "localidad": s["localidad"],
            "tipo": s["tipo_amenaza"], "personas": s["personas"],
            "menores_5": s["menores_5"], "adultos_mayores": s["adultos_mayores"],
            "discapacidad": s["discapacidad"],
            "comp": {"amenaza": s["amenaza"], "vf": s["vuln_fisica"],
                     "vs": s["vuln_social"], "ex": s["exposicion"]},
            "aporte": s["contribucion_puntos"],
            "explicacion": s["explicacion"],
        } for s in scored if s["latitud"] is not None],
    }, ensure_ascii=False), encoding="utf-8")

    print(f"inmuebles puntuados : {len(scored)}")
    print("niveles             :", indic["inmuebles_por_nivel"])
    print("personas en crítico :", indic["personas_por_nivel"].get("critico", 0))
    print("meta de reducción   :", indic["meta_reduccion"])
    print("limpieza            :", clean_report)


if __name__ == "__main__":
    main()
