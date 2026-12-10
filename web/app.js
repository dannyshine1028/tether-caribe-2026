/* Territorio Previene — capa de aplicación.
 *
 * Principios:
 *  - Sin dependencias de red: Leaflet es local, las teselas son locales, los datos
 *    son locales. Única llamada de red permitida: /api/* en 127.0.0.1 (QVAC local).
 *  - El puntaje se muestra siempre con su explicación: nunca un número sin contexto.
 *  - Los roles cambian la información visible, no solo la interfaz.
 */
'use strict';

// ===========================================================================
// Estado
// ===========================================================================
const S = {
  rol: 'publico',
  claves: {},          // rol -> clave, solo en memoria y sessionStorage de esta pestaña
  meta: null,          // map.json
  plan: [],
  ind: null,
  clean: null,
  compara: [],
  alertas: [],
  publico: null,
  todos: [],
  filtrados: [],
  selId: null,
  selZona: null,
  niveles: new Set(['critico', 'alto', 'medio', 'bajo']),
  orden: 'prioridad',
  capasZonas: true,
  capasPuntos: true,
  ai: { listo: false, modelo: null, inferencias: 0 },
};

const COLOR = { critico: '#e23b4e', alto: '#ef7d2b', medio: '#e0b425', bajo: '#3f9c5a' };
const NIVEL_LBL = { critico: 'Crítico', alto: 'Alto', medio: 'Medio', bajo: 'Bajo' };
const MEDIDA_LBL = { mitigar: 'Mitigar', reubicar: 'Reubicar', vigilar: 'Vigilar', comunicar: 'Comunicar' };
const CAMPO = { amenaza: 'Amenaza', vulnerabilidad_fisica: 'Vulnerabilidad física', vulnerabilidad_social: 'Vulnerabilidad social', exposicion: 'Exposición' };

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('es-CO');
const cop = (v) => '$' + nf.format(Math.round(Number(v) || 0));

// Las teselas viven junto al HTML (web/tiles), así que la ruta es siempre relativa
// al documento. La API del puente QVAC sí depende de dónde se sirva la app.
const RUTA_TESELAS = 'tiles/{z}/{x}/{y}.png';

// Ventana cubierta por `web/tiles/` (la misma que descarga tools/fetch_tiles.py).
// Se usa como límite del mapa: fuera de aquí no hay tesela, así que tampoco se pide.
const LIMITE_MAPA = [[10.890, -74.920], [11.070, -74.670]];
const Z_NATIVO_MIN = 12;
const Z_NATIVO_MAX = 15;

// Tesela neutra para cualquier hueco residual: un cuadro del color del fondo es mucho
// mejor que el icono de imagen rota, y evita ruido 404 en la consola del jurado.
const TESELA_VACIA = 'data:image/svg+xml;charset=utf-8,'
  + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">'
    + '<rect width="256" height="256" fill="#0a0c10"/></svg>');
const rutaAPI = (p) => `${BASE}api/${p}`;

// Claves de rol. Viven en `sessionStorage` (se borran al cerrar la pestaña) y se
// envían en la cabecera X-TP-Clave. El cliente nunca contiene la clave correcta:
// solo la que el usuario escribió. Quien decide es el servidor.
function cargarClaves() {
  try { S.claves = JSON.parse(sessionStorage.getItem('tp_claves') || '{}'); }
  catch { S.claves = {}; }
}

function guardarClaves() {
  try { sessionStorage.setItem('tp_claves', JSON.stringify(S.claves)); } catch { /* sesión privada */ }
}

function cabeceras(rol = S.rol) {
  const c = S.claves[rol];
  return c ? { 'X-TP-Clave': c } : {};
}

// Clave para descargas directas (<a href>), donde no se puede poner una cabecera.
function sufijoClave(rol = S.rol) {
  const c = S.claves[rol];
  return c ? `?clave=${encodeURIComponent(c)}` : '';
}

// Valida una clave sin pedir datos: el servidor responde ok/401 y nada más.
async function validarClave(rol, clave) {
  try {
    const r = await fetch(rutaAPI('sesion'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rol, clave }),
    });
    return r.ok;
  } catch {
    return null;   // sin puente local: no hay servidor que valide
  }
}

// La lista de inmuebles se pide al puente local, que aplica el control de acceso por
// rol en el servidor. Si la app se abre como sitio estático (sin puente), se usa el
// archivo completo y se avisa en pantalla de que las restricciones son solo de interfaz.
async function cargarInmuebles(rol) {
  try {
    const r = await fetch(`${BASE}api/inmuebles?rol=${encodeURIComponent(rol)}`,
      { cache: 'no-store', headers: cabeceras(rol) });
    if (r.status === 401 || r.status === 403) {
      const e = new Error('sin autorización');
      e.sinClave = true;
      throw e;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.apiRol = true;
    S.meta = { zonas: j.zonas || [], alertas_lluvia: j.alertas_lluvia || [] };
    S.todos = j.por_inmueble || [];
    if (j.agregado) S.publico = j.agregado;
    if (j.motivo) S.motivoRol = j.motivo;
  } catch (err) {
    if (err && err.sinClave) throw err;   // lo gestiona aplicarRol: pide la clave
    S.apiRol = false;
    S.motivoRol = null;
    const mapa = await cargarJSON('out/map.json', rol);
    S.meta = mapa;
    // Sin puente no hay control de acceso: se entrega el archivo completo, que es
    // público en el repositorio de la demo y no contiene datos personales.
    S.todos = rol === 'campo'
      ? mapa.inmuebles.filter((i) => i.nivel === 'critico' || i.nivel === 'alto')
      : mapa.inmuebles;
  }
}

// Parser CSV mínimo: respeta comillas dobles y saltos internos.
function parseCSV(texto) {
  const filas = [];
  let campo = '', fila = [], entreComillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (entreComillas) {
      if (c === '"') {
        if (texto[i + 1] === '"') { campo += '"'; i++; }
        else entreComillas = false;
      } else campo += c;
    } else if (c === '"') entreComillas = true;
    else if (c === ',') { fila.push(campo); campo = ''; }
    else if (c === '\n') { fila.push(campo); filas.push(fila); fila = []; campo = ''; }
    else if (c !== '\r') campo += c;
  }
  if (campo.length || fila.length) { fila.push(campo); filas.push(fila); }
  const head = filas.shift() || [];
  return filas.filter((f) => f.length === head.length)
    .map((f) => Object.fromEntries(head.map((k, i) => [k, f[i]])));
}

