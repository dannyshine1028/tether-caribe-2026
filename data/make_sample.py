#!/usr/bin/env python3
"""Generate a synthetic dataset matching the documented sample schema.

The organiser's `sample_datos_reto_prevencion.zip` was not available on the public
resources page, so this produces a stand-in with the same file names, columns and
documented defect classes:

  - 910 inmuebles + 5 duplicate rows
  - 1,220 hogares, 4,560 personas
  - 14 zonas de amenaza (7 inundación, 5 deslizamiento, 2 incendio)
  - intentional defects: duplicates, inverted coordinates, blanks, inconsistent
    barrio spellings, out-of-range values

Everything is synthetic. No personal data, no real addresses, no real phone numbers.

Usage:
    python3 data/make_sample.py [--out data/sample] [--seed 7]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import random
from pathlib import Path

# Barranquilla-ish bounding box for the synthetic layout.
LAT0, LON0 = 10.96, -74.80
SPAN = 0.075

BARRIOS = [
    "El Prado", "Rebolo", "La Chinita", "Simón Bolívar", "Las Nieves",
    "San Roque", "Villa del Carmen", "Siape", "La Magdalena", "Los Andes",
]

# Intentional spelling variants that cleaning must normalise.
BARRIO_VARIANTS = {
    "El Prado": ["El Prado", "el prado", "EL PRADO", "ElPrado", "El Prado "],
    "Rebolo": ["Rebolo", "rebolo", "Rebolo ", "REBOLO"],
    "La Chinita": ["La Chinita", "la chinita", "LaChinita"],
    "Simón Bolívar": ["Simón Bolívar", "Simon Bolivar", "simón bolívar", "Simon Bolívar"],
    "Las Nieves": ["Las Nieves", "las nieves", "LasNieves"],
    "San Roque": ["San Roque", "san roque", "SanRoque"],
    "Villa del Carmen": ["Villa del Carmen", "villa del carmen", "Villa Del Carmen"],
    "Siape": ["Siape", "siape", "SIAPE"],
    "La Magdalena": ["La Magdalena", "la magdalena", "LaMagdalena"],
    "Los Andes": ["Los Andes", "los andes", "LosAndes"],
}

MATERIALES = ["bahareque", "madera", "bloque", "ladrillo", "concreto", "zinc"]
ESTADOS = ["bueno", "regular", "malo", "ruinoso"]
TENENCIAS = ["propia", "arriendo", "posesion", "invasión"]
SISBEN = ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "sin_sisben"]
CANALES = ["sms", "whatsapp", "correo", "llamada", "ninguno"]

ZONES = (
    [("INU-{:02d}".format(i), "inundación") for i in range(1, 8)]
    + [("DES-{:02d}".format(i), "deslizamiento") for i in range(1, 6)]
    + [("INC-{:02d}".format(i), "incendio") for i in range(1, 3)]
)


def zone_center(idx: int) -> tuple[float, float]:
    """Deterministic scatter of zone centres so the map is not a grid."""
    ang = (idx * 2 * math.pi) / len(ZONES)
    r = SPAN * (0.18 + 0.22 * (idx % 3))
    return LAT0 + r * math.sin(ang), LON0 + r * math.cos(ang) * 1.4


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/sample")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    rnd = random.Random(args.seed)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    # ---------------- zonas_amenaza.geojson ----------------
    features = []
    for idx, (zid, threat) in enumerate(ZONES):
        clat, clon = zone_center(idx)
        n = 7 + (idx % 4)
        ring = []
        for k in range(n):
            a = (2 * math.pi * k) / n
            rr = SPAN * (0.055 + 0.02 * rnd.random())
            ring.append([round(clon + rr * math.cos(a) * 1.3, 6), round(clat + rr * math.sin(a), 6)])
        ring.append(ring[0])
        features.append({
            "type": "Feature",
            "properties": {
                "zona_id": zid,
                "nombre": f"Zona {zid}",
                "tipo_amenaza": threat,
                "nivel_amenaza": "alta" if idx % 3 else "media",
                "umbral_lluvia_mm_h": 25 + 5 * (idx % 4),
                "pendiente_media_grados": (18 + 8 * (idx % 5)) if threat == "deslizamiento" else 0,
                "distancia_cauce_m": 80 + 40 * (idx % 6) if threat == "inundación" else None,
            },
            "geometry": {"type": "Polygon", "coordinates": [ring]},
        })
    # a couple of water courses
    for i in range(2):
        clat, clon = zone_center(i)
        features.append({
            "type": "Feature",
            "properties": {"zona_id": f"CAUCE-{i+1}", "tipo": "cauce"},
            "geometry": {
                "type": "LineString",
                "coordinates": [[clon - 0.02, clat], [clon, clat + 0.01], [clon + 0.02, clat + 0.005]],
            },
        })
    (out / "zonas_amenaza.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": features}, indent=1), encoding="utf-8"
    )

    zone_ids = [z for z, _ in ZONES]
    zone_threat = dict(ZONES)

    # ---------------- inmuebles.csv (910 + 5 duplicates) ----------------
    inmuebles = []
    for i in range(910):
        zid = zone_ids[i % len(zone_ids)]
        clat, clon = zone_center(zone_ids.index(zid))
        lat = clat + rnd.uniform(-0.004, 0.004)
        lon = clon + rnd.uniform(-0.005, 0.005)
        barrio = rnd.choice(BARRIOS)
        threat = zone_threat[zid]
        row = {
            "id_inmueble": f"INM-{i+1:04d}",
            "direccion": f"Calle {rnd.randint(1, 99)} # {rnd.randint(1, 99)}-{rnd.randint(1, 99)}",
            "barrio": rnd.choice(BARRIO_VARIANTS[barrio]),
            "localidad": rnd.choice(["Suroccidente", "Suroriente", "Ribera", "Norte", "Centro"]),
            "zona_id": zid,
            "tipo_amenaza": threat,
            "nivel_amenaza": rnd.choice(["alta", "media", "baja"]),
            "latitud": round(lat, 6),
            "longitud": round(lon, 6),
            "distancia_cauce_m": (rnd.randint(20, 300) if threat == "inundación" else ""),
            "pendiente_grados": (rnd.randint(10, 40) if threat == "deslizamiento" else rnd.randint(0, 8)),
            "material": rnd.choice(MATERIALES),
            "estado_estructural": rnd.choice(ESTADOS),
            "num_pisos": rnd.randint(1, 3),
            "ocupacion": rnd.choice(["permanente", "temporal", "mixta"]),
            "eventos_previos": rnd.choices([0, 1, 2, 3], weights=[70, 20, 8, 2])[0],
            "personas": 0,          # filled from hogares
            "hogares": 0,
        }
        inmuebles.append(row)

    # ---------------- hogares.csv (1,220) + personas ----------------
    hogares = []
    hid = 0
    # distribute 1220 households over 910 properties, at least 1 each for the first 1220-?
    base = [1] * 910
    extra = 1220 - 910
    for _ in range(extra):
        base[rnd.randrange(910)] += 1

    for idx, row in enumerate(inmuebles):
        for _ in range(base[idx]):
            hid += 1
            miembros = rnd.choices([1, 2, 3, 4, 5, 6, 7], weights=[12, 22, 24, 20, 12, 7, 3])[0]
            menores5 = 1 if miembros >= 3 and rnd.random() < 0.30 else 0
            adultos_mayores = 1 if rnd.random() < 0.22 else 0
            discapacidad = 1 if rnd.random() < 0.11 else 0
            # keep the counts consistent with `miembros`
            if menores5 + adultos_mayores + discapacidad > miembros:
                discapacidad = max(0, miembros - menores5 - adultos_mayores)
            hogares.append({
                "id_hogar": f"HOG-{hid:04d}",
                "id_inmueble": row["id_inmueble"],
                "miembros": miembros,
                "menores_5": menores5,
                "adultos_mayores": adultos_mayores,
                "discapacidad": discapacidad,
                "grupo_sisben": rnd.choice(SISBEN),
                "tenencia": rnd.choice(TENENCIAS),
                "canal_contacto": rnd.choice(CANALES),
                "telefono_enmascarado": f"***-***-{rnd.randint(1000, 9999)}",
                "acepta_notificaciones": "True" if rnd.random() < 0.55 else "False",
            })
            row["hogares"] += 1
            row["personas"] += miembros

    # ---------------- intentional defects ----------------
    # 5 exact duplicates of properties (documented)
    for src in rnd.sample(range(len(inmuebles)), 5):
        inmuebles.append(dict(inmuebles[src]))

    # inverted coordinates on some rows (lat/lon swapped)
    for i in rnd.sample(range(len(inmuebles)), 12):
        inmuebles[i]["latitud"], inmuebles[i]["longitud"] = inmuebles[i]["longitud"], inmuebles[i]["latitud"]

    # blanks
    for i in rnd.sample(range(len(inmuebles)), 18):
        campo = rnd.choice(["material", "estado_estructural", "pendiente_grados", "distancia_cauce_m"])
        inmuebles[i][campo] = ""

    # out-of-range slope
    for i in rnd.sample(range(len(inmuebles)), 4):
        inmuebles[i]["pendiente_grados"] = 190

    cols = list(inmuebles[0].keys())
    with (out / "inmuebles.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(inmuebles)

    hcols = list(hogares[0].keys())
    with (out / "hogares.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=hcols)
        w.writeheader()
        w.writerows(hogares)

    # ---------------- eventos_historicos.csv (140) ----------------
    eventos = []
    for i in range(140):
        zid = rnd.choice(zone_ids)
        year = rnd.randint(2015, 2026)
        eventos.append({
            "id_evento": f"EVT-{i+1:03d}",
            "fecha": f"{year}-{rnd.randint(1,12):02d}-{rnd.randint(1,28):02d}",
            "zona_id": zid,
            "tipo_amenaza": zone_threat[zid],
            "inmuebles_afectados": rnd.randint(1, 40),
            "personas_afectadas": rnd.randint(1, 160),
            "heridos": rnd.choices([0, 1, 2, 5], weights=[85, 9, 4, 2])[0],
            "fallecidos": rnd.choices([0, 1], weights=[98, 2])[0],
        })
    with (out / "eventos_historicos.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(eventos[0].keys()))
        w.writeheader()
        w.writerows(eventos)

    # ---------------- rain ----------------
    estaciones = [
        {"id_estacion": f"EST-{i+1}", "nombre": f"Estación {i+1}",
         "zona_id": zone_ids[i % len(zone_ids)],
         "latitud": round(zone_center(i % len(zone_ids))[0], 6),
         "longitud": round(zone_center(i % len(zone_ids))[1], 6)}
        for i in range(4)
    ]
    with (out / "estaciones_lluvia.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(estaciones[0].keys()))
        w.writeheader()
        w.writerows(estaciones)

    rainy = []
    for e in estaciones:
        for h in range(24 * 30):  # Sep 2026, 30 days
            day, hour = h // 24 + 1, h % 24
            base = 0.0
            if 14 <= hour <= 20:  # afternoon storm window
                base = max(0.0, rnd.gauss(6.5, 7.0))
            if rnd.random() < 0.008:  # extreme burst
                base += rnd.uniform(30, 70)
            rainy.append({
                "id_estacion": e["id_estacion"],
                "fecha_hora": f"2026-09-{day:02d}T{hour:02d}:00",
                "mm_h": round(base, 2),
            })
    with (out / "lluvia_horaria_sep2026.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rainy[0].keys()))
        w.writeheader()
        w.writerows(rainy)

    # ---------------- costos_referencia.csv (8) ----------------
    costos = [
        ("mitigar", "muro_contencion", 18_000_000, "Obra hidráulica menor; reduce amenaza de inundación"),
        ("mitigar", "mejoramiento_estructural", 12_000_000, "Refuerzo de cubierta y muros; reduce vulnerabilidad física"),
        ("mitigar", "drenaje_perimetral", 9_500_000, "Canales y sumideros; reduce amenaza de inundación"),
        ("mitigar", "desmonte_y_limpieza", 2_500_000, "Retiro de vegetación; reduce amenaza de incendio"),
        ("reubicar", "reubicacion_temporal", 30_000_000, "Traslado y alojamiento; lleva exposición a cero"),
        ("vigilar", "monitoreo_lluvia", 1_200_000, "Sensor y alerta por umbral"),
        ("vigilar", "visita_tecnica", 350_000, "Inspección y actualización de ficha"),
        ("comunicar", "campana_familiar", 120_000, "Ficha y mensajes por hogar"),
    ]
    with (out / "costos_referencia.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["medida_id", "tipo", "costo_cop", "descripcion"])
        w.writerows([(f"M-{i+1:02d}", t, c, d) for i, (t, _n, c, d) in enumerate(costos)])

    # ---------------- dictionary ----------------
    dic = [
        ("inmuebles.csv", "id_inmueble", "Identificador del inmueble"),
        ("inmuebles.csv", "nivel_amenaza", "Amenaza del sitio (NO es el riesgo)"),
        ("inmuebles.csv", "latitud/longitud", "Coordenadas WGS84"),
        ("hogares.csv", "id_inmueble", "FK a inmuebles.id_inmueble"),
        ("hogares.csv", "acepta_notificaciones", "Solo enviar mensajes si es True"),
        ("zonas_amenaza.geojson", "zona_id", "Une con inmuebles.zona_id"),
        ("eventos_historicos.csv", "zona_id", "Historial de emergencias por zona"),
    ]
    with (out / "diccionario_de_datos.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["archivo", "campo", "descripcion"])
        w.writerows(dic)

    (out / "README.md").write_text(
        "# Sample sintético (stand-in)\n\n"
        "Generado por `data/make_sample.py`. **No es el sample oficial del reto**: el zip\n"
        "`sample_datos_reto_prevencion.zip` no estaba publicado en la página de recursos.\n"
        "Mismos nombres de archivo y columnas documentadas, mismos defectos intencionales\n"
        "(5 duplicados, coordenadas invertidas, vacíos, pendientes fuera de rango, barrios\n"
        "con variantes de escritura). Todos los datos son sintéticos.\n",
        encoding="utf-8",
    )

    print(f"synthetic sample -> {out}")
    print(f"  inmuebles {len(inmuebles)} (910 + 5 duplicados), hogares {len(hogares)}, "
          f"personas {sum(h['miembros'] for h in hogares)}, zonas {len(ZONES)}, eventos {len(eventos)}")


if __name__ == "__main__":
    main()
