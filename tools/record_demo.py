#!/usr/bin/env python3
"""Graba la demo del proyecto (video de 2 minutos) con Playwright.

Produce `docs/demo.webm` recorriendo la aplicación real servida en
http://127.0.0.1:8081 — la misma que verá el jurado.

Requisitos:
    - `node server.mjs` corriendo en el puerto 8081
    - Playwright con Chromium instalado

Uso:
    python3 tools/record_demo.py
    python3 tools/record_demo.py --url http://127.0.0.1:8081 --out docs/demo.webm

Nota: el video resultante hay que subirlo a YouTube o Vimeo (Devpost acepta esos enlaces).
Este script no sube nada.
"""
from __future__ import annotations

import argparse
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8081")
    ap.add_argument("--out", default=str(ROOT / "docs" / "demo.webm"))
    ap.add_argument("--w", type=int, default=1440)
    ap.add_argument("--h", type=int, default=900)
    args = ap.parse_args()

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as pw:
        # El caché del sandbox está vacío; el Chromium real vive en ~/.cache.
        chrome = Path.home() / ".cache/ms-playwright/chromium-1248/chrome-linux64/chrome"
        launch_kwargs = {"args": ["--force-device-scale-factor=1"]}
        if chrome.exists():
            launch_kwargs["executable_path"] = str(chrome)
        browser = pw.chromium.launch(**launch_kwargs)
        ctx = browser.new_context(
            viewport={"width": args.w, "height": args.h},
            record_video_dir=str(out.parent / ".rec"),
            record_video_size={"width": args.w, "height": args.h},
        )
        page = ctx.new_page()

        print("▸ abriendo la aplicación")
        page.goto(f"{args.url}/web/", wait_until="networkidle", timeout=60000)
        page.wait_for_timeout(3500)          # que se dibuje el mapa

        # 1) panorama del tablero
        print("▸ tablero")
        page.wait_for_timeout(2500)

        # 2) el inmueble más crítico
        print("▸ abriendo INM-0206")
        try:
            page.click("text=INM-0206", timeout=8000)
        except Exception:
            page.click("#list .item", timeout=8000)
        page.wait_for_timeout(2000)

        # 3) explicación con IA local (cacheada: aparece al instante)
        print("▸ explicando con QVAC local")
        for sel in ("button:has-text('Explicar con IA local')",
                    "#btnExplicar", "button:has-text('Explicar')"):
            try:
                page.click(sel, timeout=3000)
                break
            except Exception:
                continue
        page.wait_for_timeout(6000)

        # 4) plan por zona
        print("▸ plan por zona")
        for sel in ("button:has-text('Plan por zona')", "#tab-plan", "#panelLeft"):
            try:
                page.click(sel, timeout=3000)
                break
            except Exception:
                continue
        page.wait_for_timeout(4500)
        page.mouse.wheel(0, 500)
        page.wait_for_timeout(2500)

        # 5) roles (privacidad) — el servidor deja de entregar datos por inmueble
        print("▸ rol público")
        for sel in ("button:has-text('Consulta pública')", "[data-rol=publico]"):
            try:
                page.click(sel, timeout=3000)
                break
            except Exception:
                continue
        page.wait_for_timeout(4000)

        # 6) volver al rol de prevención y cerrar
        for sel in ("button:has-text('Prevención')", "[data-rol=prevencion]"):
            try:
                page.click(sel, timeout=3000)
                break
            except Exception:
                continue
        page.wait_for_timeout(2500)

        video = page.video
        ctx.close()
        browser.close()

        if video:
            src = Path(video.path())
            src.replace(out)
            print(f"▸ video -> {out} ({out.stat().st_size // 1024} KB)")

    print()
    print("Siguiente paso: subir el video a YouTube o Vimeo (no listado) y")
    print("pegar el enlace en el campo 'Video demo link' de Devpost.")


if __name__ == "__main__":
    main()