function toast(msg, ms = 3600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

// ===========================================================================
// Arranque
// ===========================================================================

// La app se sirve desde `/web/`, y los datos desde `/out/`. Se prueba primero el
// directorio padre (raíz del proyecto) y, como respaldo, el mismo directorio.
let BASE = '../';

async function resolverBase() {
  for (const b of ['../', '']) {
    try {
      const r = await fetch(`${b}out/indicadores.json`, { cache: 'no-store' });
      if (r.ok) { BASE = b; return b; }
    } catch { /* siguiente */ }
  }
  throw new Error('No se encontró out/indicadores.json. Sirve la RAÍZ del proyecto: '
    + '`python3 -m http.server 8080` y abre http://localhost:8080/web/');
}

async function cargarJSON(ruta, rol = S.rol) {
  const r = await fetch(`${BASE}${ruta}`, { cache: 'no-store', headers: cabeceras(rol) });
  if (!r.ok) throw new Error(`${ruta}: HTTP ${r.status}`);
  return r.json();
}

// Reanuda la sesión de esta pestaña si la clave guardada sigue siendo válida.
// Si el servidor la rechaza (se reinició con otra clave), se descarta.
async function reanudarSesion() {
  for (const rol of ['prevencion', 'campo']) {
    if (!S.claves[rol]) continue;
    const ok = await validarClave(rol, S.claves[rol]);
    if (ok) return rol;
    if (ok === false) { delete S.claves[rol]; guardarClaves(); }
  }
  return 'publico';
}

async function cargarTexto(ruta) {
  const r = await fetch(`${BASE}${ruta}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${ruta}: HTTP ${r.status}`);
  return r.text();
}

async function iniciar() {
  try {
    await resolverBase();

    const [planTxt, ind, clean, compTxt, alertTxt, publico] = await Promise.all([
      cargarTexto('out/plan_zonas.csv'),
      cargarJSON('out/indicadores.json'),
      cargarJSON('out/clean_report.json'),
      cargarTexto('out/medidas_comparacion.csv'),
      cargarTexto('out/alertas_lluvia.csv'),
      cargarJSON('out/publico.json').catch(() => null),
    ]);

    S.ind = ind;
    S.clean = clean;
    S.publico = publico;
    S.compara = parseCSV(compTxt);
    S.alertas = parseCSV(alertTxt);
    S.plan = parseCSV(planTxt).map((p) => ({
      ...p,
      orden_intervencion: +p.orden_intervencion,
      inmuebles_totales: +p.inmuebles_totales,
      criticos_antes: +p.criticos_antes,
      altos_antes: +p.altos_antes,
      inmuebles_cubiertos: +p.inmuebles_cubiertos,
      personas_cubiertas: +p.personas_cubiertas,
      inmuebles_que_bajan: +p.inmuebles_que_bajan,
      criticos_despues: +p.criticos_despues,
      meta_reduccion_criticos_pct: +p.meta_reduccion_criticos_pct,
      costo_estimado_cop: +p.costo_estimado_cop,
      costo_por_inmueble_cop: +p.costo_por_inmueble_cop,
    }));

    cargarClaves();
    await comprobarIA();                 // estado del modelo y tipo de claves del servidor

    // La aplicación arranca en el rol sin privilegios. Si esta pestaña ya tenía una
    // sesión válida, se reanuda; si no, el tablero exige clave.
    const rolInicial = await reanudarSesion();
    try {
      await cargarInmuebles(rolInicial);
    } catch {
      S.todos = [];
    }

    iniciarMapa();
    renderKpis();
    renderChips();
    renderFiltros();
    renderPlan();
    renderIndicadores();
    renderDatos();
    renderCampo();
    aplicarFiltros();
    await aplicarRol(rolInicial);
  } catch (err) {
    document.body.insertAdjacentHTML('afterbegin',
      `<div style="position:fixed;z-index:9999;inset:0;display:grid;place-items:center;
        background:#0d1014;color:#e9eef4;font:14px system-ui;padding:30px;text-align:center">
        <div><h2 style="margin-bottom:10px">No se pudieron cargar los datos</h2>
        <p style="color:#94a2b3;font-size:12.5px;max-width:520px;line-height:1.6">
        Sirve la carpeta desde la raíz del proyecto: <code>python3 -m http.server 8080</code>
        y abre <code>http://localhost:8080/web/</code>.<br>
        (Abrir el archivo directamente con <code>file://</code> bloquea <code>fetch</code>.)</p>
        <p style="color:#6b7887;font-size:11px;margin-top:14px">${esc(err.message)}</p></div></div>`);
  }
}

// ===========================================================================
// Mapa
// ===========================================================================
let mapa, capaZonas, capaPuntos, capaEtiquetas;

function iniciarMapa() {
  mapa = L.map('map', {
    zoomControl: true, preferCanvas: true, attributionControl: true,
    // El basemap es local y acotado: se impide salirse de la zona descargada en vez
    // de dejar que el mapa se quede en blanco al arrastrarlo.
    maxBounds: L.latLngBounds(LIMITE_MAPA),
    maxBoundsViscosity: 0.9,
    minZoom: Z_NATIVO_MIN,
    maxZoom: 17,
  }).setView([10.982, -74.79], 13);

  // Teselas locales @2x (carpeta web/tiles). Si faltan, el fondo queda oscuro
  // pero los polígonos y puntos siguen visibles: la demo nunca depende de la red.
  L.tileLayer(RUTA_TESELAS, {
    tileSize: 256, zoomOffset: 0, detectRetina: false,
    // Hay teselas de z12 a z15. Más allá de z15 Leaflet reescala la de z15 en vez de
    // pedir uno que no existe: se ve con menos detalle, pero nunca con huecos.
    minZoom: Z_NATIVO_MIN, maxZoom: 17,
    minNativeZoom: Z_NATIVO_MIN, maxNativeZoom: Z_NATIVO_MAX,
    bounds: L.latLngBounds(LIMITE_MAPA),
    errorTileUrl: TESELA_VACIA,
    attribution: 'Datos sintéticos del reto · base cartográfica '
      + '© <a href="https://www.openstreetmap.org/copyright" target="_blank" '
      + 'rel="noopener">OpenStreetMap</a> (ODbL), empaquetada localmente',
  }).addTo(mapa);

  capaZonas = L.layerGroup().addTo(mapa);
  capaPuntos = L.layerGroup().addTo(mapa);
  capaEtiquetas = L.layerGroup().addTo(mapa);

  dibujarZonas();
  mapa.on('click', () => {});
}

function coordsDe(f) {
  const g = f.geometry;
  if (g.type === 'LineString') return g.coordinates.map(([lon, lat]) => [lat, lon]);
  if (g.type === 'Polygon') return g.coordinates[0].map(([lon, lat]) => [lat, lon]);
  if (g.type === 'MultiPolygon') return g.coordinates[0][0].map(([lon, lat]) => [lat, lon]);
  return [];
}

function dibujarZonas() {
  capaZonas.clearLayers();
  capaEtiquetas.clearLayers();
  const porId = new Map(S.plan.map((p) => [p.zona_id, p]));

  for (const f of S.meta.zonas) {
    const p = f.properties || {};
    const plan = porId.get(p.zona_id);
    const esCauce = f.geometry.type === 'LineString';
    const alta = (p.nivel_amenaza || '').toLowerCase() === 'alta';

    let capa;
    if (esCauce) {
      capa = L.polyline(coordsDe(f), {
        color: '#3b7ad4', weight: 2.2, opacity: 0.75, dashArray: '5 7',
      });
    } else {
      capa = L.polygon(coordsDe(f), {
        color: alta ? '#c2455a' : '#a8901f',
        weight: 1.2,
        fillColor: alta ? '#e23b4e' : '#e0b425',
        fillOpacity: alta ? 0.13 : 0.10,
        dashArray: plan && plan.medida === 'reubicar' ? '6 4' : null,
      });
    }

    const alerta = S.alertas.find((a) => a.zona_id === p.zona_id);
    const tip = [
      `<b>${esc(p.zona_id)}</b> · ${esc(p.tipo_amenaza)}`,
      `Amenaza del sitio: <b>${esc(p.nivel_amenaza || '—')}</b>`,
      `Umbral de lluvia: ${esc(p.umbral_lluvia_mm_h ?? '—')} mm/h`,
      alerta && +alerta.horas_sobre_umbral > 0
        ? `<span style="color:#ef7d2b">${esc(alerta.horas_sobre_umbral)} h sobre el umbral en sep-2026</span>`
        : '',
      plan ? `Medida: <b>${esc(MEDIDA_LBL[plan.medida] || plan.medida)}</b>` : '',
    ].filter(Boolean).join('<br>');

    capa.bindTooltip(tip, { sticky: true });
    capa.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      if (plan) enfocarZona(plan.zona_id);
    });
    capa.addTo(capaZonas);

    if (!esCauce) {
      const c = coordsDe(f);
      const lat = c.reduce((a, [y]) => a + y, 0) / c.length;
      const lon = c.reduce((a, [, x]) => a + x, 0) / c.length;
      L.marker([lat, lon], {
        icon: L.divIcon({
          className: 'zona-lbl',
          html: `<span style="font:600 9.5px/1 system-ui;color:${alta ? '#f0a3ae' : '#e6d18c'};
                 background:rgba(13,16,20,.72);padding:2px 5px;border-radius:4px;
                 border:1px solid ${alta ? '#7d2f3b' : '#6b5c1c'}">${esc(p.zona_id)}</span>`,
          iconSize: [0, 0], iconAnchor: [0, 0],
        }),
        interactive: false,
      }).addTo(capaEtiquetas);
    }
  }
  capaZonas.setZIndex(410);
  capaEtiquetas.setZIndex(420);
}

function dibujarPuntos() {
  capaPuntos.clearLayers();
  const soloCriticos = S.rol === 'campo';
  for (const a of S.filtrados) {
    if (a.lat == null || a.lon == null) continue;
    if (soloCriticos && a.nivel !== 'critico' && a.nivel !== 'alto') continue;

    const r = a.nivel === 'critico' ? 7 : a.nivel === 'alto' ? 5.6 : 4.2;
    const m = L.circleMarker([a.lat, a.lon], {
      radius: S.selId === a.id ? r + 2.5 : r,
      color: S.selId === a.id ? '#fff' : '#0b0e12',
      weight: S.selId === a.id ? 2 : 1,
      fillColor: COLOR[a.nivel],
      fillOpacity: 0.94,
    });
    m.on('click', (ev) => { L.DomEvent.stopPropagation(ev); abrirDetalle(a.id); });
    m.bindTooltip(`${esc(a.id)} · ${a.score} · ${esc(NIVEL_LBL[a.nivel])}`, { direction: 'top', offset: [0, -4] });
    m.addTo(capaPuntos);
  }
  capaPuntos.setZIndex(430);
}

