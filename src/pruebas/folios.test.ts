import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrar, cerrar, consulta } from "../almacen/db";
import { cifrar } from "../almacen/cifrado";
import { foliosDisponibles } from "../almacen/folios";
import { pedir, descargar, Portal } from "../folios-sii";
import { Rango } from "../sii/portal";

/*
 * El reparto de los folios que entrega el SII.
 *
 * Lo que se prueba acá es la regla que evita el peor error posible del sistema: que
 * un mismo rango quede cargado en dos lugares y los dos empiecen a entregar los
 * mismos folios. El SII no avisa de eso; se descubre cuando rechaza un documento
 * por folio repetido, con los anteriores ya emitidos.
 *
 * El portal del SII va reemplazado: lo que importa no es que sepamos llenar sus
 * formularios —eso no se puede probar sin el SII— sino qué hacemos con lo que
 * devuelve.
 */

const RUT = "76086428-5";
const CLAVE = "prueba";

let portal: Portal;
let pedidos: Array<{ rut: string; tipo: number; cantidad: number }> = [];

/** Un CAF con la forma que el servicio espera, con una clave RSA de verdad. */
function cafFalso(tipo: number, desde: number, hasta: number): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  return `<?xml version="1.0"?><AUTORIZACION><CAF version="1.0"><DA>`
    + `<RE>${RUT}</RE><RS>PRUEBA SPA</RS><TD>${tipo}</TD>`
    + `<RNG><D>${desde}</D><H>${hasta}</H></RNG><FA>2026-12-09</FA>`
    + `</DA></CAF><RSASK>${pem}</RSASK></AUTORIZACION>`;
}

