import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { migrar, cerrar, consulta } from "../almacen/db";
import { emitir } from "../emision";

/*
 * El cerrojo de tipos: lo que el servicio no sabe emitir se rechaza antes de tomar
 * un folio.
 *
 * Importa porque un folio entregado no vuelve al rango. Si una boleta llegara a
 * tomar folio y recién después fallara al mandarse en el sobre equivocado, el folio
 * quedaría gastado y el hueco habría que explicárselo al SII.
 *
 * Mismas variables de entorno que acceso.test.ts.
 */

const RUT = "76086428-5";

const peticion = (tipo: unknown) => ({
  emisor: RUT, tipo: tipo as number,
  receptor: { rut: "77123456-9", razon: "Cliente SpA", giro: "Comercio", direccion: "Calle 2", comuna: "Santiago" },
  lineas: [{ nombre: "Servicio", cantidad: 1, precio: 10000 }],
  fecha: "2026-12-04",
});

const foliosUsados = async (): Promise<number> =>
  (await consulta<{ n: number }>("select count(*)::int n from folios"))[0]?.n ?? 0;

let antes = 0;

before(async () => {
  assert.ok(process.env.DATABASE_URL, "falta DATABASE_URL");
  await migrar();
  // Un emisor con certificado "cargado": a verEmisor le basta cert_titular. No
  // sirve para firmar nada, y da lo mismo, porque la prueba es que no se llega ahí.
  await consulta("delete from emisores where rut = $1", [RUT]);
  await consulta(
    `insert into emisores (rut, razon, giro, direccion, comuna, resolucion_fecha, resolucion_numero,
                           ambiente, activo, cert_titular, cert_vence)
     values ($1,'Prueba SpA','Servicios','Calle 1','Santiago','2024-01-01',80,'certificacion',true,
             'Titular de prueba', now() + interval '365 days')`, [RUT],
  );
  antes = await foliosUsados();
});

after(async () => {
  await consulta("delete from emisores where rut = $1", [RUT]);
  await cerrar();
});

for (const [tipo, razon] of [[39, /boleta/i], [41, /boleta/i],
  [56, /notas? de débito/i], [61, /notas? de crédito/i]] as [number, RegExp][]) {
  test(`el tipo ${tipo} se rechaza diciendo por qué`, async () => {
    await assert.rejects(() => emitir("prueba", peticion(tipo)), (e: any) => {
      assert.equal(e.constructor.name, "ErrorDatos", `salió como ${e.constructor.name}: ${e.message}`);
      assert.match(e.message, razon);
      return true;
    });
  });
}

test("un tipo inventado se rechaza nombrando los que sí se emiten", async () => {
  await assert.rejects(() => emitir("prueba", peticion(999)), /facturas \(33\)/);
});

test("sin tipo se rechaza", async () => {
  await assert.rejects(() => emitir("prueba", peticion(undefined)), /desconocido/);
});

test("el 33 pasa el cerrojo y falla más adelante, no acá", async () => {
  await assert.rejects(() => emitir("prueba", peticion(33)), (e: any) => {
    assert.doesNotMatch(e.message, /todavía no emite|desconocido/);
    return true;
  });
});

test("ninguno de esos rechazos gastó un folio", async () => {
  assert.equal(await foliosUsados(), antes);
});