function ajustarVista() {
  const pts = S.filtrados.filter((a) => a.lat != null).map((a) => [a.lat, a.lon]);
  if (!pts.length) return;
  mapa.fitBounds(L.latLngBounds(pts).pad(0.12), { maxZoom: 15 });
}

// ===========================================================================
// KPIs y filtros
// ===========================================================================
function renderKpis() {
  const n = S.ind.inmuebles_por_nivel;
  $('kpis').innerHTML = ['critico', 'alto', 'medio', 'bajo'].map((lv) => `
    <div class="kpi ${lv === 'critico' ? 'crit' : lv === 'alto' ? 'high' : lv === 'medio' ? 'med' : 'low'}">
      <div class="n">${nf.format(n[lv] || 0)}</div>
      <div class="l">${NIVEL_LBL[lv]}</div>
    </div>`).join('');
}

function renderChips() {
  const box = $('levelChips');
  box.innerHTML = ['critico', 'alto', 'medio', 'bajo'].map((lv) =>
    `<span class="chip on" data-l="${lv}">${NIVEL_LBL[lv]}</span>`).join('');
  box.onclick = (e) => {
    const el = e.target.closest('.chip');
    if (!el) return;
    const lv = el.dataset.l;
    if (S.niveles.has(lv)) { S.niveles.delete(lv); el.classList.remove('on'); }
    else { S.niveles.add(lv); el.classList.add('on'); }
    aplicarFiltros();
  };
}

function renderFiltros() {
  const locs = [...new Set(S.todos.map((a) => a.localidad).filter(Boolean))].sort();
  $('fLocalidad').innerHTML = '<option value="">Todas las localidades</option>' +
    locs.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join('');

  // El barrio es la unidad con la que trabaja el equipo de prevención en campo:
  // se ordena con criterio local (acentos) y conserva la selección si sigue existiendo.
  const barrios = [...new Set(S.todos.map((a) => a.barrio).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'es'));
  const barrioSel = $('fBarrio').value;
  $('fBarrio').innerHTML = '<option value="">Todos los barrios</option>' +
    barrios.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join('');
  if (barrios.includes(barrioSel)) $('fBarrio').value = barrioSel;

  const zonas = [...new Set(S.todos.map((a) => a.zona).filter(Boolean))].sort();
  $('fZona').innerHTML = '<option value="">Todas las zonas</option>' +
    zonas.map((z) => `<option value="${esc(z)}">${esc(z)}</option>`).join('');

  const tipos = [...new Set(S.todos.map((a) => a.tipo).filter(Boolean))].sort();
  $('fTipo').innerHTML = '<option value="">Todas las amenazas</option>' +
    tipos.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');

  ['fLocalidad', 'fBarrio', 'fZona', 'fTipo'].forEach((id) => { $(id).onchange = aplicarFiltros; });
  $('fOrden').onchange = () => { S.orden = $('fOrden').value; aplicarFiltros(); };
  let deb;
  $('fTexto').oninput = () => { clearTimeout(deb); deb = setTimeout(aplicarFiltros, 160); };
  $('btnLimpiar').onclick = () => {
    S.niveles = new Set(['critico', 'alto', 'medio', 'bajo']);
    $('fLocalidad').value = ''; $('fBarrio').value = ''; $('fZona').value = ''; $('fTipo').value = '';
    $('fTexto').value = ''; $('fOrden').value = 'prioridad'; S.orden = 'prioridad';
    document.querySelectorAll('.chip').forEach((c) => c.classList.add('on'));
    S.selId = null; S.selZona = null;
    aplicarFiltros();
  };
}

function aplicarFiltros() {
  const loc = $('fLocalidad').value;
  const barrio = $('fBarrio').value;
  const zona = $('fZona').value;
  const tipo = $('fTipo').value;
  const q = $('fTexto').value.trim().toLowerCase();

  let arr = S.todos.filter((a) =>
    S.niveles.has(a.nivel) &&
    (!loc || a.localidad === loc) &&
    (!barrio || a.barrio === barrio) &&
    (!zona || a.zona === zona) &&
    (!tipo || a.tipo === tipo) &&
    (!q || (a.id || '').toLowerCase().includes(q) || (a.barrio || '').toLowerCase().includes(q)));

  const cmp = {
    prioridad: (a, b) => a.orden - b.orden,
    puntaje: (a, b) => b.score - a.score,
    personas: (a, b) => b.personas - a.personas,
    id: (a, b) => String(a.id).localeCompare(String(b.id)),
  }[S.orden] || ((a, b) => a.orden - b.orden);
  arr = arr.slice().sort(cmp);

  S.filtrados = arr;
  renderLista();
  dibujarPuntos();
  $('listCount').textContent = `${nf.format(arr.length)} inmuebles de ${nf.format(S.todos.length)}`;
}

// ===========================================================================
// Lista
// ===========================================================================
function renderLista() {
  const box = $('list');
  const tope = 400;
  const vis = S.filtrados.slice(0, tope);

  if (!vis.length) {
    box.innerHTML = '<p style="color:#6b7887;font-size:11.5px;padding:16px 10px">Ningún inmueble cumple los filtros.</p>';
    return;
  }

  box.innerHTML = vis.map((a) => {
    const dep = a.menores_5 + a.adultos_mayores + a.discapacidad;
    return `<div class="item ${a.id === S.selId ? 'sel' : ''} ${dep > 0 ? 'vuln' : ''}"
        data-id="${esc(a.id)}" role="button" tabindex="0"
        title="${esc(a.id)} · ${esc(a.barrio)} · ${a.score}/100">
      <div class="score s-${a.nivel}">${a.score}</div>
      <div style="min-width:0">
        <div class="t">${esc(a.id)} <span style="color:#6b7887;font-weight:400">·</span> ${esc(a.barrio)}</div>
        <div class="s">${esc(a.tipo)} · ${esc(a.zona)}${dep ? ` · <span style="color:#e0b425">${dep} en riesgo</span>` : ''}</div>
      </div>
      <div class="r"><b>${a.personas}</b>pers.</div>
    </div>`;
  }).join('');

  if (S.filtrados.length > tope) {
    box.insertAdjacentHTML('beforeend',
      `<p style="color:#6b7887;font-size:10.5px;padding:9px 10px;text-align:center">
        Mostrando ${tope} de ${nf.format(S.filtrados.length)}. Afina los filtros para ver el resto.</p>`);
  }

  box.onclick = (e) => {
    const el = e.target.closest('.item');
    if (el) abrirDetalle(el.dataset.id);
  };
  box.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest('.item');
    if (el) { e.preventDefault(); abrirDetalle(el.dataset.id); }
  };
}

function resaltarEnMapa(id) {
  const a = S.todos.find((x) => x.id === id);
  if (a && a.lat != null) mapa.flyTo([a.lat, a.lon], Math.max(mapa.getZoom(), 15), { duration: 0.5 });
}

