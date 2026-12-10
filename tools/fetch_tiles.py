#!/usr/bin/env python3
"""Descarga un basemap minimo para que la demo funcione sin internet.

Territorio Previene debe demostrarse con la red desconectada (asi se prueba que la
inferencia es local). Un mapa con teselas remotas se queda en blanco sin red, por eso
las teselas necesarias se empaquetan en `web/tiles/` con un rango de zoom acotado.

Uso: python3 tools/fetch_tiles.py --zmin 12 --zmax 15
"""
from __future__ import annotations

import argparse
import math
import time
import urllib.request
from pathlib import Path

# Ventana geografica de Barranquilla usada por el sample (con margen)
LAT_MIN, LAT_MAX = 10.930, 11.030
LON_MIN, LON_MAX = -74.860, -74.720

TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
OUT = Path(__file__).resolve().parent.parent / "web" / "tiles"

# Las teselas de CARTO ahora exigen API key y devuelven una imagen de error con ese
# texto. Una tesela valida de OSM en esta zona pesa >3 KB, asi que ese es el umbral
# para distinguir una descarga buena de un placeholder.
MIN_BYTES = 3000


def lon_to_x(lon: float, z: int) -> int:
    return int((lon + 180.0) / 360.0 * (1 << z))


def lat_to_y(lat: float, z: int) -> int:
    r = math.radians(lat)
    return int((1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * (1 << z))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--zmin", type=int, default=12)
    ap.add_argument("--zmax", type=int, default=15)
    args = ap.parse_args()

    total = ok = skipped = failed = 0
    for z in range(args.zmin, args.zmax + 1):
        x0, x1 = lon_to_x(LON_MIN, z), lon_to_x(LON_MAX, z)
        y0, y1 = lat_to_y(LAT_MAX, z), lat_to_y(LAT_MIN, z)   # y crece hacia el sur
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                total += 1
                dest = OUT / str(z) / str(x) / f"{y}.png"
                if dest.exists() and dest.stat().st_size >= MIN_BYTES:
                    skipped += 1
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                url = TEMPLATE.format(z=z, x=x, y=y)
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "TerritorioPreviene/1.0"})
                    with urllib.request.urlopen(req, timeout=30) as resp:
                        data = resp.read()
                    # Una imagen de error de CARTO pesa ~2.5 KB. Si no llega al umbral
                    # se descarta: es preferible un hueco a una tesela que diga
                    # "API KEY REQUIRED" en medio del mapa.
                    if len(data) < MIN_BYTES:
                        raise ValueError(f"tesela sospechosa ({len(data)} bytes)")
                    dest.write_bytes(data)
                    ok += 1
                except Exception as exc:                      # noqa: BLE001
                    failed += 1
                    print(f"  ! {z}/{x}/{y}: {exc}")
                time.sleep(0.05)
    size = sum(p.stat().st_size for p in OUT.rglob("*.png")) if OUT.exists() else 0
    print(f"teselas: {total} solicitadas, {ok} descargadas, {skipped} ya existian, "
          f"{failed} fallidas ({size/1e6:.1f} MB)")


if __name__ == "__main__":
    main()
