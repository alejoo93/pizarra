"use client";

import { exportToBlob, hashElementsVersion, serializeAsJSON } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { tipoParaSubirImagen } from "@/lib/imagenes";
import { imagenesDe } from "@/lib/paginas";
import type { Documento, PaginaResumen, Vista } from "@/lib/tipos-pizarra";
import { numeroPeticion } from "./eventos";
import { guardarPendiente, pendientesDe, quitarPendiente } from "./imagenesPendientes";

/**
 * GUARDAR SOLO, POR PÁGINAS (2026-09-28; antes, components/useGuardado.ts con
 * una sola página). La pizarra abierta se guarda en Supabase sin pulsar nada, a
 * través del servidor de la Pizarra (Golden Rule #7).
 *
 * Lo de siempre, ahora por página:
 *  1. Cada cambio de Excalidraw pasa por `alCambiar`; lo que no cambia ni el
 *     dibujo ni la vista se descarta (huella de los elementos y de los ajustes
 *     del lienzo: también el color de fondo, que antes no se guardaba solo).
 *  2. Se guarda 1 s después del ÚLTIMO cambio: las imágenes nuevas, luego el
 *     dibujo de ESA página (`PUT …/paginas/<p>`). Solo la vista → sin subir la
 *     versión (`PATCH`), para no dar «Cambiada en otra pestaña» en otra.
 *  3. Nunca se pisa: «partía de la versión N» de esa página. 409 → ESA página
 *     deja de guardarse y se avisa (las demás siguen); 404 → la pizarra está en
 *     la papelera (se para todo); 410 → ESA página se borró en otra pestaña (se
 *     avisa y se puede recuperar).
 *  3b. Si un guardado falla por la red, se reintenta PRIMERO con la misma foto
 *     (si el servidor ya lo tenía, contesta «ya lo tengo» con la versión nueva,
 *     en vez de un falso 409), y la copia del navegador apunta qué se envió.
 *  4. Copia en el navegador POR PÁGINA mientras algo no se ha subido; al abrir,
 *     se recuperan las de todas las páginas que partan de su versión.
 *  5. La miniatura de la tarjeta del panel sale SIEMPRE de la primera página.
 *
 * Auditoría 3 (2026-09-29):
 *  - AU-12: un error DEL SERVIDOR (no de la red) ya no deja todo en «Sin
 *    conexión» para siempre reenviando la misma foto: esa página se reintenta
 *    con una foto NUEVA, sin parar las demás, y el aviso lo dice.
 *  - AU-56: cada envío tiene un tiempo máximo: si no contesta, «Sin conexión».
 *  - AU-13: las imágenes que aún no han subido se guardan en el navegador
 *    (./imagenesPendientes.ts) y, al volver a abrir, suben solas.
 *  - AU-40: al salir de la pizarra sin cerrar la pestaña («Atrás»), se manda lo
 *    pendiente como al cerrarla.
 *  - AU-41 (opción B de Alejandro): con «Cambiada en otra pestaña», lo de aquí
 *    se sigue copiando en el navegador; al recargar, se pregunta con cuál quedarse.
 *  - AU-29: en la papelera se sigue copiando y, si la restauran, se vuelve a guardar.
 *  - AU-57: si la copia del navegador no cabe, el aviso lo dice (no «a salvo»).
 *
 * Lo que protege de verdad al cambiar de página (revisión del 2026-09-28): la
 * página que se DEJA se fotografía en ese instante (`soltarPagina`) y se guarda
 * ESA foto; sus relojes se cancelan y su copia se escribe al momento. Nada que
 * dispare tarde puede leer la página nueva y guardarla con el nombre de la
 * vieja. Una sola cola: una petición cada vez.
 */

export type EstadoGuardado =
  | "guardado"
  | "pendiente"
  | "guardando"
  | "sin-conexion"
  /** Sin conexión Y sin copia en el navegador (no cabe): no cerrar la pestaña (AU-57). */
  | "sin-copia"
  /** El servidor rechaza el guardado de una página (no es la red): se reintenta (AU-12). */
  | "error"
  | "conflicto"
  | "papelera"
  | "borrada";

const ESPERA_MS = 1000; // guardar 1 s después del último cambio
const REINTENTO_MS = 5000; // sin conexión: volver a probar cada 5 s
const COPIA_CADA_MS = 300; // la copia del navegador, como mucho cada 300 ms
// AU-32: con una página grande (más de 256 KB), cada 2 s: escribir 1,2 MB cada 300 ms daba tirones
const COPIA_GRANDE_BYTES = 256 * 1024;
const COPIA_GRANDE_MS = 2000;
// AU-56: lo que se espera a que el servidor conteste antes de darlo por perdido
const TIEMPO_MAX_MS = 20_000;
const TIEMPO_MAX_IMAGEN_MS = 90_000;
// AU-29: en la papelera, cada cuánto se mira si la han restaurado
const MIRAR_PAPELERA_MS = 15_000;
// las copias del navegador de hace más de 30 días se tiran (pizarras que ya no existen: AU-57)
const COPIA_VIEJA_MS = 30 * 24 * 3600 * 1000;
const CUPO_KEEPALIVE = 60 * 1024; // lo que el navegador deja mandar al cerrar (entre todas)
const MINIATURA_CADA_MS = 20_000; // la miniatura del panel, como mucho cada 20 s
const MINIATURA_PX = 480;

/** Los ajustes del lienzo que se guardan con el dibujo (el formato «database»). */
type Ajustes = Pick<AppState, "viewBackgroundColor" | "gridModeEnabled" | "gridSize" | "gridStep">;