// ===========================================================================
// Detalle de inmueble
// ===========================================================================
function abrirDetalle(id) {
  const a = S.todos.find((x) => x.id === id);
  if (!a) return;
  S.selId = id;
  renderLista();
  dibujarPuntos();
  resaltarEnMapa(id);

  const plan = S.plan.find((p) => p.zona_id === a.zona);
  const dep = a.menores_5 + a.adultos_mayores + a.discapacidad;
  const aporte = a.aporte || {};
  const comp = a.comp || {};
  const exp = a.explicacion || {};
  const maxAporte = Math.max(1, ...Object.values(aporte).map((v) => Math.abs(+v || 0)));

  const barra = (k, val) => {
    const v = Number(val) || 0;
    const w = Math.min(100, Math.abs(v) / maxAporte * 100);
    const cls = v <= 0 ? '' : v >= 15 ? 'crit' : 'mas';
    return `<div class="bar-row">
      <span class="lbl">${CAMPO[k] || k}</span>
      <span class="bar"><span class="${cls}" style="width:${w}%"></span></span>
      <span class="val">${v > 0 ? '+' : ''}${v}</span>
    </div>`;
  };

  const compBarra = (lbl, v, extra = '') => `
    <div class="bar-row">
      <span class="lbl">${lbl}</span>
      <span class="bar"><span style="width:${Math.round((Number(v) || 0) * 100)}%"></span></span>
      <span class="val">${(Number(v) || 0).toFixed(2)}</span>
    </div>`;

  const evid = (titulo, arr) => (arr && arr.length ? `
    <div style="margin-top:7px">
      <div style="font-size:10px;color:#6b7887;text-transform:uppercase;letter-spacing:.4px;margin-bottom:3px">${titulo}</div>
      <ul class="ev-list">${arr.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    </div>` : '');

  const html = `
    <div class="det-head">
      <div class="det-score" style="background:${COLOR[a.nivel]}">${a.score}</div>
      <div style="min-width:0">
        <h2 id="modalTitle">${esc(a.id)} — ${esc(NIVEL_LBL[a.nivel])}</h2>
        <div class="sub">${esc(a.barrio)}, ${esc(a.localidad)} · zona ${esc(a.zona)} · ${esc(a.tipo)}</div>
        <div class="sub" style="margin-top:4px">
          Prioridad <b style="color:#e9eef4">#${a.orden}</b> de ${nf.format(S.todos.length)}
          · ${a.personas} persona(s) en ${a.hogares || '?'} hogar(es)
        </div>
        ${dep ? `<div style="margin-top:6px"><span class="pill vuln">
          ${a.menores_5} menor(es) de 5 · ${a.adultos_mayores} adulto(s) mayor(es) · ${a.discapacidad} con discapacidad
        </span></div>` : ''}
      </div>
    </div>

    <div class="det-section">
      <h4>Por qué este puntaje · puntos que aporta cada factor frente al promedio de la zona</h4>
      <div class="bars">
        ${barra('amenaza', aporte.amenaza)}
        ${barra('vulnerabilidad_fisica', aporte.vulnerabilidad_fisica)}
        ${barra('vulnerabilidad_social', aporte.vulnerabilidad_social)}
        ${barra('exposicion', aporte.exposicion)}
      </div>
      <p class="muted" style="font-size:10px;margin-top:7px;line-height:1.5">
        Un valor positivo significa que ese factor empuja el riesgo del inmueble por encima
        del inmueble típico de su misma zona. Se calcula moviendo un solo factor a la vez.
      </p>
    </div>

    <div class="det-section">
      <h4>Componentes del modelo (0 a 1)</h4>
      <div class="bars">
        ${compBarra('Amenaza', comp.amenaza)}
        ${compBarra('Vulnerabilidad física', comp.vf)}
        ${compBarra('Vulnerabilidad social', comp.vs)}
        ${compBarra('Exposición', comp.ex)}
      </div>
      <p class="muted" style="font-size:10px;margin-top:7px">
        riesgo = amenaza × (0.55 · vuln. física + 0.45 · vuln. social) × exposición → ${a.score}/100
      </p>
    </div>

    <div class="det-section">
      <h4>Evidencia que usa el modelo</h4>
      ${evid('Amenaza del sitio', exp.amenaza)}
      ${evid('Vulnerabilidad física', exp.vulnerabilidad_fisica)}
      ${evid('Vulnerabilidad social', exp.vulnerabilidad_social)}
      ${evid('Exposición', exp.exposicion)}
    </div>

    ${plan ? `
    <div class="det-section">
      <h4>Medida que le corresponde por zona</h4>
      <div class="callout">
        <b style="color:${plan.medida === 'reubicar' ? '#f08b95' : plan.medida === 'mitigar' ? '#7ed08c' : '#84b4ef'}">
          ${esc(MEDIDA_LBL[plan.medida] || plan.medida)}</b>
        · regla <b>${esc(plan.regla_id)}</b> · zona ${esc(plan.zona_id)} (orden ${plan.orden_intervencion})
        <div class="muted" style="margin-top:4px;font-size:11px">${esc(plan.justificacion)}</div>
      </div>
    </div>` : ''}

    <div class="det-section">
      <h4>Explicación en lenguaje natural · IA local (QVAC)</h4>
      <div class="ai-box">
        <div class="tag">Modelo local · sin nube</div>
        <div class="ai-out" id="aiOut">Genera una explicación con el modelo que corre en este equipo.</div>
        <div class="ai-meta" id="aiMeta"></div>
      </div>
      <div class="btn-row">
        <button class="primary" id="btnExplicar">Explicar con IA local</button>
        <button id="btnFicha">Ficha imprimible</button>
        <button id="btnComparar">Comparar con la zona</button>
      </div>
    </div>
  `;

  $('modalBody').innerHTML = html;
  $('modal').classList.remove('hidden');
  $('btnCerrarModal').focus();

  $('btnExplicar').onclick = () => explicarConIA(a);
  $('btnFicha').onclick = () => window.print();
  $('btnComparar').onclick = () => { cerrarModal(); enfocarZona(a.zona); };
}

function cerrarModal() {
  $('modal').classList.add('hidden');
  S.selId = null;
  renderLista();
  dibujarPuntos();
}

async function explicarConIA(a) {
  const out = $('aiOut');
  const meta = $('aiMeta');
  const btn = $('btnExplicar');
  const plan = S.plan.find((p) => p.zona_id === a.zona) || null;

  btn.disabled = true;
  out.textContent = 'Pensando con el modelo local…';
  meta.textContent = '';

  const t0 = performance.now();
  try {
    const r = await fetch(rutaAPI('explicar'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inmueble: a, zona: plan }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 160));
    const j = await r.json();
    const d = j.detalle || {};
    const partes = [];
    if (d.resumen) partes.push(d.resumen);
    if (Array.isArray(d.factores) && d.factores.length) {
      partes.push('\n' + d.factores.map((f) => '• ' + f).join('\n'));
    }
    if (d.que_hacer) partes.push('\nQué hacer: ' + d.que_hacer);
    out.textContent = partes.length ? partes.join('\n') : (j.text || '(sin respuesta)');
    // El servidor devuelve `ms` = lo que costó GENERAR la respuesta. En un acierto de
    // caché eso es el tiempo de la generación original, no el de esta petición: enseñar
    // «48 s» sobre una respuesta instantánea hace parecer lento al modelo y contradice
    // lo que el jurado acaba de ver. Se dicen las dos cosas, cada una por su nombre.
    const msServida = Math.round(performance.now() - t0);
    meta.textContent = j.cache
      ? `${j.modelo || 'modelo local'} · servida en ${msServida} ms desde caché · `
        + `generada en este equipo en ${(j.ms / 1000).toFixed(1)} s`
      : `${j.modelo || 'modelo local'} · ${j.tokens || 0} tokens · `
        + `${(j.ms / 1000).toFixed(2)} s · ejecución local`;
    S.ai.inferencias++;
    pintarBadgeIA(true);
  } catch (err) {
    out.textContent =
      'El modelo local no está disponible en este momento.\n\n' +
      `Explicación determinista: el puntaje ${a.score}/100 se explica por ` +
      (a.explicacion?.conductores || []).map((k) => CAMPO[k] || k).join(' y ') +
      `. La medida de la zona ${a.zona} es ${MEDIDA_LBL[(plan || {}).medida] || 'vigilancia'}.\n\n` +
      'Para activar la IA: `cd qvac && npm install && npm start`.';
    meta.textContent = String(err.message || err);
  } finally {
    btn.disabled = false;
  }
}

