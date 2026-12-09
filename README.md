# DTEConnect

Servicio de facturación electrónica. Arma, firma y envía documentos tributarios al
SII, y expone una API propia para que la usen Patiolo y las demás aplicaciones.

El SII certifica **por contribuyente**, no por software: cada emisor pasa su propio
proceso antes de emitir en producción. Hasta entonces, todo va contra `maullin`.

## Puesta en marcha

Antes de nada, el dominio tiene que apuntar a la IP del servidor: Caddy saca el
certificado TLS solo, y si el nombre no resuelve, no lo emite.

```bash
cp ejemplo.env.txt .env

openssl rand -base64 48        # → DTE_LLAVE_MAESTRA
openssl rand -base64 36        # → DTE_LLAVE_ADMIN
openssl rand -hex 24           # → POSTGRES_PASSWORD, y la misma en DATABASE_URL

# completar también DOMINIO y CORREO_TLS
docker compose up -d --build
curl https://TU_DOMINIO/salud
```

Solo el proxy abre puertos al mundo. La API y la base no se publican: se alcanzan
por la red interna del compose.

**Respalda la llave maestra fuera del servidor.** Con ella se cifran los
certificados y los CAF guardados; si se pierde, no hay forma de recuperarlos y hay
que volver a cargarlos todos. Guárdala en otro lugar que los respaldos de la base:
juntos vuelven a ser una sola cosa que robar.

Después, `despliegue/respaldo.sh` en el cron. Lo que respalda no es solo historia:
son los contadores de folios.

## Las tres llaves

| | Para qué | Quién la tiene |
|---|---|---|
| `DTE_LLAVE_MAESTRA` | Cifra certificados y CAF en la base | Solo el servidor, y un respaldo aparte |
| `DTE_LLAVE_ADMIN` | Dar de alta emisores, cargar certificados y CAF | Solo tú, con el usuario `admin` |
| Usuario + llave de aplicación | Emitir y consultar | Patiolo y cada programa, uno distinto |

La llave de una aplicación se muestra **una sola vez**, al crearla o al renovarla.
No se guarda en claro: en la base queda solo su hash.

## Cómo se entra

Usuario y llave en HTTP Basic, siempre sobre TLS:

```bash
# dar de alta una aplicación (usuario admin + DTE_LLAVE_ADMIN)
curl -u admin:$DTE_LLAVE_ADMIN -X POST https://TU_DOMINIO/apps \
  -H "Content-Type: application/json" \
  -d '{"nombre":"Patiolo","usuario":"patiolo"}'
# → { "usuario":"patiolo", "llave":"dte_…", "credencial":"patiolo:dte_…" }

# y desde ahí, esa aplicación
curl -u patiolo:dte_… https://TU_DOMINIO/documentos
```

El usuario identifica y la llave es el secreto. Separarlos permite nombrar una
aplicación en la bitácora o en un error sin decir nada comprometedor, y renovarle
la llave sin que deje de ser la misma aplicación:

```bash
curl -u admin:$DTE_LLAVE_ADMIN -X POST https://TU_DOMINIO/apps/1/llave
```

## Permisos de cada aplicación

| | Qué permite |
|---|---|
| `emitir` | Crear documentos y enviarlos al SII |
| `consultar` | Ver lo emitido, su estado, su XML y su PDF |
| `folios` | Pedirle folios nuevos al SII con el certificado guardado acá |

Una aplicación sin permisos declarados tiene `emitir` y `consultar`: es lo que valía
una llave antes de que existieran los permisos, y así las que ya estaban no dejaron
de funcionar. Los permisos nuevos no se heredan — `folios` hay que darlo.

```bash
curl -u admin:$DTE_LLAVE_ADMIN -X POST https://TU_DOMINIO/apps \
  -H "Content-Type: application/json" \
  -d '{"nombre":"Odoo","usuario":"odoo","permisos":["folios"]}'
```

Esa llave pide folios y no puede emitir nada.

## Folios