/** Lo que hay que subir de una página, fotografiado en un instante. */
type Foto = {
  documento: Documento;
  vista: Vista;
  /** Huella del dibujo (elementos + ajustes del lienzo). */
  dibujo: string;
  /** La vista en texto, para compararla. */
  vistaTexto: string;
};

type EstadoPagina = {
  version: number;
  /** Huella del dibujo que tiene el servidor (según este navegador); null = por conocer. */
  dibujo: string | null;
  vistaTexto: string | null;
  /** Lo pendiente de una página que NO está a la vista (la de la vista se lee en vivo). */
  foto: Foto | null;
  sucia: boolean;
  vistaSucia: boolean;
  /** 410: se borró en otra pestaña. No se guarda hasta recuperarla. */
  borrada: boolean;
  /** 409: otra pestaña la guardó antes. Ya no se guarda aquí (las demás, sí). */
  conflicto: boolean;
  /** Lo que se envió y no se supo si llegó (falló la red): se reintenta ESO primero. */
  reintento: Foto | null;
};

type Copia = {
  version: number;
  documento: Documento;
  vista: Vista | null;
  hora: number;
  /**
   * Si un guardado falló por la red: la huella de lo que se envió. Al abrir,
   * si el servidor va una versión por delante con ESE dibujo, era el nuestro
   * y la copia sigue valiendo (con la versión nueva).
   */
  enviado?: string;
};

const claveCopia = (pizarra: string, pagina: string) => `pizarra:copia:${pizarra}:${pagina}`;
/** La clave de antes de las páginas (una sola por pizarra). */
const claveCopiaAntigua = (pizarra: string) => `pizarra:copia:${pizarra}`;

function leerCopia(clave: string): Copia | null {
  try {
    const texto = localStorage.getItem(clave);
    return texto ? (JSON.parse(texto) as Copia) : null;
  } catch {
    return null; // almacenamiento bloqueado o copia rota
  }
}

/** Escribe la copia. Devuelve cuánto ocupa, o `null` si no cabe (lleno o bloqueado). */
function escribirCopia(clave: string, copia: Copia): number | null {
  const texto = JSON.stringify(copia);
  try {
    localStorage.setItem(clave, texto);
    return texto.length;
  } catch {
    // lleno: se tiran las copias viejas de otras pizarras y se prueba otra vez
    if (limpiarCopiasViejas(clave, 24 * 3600 * 1000) === 0) return null;
    try {
      localStorage.setItem(clave, texto);
      return texto.length;
    } catch {
      return null; // sin red de seguridad: se sigue guardando, y el aviso lo dice
    }
  }
}

/** Tira las copias del navegador de más de `edadMs` (menos `salvo`). Devuelve cuántas. */
function limpiarCopiasViejas(salvo: string | null, edadMs = COPIA_VIEJA_MS): number {
  let tiradas = 0;
  try {
    const ahora = Date.now();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || k === salvo || !k.startsWith("pizarra:copia:")) continue;
      const copia = leerCopia(k);
      if (!copia || !copia.hora || ahora - copia.hora > edadMs) {
        localStorage.removeItem(k);
        tiradas++;
      }
    }
  } catch {
    // bloqueado
  }
  return tiradas;
}

/** La copia de una página que va por detrás del servidor: se pregunta con cuál quedarse (AU-41, B). */
export type CopiaEnDuda = { pagina: string; documento: Documento; vista: Vista | null; hora: number };

/** El servidor contestó, pero con un error que no es 404, 409 ni 410 (AU-12). */
class ErrorServidor extends Error {}

function borrarCopia(clave: string) {
  try {
    localStorage.removeItem(clave);
  } catch {
    // nada que hacer
  }
}

const redondear = (n: number, decimales: number) => Math.round(n * 10 ** decimales) / 10 ** decimales;

export function vistaDe(appState: Pick<AppState, "scrollX" | "scrollY" | "zoom">): Vista {
  return {
    scrollX: redondear(appState.scrollX, 1),
    scrollY: redondear(appState.scrollY, 1),
    // 4 cifras: con el zoom hasta el 1 %, 3 decimales no bastan
    zoom: Number(appState.zoom.value.toPrecision(4)),
  };
}

const ajustesDe = (a: Partial<Ajustes> | Record<string, unknown> | undefined) =>
  JSON.stringify([
    a?.viewBackgroundColor ?? null,
    a?.gridModeEnabled ?? null,
    a?.gridSize ?? null,
    a?.gridStep ?? null,
  ]);

/** Huella del dibujo de la escena en vivo (con los borrados: borrar también es cambiar). */
export const huellaEscena = (elementos: readonly ExcalidrawElement[], appState: Partial<Ajustes>) =>
  `${hashElementsVersion(elementos)}|${ajustesDe(appState)}`;

/** Huella de un documento guardado (sin los borrados: así viene de la base de datos). */
export const huellaDocumento = (documento: Documento) =>
  `${hashElementsVersion(documento.elements as ExcalidrawElement[])}|${ajustesDe(documento.appState)}`;