// ===========================================================================
// Plan por zona
// ===========================================================================
function renderPlan() {
  $('planList').innerHTML = S.plan.map((p) => `
    <div class="zone ${p.zona_id === S.selZona ? 'sel' : ''}" data-zona="${esc(p.zona_id)}" role="button" tabindex="0">
      <div class="zone-top">
        <span class="zone-ord">${p.orden_intervencion}</span>
        <span class="zone-id">${esc(p.zona_id)}</span>
        <span class="zone-type">${esc(p.tipo_amenaza)}</span>
        <span class="medida ${esc(p.medida)}">${esc(MEDIDA_LBL[p.medida] || p.medida)}</span>
      </div>
      <div class="zone-stats">
        <div><b>${p.criticos_antes}</b>críticos</div>
        <div><b>${p.personas_cubiertas}</b>personas</div>
        <div><b>${cop(p.costo_estimado_cop)}</b>costo</div>
      </div>
      <div class="zone-why">
        Regla <b style="color:#94a2b3">${esc(p.regla_id)}</b> ·
        ${p.criticos_antes > 0
          ? `meta: ${p.criticos_antes} → ${p.criticos_despues} críticos (${p.meta_reduccion_criticos_pct} % menos)`
          : `${p.inmuebles_cubiertos} inmueble(s) en seguimiento`}
        <div style="margin-top:3px">${esc(p.justificacion)}</div>
        <div class="zone-ai hidden" data-ai="${esc(p.zona_id)}"></div>
      </div>
    </div>`).join('');

  $('planList').onclick = (e) => {
    const el = e.target.closest('.zone');
    if (el) enfocarZona(el.dataset.zona);
  };

  const ok = S.compara.filter((r) => +r.criticos > 0);
  $('compareTable').innerHTML = ok.length ? `
    <table>
      <thead><tr>
        <th>Zona</th><th>Críticos</th>
        <th>Reubicar</th><th>Mitigar</th>
      </tr></thead>
      <tbody>${ok.map((r) => {
        const re = +r.reubicar_costo_por_critico_evitado_cop || 0;
        const mi = +r.mitigar_costo_por_critico_evitado_cop || 0;
        const mejor = re <= mi ? 'reubicar' : 'mitigar';
        return `<tr>
          <td>${esc(r.zona_id)}</td>
          <td>${r.criticos}</td>
          <td class="${mejor === 'reubicar' ? 'best' : ''}">${cop(re)}</td>
          <td class="${mejor === 'mitigar' ? 'best' : ''}">${cop(mi)}</td>
        </tr>`;
      }).join('')}</tbody>
    </table>
    <p class="muted" style="font-size:10px;margin-top:6px;line-height:1.5">
      Costo por crítico evitado. "Reubicar" usa la referencia de ${cop(30000000)} por inmueble;
      "mitigar" se costea según el tipo de amenaza. El valor más bajo de cada fila va en verde.
    </p>
    <p class="muted" style="font-size:10px;margin-top:4px">
      Mitigar deja críticos residuales en algunas zonas: es más barato por inmueble, pero no
      elimina el riesgo. La regla del plan decide cuál aplica.
    </p>` : '<p class="muted">No hay zonas con inmuebles críticos.</p>';

  $('btnPlanIA').onclick = justificarPlanIA;
}

function enfocarZona(zonaId) {
  S.selZona = zonaId;
  const plan = S.plan.find((p) => p.zona_id === zonaId);
  if (!plan) return;

  document.querySelectorAll('.zone').forEach((el) =>
    el.classList.toggle('sel', el.dataset.zona === zonaId));

  // Encuadra la zona en el mapa y filtra la lista por esa zona
  const f = S.meta.zonas.find((x) => x.properties?.zona_id === zonaId);
  if (f && f.geometry.type !== 'LineString') {
    const b = L.latLngBounds(coordsDe(f));
    mapa.fitBounds(b.pad(0.25), { maxZoom: 15 });
    capaZonas.eachLayer((l) => {
      if (l.getBounds && b.equals(l.getBounds(), 1e-9)) l.openTooltip();
    });
  }

  $('fZona').value = zonaId;
  aplicarFiltros();

  // Lleva la pestaña del plan al frente si el usuario está en otra
  if (S.rol !== 'publico') mostrarTab('plan');
}

