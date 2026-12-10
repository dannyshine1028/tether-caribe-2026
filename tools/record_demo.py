#!/usr/bin/env python3
"""Graba la demo del proyecto con subtítulos quemados en el video.

Recorre la aplicación real servida en http://127.0.0.1:8081 — la misma que verá
el jurado — y escribe `docs/demo.webm` (y `docs/demo.mp4` si hay ffmpeg).

El video **no lleva audio**: cada paso muestra su texto en pantalla, así que se
entiende sin narración y sin depender de que se oiga bien en la sala.

Qué cubre el recorrido (≈ 1:50, por debajo del límite de 2 minutos):

    1. consulta pública: sin clave solo salen agregados por zona
    2. acceso con clave de rol (el servidor autoriza, no la interfaz)
    3. tablero priorizado y el inmueble más crítico
    4. explicación escrita por el modelo local (QVAC)
    5. filtros por barrio
    6. plan por zona, costos y meta de reducción
    7. indicadores y poblaciones vulnerables
    8. evidencia de ejecución local (cero llamadas a APIs de IA externas)
    9. exportaciones estándar y prueba de acceso sin clave (HTTP 401)

Antes de grabar
---------------
    cd tether-caribe-2026
    python3 pipeline/score.py --data data/sample --out out    # 1 s
    cd qvac && node server.mjs                                # dejar corriendo
    python3 tools/prewarm.py                                  # llena el caché del modelo
    # (opcional pero recomendado) desconectar el WiFi y grabar con el rótulo:
    python3 tools/record_demo.py --sin-red

Uso:
    python3 tools/record_demo.py
    python3 tools/record_demo.py --clave mi-clave --out docs/demo.webm
    python3 tools/record_demo.py --comprobar      # solo verifica, no graba

Si un paso no encuentra su botón, el script **falla y lo dice**: es preferible a
publicar un video incompleto sin darse cuenta.
"""
from __future__ import annotations

import argparse
import shutil
import socket
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

try:
    from playwright.sync_api import sync_playwright
except ImportError:  # pragma: no cover
    sys.exit("Falta Playwright:  pip install playwright && playwright install chromium")

ROOT = Path(__file__).resolve().parent.parent

# ---------------------------------------------------------------------------
# Subtítulos. Se inyectan en la propia página, así quedan grabados en el video
# sin un segundo pase de ffmpeg y sin archivos .srt que nadie activa.
# ---------------------------------------------------------------------------
CSS_SUBS = """
#tp-subs{
  position:fixed;left:0;right:0;bottom:0;z-index:99999;pointer-events:none;
  padding:18px 26px 20px;
  background:linear-gradient(to top,rgba(5,7,10,.94) 55%,rgba(5,7,10,0));
  font:600 25px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;color:#fff;
  text-shadow:0 2px 10px rgba(0,0,0,.9);
  opacity:0;transition:opacity .25s;
}
#tp-subs.on{opacity:1}
#tp-subs .sub2{display:block;margin-top:6px;font:500 17px/1.4 system-ui;color:#9fd0ff}
#tp-badge{
  position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;
  pointer-events:none;display:flex;gap:8px;align-items:center;
  padding:7px 14px;border-radius:999px;
  background:rgba(5,7,10,.88);border:1px solid #2f7d4c;
  font:700 13px/1 system-ui;color:#6fe39a;letter-spacing:.3px;
}
#tp-badge.sinred{border-color:#2f7d4c}
#tp-badge .pt{width:8px;height:8px;border-radius:50%;background:#6fe39a}
"""

JS_SUBS = """
(() => {
  const d = document.createElement('div');
  d.id = 'tp-subs';
  document.body.appendChild(d);
  window.__sub = (t, t2) => {
    d.innerHTML = t + (t2 ? `<span class="sub2">${t2}</span>` : '');
    d.classList.add('on');
  };
  window.__subOff = () => d.classList.remove('on');
  window.__badge = (txt) => {
    let b = document.getElementById('tp-badge');
    if (!b) { b = document.createElement('div'); b.id = 'tp-badge'; document.body.appendChild(b); }
    b.className = 'sinred';
    b.innerHTML = '<span class="pt"></span>' + txt;
  };
})();
"""


class Fallo(RuntimeError):
    """Un paso del guion no se pudo ejecutar: mejor abortar que grabar a medias."""


