import { request } from "node:https";
import { constants } from "node:crypto";
import { Certificado } from "./cert";
import { rutPlano } from "./caf";
import { Ambiente } from "./transporte";

/*
 * El portal del SII: pedir folios y bajar el CAF.
 *
 * Esto NO es la API de emisión. La emisión habla SOAP con maullin o palena y se
 * autentica con una semilla firmada. Pedir folios no tiene API: se hace entrando al
 * sitio del SII con el certificado digital y llenando los mismos formularios que
 * llenaría una persona. Por eso vive en su propio archivo y no en transporte.ts:
 * son dos conversaciones distintas con el mismo organismo.
 *
 * El certificado va en el handshake TLS, no en el cuerpo. El login devuelve cookies
 * para todo el dominio .sii.cl, y con esas cookies se recorren los formularios.
 *
 * Los formularios del SII llevan campos ocultos que calcula el servidor en cada
 * paso. Acá no se escriben uno por uno: se leen de la página que acaba de llegar y
 * se reenvían tal cual, cambiando solo lo que de verdad decidimos. Es la única
 * forma de que esto siga funcionando cuando el SII agregue un campo — y lo hace.
 */

/** El SII rechaza las peticiones sin User-Agent, sin decir por qué. */
const AGENTE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

const HOST_AUTH: Record<Ambiente, string> = {
  produccion: "herculesr.sii.cl",
  certificacion: "maullin.sii.cl",
};

const HOST_DTE: Record<Ambiente, string> = {
  produccion: "palena.sii.cl",
  certificacion: "maullin.sii.cl",
};

export interface Sesion {
  ambiente: Ambiente;
  cert: Certificado;
  /** Las cookies del portal, por nombre. Valen para todo .sii.cl. */
  galletas: Map<string, string>;
}

interface Respuesta {
  codigo: number;
  cuerpo: string;
  ubicacion: string;
}

/**
 * Una petición al portal, con el certificado en el handshake.
 *
 * Las páginas del SII vienen en ISO-8859-1. Se decodifican como latin1 y no como
 * utf8: en utf8 una "ó" llega rota y, peor, un campo oculto con tilde se reenvía
 * distinto de como vino y el formulario siguiente lo rechaza sin explicar nada.
 */
function pedir(
  s: Sesion, host: string, camino: string,
  cuerpo?: URLSearchParams, timeoutMs = 60000,
): Promise<Respuesta> {
  const datos = cuerpo ? Buffer.from(cuerpo.toString(), "latin1") : null;
  const galletas = [...s.galletas].map(([k, v]) => `${k}=${v}`).join("; ");

  return new Promise((listo, mal) => {
    const req = request({
      host, path: camino, method: datos ? "POST" : "GET",
      key: s.cert.privadaPem,
      cert: s.cert.certPem,
      /*
       * El SII todavía no renegocia como pide OpenSSL 3, y sin esto el handshake se
       * cae con "unsafe legacy renegotiation disabled". No baja el nivel de cifrado
       * ni acepta certificados que no validen: solo tolera esa renegociación.
       */
      secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT,
      headers: {
        "User-Agent": AGENTE,
        ...(galletas ? { Cookie: galletas } : {}),
        ...(datos ? {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": datos.length,
        } : {}),
      },
    }, (res) => {
      const trozos: Buffer[] = [];
      res.on("data", (t) => trozos.push(t));
      res.on("end", () => {
        for (const linea of res.headers["set-cookie"] || []) {
          const [par] = linea.split(";");
          const i = par.indexOf("=");
          if (i > 0) s.galletas.set(par.slice(0, i).trim(), par.slice(i + 1).trim());
        }
        listo({
          codigo: res.statusCode || 0,
          cuerpo: Buffer.concat(trozos).toString("latin1"),
          ubicacion: String(res.headers.location || ""),
        });
      });
    });

    req.setTimeout(timeoutMs, () => req.destroy(new Error(`El SII no respondió en ${timeoutMs / 1000} segundos (${host}${camino}).`)));
    req.on("error", (e) => mal(new Error(`No se pudo llegar al portal del SII (${host}): ${e.message}`)));
    if (datos) req.write(datos);
    req.end();
  });
}

/**
 * Los campos ocultos de la página, para reenviarlos en el paso siguiente.
 *
 * Se leen todos, incluidos los que no conocemos. El SII calcula varios por paso y
 * si falta uno el formulario siguiente contesta una página en blanco, sin error.
 */