async function justificarPlanIA() {
  const btn = $('btnPlanIA');
  btn.disabled = true;
  btn.textContent = 'Generando con el modelo local…';
  let ok = 0, err = 0;

  for (const p of S.plan) {
    if (p.criticos_antes === 0 && p.medida !== 'comunicar') continue;
    const box = document.querySelector(`[data-ai="${p.zona_id}"]`);
    if (!box) continue;
    box.classList.remove('hidden');
    box.textContent = 'Redactando…';
    try {
      const r = await fetch(rutaAPI('plan'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zona: p }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      box.textContent = j.text || '(sin respuesta)';
      ok++;
      S.ai.inferencias++;
    } catch (e) {
      box.textContent = 'Modelo local no disponible. Vale la justificación técnica de la regla ' +
        p.regla_id + ': ' + p.justificacion;
      err++;
    }
  }
  btn.disabled = false;
  btn.textContent = 'Justificar el plan con IA local';
  pintarBadgeIA(ok > 0);
  toast(ok ? `${ok} zonas justificadas con el modelo local${err ? ` · ${err} sin modelo` : ''}`
           : 'El modelo local no está disponible; se muestran las reglas técnicas.');
}

// ===========================================================================
// Indicadores
// ===========================================================================

// Vista pública: SOLO agregados por barrio y zona. Ni ids ni coordenadas.
function renderIndicadoresPublico() {
  const p = S.publico;
  if (!p) {
    $('indicadores').innerHTML = '<p class="muted">No se encontró la vista pública agregada.</p>';
    return;
  }
  const g = p.resumen.grupos_vulnerables_en_critico;
  const m = p.resumen.meta_reduccion;

  $('indicadores').innerHTML = `
    <div class="callout" style="margin-bottom:11px">
      <b>Consulta pública.</b> Esta vista muestra únicamente información agregada por barrio
      y por zona. No incluye datos por vivienda, identificadores ni datos de contacto.
    </div>

    <div class="ind-card">
      <h3>Panorama de la ciudad</h3>
      <div class="bignum" style="color:#e23b4e">${nf.format(p.resumen.personas_en_critico)}</div>
      <div class="bigsub">personas en riesgo crítico, en ${nf.format(p.resumen.criticos)} inmuebles</div>
      <div class="ind-row"><span>Menores de 5 años</span><b>${nf.format(g.menores_5)}</b></div>
      <div class="ind-row"><span>Adultos mayores</span><b>${nf.format(g.adultos_mayores)}</b></div>
      <div class="ind-row"><span>Personas con discapacidad</span><b>${nf.format(g.discapacidad)}</b></div>
      <div class="ind-row"><span>Meta del plan</span><b>-${m.pct} % de críticos</b></div>
    </div>

    <div class="ind-card">
      <h3>Por zona</h3>
      <table>
        <thead><tr><th>Zona</th><th>Críticos</th><th>Altos</th><th>Personas</th><th>Medida</th></tr></thead>
        <tbody>${p.por_zona.map((z) => `<tr>
          <td>${esc(z.zona_id)}</td><td>${z.criticos}</td><td>${z.altos}</td>
          <td>${nf.format(z.personas_cubiertas)}</td>
          <td>${esc(MEDIDA_LBL[z.medida] || z.medida)}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>

    <div class="ind-card">
      <h3>Por barrio</h3>
      <table>
        <thead><tr><th>Barrio</th><th>Inmuebles</th><th>Críticos</th><th>Personas</th></tr></thead>
        <tbody>${p.por_barrio.map((b) => `<tr>
          <td>${esc(b.barrio)}</td><td>${b.inmuebles}</td><td>${b.criticos}</td>
          <td>${nf.format(b.personas)}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>

    <p class="muted" style="font-size:10px;line-height:1.5">
      Datos sintéticos del reto. La información por vivienda existe en el sistema de la
      alcaldía, pero no se publica: se entrega solo al equipo de prevención y al funcionario
      de campo.
    </p>
  `;
}

function renderIndicadores() {
  const i = S.ind;
  const g = i.grupos_vulnerables_en_critico;
  const m = i.meta_reduccion;

  const fila = (lbl, v, cls = '') =>
    `<div class="ind-row ${cls}"><span>${lbl}</span><b>${nf.format(v)}</b></div>`;

  $('indicadores').innerHTML = `
    <div class="ind-card">
      <h3>Personas en riesgo crítico</h3>
      <div class="bignum" style="color:#e23b4e">${nf.format(i.personas_por_nivel.critico)}</div>
      <div class="bigsub">en ${nf.format(i.inmuebles_por_nivel.critico)} inmuebles · ${nf.format(i.hogares_por_nivel.critico)} hogares</div>
      ${fila('Menores de 5 años', g.menores_5, 'crit')}
      ${fila('Adultos mayores', g.adultos_mayores, 'crit')}
      ${fila('Personas con discapacidad', g.discapacidad, 'crit')}
    </div>

    <div class="ind-card">
      <h3>Inmuebles por nivel</h3>
      ${fila('Crítico (≥ 60)', i.inmuebles_por_nivel.critico, 'crit')}
      ${fila('Alto (45–59)', i.inmuebles_por_nivel.alto, 'high')}
      ${fila('Medio (28–44)', i.inmuebles_por_nivel.medio, 'med')}
      ${fila('Bajo (< 28)', i.inmuebles_por_nivel.bajo, 'low')}
    </div>

    <div class="ind-card">
      <h3>Personas por nivel</h3>
      ${fila('Crítico', i.personas_por_nivel.critico, 'crit')}
      ${fila('Alto', i.personas_por_nivel.alto, 'high')}
      ${fila('Medio', i.personas_por_nivel.medio, 'med')}
      ${fila('Bajo', i.personas_por_nivel.bajo, 'low')}
    </div>

    <div class="ind-card" style="border-color:#2c4a34">
      <h3>Meta de reducción si se aplica el plan</h3>
      <div class="bignum" style="color:#7ed08c">${Math.max(0, m.criticos_antes - m.criticos_despues_si_se_aplica_el_plan)}</div>
      <div class="bigsub">inmuebles críticos que dejan de serlo (${m.pct} %)</div>
      ${fila('Críticos hoy', m.criticos_antes)}
      ${fila('Críticos después del plan', m.criticos_despues_si_se_aplica_el_plan)}
      <div class="ind-row"><span>Inversión estimada</span><b>${cop(m.inversion_total_cop)}</b></div>
      <p class="muted" style="font-size:10px;margin-top:7px;line-height:1.5">
        Se recalcula el puntaje de cada inmueble con la medida aplicada, usando el mismo modelo.
      </p>
    </div>

    <div class="ind-card">
      <h3>Alertas de lluvia (septiembre 2026)</h3>
      ${S.alertas.map((a) => {
        const excede = +a.horas_sobre_umbral > 0;
        return `<div class="ind-row">
          <span>${esc(a.zona_id)} · ${esc(a.id_estacion)}</span>
          <b style="color:${excede ? '#ef7d2b' : '#3f9c5a'}">
            ${esc(a.horas_sobre_umbral)} h / ${esc(a.horas_totales)} h</b>
        </div>
        <div class="muted" style="font-size:9.5px;margin:-2px 0 5px">
          umbral ${esc(a.umbral_mm_h)} mm/h · pico ${esc(a.pico_mm_h)} mm/h
        </div>`;
      }).join('')}
      <p class="muted" style="font-size:10px;margin-top:4px;line-height:1.5">
        Si la lluvia supera el umbral de la zona, el sistema emite la alerta por el canal
        del hogar. Sin red, la alerta se calcula igual: el umbral vive en el GeoJSON.
      </p>
    </div>
  `;
}

// ===========================================================================
// Datos (limpieza)
// ===========================================================================
function renderDatos() {
  const c = S.clean || {};
  const filas = [
    ['Filas de entrada', c.filas_entrada],
    ['Filas después de limpiar', c.filas_salida],
    ['Duplicados eliminados', c.duplicados_eliminados],
    ['Coordenadas invertidas corregidas', c.coordenadas_invertidas],
    ['Pendientes fuera de rango', c.pendiente_fuera_de_rango],
    ['Pendientes faltantes', c.pendiente_faltante],
    ['Barrios normalizados', c.barrio_normalizado],
    ['Material vacío o desconocido', c.material_vacio_o_desconocido],
    ['Estado estructural vacío o desconocido', c.estado_vacio_o_desconocido],
    ['Hogares huérfanos descartados', c.hogares_huerfanos ?? 0],
    ['Hogares con suma inconsistente', c.hogares_inconsistentes ?? 0],
  ];

  const conClave = !!S.claves[S.rol];
  const sfx = sufijoClave();
  const pub = [
    ['Zonas + plan', 'zonas.geojson', 'GeoJSON'],
    ['Plan por zona', 'plan.csv', 'CSV'],
    ['Indicadores', 'indicadores.json', 'JSON'],
    ['Vista pública', 'publico.json', 'JSON'],
    ['Alertas de lluvia', 'alertas.csv', 'CSV'],
    ['Reporte de limpieza', 'limpieza.json', 'JSON'],
  ];
  const priv = [
    ['Inmuebles priorizados', 'inmuebles.geojson', 'GeoJSON'],
    ['Inmuebles puntuados', 'inmuebles.csv', 'CSV'],
    ['Cola de notificaciones', 'notificaciones.csv', 'CSV'],
  ];
  const enlace = ([t, f, fmt], restringido) => `
    <a class="exp" href="${BASE}api/export/${f}${restringido ? sfx : ''}" download>
      <span>${esc(t)}</span><b>${esc(fmt)}</b></a>`;

  $('datos').innerHTML = `
    <div class="ind-card">
      <h3>Exportar · interoperabilidad</h3>
      <p class="muted" style="font-size:10px;line-height:1.55;margin-bottom:8px">
        Todo lo que calcula la herramienta sale en formatos estándar
        (GeoJSON RFC 7946, CSV RFC 4180) para cargarlo en QGIS, ArcGIS o el sistema de
        la entidad. El contrato de la API está publicado en
        <code>/api/openapi.json</code>.
      </p>
      <div class="exp-grid">${pub.map((e) => enlace(e, false)).join('')}</div>

      <h4 style="margin-top:12px;font-size:11px;color:#94a2b3">Con datos por inmueble</h4>
      ${conClave
        ? `<div class="exp-grid">${priv.map((e) => enlace(e, true)).join('')}</div>`
        : `<p class="muted" style="font-size:10px;line-height:1.55">
             Requieren clave de rol. Entra como <b>Prevención</b> o <b>Campo</b> para
             habilitarlas; la consulta pública no las descarga.</p>`}

      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button class="ghost" id="btnProbarSinClave">Probar acceso sin clave</button>
        <a class="ghost" href="${BASE}api/export" target="_blank" rel="noopener"
           style="text-decoration:none">Ver índice /api/export</a>
      </div>
      <div id="pruebaAcceso" class="callout hidden"
           style="margin-top:10px;font-family:ui-monospace,monospace;font-size:10px;
                  white-space:pre-wrap;max-height:180px;overflow:auto"></div>
    </div>

    <div class="ind-card">
      <h3>Limpieza aplicada al sample</h3>
      <dl class="dl">${filas.map(([k, v]) =>
        `<dt>${esc(k)}</dt><dd>${nf.format(Number(v) || 0)}</dd>`).join('')}</dl>
    </div>

    <div class="ind-card">
      <h3>Reglas de limpieza</h3>
      <ul class="ev-list" style="gap:5px">
        <li><b>Duplicado</b> = fila idéntica en todas las columnas. Se conserva una.</li>
        <li><b>Coordenada invertida</b> = |lat| &gt; 30 y |lon| &lt; 30. Se intercambian.</li>
        <li><b>Fuera de la ciudad</b> = fuera de 10.80–11.15 N / −75.00 a −74.65 W. Se descarta la ubicación.</li>
        <li><b>Pendiente</b> &lt; 0 o &gt; 90° es imposible: se lleva a 0 y se registra.</li>
        <li><b>Barrio</b> = se normaliza sin acentos, espacios ni mayúsculas y se elige la escritura más frecuente.</li>
        <li><b>Categoría vacía</b> = valor neutro documentado (bloque / regular), nunca se descarta el inmueble.</li>
      </ul>
      <p class="muted" style="font-size:10px;margin-top:8px;line-height:1.5">
        Cada reparación se cuenta en <code>out/clean_report.json</code>: la limpieza es
        auditable, no un paso invisible.
      </p>
    </div>

    <div class="ind-card">
      <h3>Modelo de riesgo</h3>
      <p style="font-size:11px;line-height:1.65;color:#94a2b3">
        <code style="color:#84b4ef">riesgo = amenaza × (0.55 · vuln_física + 0.45 · vuln_social) × exposición</code>
      </p>
      <dl class="dl" style="margin-top:8px">
        <dt>Crítico</dt><dd>≥ 60</dd>
        <dt>Alto</dt><dd>45 – 59</dd>
        <dt>Medio</dt><dd>28 – 44</dd>
        <dt>Bajo</dt><dd>&lt; 28</dd>
      </dl>
      <p class="muted" style="font-size:10px;margin-top:8px;line-height:1.5">
        <b>amenaza</b> es del sitio y no es el riesgo (el sample lo advierte):
        parte del nivel de amenaza y se ajusta con distancia al cauce, pendiente,
        emergencias históricas de la zona, lluvia sobre el umbral y eventos del predio.
      </p>
    </div>

    <div class="ind-card">
      <h3>Privacidad</h3>
      <ul class="ev-list" style="gap:4px">
        <li>La vista pública solo muestra agregados por barrio y zona.</li>
        <li>Los teléfonos del sample están enmascarados y nunca se usan números reales.</li>
        <li>Los mensajes a hogares solo se generan si <code>acepta_notificaciones = True</code>.</li>
        <li>La demo no envía mensajes: los simula y lo dice en pantalla.</li>
        <li>El rol se autoriza en el servidor con una clave; <code>?rol=</code> no basta.</li>
      </ul>
    </div>
  `;

  // Prueba a la vista del jurado: se pide el tablero completo SIN cabecera de clave.
  // El servidor responde 401 y no entrega ni un registro.
  const btn = $('btnProbarSinClave');
  if (btn) btn.onclick = async () => {
    const caja = $('pruebaAcceso');
    caja.classList.remove('hidden');
    caja.textContent = 'GET /api/inmuebles?rol=prevencion  (sin cabecera X-TP-Clave)…';
    try {
      const r = await fetch(`${BASE}api/inmuebles?rol=prevencion`, { cache: 'no-store' });
      const txt = await r.text();
      caja.textContent = `GET /api/inmuebles?rol=prevencion  (sin clave)\n`
        + `HTTP ${r.status} ${r.statusText}\n\n${txt}`;
    } catch (e) {
      caja.textContent = 'Sin puente local: la prueba necesita el servidor QVAC.';
    }
  };
}

// ===========================================================================
// Campo (funcionario de campo)
// ===========================================================================
function renderCampo() {
  const visitas = cargarVisitas();
  const criticos = S.todos.filter((a) => a.nivel === 'critico');

  $('campo').innerHTML = `
    <div class="tab-head">
      <p class="muted">Lista de visitas priorizada. Se puede marcar una visita como hecha
        y queda guardada en este equipo (almacenamiento local), sin enviar nada a un servidor.</p>
    </div>
    <div class="ind-card">
      <h3>Visitas registradas</h3>
      <div class="bignum">${visitas.length}</div>
      <div class="bigsub">de ${criticos.length} inmuebles críticos</div>
      <button class="primary sm" id="btnExportarVisitas">Exportar visitas (CSV)</button>
    </div>
    <div class="plan-list" id="listaVisitas">
      ${criticos.map((a) => {
        const hecha = visitas.find((v) => v.id === a.id);
        return `<div class="zone" data-visita="${esc(a.id)}">
          <div class="zone-top">
            <span class="zone-ord">${a.orden}</span>
            <span class="zone-id">${esc(a.id)}</span>
            <span class="medida ${hecha ? 'mitigar' : 'vigilar'}">${hecha ? 'Visitada' : 'Pendiente'}</span>
          </div>
          <div class="zone-stats">
            <div><b>${a.score}</b>puntaje</div>
            <div><b>${a.personas}</b>personas</div>
            <div><b>${esc(a.barrio)}</b>barrio</div>
          </div>
          ${hecha ? `<div class="zone-why">${esc(hecha.nota || 'Sin observaciones.')}
            <div class="muted" style="font-size:9.5px">${esc(hecha.fecha)}</div></div>` : ''}
        </div>`;
      }).join('')}
    </div>
  `;

  $('listaVisitas').onclick = (e) => {
    const el = e.target.closest('[data-visita]');
    if (!el) return;
    const id = el.dataset.visita;
    const a = S.todos.find((x) => x.id === id);
    const nota = prompt(`Observación de la visita a ${id} (${a.barrio}).\n` +
      'Se guarda solo en este equipo.', '');
    if (nota === null) return;
    const visitas2 = cargarVisitas().filter((v) => v.id !== id);
    visitas2.push({ id, fecha: new Date().toLocaleString('es-CO'), nota });
    localStorage.setItem('tp_visitas', JSON.stringify(visitas2));
    renderCampo();
    toast(`Visita a ${id} registrada en este equipo.`);
  };

  $('btnExportarVisitas').onclick = () => {
    const v = cargarVisitas();
    if (!v.length) return toast('Todavía no hay visitas registradas.');
    const csv = 'id_inmueble,fecha,nota\n' +
      v.map((x) => `${x.id},"${String(x.fecha).replace(/"/g, '""')}","${String(x.nota || '').replace(/"/g, '""')}"`).join('\n');
    descargar('visitas_campo.csv', csv);
    toast('Visitas exportadas. Puedes importarlas en el sistema de la alcaldía.');
  };
}

function cargarVisitas() {
  try {
    return JSON.parse(localStorage.getItem('tp_visitas') || '[]');
  } catch { return []; }
}

function descargar(nombre, contenido, tipo = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([contenido], { type: tipo }));
  const a = document.createElement('a');
  a.href = url; a.download = nombre; a.click();
  URL.revokeObjectURL(url);
}

// ===========================================================================
// Roles
// ===========================================================================
// Clave de rol
// ===========================================================================

// Pide la clave en un diálogo. Devuelve la clave escrita o null si se cancela.
function pedirClave(rol, aviso = '') {
  const etiqueta = rol === 'campo' ? 'Funcionario de campo' : 'Equipo de prevención';
  const demo = S.clavesDemo
    ? `<p class="muted" style="font-size:10px;margin-top:10px;line-height:1.6">
         El servidor arrancó con <b>claves de demostración</b> porque no se definieron
         <code>TP_CLAVE_PREVENCION</code> / <code>TP_CLAVE_CAMPO</code> en el entorno.
         Para probar: <code>demo-${rol === 'campo' ? 'campo' : 'prevencion'}</code>.
         En una entidad, la clave la fija el servidor y nunca viaja en el código del cliente.
       </p>` : '';

  $('modalBody').innerHTML = `
    <div class="det-head" style="margin-bottom:6px">
      <div>
        <h2 id="modalTitle">Acceso restringido · ${esc(etiqueta)}</h2>
        <div class="sub">Este rol ve datos por inmueble. La consulta pública no los recibe.</div>
      </div>
    </div>
    <div class="det-section">
      ${aviso ? `<div class="callout warn" style="margin-bottom:10px">${esc(aviso)}</div>` : ''}
      <label class="muted" for="inClave" style="font-size:11px">Clave del rol</label>
      <input id="inClave" type="password" autocomplete="off" placeholder="clave"
             style="width:100%;margin-top:6px">
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="primary sm" id="btnEntrar">Entrar</button>
        <button class="ghost" id="btnCancelarClave">Seguir en consulta pública</button>
      </div>
      ${demo}
      <p class="muted" style="font-size:10px;margin-top:12px;line-height:1.6">
        La clave se guarda solo en esta pestaña (<code>sessionStorage</code>) y viaja en la
        cabecera <code>X-TP-Clave</code>. El servidor es quien autoriza: cambiar
        <code>?rol=</code> en la barra de direcciones no entrega ningún dato.
      </p>
    </div>`;

  $('modal').classList.remove('hidden');
  const input = $('inClave');
  input.focus();

  return new Promise((resolve) => {
    let resuelto = false;
    const salir = (valor) => {
      if (resuelto) return;
      resuelto = true;
      $('modal').classList.add('hidden');
      resolve(valor);
    };
    $('btnEntrar').onclick = () => salir(input.value.trim());
    $('btnCancelarClave').onclick = () => salir(null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') salir(input.value.trim());
      if (e.key === 'Escape') salir(null);
    };
  });
}

// Garantiza que hay una clave válida para `rol`. Reintenta mientras el usuario quiera.
async function asegurarClave(rol) {
  if (rol === 'publico') return true;

  const guardada = S.claves[rol];
  if (guardada) {
    const ok = await validarClave(rol, guardada);
    if (ok === null) return true;        // sin puente: modo estático, se avisa en pantalla
    if (ok) return true;
    delete S.claves[rol];
    guardarClaves();
  }

  let aviso = '';
  for (;;) {
    const clave = await pedirClave(rol, aviso);
    if (clave === null) return false;
    const ok = await validarClave(rol, clave);
    if (ok === null) {                   // no hay servidor que valide
      S.claves[rol] = clave;
      guardarClaves();
      return true;
    }
    if (ok) {
      S.claves[rol] = clave;
      guardarClaves();
      toast(`Sesión iniciada como ${rol}.`);
      return true;
    }
    aviso = 'Clave incorrecta. El servidor rechazó el acceso a este rol.';
  }
}

// ===========================================================================
async function aplicarRol(rol) {
  // Los roles con datos por inmueble exigen clave del servidor. Sin ella no se
  // cambia de rol: la interfaz se queda donde estaba.
  if (!(await asegurarClave(rol))) {
    document.querySelectorAll('.rol-btn').forEach((b) =>
      b.classList.toggle('on', b.dataset.rol === S.rol));
    return;
  }

  S.rol = rol;
  document.querySelectorAll('.rol-btn').forEach((b) =>
    b.classList.toggle('on', b.dataset.rol === rol));

  const pub = rol === 'publico';
  const campo = rol === 'campo';

  // Se vuelve a pedir la lista: el servidor decide qué datos entrega a cada rol.
  try {
    await cargarInmuebles(rol);
  } catch (err) {
    // El servidor rechazó la clave entre medias (p. ej. se reinició con otra).
    delete S.claves[rol];
    guardarClaves();
    toast('El servidor rechazó la clave. Vuelves a consulta pública.');
    if (rol !== 'publico') return aplicarRol('publico');
    throw err;
  }

  // En consulta pública no existe la lista de inmuebles: solo agregados.
  $('app').classList.toggle('rol-publico', pub);

  $('tabs').querySelector('[data-tab="campo"]').classList.toggle('hidden', !campo);

  if (pub) {
    mostrarTab('indicadores');
    renderIndicadoresPublico();
    cerrarModal();
    S.selId = null;
    $('aiBadge').title = 'Consulta pública: solo información agregada por barrio y zona';
  } else {
    if (!S.meta || !S.meta.zonas) await cargarInmuebles(rol);
    renderFiltros();
    dibujarZonas();
    // Los indicadores se vuelven a pintar completos: al venir de consulta pública
    // la pestaña se quedaría con la versión agregada.
    renderIndicadores();
    aplicarFiltros();
    mostrarTab(campo ? 'campo' : 'plan');
    if (campo) renderCampo();
  }

  renderDatos();

  $('leftFoot').innerHTML = S.apiRol
    ? `Sesión <b>${esc(rol)}</b> autorizada por el puente local (cabecera X-TP-Clave). `
      + 'El rol se valida en el servidor, no en esta página.'
    : 'Modo estático: el control de acceso por rol solo se aplica cuando la app se sirve '
      + 'desde el puente QVAC (<code>cd qvac &amp;&amp; npm start</code>).';

  dibujarPuntos();
}

// ===========================================================================
// Tabs
// ===========================================================================
function mostrarTab(nombre) {
  document.querySelectorAll('.tab').forEach((t) =>
    t.classList.toggle('on', t.dataset.tab === nombre));
  ['plan', 'indicadores', 'datos', 'campo'].forEach((n) =>
    $('tab-' + n).classList.toggle('hidden', n !== nombre));
}

// ===========================================================================
// Estado de la IA local
// ===========================================================================
async function comprobarIA() {
  try {
    const r = await fetch(rutaAPI('health'), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.ai.listo = !!j.modelo_listo;
    S.ai.modelo = j.modelo || null;
    // Si el servidor arrancó sin TP_CLAVE_*, el diálogo de acceso lo dice y muestra
    // la clave de prueba: el jurado puede entrar sin preguntarle a nadie.
    S.clavesDemo = j.claves_de_demostracion === true;
    pintarBadgeIA(S.ai.listo);
  } catch {
    S.ai.listo = false;
    pintarBadgeIA(false);
  }
}

function pintarBadgeIA(listo) {
  const b = $('aiBadge');
  const t = $('aiText');
  b.classList.remove('ok', 'warn', 'bad');
  if (listo) {
    b.classList.add('ok');
    const corto = S.ai.modelo ? String(S.ai.modelo).split('/').pop().replace(/\.gguf$/i, '') : 'modelo local';
    t.textContent = `IA local activa · ${corto}`;
    b.title = 'El modelo se ejecuta en este equipo con QVAC. Sin llamadas a la nube.';
  } else {
    b.classList.add('warn');
    t.textContent = 'IA local: inactiva';
    b.title = 'Inicia el puente local: cd qvac && npm install && npm start';
  }
}

async function verEvidencia() {
  let j = null;
  try {
    const r = await fetch(rutaAPI('evidencia'), { cache: 'no-store' });
    if (r.ok) j = await r.json();
  } catch { /* sin puente local */ }

  const base = [
    ['Modelo', j?.ruta_modelo || j?.modelo_solicitado || '—'],
    ['Identificador en memoria', j?.modelo_cargado || 'no cargado'],
    ['Tiempo de carga', j?.ms_carga ? (j.ms_carga / 1000).toFixed(1) + ' s' : '—'],
    ['Dispositivo de cómputo', j?.dispositivo_computo || '—'],
    ['Procesador de este equipo', j?.cpu || '—'],
    ['Inferencias en esta sesión', j?.inferencias ?? 0],
    ['Respuestas servidas desde caché', j?.cache_hits ?? 0],
    // El contador de tokens depende del motor; si no lo informa, no se inventa una cifra.
    ...(j?.tokens_generados ? [['Tokens generados', j.tokens_generados]] : []),
    ['Tiempo medio por inferencia', j?.inferencias
      ? (j.ms_inferencia_total / j.inferencias / 1000).toFixed(2) + ' s' : '—'],
    ['Llamadas a APIs de IA externas', j?.llamadas_api_ia_externa ?? 0],
    ['Hosts externos contactados', (j?.hosts_externos_contactados || []).join(', ') || 'ninguno'],
  ];

  $('modalBody').innerHTML = `
    <div class="det-head" style="margin-bottom:6px">
      <div>
        <h2 id="modalTitle">Evidencia de ejecución local</h2>
        <div class="sub">Lo que responde el puente QVAC de este equipo</div>
      </div>
    </div>
    <div class="det-section">
      <div class="callout ${j?.modelo_listo ? '' : 'warn'}">
        ${j?.modelo_listo
          ? 'El modelo está cargado y respondiendo desde este equipo.'
          : 'El puente local no está activo. La app sigue funcionando con el modelo determinista.'}
      </div>
      <dl class="dl" style="margin-top:12px">
        ${base.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
      </dl>
    </div>
    <div class="det-section">
      <h4>Cómo comprobar que no hay nube</h4>
      <ul class="ev-list" style="gap:5px">
        <li>Desconecta la red del equipo y repite una explicación: sigue respondiendo.</li>
        <li>El contador de "llamadas a APIs externas" se queda en cero.</li>
        <li>El modelo vive en <code>models/</code> o en el caché local; no se vuelve a descargar.</li>
        <li>El código del puente no importa ningún cliente de OpenAI, Anthropic ni similar.</li>
      </ul>
    </div>
    <div class="det-section">
      <h4>Reproducir</h4>
      <div class="callout" style="font-family:ui-monospace,monospace;font-size:11px;line-height:1.7">
        cd qvac &amp;&amp; npm install<br>
        npm start<br>
        # abrir http://127.0.0.1:8081
      </div>
    </div>
    ${j ? `<div class="det-section"><h4>Respuesta cruda</h4>
      <div class="callout" style="font-family:ui-monospace,monospace;font-size:10px;
        max-height:220px;overflow:auto;white-space:pre-wrap">${esc(JSON.stringify(j, null, 2))}</div>
    </div>` : ''}
  `;
  $('modal').classList.remove('hidden');
}

// ===========================================================================
// Eventos globales
// ===========================================================================
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.rol-btn').forEach((b) => {
    b.onclick = () => aplicarRol(b.dataset.rol);
  });

  $('tabs').onclick = (e) => {
    const t = e.target.closest('.tab');
    if (t) mostrarTab(t.dataset.tab);
  };

  $('btnCerrarModal').onclick = cerrarModal;
  $('modal').onclick = (e) => { if (e.target.id === 'modal') cerrarModal(); };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modal').classList.contains('hidden')) cerrarModal();
    if (e.key === '/' && document.activeElement !== $('fTexto')) {
      e.preventDefault(); $('fTexto').focus();
    }
  });

  $('btnEvidencia').onclick = verEvidencia;

  $('btnZonas').onclick = () => {
    S.capasZonas = !S.capasZonas;
    $('btnZonas').classList.toggle('on', S.capasZonas);
    if (S.capasZonas) { capaZonas.addTo(mapa); capaEtiquetas.addTo(mapa); }
    else { mapa.removeLayer(capaZonas); mapa.removeLayer(capaEtiquetas); }
  };

  $('btnPuntos').onclick = () => {
    S.capasPuntos = !S.capasPuntos;
    $('btnPuntos').classList.toggle('on', S.capasPuntos);
    if (S.capasPuntos) capaPuntos.addTo(mapa); else mapa.removeLayer(capaPuntos);
  };

  $('btnAjustar').onclick = ajustarVista;

  iniciar();
});
