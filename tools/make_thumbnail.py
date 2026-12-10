#!/usr/bin/env python3
"""Genera la miniatura del proyecto para Devpost (16:9, 1280x720).

Devpost pide una imagen de portada. Se genera aquí para que sea reproducible y para
no depender de herramientas externas.

Uso:
    python3 tools/make_thumbnail.py
    python3 tools/make_thumbnail.py --out docs/thumbnail.png
"""
from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent

# Paleta tomada de web/styles.css
BG = (15, 18, 22)
PANEL = (23, 27, 33)
LINE = (38, 44, 52)
TXT = (232, 236, 241)
DIM = (154, 164, 177)
CRIT = (217, 43, 58)
HIGH = (232, 115, 43)
MED = (217, 165, 32)
LOW = (63, 156, 90)
ACCENT = (76, 139, 245)


def fuente(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidatos = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold
        else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold
        else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]
    for c in candidatos:
        if Path(c).exists():
            return ImageFont.truetype(c, size)
    return ImageFont.load_default()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "docs" / "thumbnail.png"))
    ap.add_argument("--w", type=int, default=1280)
    ap.add_argument("--h", type=int, default=720)
    args = ap.parse_args()

    W, H = args.w, args.h
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # ---- fondo: puntos de "inmuebles" coloreados por nivel ----
    import random
    rnd = random.Random(11)
    for _ in range(420):
        x, y = rnd.randint(0, W), rnd.randint(0, H)
        r = rnd.choice([2, 2, 3, 3, 4])
        col = rnd.choices([LOW, MED, HIGH, CRIT], weights=[70, 20, 8, 2])[0]
        d.ellipse([x - r, y - r, x + r, y + r], fill=col)
    # velo para que el texto destaque
    overlay = Image.new("RGB", (W, H), BG)
    img = Image.blend(img, overlay, 0.72)
    d = ImageDraw.Draw(img)

    # ---- barra superior ----
    d.rectangle([0, 0, W, 6], fill=ACCENT)

    # ---- título ----
    d.text((72, 64), "TERRITORIO PREVIENE", font=fuente(58, True), fill=TXT)
    d.text((74, 138), "Plan de prevención del riesgo por zona · Barranquilla",
           font=fuente(26), fill=DIM)

    # ---- cifra protagonista ----
    d.text((72, 216), "11", font=fuente(120, True), fill=CRIT)
    d.text((210, 240), "inmuebles críticos", font=fuente(34, True), fill=TXT)
    d.text((210, 288), "42 personas en riesgo · 14 hogares",
           font=fuente(22), fill=DIM)

    # ---- flecha y meta ----
    d.line([72, 372, 232, 372], fill=LINE, width=3)
    d.polygon([(232, 362), (252, 372), (232, 382)], fill=LINE)
    d.text((276, 344), "0", font=fuente(78, True), fill=LOW)
    d.text((340, 358), "con el plan aplicado", font=fuente(26), fill=TXT)
    d.text((340, 396), "meta recalculada, no estimada", font=fuente(19), fill=DIM)

    # ---- tarjetas de medida ----
    medidas = [("MITIGAR", "7 zonas", MED), ("REUBICAR", "2 zonas", CRIT),
               ("COMUNICAR", "2 zonas", ACCENT), ("VIGILAR", "3 zonas", LOW)]
    x0, y0, cw, ch, gap = 72, 470, 262, 96, 18
    for i, (nombre, detalle, col) in enumerate(medidas):
        x = x0 + i * (cw + gap)
        d.rounded_rectangle([x, y0, x + cw, y0 + ch], radius=10, fill=PANEL, outline=LINE)
        d.rectangle([x, y0, x + 6, y0 + ch], fill=col)
        d.text((x + 24, y0 + 22), nombre, font=fuente(22, True), fill=TXT)
        d.text((x + 24, y0 + 54), detalle, font=fuente(19), fill=DIM)

    # ---- pie: IA local ----
    pie_y = H - 114
    d.rounded_rectangle([72, pie_y, W - 72, pie_y + 56], radius=10, fill=PANEL, outline=LINE)
    d.ellipse([94, pie_y + 18, 112, pie_y + 36], fill=LOW)
    d.text((128, pie_y + 12), "IA 100 % local con QVAC", font=fuente(24, True), fill=TXT)
    d.text((400, pie_y + 16), "0 APIs de IA en la nube - funciona sin internet",
           font=fuente(20), fill=DIM)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, "PNG", optimize=True)

    # Devpost también acepta JPG y es más liviano
    jpg = out.with_suffix(".jpg")
    img.save(jpg, "JPEG", quality=92, optimize=True)

    print(f"miniatura -> {out} ({out.stat().st_size // 1024} KB)")
    print(f"            {jpg} ({jpg.stat().st_size // 1024} KB)")
    print(f"tamaño      {W}x{H} (16:9)")


if __name__ == "__main__":
    main()