export function documentoDe(
  elementos: readonly ExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
): Documento {
  return JSON.parse(serializeAsJSON(elementos, appState, files, "database")) as Documento;
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

const nuevoEstado = (version: number, dibujo: string | null): EstadoPagina => ({
  version,
  dibujo,
  vistaTexto: null,
  foto: null,
  sucia: false,
  vistaSucia: false,
  borrada: false,
  conflicto: false,
  reintento: null,
});

export type AvisosGuardado = {
  /** El estado para el aviso «Guardado» de arriba a la derecha. */
  alEstado: (estado: EstadoGuardado) => void;
  /** Las páginas vivas según el servidor (cada guardado las trae: dos pestañas). */
  alPaginas: (paginas: PaginaResumen[], numero: number) => void;
  /** Una página se borró en otra pestaña mientras se guardaba aquí. */
  alBorradaFuera: (paginaId: string) => void;
  /** Cuál es la primera página ahora (de ella sale la miniatura del panel). */
  primera: () => string | null;
  /** Los elementos vivos y el fondo de una página que no está a la vista (miniatura). */
  dibujoDe: (paginaId: string) => { elementos: readonly ExcalidrawElement[]; fondo: string } | null;
};

export class GuardadoPaginas {
  private api: ExcalidrawImperativeAPI | null = null;
  /**
   * Lo último que avisó Excalidraw de la página a la vista. Al salir de la
   * pizarra, Excalidraw puede haberse ido ya y su escena estar VACÍA: leerla
   * entonces subía una página vacía encima de la buena (medido el 2026-09-29,
   * auditoría 3, al probar el arreglo de AU-40). Entonces manda esto.
   */
  private ultimoAviso: { elementos: readonly ExcalidrawElement[]; appState: AppState } | null = null;
  private actual: string;
  private readonly paginas = new Map<string, EstadoPagina>();
  private readonly cola: string[] = [];
  private enCurso: string | null = null;
  private parado: false | "papelera" = false;
  private sinConexion = false;
  private temporizador: ReturnType<typeof setTimeout> | null = null;
  private reintento: ReturnType<typeof setTimeout> | null = null;
  readonly imagenesSubidas = new Set<string>();
  // la copia del navegador de la página a la vista (como mucho cada 300 ms)
  private ultimaCopia = 0;
  private huellaCopiada: string | null = null;
  private copiaRetrasada: ReturnType<typeof setTimeout> | null = null;
  // la miniatura del panel: de qué primera página y con qué huella se hizo
  private claveMiniatura: string | null = null;
  private ultimaMiniatura = 0;
  private estadoAvisado: EstadoGuardado | null = null;
  // AU-57: la última copia no cupo en el navegador
  private copiaFallida = false;
  // AU-32: cada cuánto se copia (según lo que ocupa la página)
  private copiaCadaMs = COPIA_CADA_MS;
  // AU-12: las páginas que el servidor rechazó, con su reloj para reintentar
  private readonly errores = new Map<string, ReturnType<typeof setTimeout>>();
  // AU-13: las imágenes ya guardadas en el navegador (hasta que suban)
  private readonly imagenesEnNavegador = new Set<string>();
  // AU-29: el reloj que mira si la pizarra salió de la papelera
  private mirarPapelera: ReturnType<typeof setInterval> | null = null;
  /** La huella de cada página tal como llegó del servidor al abrir. */
  private readonly huellasIniciales = new Map<string, string>();

  /** Hasta que se conectan (`ponerAvisos`), no se avisa de nada. */
  private avisos: AvisosGuardado = {
    alEstado: () => {},
    alPaginas: () => {},
    alBorradaFuera: () => {},
    primera: () => null,
    dibujoDe: () => null,
  };

  constructor(
    private readonly pizarraId: string,
    paginas: readonly { id: string; version: number; documento: Documento }[],
    actual: string,
  ) {
    this.actual = actual;
    for (const p of paginas) {
      const huella = huellaDocumento(p.documento);
      this.huellasIniciales.set(p.id, huella);
      this.paginas.set(p.id, nuevoEstado(p.version, huella));
    }
    // la página a la vista: su punto de partida lo da el primer aviso de Excalidraw
    const inicial = this.paginas.get(actual);
    if (inicial) inicial.dibujo = null;
    limpiarCopiasViejas(null);
  }

  conectar(api: ExcalidrawImperativeAPI | null) {
    this.api = api;
    // lo que quedó en la cola sin Excalidraw (copias recuperadas de otras páginas)
    if (api) {
      void this.siguiente();
      void this.subirPendientes(api);
    }
  }

  /**
   * AU-13: las imágenes que se quedaron sin subir la última vez (guardadas en
   * el navegador): se enseñan y se suben. Si el servidor ya las tenía, no pasa
   * nada (subir es idempotente).
   */
  private async subirPendientes(api: ExcalidrawImperativeAPI) {
    const pendientes = await pendientesDe(this.pizarraId);
    if (!pendientes.length) return;
    api.addFiles(pendientes);
    for (const archivo of pendientes) {
      try {
        await this.subirImagen(archivo);
        this.imagenesSubidas.add(archivo.id);
        void quitarPendiente(this.pizarraId, archivo.id);
      } catch (error) {
        console.warn("[guardado] una imagen pendiente no se pudo subir todavía", error);
      }
    }
  }

  /** AU-13: ¿queda alguna imagen sin subir? (para avisar al cerrar la pestaña) */
  hayImagenesSinSubir(): boolean {
    const api = this.api;
    if (!api) return false;
    const files = api.getFiles();
    const usadas = imagenesDe(documentoDe(api.getSceneElements(), api.getAppState(), files));
    return usadas.some((id) => !this.imagenesSubidas.has(id) && !!files[id]);
  }

  ponerAvisos(avisos: AvisosGuardado) {
    this.avisos = avisos;
    this.estadoAvisado = null;
    this.avisar();
  }

  paginaActual() {
    return this.actual;
  }

  /**
   * Recupera las copias del navegador que partan de la versión de su página
   * (lo que no se llegó a subir al cerrar de golpe). Devuelve el dibujo
   * recuperado de cada una, para mostrarlo; se suben solas.
   */
  recuperarCopias(): { recuperadas: Map<string, { documento: Documento; vista: Vista | null }>; enDuda: CopiaEnDuda[] } {
    const recuperadas = new Map<string, { documento: Documento; vista: Vista | null }>();
    const enDuda: CopiaEnDuda[] = [];
    // la copia de antes de las páginas: es de la página 1 (mismo id que la pizarra)
    const antigua = leerCopia(claveCopiaAntigua(this.pizarraId));
    if (antigua) {
      const p1 = this.paginas.get(this.pizarraId);
      if (p1 && antigua.version === p1.version && !leerCopia(claveCopia(this.pizarraId, this.pizarraId))) {
        escribirCopia(claveCopia(this.pizarraId, this.pizarraId), antigua);
      }
      borrarCopia(claveCopiaAntigua(this.pizarraId));
    }
    for (const [id, p] of this.paginas) {
      const clave = claveCopia(this.pizarraId, id);
      const copia = leerCopia(clave);
      if (!copia) continue;
      // lo de aquí YA está en el servidor (el último envío al cerrar llegó
      // después de escribir la copia): nada que recuperar ni que preguntar
      if (huellaDocumento(copia.documento) === this.huellasIniciales.get(id)) {
        borrarCopia(clave);
        continue;
      }
      // un guardado que falló por la red pero SÍ llegó: el servidor va una por
      // delante con justo lo que se envió → la copia sigue valiendo
      if (
        copia.version + 1 === p.version &&
        copia.enviado !== undefined &&
        copia.enviado === this.huellasIniciales.get(id)
      ) {
        copia.version = p.version;
      }
      if (copia.version !== p.version) {
        // AU-41 (opción B): otra pestaña guardó esta página después. En vez de
        // tirar lo de aquí sin avisar, se pregunta con cuál quedarse.
        if (copia.version < p.version) {
          enDuda.push({ pagina: id, documento: copia.documento, vista: copia.vista, hora: copia.hora });
        } else borrarCopia(clave);
        continue;
      }
      recuperadas.set(id, { documento: copia.documento, vista: copia.vista });
      const vista = copia.vista ?? { scrollX: 0, scrollY: 0, zoom: 1 };
      p.sucia = true;
      p.foto = { documento: copia.documento, vista, dibujo: huellaDocumento(copia.documento), vistaTexto: JSON.stringify(vista) };
      if (id !== this.actual) this.encolar(id);
    }
    this.avisar();
    return { recuperadas, enDuda };
  }

  /**
   * AU-41 (B), «La mía»: lo de esta pestaña se sube ENCIMA de lo de la otra
   * (partiendo de la versión que tiene el servidor ahora). Si es la página a la
   * vista, quien llama ya ha puesto ese dibujo en Excalidraw.
   */
  usarCopia(id: string, documento: Documento, vista: Vista | null) {
    const p = this.paginas.get(id);
    if (!p) return;
    p.conflicto = false;
    p.sucia = true;
    const suVista = vista ?? { scrollX: 0, scrollY: 0, zoom: 1 };
    if (id === this.actual) {
      p.foto = null;
      p.dibujo = "sin-subir";
      this.programar(0);
    } else {
      p.foto = { documento, vista: suVista, dibujo: huellaDocumento(documento), vistaTexto: JSON.stringify(suVista) };
      this.encolar(id);
    }
    this.avisar();
  }

  /** AU-41 (B), «La de la otra pestaña»: lo de aquí se tira. */
  descartarCopia(id: string) {
    borrarCopia(claveCopia(this.pizarraId, id));
  }

  // ── Lo que llega de Excalidraw ─────────────────────────────────────────────

  /** Para la prop `onChange` de Excalidraw (la página a la vista). */
  alCambiar = (elementos: readonly ExcalidrawElement[], appState: AppState) => {
    const p = this.paginas.get(this.actual);
    if (!p) return;
    this.ultimoAviso = { elementos, appState };
    const dibujo = huellaEscena(elementos, appState);
    // AU-41 (B) y AU-29: en conflicto o en la papelera no se guarda, pero lo de
    // aquí se sigue copiando en el navegador: al recargar se pregunta (B), y si
    // restauran la pizarra, se sube
    if (this.parado || p.conflicto) {
      if (p.dibujo !== null && dibujo !== p.dibujo) {
        if (this.parado) p.sucia = true;
        this.copiarSiCambio(dibujo);
      }
      return;
    }
    if (p.borrada) {
      this.avisar();
      return;
    }
    const vistaTexto = JSON.stringify(vistaDe(appState));
    // El primer aviso tras abrir es el punto de partida, no un cambio.
    if (p.dibujo === null) {
      if (!p.sucia) {
        p.dibujo = dibujo;
        p.vistaTexto = vistaTexto;
      } else {
        // abrió con una copia del navegador: lo de la vista ES esa copia
        p.foto = null;
        this.programar(0);
        p.dibujo = "sin-subir"; // cualquier cosa distinta: se sube
      }
      return;
    }
    const cambioDibujo = dibujo !== p.dibujo;
    const cambioVista = vistaTexto !== p.vistaTexto;
    if (!cambioDibujo && !cambioVista) return;
    if (cambioDibujo) {
      p.sucia = true;
      this.copiarSiCambio(dibujo);
    } else {
      p.vistaSucia = true;
    }
    this.programar(ESPERA_MS);
    this.avisar();
  };

  // ── Cambiar de página ──────────────────────────────────────────────────────

  /**
   * ANTES de cambiar la escena: fotografía la página que se deja (su dibujo en
   * este mismo instante) y, si tiene algo sin subir, la pone en la cola con ESA
   * foto. Cancela sus relojes y escribe su copia del navegador al momento.
   */
  soltarPagina() {
    const api = this.api;
    const id = this.actual;
    const p = this.paginas.get(id);
    if (this.temporizador) clearTimeout(this.temporizador);
    this.temporizador = null;
    if (this.copiaRetrasada) clearTimeout(this.copiaRetrasada);
    this.copiaRetrasada = null;
    this.huellaCopiada = null;
    if (!api || !p || this.parado || p.conflicto) return;
    const foto = this.fotoDelLienzo();
    // No llegó ni el primer aviso de Excalidraw: sin cambios… salvo que ya
    // tuviera algo sin subir (una copia recuperada), que se sube igual.
    if (p.dibujo === null) p.dibujo = p.sucia ? "sin-subir" : foto.dibujo;
    if (p.vistaTexto === null && !p.vistaSucia) p.vistaTexto = foto.vistaTexto;
    if (p.sucia || foto.dibujo !== p.dibujo) {
      p.sucia = true;
      p.foto = foto;
      this.copiar(id, p, foto);
      this.encolar(id);
    } else if (p.vistaSucia || foto.vistaTexto !== p.vistaTexto) {
      p.vistaSucia = true;
      p.foto = foto;
      this.encolar(id);
    } else {
      p.foto = null;
    }
    this.avisar();
  }

  /**
   * JUSTO ANTES de poner la nueva página en Excalidraw: a partir de aquí, los
   * avisos de Excalidraw son de ella. Su punto de partida lo da su PRIMER aviso
   * (como al abrir): así los ajustes que Excalidraw completa al ponerla no
   * cuentan como un cambio (no marcan la pizarra como «Editada»).
   */
  tomarPagina(id: string) {
    this.actual = id;
    this.ultimoAviso = null;
    const p = this.paginas.get(id);
    if (!p) return;
    if (p.sucia || p.vistaSucia) {
      // tenía algo sin subir: lo de la vista ES eso (se sube leyendo en vivo)
      p.foto = null;
      if (p.dibujo === null) p.dibujo = "sin-subir";
      this.programar(0);
    } else {
      p.dibujo = null;
      p.vistaTexto = null;
    }
    this.avisar();
  }

  /**
   * Plan 13: una página que NO está a la vista cambió desde fuera (un tema de
   * colores se aplica a todas): se sube su documento nuevo, como si se hubiera
   * dejado con esos cambios. Una página en conflicto o borrada fuera, no (y
   * devuelve `false`).
   */
  cambiarFuera(id: string, documento: Documento, vista: Vista | null) {
    const p = this.paginas.get(id);
    if (!p || this.parado || p.borrada || p.conflicto || id === this.actual) return false;
    const suVista: Vista = vista ?? p.foto?.vista ?? { scrollX: 0, scrollY: 0, zoom: 1 };
    const foto: Foto = {
      documento,
      vista: suVista,
      dibujo: huellaEscena(documento.elements as ExcalidrawElement[], documento.appState as Partial<Ajustes>),
      vistaTexto: JSON.stringify(suVista),
    };
    p.sucia = true;
    p.foto = foto;
    if (p.dibujo === null) p.dibujo = "sin-subir";
    this.copiar(id, p, foto);
    this.encolar(id);
    this.avisar();
    return true;
  }

  /** Una página nueva (creada, duplicada, pegada o recuperada) que ya está en el servidor. */
  anadirPagina(id: string, version: number, documento: Documento) {
    this.paginas.set(id, nuevoEstado(version, huellaDocumento(documento)));
  }

  /** Una página que se eliminó (aquí): se olvida lo suyo, sin subirlo. */
  quitarPagina(id: string) {
    const i = this.cola.indexOf(id);
    if (i >= 0) this.cola.splice(i, 1);
    this.paginas.delete(id);
    borrarCopia(claveCopia(this.pizarraId, id));
    this.avisar();
  }

  /** La página se recuperó tras borrarse fuera: se vuelve a guardar lo suyo. */
  recuperada(id: string, version: number) {
    const p = this.paginas.get(id);
    if (!p) return;
    p.borrada = false;
    p.version = version;
    p.sucia = true;
    if (id === this.actual) this.programar(0);
    else this.encolar(id);
  }

  /** Otra pestaña guardó una página que aquí NO tiene nada sin subir: su versión nueva. */
  ponerAlDia(id: string, version: number, documento: Documento) {
    const p = this.paginas.get(id);
    if (!p || p.sucia || p.vistaSucia || p.foto) return false;
    p.version = version;
    p.dibujo = huellaDocumento(documento);
    return true;
  }

  /** ¿Tiene algo sin subir? (para no ponerla al día desde el servidor) */
  tieneCambios(id: string) {
    const p = this.paginas.get(id);
    return !!p && (p.sucia || p.vistaSucia || !!p.foto || this.enCurso === id);
  }

  /**
   * Espera a que se suba todo (antes de copiar o eliminar una página, o de
   * salir). `true` si no queda nada por subir.
   */
  async vaciar(maxMs = 20_000): Promise<boolean> {
    if (this.temporizador) {
      clearTimeout(this.temporizador);
      this.temporizador = null;
      const p = this.paginas.get(this.actual);
      if (p && (p.sucia || p.vistaSucia)) this.encolar(this.actual);
    }
    const limite = Date.now() + maxMs;
    while ((this.enCurso || this.cola.length) && !this.parado && Date.now() < limite) {
      // sin conexión no se espera: la copia del navegador lo guarda para la próxima vez
      if (this.sinConexion && !this.enCurso) break;
      if (!this.enCurso) void this.siguiente();
      await pausa(50);
    }
    return !this.enCurso && !this.cola.length;
  }

  /** Antes de salir con «← Mis pizarras»: sube lo que falte y rehace la miniatura. */
  async salir() {
    await this.vaciar();
    await this.miniatura(true);
  }

  /** Al cerrar la pestaña: copia al día y último intento (sin pasarse del cupo). */
  alCerrar = () => {
    const api = this.api;
    if (!api || this.parado) return;
    let cupo = CUPO_KEEPALIVE;
    const mandar = (id: string, foto: Foto, p: EstadoPagina) => {
      if (this.enCurso === id) return; // ya va de camino
      const cuerpo = JSON.stringify({ version: p.version, documento: foto.documento, vista: foto.vista });
      if (cuerpo.length > cupo) return;
      cupo -= cuerpo.length;
      void fetch(`/api/pizarras/${this.pizarraId}/paginas/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: cuerpo,
        keepalive: true,
      }).catch(() => {});
    };
    // primero la de la vista (la copia, con el ÚLTIMO trazo)
    const actual = this.paginas.get(this.actual);
    if (actual && !actual.borrada && !actual.conflicto) {
      const foto = this.fotoDelLienzo();
      if (actual.dibujo !== null && foto.dibujo !== actual.dibujo) {
        this.copiar(this.actual, actual, foto);
        mandar(this.actual, foto, actual);
      }
    }
    for (const [id, p] of this.paginas) {
      if (id !== this.actual && p.foto && p.sucia && !p.borrada && !p.conflicto) mandar(id, p.foto, p);
    }
  };

  cerrar() {
    // AU-40: salir de la pizarra sin cerrar la pestaña («Atrás» del navegador):
    // lo pendiente se manda como al cerrarla (antes se cancelaba sin enviar, y
    // lo último no llegaba hasta volver a abrirla en este navegador)
    const actual = this.paginas.get(this.actual);
    const pendiente =
      !!this.temporizador || [...this.paginas.values()].some((p) => p.sucia && !p.borrada && !p.conflicto) || !!actual?.vistaSucia;
    if (pendiente) {
      try {
        this.alCerrar();
      } catch {
        // Excalidraw ya se fue
      }
    }
    for (const reloj of this.errores.values()) clearTimeout(reloj);
    this.errores.clear();
    if (this.mirarPapelera) clearInterval(this.mirarPapelera);
    this.mirarPapelera = null;
    if (this.temporizador) clearTimeout(this.temporizador);
    if (this.reintento) clearTimeout(this.reintento);
    if (this.copiaRetrasada) clearTimeout(this.copiaRetrasada);
    // a null: si se vuelve a montar (Fast Refresh), la cola no se queda esperando
    this.temporizador = null;
    this.reintento = null;
    this.copiaRetrasada = null;
  }

  // ── Por dentro ─────────────────────────────────────────────────────────────

  private fotoDelLienzo(): Foto {
    const api = this.api as ExcalidrawImperativeAPI;
    const vivos = api.getSceneElementsIncludingDeleted();
    // Excalidraw ya desmontado (su escena, vacía, cuando Excalidraw avisó de
    // una con cosas): lo último que avisó. Una pizarra vaciada a mano no cuenta:
    // lo borrado sigue en la escena (`IncludingDeleted`)
    const ultimo = vivos.length === 0 && this.ultimoAviso?.elementos.length ? this.ultimoAviso : null;
    const elementos = ultimo ? ultimo.elementos : vivos;
    const appState = ultimo ? ultimo.appState : api.getAppState();
    const vista = vistaDe(appState);
    return {
      documento: documentoDe(elementos, appState, api.getFiles()),
      vista,
      dibujo: huellaEscena(elementos, appState),
      vistaTexto: JSON.stringify(vista),
    };
  }

  private programar(ms: number) {
    if (this.temporizador) clearTimeout(this.temporizador);
    this.temporizador = setTimeout(() => {
      this.temporizador = null;
      this.encolar(this.actual);
    }, ms);
  }

  private encolar(id: string) {
    if (!this.cola.includes(id)) this.cola.push(id);
    void this.siguiente();
  }

  private copiaAhora() {
    const api = this.api;
    const p = this.paginas.get(this.actual);
    if (!api || !p) return;
    if (this.copiaRetrasada) clearTimeout(this.copiaRetrasada);
    this.copiaRetrasada = null;
    const foto = this.fotoDelLienzo();
    this.ultimaCopia = Date.now();
    this.huellaCopiada = foto.dibujo;
    this.copiar(this.actual, p, foto);
  }

  /** La copia del navegador de una página (con lo que se envió, si falló la red). */
  private copiar(id: string, p: EstadoPagina, foto: Pick<Foto, "documento" | "vista">) {
    const ocupa = escribirCopia(claveCopia(this.pizarraId, id), {
      version: p.version,
      documento: foto.documento,
      vista: foto.vista,
      hora: Date.now(),
      ...(p.reintento ? { enviado: huellaDocumento(p.reintento.documento) } : {}),
    });
    const fallida = ocupa === null;
    if (fallida !== this.copiaFallida) {
      this.copiaFallida = fallida;
      this.avisar();
    }
    if (ocupa !== null) this.copiaCadaMs = ocupa > COPIA_GRANDE_BYTES ? COPIA_GRANDE_MS : COPIA_CADA_MS;
    this.guardarImagenesNuevas(foto.documento);
  }

  /** AU-13: las imágenes de este dibujo que aún no han subido, al navegador (IndexedDB). */
  private guardarImagenesNuevas(documento: Documento) {
    const api = this.api;
    if (!api) return;
    const files = api.getFiles();
    for (const id of imagenesDe(documento)) {
      if (this.imagenesSubidas.has(id) || this.imagenesEnNavegador.has(id) || !files[id]) continue;
      this.imagenesEnNavegador.add(id);
      void guardarPendiente(this.pizarraId, files[id]).then((ok) => {
        if (!ok) this.imagenesEnNavegador.delete(id);
      });
    }
  }

  private copiarSiCambio(dibujo: string) {
    if (dibujo === this.huellaCopiada) return;
    const espera = this.copiaCadaMs - (Date.now() - this.ultimaCopia);
    if (espera <= 0) this.copiaAhora();
    else if (!this.copiaRetrasada) this.copiaRetrasada = setTimeout(() => this.copiaAhora(), espera);
  }

  private async subirImagen(archivo: BinaryFileData) {
    const bytes = await (await fetch(archivo.dataURL)).blob(); // dataURL local: no sale a la red
    const tipo = await tipoParaSubirImagen(archivo.mimeType, bytes);
    const respuesta = await fetch(`/api/pizarras/${this.pizarraId}/imagenes`, {
      method: "POST",
      headers: { "content-type": tipo, "x-imagen-id": archivo.id },
      body: bytes,
      signal: AbortSignal.timeout(TIEMPO_MAX_IMAGEN_MS),
    });
    if (!respuesta.ok) throw new Error(`La imagen no se pudo subir (${respuesta.status})`);
    this.imagenesEnNavegador.delete(archivo.id);
    void quitarPendiente(this.pizarraId, archivo.id);
  }

  /** La cola: una página cada vez, con la foto de su momento. */
  private async siguiente() {
    const api = this.api;
    if (!api || this.enCurso || this.parado || this.reintento) return;
    const id = this.cola.shift();
    if (id === undefined) return;
    const p = this.paginas.get(id);
    if (!p || p.borrada || p.conflicto || (!p.sucia && !p.vistaSucia)) {
      this.avisar();
      void this.siguiente();
      return;
    }
    // la foto se toma AHORA: de la escena si está a la vista, de lo guardado al
    // dejarla si no. Tras un fallo de red, primero la MISMA que se envió.
    const foto = p.reintento ?? (id === this.actual ? this.fotoDelLienzo() : p.foto);
    if (!foto) {
      p.sucia = false;
      p.vistaSucia = false;
      void this.siguiente();
      return;
    }
    this.enCurso = id;
    this.avisar();
    try {
      if (p.sucia || foto.dibujo !== p.dibujo) {
        // 1. Las imágenes nuevas, antes que el dibujo que las usa.
        const files = api.getFiles();
        for (const imagen of imagenesDe(foto.documento)) {
          if (this.imagenesSubidas.has(imagen)) continue;
          const archivo = files[imagen];
          if (!archivo) continue; // aún cargándose
          await this.subirImagen(archivo);
          this.imagenesSubidas.add(imagen);
        }
        // 2. El dibujo de ESTA página.
        const numero = numeroPeticion();
        p.reintento = foto; // hasta saber que llegó
        const respuesta = await fetch(`/api/pizarras/${this.pizarraId}/paginas/${id}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: p.version, documento: foto.documento, vista: foto.vista }),
          signal: AbortSignal.timeout(TIEMPO_MAX_MS),
        });
        if (await this.malaRespuesta(respuesta, id, p)) {
          p.reintento = null;
          return;
        }
        const r = (await respuesta.json()) as { version: number; paginas: PaginaResumen[]; esPrimera: boolean };
        p.reintento = null;
        p.version = r.version;
        p.dibujo = foto.dibujo;
        p.vistaTexto = foto.vistaTexto;
        if (r.paginas.length) this.avisos.alPaginas(r.paginas, numero);
        if (r.esPrimera) void this.miniatura(false);
      } else {
        // Solo la vista: sin subir la versión.
        const respuesta = await fetch(`/api/pizarras/${this.pizarraId}/paginas/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vista: foto.vista }),
          signal: AbortSignal.timeout(TIEMPO_MAX_MS),
        });
        if (await this.malaRespuesta(respuesta, id, p)) return;
        p.vistaTexto = foto.vistaTexto;
      }
      this.sinConexion = false;
      this.quitarError(id);

      // ¿Cambió algo MIENTRAS se guardaba? (en vivo si sigue a la vista; si
      // no, su foto de cuando se dejó, que puede ser más nueva que esta)
      const ahora = id === this.actual ? this.fotoDelLienzo() : p.foto;
      const quedaDibujo = !!ahora && ahora.dibujo !== p.dibujo;
      const quedaVista = !!ahora && ahora.vistaTexto !== p.vistaTexto;
      p.sucia = quedaDibujo;
      p.vistaSucia = !quedaDibujo && quedaVista;
      if (quedaDibujo || quedaVista) {
        if (id === this.actual) {
          if (quedaDibujo) this.copiaAhora(); // la copia, con la versión nueva
          this.programar(ESPERA_MS);
        } else {
          if (quedaDibujo && ahora) this.copiar(id, p, ahora);
          if (!this.cola.includes(id)) this.cola.push(id);
        }
      } else {
        if (id !== this.actual) p.foto = null;
        else {
          if (this.copiaRetrasada) clearTimeout(this.copiaRetrasada);
          this.copiaRetrasada = null;
          this.huellaCopiada = null;
        }
        borrarCopia(claveCopia(this.pizarraId, id));
      }
    } catch (error) {
      console.warn("[guardado]", error);
      if (error instanceof ErrorServidor) {
        // AU-12: el servidor contestó que no. No es la red: esta página se
        // reintenta dentro de un rato con una foto NUEVA (quizá ya sin lo que
        // falló), y las demás siguen guardándose
        p.reintento = null;
        this.ponerError(id);
        return;
      }
      this.sinConexion = true;
      // la copia, al día y diciendo qué se envió (por si sí llegó y se cierra ya)
      if (p.reintento) {
        const ultima = id === this.actual ? this.fotoDelLienzo() : (p.foto ?? p.reintento);
        this.copiar(id, p, ultima);
      }
      if (!this.cola.includes(id)) this.cola.unshift(id);
      this.reintento = setTimeout(() => {
        this.reintento = null;
        void this.siguiente();
      }, REINTENTO_MS);
    } finally {
      this.enCurso = null;
      this.avisar();
      if (!this.reintento) void this.siguiente();
    }
  }

  /** 409, 404 y 410: `true` si hay que dejar esta página (ya se ha avisado). */
  private async malaRespuesta(respuesta: Response, id: string, p: EstadoPagina) {
    if (respuesta.status === 409) {
      p.conflicto = true; // otra pestaña se adelantó con ESTA página: no se pisa
      this.avisar();
      return true;
    }
    if (respuesta.status === 404) {
      this.parado = "papelera"; // tirada a la papelera (desde otra pestaña)
      this.empezarAMirarPapelera();
      this.avisar();
      return true;
    }
    if (respuesta.status === 410) {
      p.borrada = true; // ESTA página se borró en otra pestaña
      this.avisos.alBorradaFuera(id);
      this.avisar();
      return true;
    }
    if (!respuesta.ok) throw new ErrorServidor(`No se pudo guardar (${respuesta.status})`);
    return false;
  }

  /** AU-12: una página que el servidor rechazó: se reintenta ella sola dentro de un rato. */
  private ponerError(id: string) {
    const antes = this.errores.get(id);
    if (antes) clearTimeout(antes);
    this.errores.set(
      id,
      setTimeout(() => {
        this.errores.delete(id);
        this.encolar(id);
      }, REINTENTO_MS),
    );
    this.avisar();
  }

  private quitarError(id: string) {
    const reloj = this.errores.get(id);
    if (reloj === undefined) return;
    clearTimeout(reloj);
    this.errores.delete(id);
  }

  /**
   * AU-29: en la papelera, se mira cada rato si la han restaurado; si sí, se
   * vuelve a guardar lo que se hizo mientras (antes se quedaba parada para siempre).
   */
  private empezarAMirarPapelera() {
    if (this.mirarPapelera) return;
    this.mirarPapelera = setInterval(async () => {
      try {
        const r = await fetch(`/api/pizarras/${this.pizarraId}/paginas`, { cache: "no-store", signal: AbortSignal.timeout(TIEMPO_MAX_MS) });
        if (!r.ok || this.parado !== "papelera") return;
      } catch {
        return;
      }
      if (this.mirarPapelera) clearInterval(this.mirarPapelera);
      this.mirarPapelera = null;
      this.parado = false;
      const actual = this.paginas.get(this.actual);
      if (actual?.sucia) this.programar(0);
      for (const [id, p] of this.paginas) if (id !== this.actual && p.sucia) this.encolar(id);
      this.avisar();
    }, MIRAR_PAPELERA_MS);
  }

  private avisar() {
    let estado: EstadoGuardado;
    const actual = this.paginas.get(this.actual);
    if (this.parado) estado = this.parado;
    else if ([...this.paginas.values()].some((p) => p.conflicto)) estado = "conflicto";
    else if (actual?.borrada) estado = "borrada";
    else if (this.sinConexion && this.copiaFallida) estado = "sin-copia";
    else if (this.sinConexion) estado = "sin-conexion";
    else if (this.errores.size) estado = "error";
    else if (this.enCurso) estado = "guardando";
    // solo cuenta el DIBUJO sin subir: moverse por la pizarra no es «Guardando…»
    else if ([...this.paginas.values()].some((p) => p.sucia && !p.borrada)) estado = "pendiente";
    else estado = "guardado";
    if (estado !== this.estadoAvisado) {
      this.estadoAvisado = estado;
      this.avisos.alEstado(estado);
    }
  }

  /**
   * La miniatura de la tarjeta del panel: SIEMPRE de la primera página, esté o
   * no a la vista. Como mucho cada 20 s, salvo al salir. Se borra solo si la
   * primera página está vacía. No es crítica: si falla, se avisa en consola.
   */
  async miniatura(forzar: boolean) {
    const api = this.api;
    const primera = this.avisos.primera();
    if (!api || !primera || this.parado) return;
    let elementos: readonly ExcalidrawElement[];
    let fondo: string;
    if (primera === this.actual) {
      elementos = api.getSceneElements();
      fondo = api.getAppState().viewBackgroundColor;
    } else {
      const dibujo = this.avisos.dibujoDe(primera);
      if (!dibujo) return;
      elementos = dibujo.elementos;
      fondo = dibujo.fondo;
    }
    const clave = `${primera}:${hashElementsVersion(elementos)}:${fondo}`;
    if (clave === this.claveMiniatura) return;
    if (!forzar && Date.now() - this.ultimaMiniatura < MINIATURA_CADA_MS) return;
    this.ultimaMiniatura = Date.now();
    try {
      const direccion = `/api/pizarras/${this.pizarraId}/miniatura`;
      if (elementos.length === 0) {
        await fetch(direccion, { method: "DELETE" });
      } else {
        const imagen = await exportToBlob({
          elements: elementos,
          appState: { exportBackground: true, exportWithDarkMode: false, viewBackgroundColor: fondo },
          files: api.getFiles(),
          maxWidthOrHeight: MINIATURA_PX,
          mimeType: "image/png",
          exportPadding: 16,
        });
        const respuesta = await fetch(direccion, { method: "POST", headers: { "content-type": "image/png" }, body: imagen });
        if (!respuesta.ok) throw new Error(`La miniatura no se pudo subir (${respuesta.status})`);
      }
      this.claveMiniatura = clave;
    } catch (error) {
      console.warn("[miniatura]", error);
    }
  }
}
