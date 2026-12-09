import { test } from "node:test";
import assert from "node:assert/strict";

import { camposOcultos, accionFormulario, rangoDe } from "../sii/portal";

/*
 * La lectura de los formularios del SII.
 *
 * No hace falta base ni red: es análisis de HTML. Y hace falta probarlo, porque el
 * HTML del SII no es consistente consigo mismo —comillas simples, dobles y ninguna,
 * atributos en cualquier orden, mayúsculas mezcladas— y un campo oculto que se
 * pierde no da error: el paso siguiente contesta una página en blanco.
 */

test("lee los campos ocultos, escritos como vengan", () => {
  const c = camposOcultos(`
    <form action="/cvc_cgi/dte/of_confirma_folio" method="post">
      <input type="hidden" name="RUT_EMP" value="77961757">
      <input NAME='DV_EMP' TYPE='HIDDEN' VALUE='2'>
      <input value=46 name=COD_DOCTO type=hidden>
      <input type="hidden" name="VACIO" value="">
      <input type="text" name="CANTIDAD" value="50">
      <input type="submit" value="Continuar">
    </form>`);
  assert.equal(c.get("RUT_EMP"), "77961757");
  assert.equal(c.get("DV_EMP"), "2");
  assert.equal(c.get("COD_DOCTO"), "46");
  assert.equal(c.get("VACIO"), "");
  assert.equal(c.get("CANTIDAD"), null, "CANTIDAD no es oculto y no debería venir");
  assert.equal([...c.keys()].length, 4);
});

test("un campo oculto con tilde se conserva tal cual", () => {
  // Las páginas vienen en ISO-8859-1 y se leen como latin1: si el valor cambia,
  // el formulario siguiente lo rechaza sin decir por qué.
  const c = camposOcultos('<input type="hidden" name="GLOSA" value="Facturación Electrónica">');
  assert.equal(c.get("GLOSA"), "Facturación Electrónica");
});

test("saca la acción del formulario", () => {
  assert.equal(
    accionFormulario('<html><form method="POST" action="/cvc_cgi/dte/of_genera_folio">'),
    "/cvc_cgi/dte/of_genera_folio",
  );
  assert.equal(accionFormulario("<html>sin formulario</html>"), "");
});

test("el rango sale de los campos ocultos cuando están", () => {
  const r = rangoDe(`
    <input type="hidden" name="FOLIO_INI" value="101">
    <input type="hidden" name="FOLIO_FIN" value="150">
    <input type="hidden" name="FECHA" value="2026-12-09">`);
  assert.deepEqual(r, { desde: 101, hasta: 150, fecha: "2026-12-09" });
});

test("y del texto cuando el SII solo lo escribe", () => {
  const r = rangoDe("<p>Se han autorizado los folios <b>desde el 2501 hasta el 2600</b> con fecha 09/12/2026.</p>");
  assert.deepEqual(r, { desde: 2501, hasta: 2600, fecha: "2026-12-09" });
});

test("si no hay rango, no se inventa uno", () => {
  assert.equal(rangoDe("<p>Ud. no tiene autorización para este tipo de documento.</p>"), null);
});
