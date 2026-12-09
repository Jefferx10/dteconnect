import { consulta } from "./db";
import { nuevaLlaveApi, hashLlaveApi, llaveApiCalza } from "./cifrado";
import { rutPlano } from "../sii/caf";
import { ErrorDatos, NoExiste } from "./errores";

/*
 * Las aplicaciones que consumen el servicio: Patiolo y las que vengan.
 *
 * Cada una entra con un usuario y una llave. El secreto sigue siendo la llave —de
 * ella se guarda solo el hash, y si la base se filtra no se puede entrar con lo que
 * hay dentro—; el usuario es la identidad, y por eso se puede escribir en la
 * bitácora, en un error o en un correo sin comprometer nada. También sirve para
 * cambiarle la llave a una aplicación sin que deje de ser la misma aplicación.
 *
 * La llave se muestra **una sola vez**, al crearla o al renovarla: después no existe
 * en ninguna parte.
 *
 * Una aplicación puede quedar limitada a ciertos emisores. Vacío significa todos,
 * que es lo razonable cuando el dueño del servicio es el mismo de las aplicaciones.
 */

/*
 * Lo que una aplicación puede hacer.
 *
 * `emitir` y `consultar` son lo que siempre pudo cualquier llave. `folios` no: pedir
 * folios consume rangos reales del SII, y un rango entregado no se devuelve, así que
 * no puede venir incluido por el solo hecho de tener llave.
 */
export const PERMISOS = ["emitir", "consultar", "folios"] as const;
export type Permiso = (typeof PERMISOS)[number];

/** Lo que vale una llave sin permisos declarados: lo de antes, y nada nuevo. */
const HEREDADOS: Permiso[] = ["emitir", "consultar"];

export interface App {
  id: string;
  usuario: string;
  nombre: string;
  emisores: string[];
  permisos: Permiso[];
  activo: boolean;
  creado: number;
  ultimoUso: number | null;
}

/**
 * ¿Esta aplicación puede hacer esto?
 *
 * Una lista vacía no es "ningún permiso" sino "los de antes": si significara
 * ninguno, el día que se agregó esta columna Patiolo habría dejado de emitir. Lo que
 * no hereda nadie son los permisos nuevos — para esos hay que decirlo.
 */
export const appPuede = (app: App, permiso: Permiso): boolean =>
  (app.permisos.length ? app.permisos : HEREDADOS).includes(permiso);

const CAMPOS = "id, usuario, nombre, emisores, permisos, activo, creado, ultimo_uso";

const aApp = (f: any): App => ({
  id: String(f.id), usuario: f.usuario, nombre: f.nombre, emisores: f.emisores || [],
  permisos: (f.permisos || []) as Permiso[], activo: f.activo,
  creado: new Date(f.creado).getTime(),
  ultimoUso: f.ultimo_uso ? new Date(f.ultimo_uso).getTime() : null,
});

/**
 * El usuario va acotado a propósito: minúsculas, números, guion y guion bajo.
 *
 * Viaja dentro de una credencial `usuario:llave`, así que un usuario con dos puntos
 * partiría la credencial en el lugar equivocado. Prohibirlo acá es más barato que
 * descubrirlo el día que alguien no puede entrar.
 */
const USUARIO_OK = /^[a-z0-9][a-z0-9_-]{2,31}$/;

export async function listarApps(): Promise<App[]> {
  return (await consulta(`select ${CAMPOS} from apps order by usuario`)).map(aApp);
}