export function camposOcultos(html: string): URLSearchParams {
  const fuera = new URLSearchParams();
  const re = /<input\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const attr = m[1];
    if (!/type\s*=\s*["']?hidden["']?/i.test(attr)) continue;
    const nombre = attr.match(/\bname\s*=\s*["']([^"']*)["']/i) || attr.match(/\bname\s*=\s*([^\s>]+)/i);
    if (!nombre) continue;
    const valor = attr.match(/\bvalue\s*=\s*["']([^"']*)["']/i) || attr.match(/\bvalue\s*=\s*([^\s>]+)/i);
    fuera.append(nombre[1], valor ? valor[1] : "");
  }
  return fuera;
}

/** El `action` del formulario, para no tener la URL del paso siguiente escrita acá. */
export function accionFormulario(html: string): string {
  const m = html.match(/<form\b[^>]*\baction\s*=\s*["']([^"']+)["']/i);
  return m ? m[1] : "";
}

/**
 * El SII contesta 200 con una página de error cuando algo no le gusta. Buscar la
 * palabra "error" daría falsos positivos, así que se mira el texto que el portal
 * usa de verdad para avisar.
 */
function reclamoDelSii(html: string): string {
  const m = html.match(/<(?:b|h\d|font|p|td)[^>]*>\s*((?:Ud|Usted|No se|No existe|No puede|Error|Lo sentimos)[^<]{10,200})</i);
  return m ? m[1].replace(/\s+/g, " ").trim() : "";
}

/**
 * Entrar al portal con el certificado.
 *
 * `referencia` es la página a la que se quiere llegar: el SII la usa para redirigir
 * después de autenticar, y de paso deja las cookies de sesión.
 */
export async function entrar(cert: Certificado, ambiente: Ambiente, referencia: string): Promise<Sesion> {
  const s: Sesion = { ambiente, cert, galletas: new Map() };
  const r = await pedir(s, HOST_AUTH[ambiente], "/cgi_AUT2000/CAutInicio.cgi",
    new URLSearchParams({ referencia, requri: referencia }));

  if (r.codigo >= 400) throw new Error(`El portal del SII rechazó el certificado (${r.codigo}).`);
  if (!s.galletas.size) {
    const porque = reclamoDelSii(r.cuerpo);
    throw new Error("El portal del SII no entregó sesión con este certificado."
      + (porque ? ` Dice: "${porque}"` : " Puede que el certificado no esté habilitado para este RUT."));
  }
  return s;
}

export interface Rango {
  tipo: number;
  desde: number;
  hasta: number;
  /** Fecha de autorización, YYYY-MM-DD: la pide la descarga del archivo. */
  fecha: string;
}

const partesRut = (rut: string): { cuerpo: string; dv: string } => {
  const [cuerpo, dv] = rutPlano(rut).split("-");
  return { cuerpo, dv };
};

const hoySii = (): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());

/**
 * Pide folios nuevos. El SII asigna el rango: acá solo se dice cuántos.
 *
 * Son tres formularios encadenados —solicitar, confirmar, generar— y cada uno
 * depende de los campos ocultos del anterior. Se recorren siguiendo el `action` de
 * cada página en vez de con las URL escritas a mano, porque el SII las ha movido.
 */
export async function solicitarFolios(
  s: Sesion, rut: string, tipo: number, cantidad: number,
): Promise<Rango> {
  const { cuerpo: RUT_EMP, dv: DV_EMP } = partesRut(rut);
  const host = HOST_DTE[s.ambiente];
  const base = { RUT_EMP, DV_EMP, COD_DOCTO: String(tipo) };

  // Paso 1: el formulario de solicitud para ese tipo de documento.
  let r = await pedir(s, host, "/cvc_cgi/dte/of_solicita_folios_dcto", new URLSearchParams(base));
  exigirPagina(r, "el formulario de solicitud de folios");

  // Paso 2: confirmar, diciendo cuántos.
  let campos = camposOcultos(r.cuerpo);
  for (const [k, v] of Object.entries({ ...base, FOLIO_INIC: "", CANTIDAD: String(cantidad), AFECTO_IVA: "S", ANOTACION: "N" })) {
    campos.set(k, v);
  }
  r = await pedir(s, host, accionFormulario(r.cuerpo) || "/cvc_cgi/dte/of_confirma_folio", campos);
  exigirPagina(r, "la confirmación de la solicitud");

  // Paso 3: generar. Acá el SII asigna el rango y lo devuelve en la página.
  campos = camposOcultos(r.cuerpo);
  r = await pedir(s, host, accionFormulario(r.cuerpo) || "/cvc_cgi/dte/of_genera_folio", campos);
  exigirPagina(r, "la generación de los folios");

  const rango = rangoDe(r.cuerpo);
  if (!rango) {
    throw new ErrorPortal(
      "El SII no devolvió el rango de folios asignado. "
      + "Puede que el emisor no tenga autorizado ese tipo de documento, o que haya alcanzado su tope de folios.",
      "el rango asignado", r.cuerpo);
  }
  return { tipo, desde: rango.desde, hasta: rango.hasta, fecha: rango.fecha || hoySii() };
}