def _codifica_vp8(binario: Path) -> bool:
    """Playwright graba pidiendo `-c:v vp8`. No todos los ffmpeg traen ese encoder."""
    try:
        r = subprocess.run([str(binario), "-hide_banner", "-encoders"],
                           capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return False
    return "vp8" in r.stdout


def asegurar_ffmpeg() -> None:
    """Deja en su sitio un ffmpeg que Playwright pueda usar para grabar.

    Playwright busca una revisión concreta (`ffmpeg-<rev>/ffmpeg-linux`) y la invoca
    con `-c:v vp8`. Dos cosas salen mal a menudo:

      - el caché tiene otra revisión (al mezclar versiones de Playwright);
      - la revisión que hay se compiló solo con VP9, así que la grabación termina
        sin escribir el archivo y **sin dar error**.

    Aquí se enlaza el primer binario que sí codifica VP8 — normalmente el ffmpeg del
    sistema — en vez de descargar nada: así grabar también funciona sin red.
    """
    import json
    import playwright

    cache = Path.home() / ".cache/ms-playwright"
    manifiesto = Path(playwright.__file__).parent / "driver/package/browsers.json"
    try:
        datos = json.loads(manifiesto.read_text())
    except OSError:
        return
    rev = next((b["revision"] for b in datos.get("browsers", [])
                if b.get("name") == "ffmpeg"), None)
    if not rev:
        return

    destino = cache / f"ffmpeg-{rev}" / "ffmpeg-linux"
    if destino.exists() and _codifica_vp8(destino):
        return

    candidatos = []
    delsistema = shutil.which("ffmpeg")
    if delsistema:
        candidatos.append(Path(delsistema))
    candidatos += [c for c in sorted(cache.glob("ffmpeg-*/ffmpeg-linux"))
                   if c.is_file() and c.resolve() != destino.resolve()]

    origen = next((c for c in candidatos if _codifica_vp8(c)), None)
    if not origen:
        raise Fallo(
            "Ningún ffmpeg disponible codifica VP8, que es lo que Playwright usa para\n"
            "  grabar. Instala ffmpeg del sistema, o ejecuta:  playwright install ffmpeg"
        )

    destino.parent.mkdir(parents=True, exist_ok=True)
    if destino.exists() or destino.is_symlink():
        destino.unlink()
    destino.symlink_to(origen)
    # Playwright comprueba estas marcas antes de dar la revisión por instalada.
    for marca in ("INSTALLATION_COMPLETE", "DEPENDENCIES_VALIDATED"):
        (destino.parent / marca).touch()
    print(f"▸ ffmpeg para grabar: ffmpeg-{rev} -> {origen}")


def hay_internet(timeout: float = 2.5) -> bool:
    """¿Hay salida a internet?

    Solo sirve para **desmentir** la afirmación «grabado sin red»: un entorno con
    cortafuegos o proxy puede bloquear estas conexiones aunque el equipo sí tenga
    salida, así que un «no» no prueba nada. Por eso el rótulo nunca se pone solo:
    hace falta que la persona lo afirme con --sin-red y que además esto lo confirme.
    """
    sondas = (("1.1.1.1", 443), ("8.8.8.8", 53), ("github.com", 443), ("devpost.com", 443))
    for host, puerto in sondas:
        try:
            with socket.create_connection((host, puerto), timeout=timeout):
                return True
        except OSError:
            continue
    return False


def salud(url: str) -> dict:
    with urllib.request.urlopen(f"{url}/api/health", timeout=5) as r:
        import json
        return json.loads(r.read())


def comprobar(url: str, clave: str) -> dict:
    """Verifica que todo está listo. Devuelve el estado del servidor."""
    print("▸ comprobando el servidor…")
    try:
        h = salud(url)
    except (urllib.error.URLError, OSError) as e:
        raise Fallo(
            f"No responde {url}/api/health ({e}).\n"
            "  Arranca el puente:  cd qvac && node server.mjs"
        ) from e

    print(f"  modelo_listo = {h.get('modelo_listo')}  ({h.get('modelo') or 'sin cargar'})")
    if not h.get("modelo_listo"):
        raise Fallo(
            "El modelo todavía no está cargado. Espera al mensaje «modelo listo en X s»\n"
            "  en la consola de `node server.mjs` y vuelve a lanzar la grabación."
        )

    cache = ROOT / "out" / ".cache"
    n = len(list(cache.glob("*.json"))) if cache.exists() else 0
    print(f"  explicaciones en caché: {n}")
    if n < 5:
        print("  ⚠ pocas respuestas en caché: la explicación puede tardar ~50 s en pantalla.")
        print("    Ejecuta antes:  python3 tools/prewarm.py")

    req = urllib.request.Request(f"{url}/api/inmuebles?rol=prevencion",
                                 headers={"X-TP-Clave": clave})
    try:
        urllib.request.urlopen(req, timeout=5).read()
        print("  clave de rol: válida")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise Fallo(
                f"La clave «{clave}» no la acepta el servidor.\n"
                "  Mira la consola de `node server.mjs`: imprime las claves al arrancar.\n"
                "  O pásala con  --clave <clave>"
            ) from e
        raise
    return h


def inferencia_real(url: str, timeout: int = 180) -> None:
    """Fuerza una generación de verdad antes de grabar.

    El panel «Evidencia IA» muestra los contadores de la sesión del servidor. Si todas
    las explicaciones salen del caché, enseña «inferencias: 0», que es honesto pero
    debilita justo lo que hay que demostrar. Se pide la explicación de un inmueble que
    nadie ha mirado todavía, para que el panel enseñe trabajo real de este equipo.
    """
    import json
    try:
        with urllib.request.urlopen(f"{url}/api/evidencia", timeout=5) as r:
            ev = json.loads(r.read())
    except OSError:
        return
    if ev.get("inferencias"):
        print(f"  inferencias ya registradas: {ev['inferencias']}")
        return

    mapa = ROOT / "out" / "map.json"
    if not mapa.exists():
        return
    inmuebles = json.loads(mapa.read_text())["inmuebles"]
    # Uno de la mitad de la lista: prewarm.py solo calienta los primeros.
    objetivo = inmuebles[len(inmuebles) // 2]

    print(f"▸ generando una explicación real ({objetivo['id']}) para los contadores…")
    print("  (puede tardar hasta un minuto; solo se hace una vez)")
    pet = urllib.request.Request(
        f"{url}/api/explicar",
        data=json.dumps({"inmueble": objetivo}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(pet, timeout=timeout) as r:
            j = json.loads(r.read())
        print(f"  generado en {j.get('ms', '?')} ms, {j.get('tokens', '?')} tokens, "
              f"modelo {j.get('modelo')}")
    except OSError as e:
        print(f"  ⚠ no se pudo generar ({e}); el panel mostrará los contadores en cero.")


def paso(page, titulo: str, detalle: str = "", espera: int = 0) -> None:
    page.evaluate("([a,b]) => window.__sub(a,b)", [titulo, detalle])
    print(f"  · {titulo}")
    if espera:
        page.wait_for_timeout(espera)


def clic(page, selectores, descripcion: str, timeout: int = 6000):
    """Pulsa el primer selector que exista. Si ninguno existe, aborta la grabación."""
    for sel in selectores:
        try:
            page.click(sel, timeout=timeout)
            return sel
        except Exception:
            continue
    raise Fallo(f"No se encontró el control de «{descripcion}». Selectores probados: {selectores}")


def grabar(args) -> Path:
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    rec = out.parent / ".rec"
    shutil.rmtree(rec, ignore_errors=True)

    asegurar_ffmpeg()
    # El rótulo «red desconectada» solo se pone si la persona lo afirma (--sin-red)
    # Y la comprobación lo confirma. Afirmar eso de más en un video que ve un jurado
    # sería mentir, así que por defecto no se rotula nada.
    sin_red = False
    if args.sin_red:
        if hay_internet():
            raise Fallo(
                "Pediste --sin-red, pero este equipo sigue teniendo salida a internet.\n"
                "  Desconecta la red de verdad, o quita --sin-red y graba sin el rótulo."
            )
        sin_red = True
        print("▸ sin salida a internet: se rotula «RED DESCONECTADA» en el video")

    with sync_playwright() as pw:
        chrome = Path.home() / ".cache/ms-playwright/chromium-1248/chrome-linux64/chrome"
        kwargs = {"args": ["--force-device-scale-factor=1", "--hide-scrollbars"]}
        if chrome.exists():
            kwargs["executable_path"] = str(chrome)
        browser = pw.chromium.launch(**kwargs)
        ctx = browser.new_context(
            viewport={"width": args.w, "height": args.h},
            record_video_dir=str(rec),
            record_video_size={"width": args.w, "height": args.h},
        )
        page = ctx.new_page()
        page.goto(f"{args.url}/web/", wait_until="networkidle", timeout=60000)
        page.wait_for_timeout(2500)          # que el mapa dibuje sus teselas

        page.add_style_tag(content=CSS_SUBS)
        page.evaluate(JS_SUBS)
        if sin_red:
            page.evaluate("() => window.__badge('RED DESCONECTADA · IA 100 % LOCAL')")

        r = 0.6 if args.rapido else 1.0
        def t(ms: int) -> int:
            return max(250, int(ms * r))

        # 1 ---------------------------------------------------------------
        paso(page, "Territorio Previene — Barranquilla",
             "910 inmuebles en zonas de amenaza: inundación, deslizamiento e incendio.",
             t(4000))

        # 2 ---------------------------------------------------------------
        paso(page, "Sin clave, la herramienta solo entrega agregados",
             "La consulta pública no recibe ni un dato por vivienda. Lo decide el servidor.",
             t(5500))

        # 3 ---------------------------------------------------------------
        paso(page, "El equipo de prevención entra con su clave de rol", "", t(900))
        clic(page, ['.rol-btn[data-rol="prevencion"]'], "rol Prevención")
        page.wait_for_timeout(t(900))
        page.fill("#inClave", args.clave)
        paso(page, "El rol se autoriza en el servidor",
             "La clave viaja en la cabecera X-TP-Clave; la página nunca la contiene.",
             t(2600))
        clic(page, ["#btnEntrar"], "botón Entrar")
        page.wait_for_timeout(t(2200))

        # 4 ---------------------------------------------------------------
        paso(page, "11 críticos · 49 altos · 221 medios · 629 bajos",
             "La lista sale priorizada: a qué inmueble ir primero y por qué.",
             t(5500))

        # 5 ---------------------------------------------------------------
        clic(page, ['[data-id="INM-0206"]', "#list .item"], "primer inmueble de la lista")
        page.wait_for_timeout(t(1200))
        paso(page, "Ningún puntaje sin explicación",
             "83/100: amenaza 0.98 · vuln. física 0.84 · vuln. social 0.86 · exposición 1.00",
             t(5500))

        # 6 ---------------------------------------------------------------
        paso(page, "El modelo local redacta la explicación",
             "QVAC ejecuta Qwen3 en este equipo. Cero llamadas a APIs de IA en la nube.",
             t(1200))
        clic(page, ["#btnExplicar", "button:has-text('Explicar con IA local')"],
             "botón Explicar con IA local")
        page.wait_for_timeout(t(6000))
        paso(page, "El puntaje lo calcula Python, no el modelo",
             "Dos ejecuciones dan el mismo archivo: la priorización se puede defender.",
             t(4000))
        clic(page, ["#btnCerrarModal"], "cerrar ficha")
        page.wait_for_timeout(t(700))

        # 7 ---------------------------------------------------------------
        paso(page, "Filtros por localidad, barrio, zona y amenaza", "", t(1000))
        page.select_option("#fBarrio", index=3)
        page.wait_for_timeout(t(1500))
        barrio = page.eval_on_selector("#fBarrio", "e => e.value")
        n = page.evaluate("() => S.filtrados.length")
        paso(page, f"Barrio {barrio}: {n} inmuebles",
             "El equipo de campo trabaja por barrio, no por lista completa.", t(3800))
        clic(page, ["#btnLimpiar"], "limpiar filtros")
        page.wait_for_timeout(t(800))

        # 8 ---------------------------------------------------------------
        clic(page, ['.tab[data-tab="plan"]'], "pestaña Plan por zona")
        page.wait_for_timeout(t(1000))
        paso(page, "14 zonas con medida, orden y justificación",
             "Siete reglas explícitas. El rule_id queda en el CSV: la decisión es auditable.",
             t(5000))
        page.mouse.wheel(0, 650)
        paso(page, "DES-03 se reubica, no se mitiga",
             "Regla R1: ladera crítica con tenencia insegura — no se refuerza lo que no se titula.",
             t(4800))
        page.mouse.wheel(0, 900)
        paso(page, "Mitigar vs. reubicar, con costo por crítico evitado",
             "306.450.000 COP estimados para las 14 zonas.", t(4800))

        # 9 ---------------------------------------------------------------
        clic(page, ['.tab[data-tab="indicadores"]'], "pestaña Indicadores")
        page.wait_for_timeout(t(1000))
        paso(page, "42 personas en riesgo crítico",
             "4 menores de 5 años · 8 adultos mayores · 3 personas con discapacidad.",
             t(5000))
        paso(page, "Meta del plan: 11 críticos → 0",
             "No es un descuento inventado: se recalcula el riesgo con la medida aplicada.",
             t(4500))

        # 10 --------------------------------------------------------------
        paso(page, "Evidencia de ejecución local",
             "Modelo cargado desde el disco de este equipo · llamadas a APIs de IA externas: 0",
             t(600))
        clic(page, ["#btnEvidencia"], "botón Evidencia IA")
        page.wait_for_timeout(t(6600))
        clic(page, ["#btnCerrarModal"], "cerrar evidencia")
        page.wait_for_timeout(t(700))

        # 11 --------------------------------------------------------------
        clic(page, ['.tab[data-tab="datos"]'], "pestaña Datos")
        page.wait_for_timeout(t(1000))
        paso(page, "Todo sale en GeoJSON y CSV",
             "Contrato publicado en /api/openapi.json para integrarlo sin leer el código.",
             t(4200))
        clic(page, ["#btnProbarSinClave"], "botón Probar acceso sin clave")
        page.wait_for_timeout(t(1500))
        paso(page, "Pedir el tablero sin clave devuelve HTTP 401",
             "La privacidad no es una regla de interfaz: el servidor no entrega los datos.",
             t(5000))

        # 12 --------------------------------------------------------------
        clic(page, ['.rol-btn[data-rol="publico"]'], "rol Consulta pública")
        page.wait_for_timeout(t(1500))
        paso(page, "De vuelta a consulta pública",
             "La lista de inmuebles desaparece: solo quedan agregados por zona y barrio.",
             t(4500))

        # 13 --------------------------------------------------------------
        paso(page, "Qué intervenir, con qué medida y en qué orden",
             "Antes del desastre — con IA que corre en el computador de la entidad.",
             t(4200))
        page.evaluate("() => window.__subOff()")
        page.wait_for_timeout(t(1200))

        video = page.video
        ctx.close()
        browser.close()

        if not video:
            raise Fallo("Playwright no devolvió ningún video.")
        Path(video.path()).replace(out)

    shutil.rmtree(rec, ignore_errors=True)
    return out


def duracion(p: Path) -> float | None:
    if not shutil.which("ffprobe"):
        return None
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(p)],
        capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def a_mp4(webm: Path) -> Path | None:
    """Devuelve un mp4 (H.264/yuv420p): es lo que aceptan sin quejarse YouTube y Devpost."""
    if not shutil.which("ffmpeg"):
        print("▸ sin ffmpeg: se queda en .webm (YouTube también lo acepta)")
        return None
    mp4 = webm.with_suffix(".mp4")
    r = subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(webm),
         "-c:v", "libx264", "-preset", "slow", "-crf", "21",
         "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(mp4)],
        capture_output=True, text=True)
    if r.returncode != 0:
        print("▸ ffmpeg falló:", r.stderr.strip()[:300])
        return None
    return mp4


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:8081")
    ap.add_argument("--clave", default="demo-prevencion",
                    help="clave del rol prevención (la imprime el servidor al arrancar)")
    ap.add_argument("--out", default=str(ROOT / "docs" / "demo.webm"))
    ap.add_argument("--w", type=int, default=1440)
    ap.add_argument("--h", type=int, default=900)
    ap.add_argument("--rapido", action="store_true",
                    help="recorrido abreviado (0,6x), para probar el guion sin gastar 2 minutos")
    ap.add_argument("--comprobar", action="store_true",
                    help="solo verifica que todo está listo; no graba")
    ap.add_argument("--sin-precalentar", action="store_true",
                    help="no forzar una inferencia real antes de grabar")
    ap.add_argument("--sin-red", action="store_true",
                    help="rotular el video como grabado con la red desconectada; "
                         "el script lo verifica y aborta si todavía hay internet")
    args = ap.parse_args()

    try:
        comprobar(args.url, args.clave)
        if args.comprobar:
            print("\n✓ Todo listo para grabar:  python3 tools/record_demo.py")
            return
        if not args.sin_precalentar:
            inferencia_real(args.url)
        print("▸ grabando (no toques el ratón ni la ventana)…")
        webm = grabar(args)
    except Fallo as e:
        sys.exit(f"\n✖ {e}")

    seg = duracion(webm)
    mp4 = a_mp4(webm)

    print()
    print(f"▸ video: {webm}  ({webm.stat().st_size // 1024} KB)")
    if mp4:
        print(f"▸ mp4  : {mp4}  ({mp4.stat().st_size // 1024} KB)")
    if seg:
        print(f"▸ duración: {int(seg // 60)}:{int(seg % 60):02d}"
              + ("  ⚠ PASA DE 2 MINUTOS: usa --rapido o recorta" if seg > 120 else "  (límite 2:00)"))
    print()
    print("Siguiente paso:")
    print("  1. Súbelo a YouTube o Vimeo como «no listado» (Devpost pide un enlace).")
    print("  2. Pega el enlace en el campo «Video demo link» del formulario de Devpost.")


if __name__ == "__main__":
    main()