Pedirle folios al SII no tiene API: se hace entrando a su sitio con el certificado
digital y llenando formularios. Como el certificado ya vive acá cifrado, lo hace
este servicio y los demás programas piden por la API, sin una copia del `.pfx` cada
uno.

```bash
# pedir folios nuevos: el SII asigna el rango, nosotros decimos cuántos
curl -u odoo:dte_… -X POST https://TU_DOMINIO/emisores/77961757-2/folios \
  -H "Content-Type: application/json" \
  -d '{"tipo":33,"cantidad":50,"destino":"entregar"}'

# traer un rango que el SII ya autorizó antes
curl -u odoo:dte_… -X POST https://TU_DOMINIO/emisores/77961757-2/folios/descargar \
  -H "Content-Type: application/json" \
  -d '{"tipo":33,"desde":101,"hasta":150,"fecha":"2026-12-09","destino":"guardar"}'
```

**`destino` es la decisión importante, y no admite las dos cosas:**

- `guardar` — el rango queda en DTEConnect y lo usa su emisión. El XML **no** se
  devuelve.
- `entregar` — se devuelve el XML al que lo pidió y DTEConnect no se lo queda.

Un mismo rango cargado en dos sistemas hace que los dos entreguen el mismo folio, y
eso ante el SII no se arregla después: hay que anular documentos ya emitidos. Por
eso `guardar` no devuelve el archivo, en vez de devolverlo con una advertencia.

## Qué emite hoy

Facturas (33) y facturas exentas (34). Pedir cualquier otro tipo se rechaza **antes
de tomar un folio**, diciendo por qué: las boletas (39 y 41) necesitan un
`<EnvioBOLETA>` con su reporte de consumo de folios, que todavía no está; las notas
de crédito y débito (56 y 61) están escritas pero nunca se probaron contra el SII.

Ese cerrojo no es burocracia. El `<Documento>` de una boleta se arma perfectamente
bien, así que sin él una boleta tomaba un folio real y recién después se mandaba en
el sobre equivocado — y un folio entregado no vuelve al rango.

## Pruebas

Necesitan una base de pruebas, porque lo que se prueba es cómo se comporta el
servicio con datos reales y no una imitación:

```bash
DATABASE_URL=postgres://dte@localhost/dte_pruebas \
DTE_LLAVE_ADMIN=$(openssl rand -base64 36) \
DTE_LLAVE_MAESTRA=$(openssl rand -base64 48) npm run prueba
```

Borran la tabla de aplicaciones: no se apuntan a producción.

## Qué hay adentro

```
src/sii/          el núcleo: nada de esto depende del servidor ni de la base
  caf.ts          lee el CAF y conserva el bloque <CAF> literal
  ted.ts          el timbre, firmado con la clave del CAF
  cert.ts         abre el .pfx y saca lo que necesita la firma
  firma.ts        XML-DSig como lo pide el SII (C14N exclusiva, SHA1, RSA-SHA1)
  documento.ts    el <Documento> de factura y boleta, con sus totales
  envio.ts        el <EnvioDTE>, la carátula y la conversión a ISO-8859-1
  transporte.ts   semilla, token, subida y consulta de estado
src/almacen/
  cifrado.ts      AES-256-GCM en reposo y llaves de API
```

## Dos reglas que no se pueden romper

1. **Se firman exactamente los bytes que se envían.** El `<DD>` del timbre y el
   bloque `<CAF>` se arman una vez como texto y se incrustan tal cual. Pasarlos por
   un DOM cambia algún byte y la firma deja de validar.
2. **Un folio entregado no vuelve al rango.** Si el envío al SII falla, el folio
   queda **asignado** —no anulado— con el DTE ya firmado guardado, para reenviarlo.
   Anularlo dejaría un hueco en la numeración que el SII después pregunta, y
   reutilizarlo es peor todavía.

## Ambientes

| | Certificación | Producción |
|---|---|---|
| Base | `maullin.sii.cl` | `palena.sii.cl` |
| Folios | CAF de prueba | CAF reales |
| Resolución | número 0 | la del contribuyente |

El mismo código sirve para los dos: cambia la base de la URL y los folios.