/**
 * Lee el rango que el SII acaba de asignar.
 *
 * La página lo muestra como texto, no en campos: se buscan los dos números que van
 * detrás de "desde" y "hasta", y los campos ocultos por si vinieran ahí también.
 */
export function rangoDe(html: string): { desde: number; hasta: number; fecha: string } | null {
  const ocultos = camposOcultos(html);
  const oculto = (n: string) => Number(ocultos.get(n) || 0);
  if (oculto("FOLIO_INI") && oculto("FOLIO_FIN")) {
    return { desde: oculto("FOLIO_INI"), hasta: oculto("FOLIO_FIN"), fecha: ocultos.get("FECHA") || "" };
  }
  const texto = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const m = texto.match(/desde\s+(?:el\s+)?(\d+)\s+(?:hasta|al)\s+(?:el\s+)?(\d+)/i);
  if (!m) return null;
  const f = texto.match(/(\d{4})-(\d{2})-(\d{2})/) || texto.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  const fecha = !f ? "" : f[0].includes("/") ? `${f[3]}-${f[2]}-${f[1]}` : f[0];
  return { desde: Number(m[1]), hasta: Number(m[2]), fecha };
}

/**
 * Baja el XML del CAF de un rango ya autorizado.
 *
 * Sirve tanto justo después de solicitarlo como para recuperar uno de antes: el SII
 * guarda los rangos autorizados y los vuelve a entregar con estos mismos datos.
 */
export async function descargarCaf(s: Sesion, rut: string, r: Rango): Promise<string> {
  const { cuerpo: RUT_EMP, dv: DV_EMP } = partesRut(rut);
  const resp = await pedir(s, HOST_DTE[s.ambiente], "/cvc_cgi/dte/of_genera_archivo", new URLSearchParams({
    RUT_EMP, DV_EMP,
    COD_DOCTO: String(r.tipo),
    FOLIO_INI: String(r.desde),
    FOLIO_FIN: String(r.hasta),
    FECHA: r.fecha,
    ACEPTAR: "AQUI",
  }));

  const xml = resp.cuerpo.trim();
  if (!xml.includes("<AUTORIZACION>") || !xml.includes("<CAF")) {
    const porque = reclamoDelSii(resp.cuerpo);
    throw new ErrorPortal("El SII no entregó el archivo del CAF."
      + (porque ? ` Dice: "${porque}"` : ` Respondió ${resp.codigo} con ${xml.length} bytes que no son un CAF.`),
    "la descarga del CAF", resp.cuerpo);
  }
  return xml;
}

/** Hace todo: entra, pide, baja. Es lo que usa la API. */
export async function pedirFolios(
  cert: Certificado, ambiente: Ambiente, rut: string, tipo: number, cantidad: number,
): Promise<{ rango: Rango; xml: string }> {
  const s = await entrar(cert, ambiente, `https://${HOST_DTE[ambiente]}/cvc_cgi/dte/of_solicita_folios_dcto`);
  const rango = await solicitarFolios(s, rut, tipo, cantidad);
  const xml = await descargarCaf(s, rut, rango);
  return { rango, xml };
}

/**
 * Una falla en el portal, con la página que la provocó.
 *
 * El SII no documenta estos formularios y los cambia sin avisar: el día que un paso
 * deje de andar, lo que hace falta para arreglarlo es el HTML que contestó, no el
 * mensaje. Viaja con el error y lo guarda quien sí puede escribir en la base —acá
 * no, porque este directorio no depende de la base ni del servidor, y que siga así
 * es lo que permite probar el núcleo sin levantar nada.
 */
export class ErrorPortal extends Error {
  constructor(mensaje: string, public paso: string, public pagina: string) {
    super(mensaje);
    this.name = "ErrorPortal";
  }
}

function exigirPagina(r: Respuesta, que: string): void {
  const falla = (m: string): never => { throw new ErrorPortal(m, que, r.cuerpo); };
  if (r.codigo >= 400) falla(`El SII respondió ${r.codigo} al pedir ${que}.`);
  const porque = reclamoDelSii(r.cuerpo);
  if (porque) falla(`El SII no dejó seguir en ${que}: "${porque}"`);
  if (r.cuerpo.trim().length < 50) falla(`El SII devolvió una página vacía en ${que}.`);
}
