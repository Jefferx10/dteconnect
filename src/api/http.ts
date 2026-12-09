import { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { App, Permiso, appDeCredenciales, appPuede, appPuedeCon } from "../almacen/apps";

/*
 * Un enrutador mínimo sobre el http de Node.
 *
 * Sin framework a propósito: este servicio guarda la firma electrónica de varios
 * contribuyentes, y cada dependencia que se agrega es código de terceros corriendo
 * junto a esas llaves. Lo que hace falta acá —rutas, JSON, autenticación— son unas
 * ochenta líneas.
 */

export class ErrorHttp extends Error {
  constructor(public codigo: number, mensaje: string) { super(mensaje); this.name = "ErrorHttp"; }
}
export const malaPeticion = (m: string) => new ErrorHttp(400, m);
export const noAutorizado = (m = "Usuario o llave inválidos, o la aplicación está desactivada.") => new ErrorHttp(401, m);
export const prohibido = (m: string) => new ErrorHttp(403, m);
export const noEncontrado = (m = "No existe.") => new ErrorHttp(404, m);

export interface Contexto {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  consulta: URLSearchParams;
  cuerpo: any;
  /** La aplicación que llama. Falta en las rutas públicas y en las de administración. */
  app?: App;
}

type Manejador = (c: Contexto) => Promise<unknown>;
/**
 * Quién puede entrar por cada ruta.
 *
 *  publica  nadie necesita credenciales (solo /salud)
 *  app      el usuario de una aplicación: emitir y consultar lo emitido
 *  lectura  usuario de aplicación o admin: consultar emisores
 *  admin    solo el usuario admin: cargar certificados, CAF y crear aplicaciones
 */
type Guardia = "publica" | "app" | "lectura" | "admin";

interface Ruta { metodo: string; partes: string[]; guardia: Guardia; permiso?: Permiso; manejador: Manejador }

const rutas: Ruta[] = [];

/**
 * Registra una ruta.
 *
 * `permiso` solo aplica a las rutas de aplicación: la llave de administración no lo
 * necesita, porque con ella ya se pueden repartir permisos a quien sea.
 */
export function ruta(
  metodo: string, patron: string, guardia: Guardia, manejador: Manejador, permiso?: Permiso,
): void {
  rutas.push({ metodo, partes: patron.split("/").filter(Boolean), guardia, permiso, manejador });
}

function calzar(metodo: string, camino: string): { r: Ruta; params: Record<string, string> } | null {
  const partes = camino.split("/").filter(Boolean);
  for (const r of rutas) {
    if (r.metodo !== metodo || r.partes.length !== partes.length) continue;
    const params: Record<string, string> = {};
    let calza = true;
    for (let i = 0; i < r.partes.length; i++) {
      const p = r.partes[i];
      if (p.startsWith(":")) params[p.slice(1)] = decodeURIComponent(partes[i]);
      else if (p !== partes[i]) { calza = false; break; }
    }
    if (calza) return { r, params };
  }
  return null;
}

const MAX_CUERPO = 4 * 1024 * 1024; // un .pfx o un CAF no pasan de unos pocos KB

async function leerCuerpo(req: IncomingMessage): Promise<any> {
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const t of req) {
    total += t.length;
    if (total > MAX_CUERPO) throw malaPeticion("El cuerpo de la petición es demasiado grande.");
    trozos.push(t as Buffer);
  }
  if (!trozos.length) return {};
  const texto = Buffer.concat(trozos).toString("utf8");
  try { return JSON.parse(texto); } catch { throw malaPeticion("El cuerpo no es JSON válido."); }
}

/** Compara la llave de administración sin filtrar cuánto coincide. */
function esAdmin(usuario: string, llave: string): boolean {
  if (usuario !== "admin") return false;
  const esperada = process.env.DTE_LLAVE_ADMIN || "";
  if (esperada.length < 24) return false; // sin llave configurada, no hay administración
  const a = createHash("sha256").update(llave).digest();
  const b = createHash("sha256").update(esperada).digest();
  return timingSafeEqual(a, b);
}