/** Crea una aplicación y devuelve su llave. Es la única vez que se puede ver. */
export async function crearApp(
  nombre: string, usuario: string, emisores: string[] = [], permisos: string[] = [],
): Promise<{ app: App; llave: string }> {
  if (!nombre.trim()) throw new ErrorDatos("Falta el nombre de la aplicación.");
  const u = String(usuario || "").trim().toLowerCase();
  if (!USUARIO_OK.test(u)) {
    throw new ErrorDatos(
      "El usuario debe tener entre 3 y 32 caracteres: minúsculas, números, guion o guion bajo, empezando por letra o número.");
  }
  if (u === "admin") throw new ErrorDatos('El usuario "admin" está reservado para la llave de administración.');
  const malo = permisos.find((x) => !PERMISOS.includes(x as Permiso));
  if (malo) throw new ErrorDatos(`El permiso "${malo}" no existe. Son: ${PERMISOS.join(", ")}.`);

  const llave = nuevaLlaveApi();
  const r = await consulta(
    `insert into apps (nombre, usuario, llave_hash, emisores, permisos) values ($1,$2,$3,$4,$5)
     on conflict do nothing
     returning ${CAMPOS}`,
    [nombre.trim().slice(0, 80), u, hashLlaveApi(llave), emisores.map(rutPlano), permisos],
  );
  if (!r.length) throw new ErrorDatos(`Ya existe una aplicación con el usuario "${u}".`);
  return { app: aApp(r[0]), llave };
}

/**
 * Cambia la llave de una aplicación. La anterior deja de servir al instante.
 *
 * El usuario no cambia: es justamente lo que permite renovar la llave sin tocar
 * nada más en el programa que la usa.
 */
export async function renovarLlave(id: string): Promise<{ usuario: string; llave: string }> {
  const llave = nuevaLlaveApi();
  const r = await consulta(
    "update apps set llave_hash = $2 where id = $1 returning usuario", [id, hashLlaveApi(llave)],
  );
  if (!r.length) throw new NoExiste("Esa aplicación no existe.");
  return { usuario: r[0].usuario, llave };
}

export async function activarApp(id: string, activo: boolean): Promise<void> {
  const r = await consulta("update apps set activo = $2 where id = $1 returning id", [id, activo]);
  if (!r.length) throw new NoExiste("Esa aplicación no existe.");
}

/**
 * Reconoce un par usuario + llave.
 *
 * Primero el usuario, que es un índice único, y después la llave comparada en
 * tiempo constante contra el hash guardado: lo que se mide desde fuera no dice
 * cuánto de la llave se acertó.
 *
 * Lo que sí distingue un extraño es si un usuario existe o no, por lo que tarda la
 * consulta. Se acepta: los usuarios de este servicio los reparte su dueño uno por
 * uno, no se registran solos, y saber que "patiolo" existe no acerca a nadie a la
 * llave.
 */
export async function appDeCredenciales(usuario: string, llave: string): Promise<App | null> {
  const u = String(usuario || "").trim().toLowerCase();
  if (!u || !llave || !llave.startsWith("dte_")) return null;
  const r = await consulta(
    `select ${CAMPOS}, llave_hash from apps where lower(usuario) = $1 and activo`, [u],
  );
  if (!r.length) return null;
  if (!llaveApiCalza(llave, (r[0] as any).llave_hash)) return null;
  // El último uso se anota sin esperar: no vale la pena frenar la petición por esto.
  consulta("update apps set ultimo_uso = now() where id = $1", [r[0].id]).catch(() => { /* da igual */ });
  return aApp(r[0]);
}

/** ¿Esta aplicación puede operar con este emisor? */
export const appPuedeCon = (app: App, rut: string): boolean =>
  app.emisores.length === 0 || app.emisores.includes(rutPlano(rut));

/** Cambia los permisos de una aplicación. */
export async function permisosApp(id: string, permisos: string[]): Promise<Permiso[]> {
  const malo = permisos.find((x) => !PERMISOS.includes(x as Permiso));
  if (malo) throw new ErrorDatos(`El permiso "${malo}" no existe. Son: ${PERMISOS.join(", ")}.`);
  const r = await consulta("update apps set permisos = $2 where id = $1 returning permisos", [id, permisos]);
  if (!r.length) throw new NoExiste("Esa aplicación no existe.");
  return r[0].permisos as Permiso[];
}
