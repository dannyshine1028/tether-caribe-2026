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
import struct
import time
import urllib.request
from pathlib import Path

# Ventana geografica de Barranquilla usada por el sample (con margen).
#
# El margen no es estetico: a z=13 una ventana de navegador de 1440 px pide ~6 teselas
# de ancho, y con la ventana justa el mapa se quedaba con huecos en los bordes. Estos
# limites son tambien los que `web/app.js` usa como `maxBounds`, asi que no se puede
# pedir una tesela que no este descargada.
LAT_MIN, LAT_MAX = 10.890, 11.070
LON_MIN, LON_MAX = -74.920, -74.670

TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
OUT = Path(__file__).resolve().parent.parent / "web" / "tiles"

# Antes se descartaba toda tesela de menos de 3 KB, porque CARTO devolvia una imagen
# de error ("API KEY REQUIRED") de ese tamano. Con OSM ese riesgo no existe, y el
# umbral rechazaba teselas legitimas: una de mar abierto o de zona vacia es de color
# casi uniforme y comprime a ~100 bytes. Se valida la estructura del PNG en su lugar.
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
TILE_PX = 256


def png_valido(data: bytes) -> tuple[bool, str]:
    """Una tesela buena es un PNG de 256x256. El tamano en bytes no dice nada:
    una de mar abierto pesa 103 bytes y es perfectamente valida."""
    if len(data) < len(PNG_MAGIC) + 16 or not data.startswith(PNG_MAGIC):
        return False, f"no es PNG ({len(data)} bytes)"
    ancho, alto = struct.unpack(">II", data[16:24])
    if (ancho, alto) != (TILE_PX, TILE_PX):
        return False, f"tamano inesperado {ancho}x{alto}"
    return True, ""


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
                if dest.exists() and png_valido(dest.read_bytes())[0]:
                    skipped += 1
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                url = TEMPLATE.format(z=z, x=x, y=y)
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "TerritorioPreviene/1.0"})
                    with urllib.request.urlopen(req, timeout=30) as resp:
                        data = resp.read()
                    bien, motivo = png_valido(data)
                    if not bien:
                        raise ValueError(motivo)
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