/*
 * Las credenciales llegan como HTTP Basic: usuario y llave, separados por dos
 * puntos y en base64.
 *
 * Basic y no un encabezado inventado porque lo entiende todo: `curl -u`, cualquier
 * cliente HTTP, cualquier lenguaje. El usuario identifica —se puede escribir en la
 * bitácora y en los errores— y la llave es el secreto. Para administrar, el usuario
 * es `admin` y la llave es DTE_LLAVE_ADMIN.
 *
 * Esto va sobre TLS siempre: en claro, Basic es el usuario y la llave a la vista.
 * Por eso el único puerto que se publica es el del proxy, que habla HTTPS.
 */
function credencialesDe(req: IncomingMessage): { usuario: string; llave: string } {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Basic ")) return { usuario: "", llave: "" };
  const texto = Buffer.from(h.slice(6).trim(), "base64").toString("utf8");
  const corte = texto.indexOf(":");
  if (corte < 0) return { usuario: "", llave: "" };
  return { usuario: texto.slice(0, corte).trim().toLowerCase(), llave: texto.slice(corte + 1).trim() };
}

export async function atender(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || "/", "http://local");
  const inicio = Date.now();

  try {
    const encontrada = calzar(req.method || "GET", url.pathname);
    if (!encontrada) throw noEncontrado(`No existe ${req.method} ${url.pathname}.`);
    const { r, params } = encontrada;

    const c: Contexto = { req, res, params, consulta: url.searchParams, cuerpo: {} };

    const cred = credencialesDe(req);

    if (r.guardia === "admin" && !esAdmin(cred.usuario, cred.llave)) {
      throw noAutorizado("Esta operación requiere el usuario admin y la llave de administración.");
    }
    if (r.guardia === "app" || r.guardia === "lectura") {
      /*
       * "lectura" son las consultas de emisores que sirven tanto a un programa que va
       * a emitir como a la pantalla de administración. Esa pantalla tiene que poder
       * listar emisores antes de que exista ninguna aplicación, porque las
       * aplicaciones se crean ahí mismo; con solo la llave de aplicación se armaba un
       * círculo del que no se salía.
       *
       * Aceptar la llave de administración acá no concede nada nuevo: con ella ya se
       * pueden crear aplicaciones, así que quien la tenga obtiene una llave de
       * aplicación cuando quiera. Negarla sería apariencia de control, no control.
       */
      const app = await appDeCredenciales(cred.usuario, cred.llave);
      if (!app) {
        if (r.guardia !== "lectura" || !esAdmin(cred.usuario, cred.llave)) throw noAutorizado();
        // Administración: no hay aplicación, y las rutas de lectura no la necesitan.
      } else {
        c.app = app;
        if (r.permiso && !appPuede(app, r.permiso)) {
          throw prohibido(`La aplicación ${app.usuario} no tiene el permiso "${r.permiso}".`);
        }
        // Una aplicación limitada no opera con emisores que no son suyos.
        if (params.rut && !appPuedeCon(app, params.rut)) {
          throw prohibido(`La aplicación ${app.nombre} no tiene permitido operar con ese emisor.`);
        }
      }
    }

    if (req.method !== "GET" && req.method !== "DELETE") c.cuerpo = await leerCuerpo(req);

    const salida = await r.manejador(c);
    if (res.writableEnded) return; // el manejador ya respondió por su cuenta
    responder(res, 200, salida ?? { ok: true });
  } catch (e: any) {
    const codigo = e instanceof ErrorHttp ? e.codigo : 500;
    if (codigo >= 500) console.error(`[${req.method} ${url.pathname}]`, e);
    responder(res, codigo, { error: e?.message || "Error interno." });
  } finally {
    if (process.env.DTE_REGISTRO !== "silencio") {
      console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - inicio}ms`);
    }
  }
}

export function responder(res: ServerResponse, codigo: number, cuerpo: unknown): void {
  const texto = JSON.stringify(cuerpo);
  res.writeHead(codigo, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(texto),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(texto);
}

/** Lee un archivo que vino en base64 dentro del JSON. */
export function archivoDe(v: unknown, queEs: string): Buffer {
  const s = String(v || "").replace(/^data:[^,]+,/, "");
  if (!s) throw malaPeticion(`Falta ${queEs}.`);
  const b = Buffer.from(s, "base64");
  if (!b.length) throw malaPeticion(`No se pudo leer ${queEs}: ¿viene en base64?`);
  return b;
}
