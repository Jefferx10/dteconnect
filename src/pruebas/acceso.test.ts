import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";

import { migrar, cerrar, consulta } from "../almacen/db";
import { crearApp, renovarLlave } from "../almacen/apps";
import { atender } from "../api/http";
import "../api/rutas"; // registra las rutas

/*
 * El guardia de la API, contra una base de verdad.
 *
 * Necesita DATABASE_URL apuntando a una base de pruebas y DTE_LLAVE_ADMIN. Borra la
 * tabla de aplicaciones, así que no se apunta a producción:
 *
 *   DATABASE_URL=postgres://dte@localhost/dte_pruebas \
 *   DTE_LLAVE_ADMIN=$(openssl rand -base64 36) \
 *   DTE_LLAVE_MAESTRA=$(openssl rand -base64 48) npm run prueba
 */

let servidor: Server;
let base = "";
let llave = "";

const ADMIN = process.env.DTE_LLAVE_ADMIN || "";

const basic = (u: string, l: string) => "Basic " + Buffer.from(`${u}:${l}`).toString("base64");

async function pedir(camino: string, auth?: string, cuerpo?: unknown): Promise<{ codigo: number; cuerpo: any }> {
  const r = await fetch(base + camino, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      ...(cuerpo === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
  return { codigo: r.status, cuerpo: await r.json().catch(() => ({})) };
}

before(async () => {
  assert.ok(process.env.DATABASE_URL, "falta DATABASE_URL");
  assert.ok(ADMIN.length >= 24, "falta DTE_LLAVE_ADMIN");
  await migrar();
  await consulta("delete from apps");
  ({ llave } = await crearApp("Patiolo", "patiolo"));
  servidor = createServer(atender);
  await new Promise<void>((ok) => servidor.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
});

after(async () => { servidor?.close(); await cerrar(); });

test("salud no pide credenciales", async () => {
  assert.equal((await pedir("/salud")).codigo, 200);
});

test("usuario y llave correctos entran", async () => {
  assert.equal((await pedir("/documentos", basic("patiolo", llave))).codigo, 200);
});

test("el usuario no distingue mayúsculas", async () => {
  assert.equal((await pedir("/documentos", basic("PATIOLO", llave))).codigo, 200);
});

test("la llave correcta con otro usuario no entra", async () => {
  assert.equal((await pedir("/documentos", basic("otro", llave))).codigo, 401);
});

test("el usuario correcto con otra llave no entra", async () => {
  assert.equal((await pedir("/documentos", basic("patiolo", "dte_" + "x".repeat(43)))).codigo, 401);
});

test("la llave sola, sin usuario, ya no sirve", async () => {
  assert.equal((await pedir("/documentos", basic("", llave))).codigo, 401);
});

/* El esquema anterior era `Authorization: Bearer <llave>`. Si siguiera sirviendo,
   el usuario no agregaría nada: bastaría la llave, como antes. */
test("el esquema anterior (Bearer) dejó de servir", async () => {
  assert.equal((await pedir("/documentos", "Bearer " + llave)).codigo, 401);
});

test("una aplicación no puede administrar", async () => {
  const r = await pedir("/apps", basic("patiolo", llave));
  assert.equal(r.codigo, 401);
  assert.match(r.cuerpo.error, /administración/);
});

test("admin con su llave sí administra", async () => {
  const r = await pedir("/apps", basic("admin", ADMIN));
  assert.equal(r.codigo, 200);
  assert.equal(r.cuerpo.apps[0].usuario, "patiolo");
});

test("admin con la llave de una aplicación no administra", async () => {
  assert.equal((await pedir("/apps", basic("admin", llave))).codigo, 401);
});

/* Las rutas de lectura aceptan las dos credenciales: la pantalla de administración
   tiene que poder listar emisores antes de que exista ninguna aplicación. */
test("admin puede leer emisores sin ser una aplicación", async () => {
  assert.equal((await pedir("/emisores", basic("admin", ADMIN))).codigo, 200);
});

test("una aplicación desactivada no entra", async () => {
  await consulta("update apps set activo = false where usuario = 'patiolo'");
  assert.equal((await pedir("/documentos", basic("patiolo", llave))).codigo, 401);
  await consulta("update apps set activo = true where usuario = 'patiolo'");
});

test("dos aplicaciones no pueden compartir usuario", async () => {
  await assert.rejects(() => crearApp("Otro", "patiolo"), /Ya existe/);
});

test("el usuario admin está reservado", async () => {
  await assert.rejects(() => crearApp("Falso", "admin"), /reservado/);
});

/* Un usuario con dos puntos partiría la credencial `usuario:llave` en el lugar
   equivocado y dejaría a esa aplicación sin poder entrar. */
test("un usuario con dos puntos se rechaza al crearlo", async () => {
  await assert.rejects(() => crearApp("Malo", "pat:iolo"), /usuario debe tener/);
});

test("renovar la llave conserva el usuario y bota la anterior", async () => {
  const id = (await consulta<{ id: string }>("select id from apps where usuario = 'patiolo'"))[0].id;
  const nueva = await renovarLlave(String(id));
  assert.equal(nueva.usuario, "patiolo");
  assert.equal((await pedir("/documentos", basic("patiolo", llave))).codigo, 401);
  assert.equal((await pedir("/documentos", basic("patiolo", nueva.llave))).codigo, 200);
  llave = nueva.llave;
});

/*
 * Los permisos.
 *
 * El caso que importa es el de Odoo: una llave que pueda pedir folios y que NO
 * pueda emitir. Si emitir no estuviera detrás de un permiso, cualquier programa con
 * llave podría emitir documentos tributarios a nombre de cualquiera de los emisores
 * cargados, que es exactamente lo que se quería evitar al separar el servicio.
 */
test("una llave sin permisos declarados conserva los de antes", async () => {
  // Patiolo se creó antes de que existiera la columna: tiene la lista vacía y
  // sigue pudiendo emitir y consultar. Si vacío significara "ninguno", el día que
  // se agregó esta columna Patiolo habría dejado de facturar.
  const r = await pedir("/documentos", basic("patiolo", llave), { tipo: 33 });
  assert.notEqual(r.codigo, 403, JSON.stringify(r.cuerpo));
  assert.equal(r.codigo, 400, "debería quejarse del emisor que falta, no del permiso");
});

test("pero no hereda los permisos nuevos: pedir folios hay que darlo", async () => {
  const r = await pedir("/emisores/76086428-5/folios", basic("patiolo", llave), { tipo: 33, cantidad: 10 });
  assert.equal(r.codigo, 403);
  assert.match(r.cuerpo.error, /permiso "folios"/);
});

test("una llave solo para folios no puede emitir", async () => {
  const { llave: lo } = await crearApp("Odoo", "odoo", [], ["folios"]);
  const r = await pedir("/documentos", basic("odoo", lo), { emisor: "76086428-5", lineas: [] });
  assert.equal(r.codigo, 403);
  assert.match(r.cuerpo.error, /permiso "emitir"/);
});

test("y tampoco consultar lo que otros emitieron", async () => {
  const lo = (await consulta<{ id: string }>("select id from apps where usuario = 'odoo'"))[0];
  const nueva = await renovarLlave(String(lo.id));
  const r = await pedir("/documentos", basic("odoo", nueva.llave));
  assert.equal(r.codigo, 403);
  assert.match(r.cuerpo.error, /permiso "consultar"/);
});

test("sí puede pedir folios: pasa el guardia y falla por otra cosa", async () => {
  const lo = (await consulta<{ id: string }>("select id from apps where usuario = 'odoo'"))[0];
  const nueva = await renovarLlave(String(lo.id));
  const r = await pedir("/emisores/77999999-9/folios", basic("odoo", nueva.llave), { tipo: 33, cantidad: 10 });
  assert.notEqual(r.codigo, 401);
  assert.notEqual(r.codigo, 403);
  assert.equal(r.codigo, 404, "el permiso está; lo que falta es el emisor");
});

test("un permiso inventado se rechaza al crear la aplicación", async () => {
  await assert.rejects(() => crearApp("Mala", "mala", [], ["emitirtodo"]), /no existe/);
});
