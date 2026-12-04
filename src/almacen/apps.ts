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

export interface App {
  id: string;
  usuario: string;
  nombre: string;
  emisores: string[];
  activo: boolean;
  creado: number;
  ultimoUso: number | null;
}

const CAMPOS = "id, usuario, nombre, emisores, activo, creado, ultimo_uso";

const aApp = (f: any): App => ({
  id: String(f.id), usuario: f.usuario, nombre: f.nombre, emisores: f.emisores || [], activo: f.activo,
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
  nombre: string, usuario: string, emisores: string[] = [],
): Promise<{ app: App; llave: string }> {
  if (!nombre.trim()) throw new ErrorDatos("Falta el nombre de la aplicación.");
  const u = String(usuario || "").trim().toLowerCase();
  if (!USUARIO_OK.test(u)) {
    throw new ErrorDatos(
      "El usuario debe tener entre 3 y 32 caracteres: minúsculas, números, guion o guion bajo, empezando por letra o número.");
  }
  if (u === "admin") throw new ErrorDatos('El usuario "admin" está reservado para la llave de administración.');
  const llave = nuevaLlaveApi();
  const r = await consulta(
    `insert into apps (nombre, usuario, llave_hash, emisores) values ($1,$2,$3,$4)
     on conflict do nothing
     returning ${CAMPOS}`,
    [nombre.trim().slice(0, 80), u, hashLlaveApi(llave), emisores.map(rutPlano)],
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