before(async () => {
  assert.ok(process.env.DATABASE_URL, "falta DATABASE_URL");
  assert.ok(process.env.DTE_LLAVE_MAESTRA, "falta DTE_LLAVE_MAESTRA");
  await migrar();

  // Un emisor con un certificado que se pueda abrir de verdad: certificadoDe lo
  // descifra y lo parsea antes de llegar al portal, así que uno falso no sirve.
  const dir = mkdtempSync(join(tmpdir(), "dte-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "400",
      "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=Prueba/serialNumber=" + RUT]);
    execFileSync("openssl", ["pkcs12", "-export", "-out", join(dir, "p.pfx"),
      "-inkey", join(dir, "k.pem"), "-in", join(dir, "c.pem"), "-passout", "pass:" + CLAVE]);
    const pfx = readFileSync(join(dir, "p.pfx"));

    await consulta("delete from cafs where emisor_rut = $1", [RUT]);
    await consulta("delete from emisores where rut = $1", [RUT]);
    await consulta(
      `insert into emisores (rut, razon, giro, direccion, comuna, resolucion_fecha, resolucion_numero,
                             ambiente, activo, cert_pfx, cert_clave, cert_titular, cert_vence)
       values ($1,'Prueba SpA','Servicios','Calle 1','Santiago','2024-01-01',80,'certificacion',true,
               $2,$3,'Titular de prueba', now() + interval '365 days')`,
      [RUT, cifrar(pfx), cifrar(Buffer.from(CLAVE, "utf8"))],
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

after(async () => {
  await consulta("delete from cafs where emisor_rut = $1", [RUT]);
  await consulta("delete from emisores where rut = $1", [RUT]);
  await cerrar();
});

function portalQueDevuelve(rango: Rango, xml: string): Portal {
  pedidos = [];
  return {
    pedir: async (_c, _a, rut, tipo, cantidad) => { pedidos.push({ rut, tipo, cantidad }); return { rango, xml }; },
    bajar: async (_c, _a, rut, r) => { pedidos.push({ rut, tipo: r.tipo, cantidad: 0 }); return xml; },
  };
}

const cuantosCafs = async (): Promise<number> =>
  (await consulta<{ n: number }>("select count(*)::int n from cafs where emisor_rut = $1", [RUT]))[0].n;

test('"guardar" carga el CAF acá y no devuelve el archivo', async () => {
  portal = portalQueDevuelve({ tipo: 33, desde: 100, hasta: 149, fecha: "2026-12-09" }, cafFalso(33, 100, 149));
  const r = await pedir(RUT, 33, 50, "guardar", "odoo", portal);

  assert.equal(r.destino, "guardar");
  assert.equal(r.cantidad, 50);
  assert.equal(r.xml, undefined, "guardando no se entrega el archivo: dos copias son folios repetidos");
  assert.equal(await cuantosCafs(), 1);

  const d = (await foliosDisponibles(RUT)).find((x) => x.tipo === 33);
  assert.equal(d?.quedan, 50);
});

test('"entregar" devuelve el archivo y no guarda nada', async () => {
  const antes = await cuantosCafs();
  portal = portalQueDevuelve({ tipo: 33, desde: 500, hasta: 599, fecha: "2026-12-09" }, cafFalso(33, 500, 599));
  const r = await pedir(RUT, 33, 100, "entregar", "odoo", portal);

  assert.equal(r.destino, "entregar");
  assert.match(String(r.xml), /<AUTORIZACION>/);
  assert.equal(await cuantosCafs(), antes, "entregando no se guarda: el rango es del que lo pidió");
});

test("un rango que se pisa con otro ya cargado se rechaza", async () => {
  portal = portalQueDevuelve({ tipo: 33, desde: 120, hasta: 170, fecha: "2026-12-09" }, cafFalso(33, 120, 170));
  await assert.rejects(() => pedir(RUT, 33, 51, "guardar", "odoo", portal), /se pisa con un rango ya cargado/);
});

test("el reparto queda en la bitácora, diga lo que diga el destino", async () => {
  const r = await consulta<{ accion: string; detalle: string }>(
    "select accion, detalle from bitacora where emisor_rut = $1 order by id", [RUT],
  );
  assert.ok(r.some((x) => x.detalle.includes("guardado acá")));
  assert.ok(r.some((x) => x.detalle.includes("entregado a odoo")));
});

test("una cantidad que no sirve se rechaza antes de tocar el SII", async () => {
  portal = portalQueDevuelve({ tipo: 33, desde: 1, hasta: 1, fecha: "2026-12-09" }, cafFalso(33, 1, 1));
  for (const n of [0, -5, 1.5, 99999]) {
    await assert.rejects(() => pedir(RUT, 33, n, "guardar", "odoo", portal), /entre 1 y 10000/);
  }
  assert.equal(pedidos.length, 0, "no se le pidió nada al SII");
});

test("un emisor que no existe no llega al SII", async () => {
  portal = portalQueDevuelve({ tipo: 33, desde: 1, hasta: 1, fecha: "2026-12-09" }, cafFalso(33, 1, 1));
  await assert.rejects(() => pedir("77123456-9", 33, 10, "guardar", "odoo", portal), /No hay un emisor/);
  assert.equal(pedidos.length, 0);
});

test("bajar un rango ya autorizado exige su fecha", async () => {
  portal = portalQueDevuelve({ tipo: 33, desde: 900, hasta: 950, fecha: "" }, cafFalso(33, 900, 950));
  await assert.rejects(
    () => descargar(RUT, { tipo: 33, desde: 900, hasta: 950, fecha: "" }, "entregar", "odoo", portal),
    /fecha de autorización/,
  );
});

test("dos peticiones a la vez no se pisan: el SII atiende una por una", async () => {
  let dentro = 0, simultaneas = 0;
  const lento: Portal = {
    pedir: async (_c, _a, _r, tipo, cantidad) => {
      simultaneas = Math.max(simultaneas, ++dentro);
      await new Promise((ok) => setTimeout(ok, 40));
      dentro--;
      const desde = cantidad === 10 ? 2000 : 3000;
      return { rango: { tipo, desde, hasta: desde + cantidad - 1, fecha: "2026-12-09" }, xml: cafFalso(tipo, desde, desde + cantidad - 1) };
    },
    bajar: async () => "",
  };
  await Promise.all([
    pedir(RUT, 33, 10, "entregar", "odoo", lento),
    pedir(RUT, 33, 20, "entregar", "odoo", lento),
  ]);
  assert.equal(simultaneas, 1, "se le pidieron folios al SII dos veces a la vez");
});
