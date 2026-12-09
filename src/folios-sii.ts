import { verEmisor, certificadoDe, cargarCaf } from "./almacen/emisores";
import { anotar } from "./almacen/db";
import { ErrorDatos, NoExiste } from "./almacen/errores";
import { pedirFolios, descargarCaf, entrar, ErrorPortal, Rango } from "./sii/portal";
import { Certificado } from "./sii/cert";
import { Ambiente } from "./sii/transporte";
import { rutPlano } from "./sii/caf";

/*
 * Pedirle folios al SII y repartirlos.
 *
 * Esto existe para que el certificado no tenga que salir de acá. Antes, cada
 * programa que quisiera pedir folios necesitaba su copia del .pfx; ahora pide por
 * la API y el certificado se queda en un solo lugar, cifrado.
 *
 * La decisión importante de este archivo es `destino`, y está escrita en el código
 * y no en un aviso a propósito.
 */

/**
 * Qué se hace con el rango que el SII acaba de entregar.
 *
 *  guardar   queda en DTEConnect y lo usa su emisión. El XML no se devuelve.
 *  entregar  se devuelve el XML al que lo pidió y DTEConnect no se lo queda.
 *
 * Nunca las dos. Un rango cargado en dos sistemas es la receta exacta para que los
 * dos entreguen el mismo folio, y un folio repetido ante el SII no se arregla
 * después: hay que anular documentos ya emitidos. Por eso `guardar` no devuelve el
 * archivo, en vez de devolverlo con una advertencia que nadie lee.
 */
export type Destino = "guardar" | "entregar";

export interface FoliosPedidos {
  rut: string;
  tipo: number;
  desde: number;
  hasta: number;
  cantidad: number;
  fecha: string;
  destino: Destino;
  /** El CAF, solo cuando el destino es `entregar`. */
  xml?: string;
}

/*
 * El portal, reemplazable para las pruebas.
 *
 * Lo que hay que poder probar sin el SII es el reparto: que `guardar` guarde y no
 * devuelva el archivo, y que `entregar` lo devuelva y no guarde nada. Es la regla
 * que evita folios repetidos, y una regla así no se deja sin prueba porque el
 * sistema del otro lado sea difícil de alcanzar.
 */
export interface Portal {
  pedir: (cert: Certificado, amb: Ambiente, rut: string, tipo: number, cantidad: number)
    => Promise<{ rango: Rango; xml: string }>;
  bajar: (cert: Certificado, amb: Ambiente, rut: string, rango: Rango) => Promise<string>;
}

const REAL: Portal = {
  pedir: pedirFolios,
  bajar: async (cert, amb, rut, rango) => descargarCaf(
    await entrar(cert, amb, `https://${amb === "produccion" ? "palena" : "maullin"}.sii.cl/cvc_cgi/dte/of_solicita_folios_dcto`),
    rut, rango,
  ),
};

/*
 * Un emisor a la vez.
 *
 * Dos peticiones simultáneas para el mismo RUT serían dos solicitudes al SII, y la
 * segunda se llevaría un rango que nadie pidió a conciencia. El SII no las frena:
 * las atiende las dos.
 */
const enCurso = new Map<string, Promise<unknown>>();

/**
 * Deja en la bitácora la página con la que el SII cortó el paso.
 *
 * Detrás de DTE_PORTAL_DEBUG porque esas páginas llevan el RUT y los rangos: sirven
 * el día que algo se rompe y no hacen falta el resto del tiempo.
 */
async function anotarFalla(e: unknown, emisor: string, quien: string): Promise<void> {
  if (!(e instanceof ErrorPortal) || process.env.DTE_PORTAL_DEBUG !== "1") return;
  await anotar("portal.falla", {
    app: quien, emisor, ok: false,
    detalle: `${e.paso}: ${e.message}\n${e.pagina.slice(0, 3500)}`,
  }).catch(() => undefined);
}

async function unoALaVez<T>(rut: string, trabajo: () => Promise<T>): Promise<T> {
  while (enCurso.has(rut)) await enCurso.get(rut)!.catch(() => undefined);
  const p = trabajo();
  enCurso.set(rut, p);
  try { return await p; } finally { enCurso.delete(rut); }
}

async function listo(rut: string) {
  const r = rutPlano(rut);
  const e = await verEmisor(r);
  if (!e) throw new NoExiste(`No hay un emisor con RUT ${r}.`);
  const cert = await certificadoDe(r); // lanza si falta o está vencido
  return { r, e, cert };
}

/** Pide folios nuevos. El SII asigna el rango; acá solo se dice cuántos. */
export async function pedir(
  rut: string, tipo: number, cantidad: number, destino: Destino, quien: string,
  portal: Portal = REAL,
): Promise<FoliosPedidos> {
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 10000) {
    throw new ErrorDatos("La cantidad de folios debe ser un número entre 1 y 10000.");
  }
  const { r, e, cert } = await listo(rut);

  return unoALaVez(r, async () => {
    const { rango, xml } = await portal.pedir(cert, e.ambiente, r, tipo, cantidad)
      .catch(async (x) => { await anotarFalla(x, r, quien); throw x; });
    return repartir(r, rango, xml, destino, quien, "folios.pedir");
  });
}

/**
 * Baja un rango que el SII ya autorizó antes.
 *
 * Sirve para traerse a DTEConnect un CAF que se pidió por el sitio del SII, sin
 * tener que buscar el archivo: el SII los vuelve a entregar con estos datos.
 */
export async function descargar(
  rut: string, rango: Rango, destino: Destino, quien: string, portal: Portal = REAL,
): Promise<FoliosPedidos> {
  const { r, e, cert } = await listo(rut);
  if (!(rango.desde > 0) || rango.hasta < rango.desde) throw new ErrorDatos("El rango de folios no es válido.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rango.fecha)) {
    throw new ErrorDatos("Falta la fecha de autorización del rango, en formato YYYY-MM-DD.");
  }

  return unoALaVez(r, async () => {
    const xml = await portal.bajar(cert, e.ambiente, r, rango)
      .catch(async (x) => { await anotarFalla(x, r, quien); throw x; });
    return repartir(r, rango, xml, destino, quien, "folios.descargar");
  });
}

async function repartir(
  r: string, rango: Rango, xml: string, destino: Destino, quien: string, accion: string,
): Promise<FoliosPedidos> {
  const comun = {
    rut: r, tipo: rango.tipo, desde: rango.desde, hasta: rango.hasta,
    cantidad: rango.hasta - rango.desde + 1, fecha: rango.fecha, destino,
  };

  if (destino === "guardar") {
    // cargarCaf valida que el CAF sea de este RUT y que el rango no se pise con
    // otro ya cargado: la base tiene una restricción de exclusión para eso.
    await cargarCaf(r, Buffer.from(xml, "utf8"));
    await anotar(accion, { app: quien, emisor: r, detalle: `tipo ${rango.tipo}, folios ${rango.desde}-${rango.hasta}, guardado acá` });
    return comun;
  }

  /*
   * Se entrega y no se guarda. Queda en la bitácora igual, y con el rango completo:
   * el día que aparezca un folio repetido, esta línea dice quién se llevó qué.
   */
  await anotar(accion, { app: quien, emisor: r, detalle: `tipo ${rango.tipo}, folios ${rango.desde}-${rango.hasta}, entregado a ${quien}` });
  return { ...comun, xml };
}
