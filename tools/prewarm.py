#!/usr/bin/env python3
"""Pre-calienta el caché de explicaciones QVAC para la demo.

Una inferencia tarda ~50 s en GPU modesta. En un pitch de 5 minutos eso no es
aceptable, así que las explicaciones de los inmuebles que se van a mostrar se generan
antes y quedan en `out/.cache/`. El servidor las sirve en ~6 ms.

Uso (con `node server.mjs` corriendo):
    python3 tools/prewarm.py                # top 5 críticos + las 2 zonas a reubicar
    python3 tools/prewarm.py --top 12       # más inmuebles
    python3 tools/prewarm.py --dry-run      # solo lista qué pediría

Si el servidor no está arriba, el script lo dice y termina sin error.
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "out"
BASE = "http://127.0.0.1:8081"


def cargar_plan() -> dict[str, dict]:
    with (OUT / "plan_zonas.csv").open(encoding="utf-8", newline="") as f:
        return {r["zona_id"]: r for r in csv.DictReader(f)}


def cargar_mapa() -> dict:
    return json.loads((OUT / "map.json").read_text(encoding="utf-8"))


def post(ruta: str, cuerpo: dict, timeout: int = 240) -> dict:
    req = urllib.request.Request(
        f"{BASE}{ruta}",
        data=json.dumps(cuerpo).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def saludable() -> bool:
    try:
        with urllib.request.urlopen(f"{BASE}/api/health", timeout=5) as r:
            return json.loads(r.read().decode()).get("modelo_listo") is True
    except (urllib.error.URLError, OSError):
        return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=5, help="cuántos críticos pre-generar")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    plan = cargar_plan()
    mapa = cargar_mapa()
    inmuebles = mapa["inmuebles"]

    criticos = [i for i in inmuebles if i["nivel"] == "critico"]
    criticos.sort(key=lambda i: i.get("orden", 10**9))
    seleccion = criticos[: args.top]

    # Las zonas que el plan manda reubicar son las que se explican en el pitch.
    zonas_reubicar = [p for p in plan.values() if p["medida"] == "reubicar"]
    zona_ids = sorted({i["zona"] for i in seleccion} | {p["zona_id"] for p in zonas_reubicar})

    print(f"inmuebles a pre-generar : {len(seleccion)}")
    for i in seleccion:
        print(f"  {i['id']}  score {i['score']}  zona {i['zona']}")
    print(f"zonas a pre-generar     : {len(zona_ids)}  {', '.join(zona_ids)}")

    if args.dry_run:
        print("\n(dry-run: no se llamó al servidor)")
        return 0

    if not saludable():
        print("\nERROR: el servidor no responde en", BASE)
        print("Arranca primero:  cd qvac && node server.mjs")
        return 1

    t0 = time.time()
    ok = fallos = 0

    for i in seleccion:
        cuerpo = {"inmueble": i, "zona": plan.get(i["zona"])}
        try:
            r = post("/api/explicar", cuerpo)
            estado = "caché" if r.get("cache") else f"{r.get('ms')} ms"
            print(f"  explicar {i['id']}: ok ({estado})")
            ok += 1
        except Exception as e:  # noqa: BLE001
            print(f"  explicar {i['id']}: FALLO {e}")
            fallos += 1

    for zid in zona_ids:
        p = plan.get(zid)
        if not p:
            continue
        try:
            r = post("/api/plan", {"zona": p})
            estado = "caché" if r.get("cache") else f"{r.get('ms')} ms"
            print(f"  plan {zid}: ok ({estado})")
            ok += 1
        except Exception as e:  # noqa: BLE001
            print(f"  plan {zid}: FALLO {e}")
            fallos += 1

    dur = time.time() - t0
    print(f"\nlisto en {dur:.0f} s — {ok} ok, {fallos} fallos")
    print(f"caché en: {OUT / '.cache'}")
    return 0 if fallos == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
