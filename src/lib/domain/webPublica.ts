// Lo que CMsports le entrega a la página web pública de un club (la web
// aparte, en su propio dominio). Es una foto de solo lectura del horario y de
// la tienda: la web la pide al abrirse y, si no llega, muestra la última que
// tenía guardada.
//
// Lo que NO sale de acá, a propósito: RUT, fichas, asistencia, inscritos por
// bloque, precios ni ids. La página es pública y la indexa Google; solo va lo
// que el club ya pega en la sede. Los únicos nombres de jugadores son los del
// ranking, y solo si el club ya lo publica con el QR (`qr_publico`): ahí los
// menores salen con nombre e inicial (ver `nombrePublico`).
//
// La consulta vive en la ruta (`/api/web-publica/[codigo]`); acá solo se arma
// la respuesta, para poder probarla sin base.

import { DIAS } from '@/lib/domain/horario'
import { SEDES } from '@/lib/domain/sedeGrupo'
import { labelCategoriaTienda } from '@/lib/domain/tiendaCategorias'
import { categoriaLabel } from '@/lib/domain/categoriaBuin'
import { enBonito } from '@/lib/domain/nombreJugador'

export type BloqueFila = {
  id: string
  nombre: string
  sede: string
  dia_semana: string
  hora_inicio: string
  hora_fin: string
}
/** `rol` es null en las filas anteriores a la migración 257, y ahí significaba 'principal'. */
export type RelacionProfeFila = { bloque_id: string; profesor_id: string; rol: string | null }
export type ProfeFila = { id: string; nombre: string }
export type ProductoFila = { nombre: string; categoria: string; stock: number | null; imagen_url: string | null }

/** Lo que se necesita del ranking del club (`cargarRankingDelClub`). */
export type RankingEntrada = {
  categorias: {
    categoria: string
    genero: string | null
    filas: { jugadorId: string; nombre: string; rank: number; pts: number; victorias: number; derrotas: number }[]
  }[]
  /** `jugadorId` → fecha de nacimiento (AAAA-MM-DD). Quien no esté cuenta como menor. */
  nacimientos: Map<string, string | null>
  /** Hoy en Chile, AAAA-MM-DD. */
  hoy: string
}

export type WebPublica = {
  club: string
  generado: string
  sedes: { clave: string; nombre: string }[]
  bloques: { sede: string; dia: string; ini: string; fin: string; grupo: string; profes: string[] }[]
  productos: { nombre: string; tipo: string; imagen: string | null; hayStock: boolean }[]
  /** null = el club no publica su ranking. */
  ranking: {
    categorias: {
      categoria: string
      etiqueta: string
      genero: string | null
      filas: { rank: number; nombre: string; pts: number; victorias: number; derrotas: number }[]
    }[]
  } | null
}

const ORDEN_DIA = new Map<string, number>(DIAS.map((d, i) => [d.value, i]))
const hhmm = (t: string) => String(t ?? '').slice(0, 5)

/** Cumplió 18 a la fecha `hoy`. Sin fecha anotada no se asume que es adulto. */
function esAdulto(nacimiento: string | null | undefined, hoy: string): boolean {
  const fecha = String(nacimiento ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false
  return fecha <= `${Number(hoy.slice(0, 4)) - 18}${hoy.slice(4, 10)}`
}

/**
 * El nombre como puede salir en una página abierta a internet.
 *
 * Adultos, completo. Menores (y quien no tenga fecha de nacimiento), el primer
 * nombre y la inicial del apellido: "Martina R.". Se decide por la edad y no
 * por la categoría, porque un menor también juega TC o Damas.
 *
 * La ficha guarda el nombre en una sola línea, así que el apellido se ubica por
 * posición: el penúltimo pedazo ("Juan Pablo Pérez Soto" → "Juan P."). Si la
 * cuenta falla, falla mostrando menos: nunca sale un apellido entero.
 */
export function nombrePublico(nombre: string, nacimiento: string | null | undefined, hoy: string): string {
  const bonito = enBonito(nombre)
  if (esAdulto(nacimiento, hoy)) return bonito
  const partes = bonito.split(' ')
  if (partes.length < 2) return partes[0]
  return `${partes[0]} ${partes[Math.max(1, partes.length - 2)].charAt(0)}.`
}

export function armarWebPublica(entrada: {
  club: string
  generado: string
  bloques: BloqueFila[]
  relaciones: RelacionProfeFila[]
  profes: ProfeFila[]
  /** null = el club no tiene la tienda encendida: no se publica ninguna. */
  productos: ProductoFila[] | null
  /** null o ausente = el club no publica su ranking. */
  ranking?: RankingEntrada | null
}): WebPublica {
  const nombreProfe = new Map(entrada.profes.map(p => [p.id, p.nombre]))

  // Solo el profe a cargo. El auxiliar ayuda en la clase pero no es a quien el
  // apoderado busca en el horario.
  const profesPorBloque = new Map<string, string[]>()
  for (const r of entrada.relaciones) {
    if (r.rol === 'auxiliar') continue
    const nombre = nombreProfe.get(r.profesor_id)
    if (!nombre) continue // profe inactivo o de otro club
    const lista = profesPorBloque.get(r.bloque_id) ?? []
    if (!lista.includes(nombre)) lista.push(nombre)
    profesPorBloque.set(r.bloque_id, lista)
  }

  const bloques = entrada.bloques
    .filter(b => ORDEN_DIA.has(b.dia_semana))
    .map(b => ({
      sede: b.sede,
      dia: b.dia_semana,
      ini: hhmm(b.hora_inicio),
      fin: hhmm(b.hora_fin),
      grupo: b.nombre,
      profes: profesPorBloque.get(b.id) ?? [],
    }))
    .sort((a, b) =>
      (ORDEN_DIA.get(a.dia)! - ORDEN_DIA.get(b.dia)!) || a.ini.localeCompare(b.ini) || a.sede.localeCompare(b.sede))

  // Las sedes salen de los bloques del club, no del catálogo entero: el
  // catálogo junta las de todos los clubes.
  const etiqueta = new Map<string, string>(SEDES.map(s => [s.value, s.label]))
  const sedes = [...new Set(bloques.map(b => b.sede))]
    .map(clave => ({ clave, nombre: etiqueta.get(clave) ?? clave }))

  const productos = (entrada.productos ?? []).map(p => ({
    nombre: p.nombre,
    tipo: labelCategoriaTienda(p.categoria),
    imagen: p.imagen_url,
    hayStock: (p.stock ?? 0) > 0,
  }))

  // Fila por fila y campo por campo: lo que entra trae ids, y no salen.
  const ranking = entrada.ranking
    ? {
        categorias: entrada.ranking.categorias
          .filter(c => c.filas.length > 0)
          .map(c => ({
            categoria: c.categoria,
            etiqueta: categoriaLabel(c.categoria),
            genero: c.genero,
            filas: c.filas.map(f => ({
              rank: f.rank,
              nombre: nombrePublico(f.nombre, entrada.ranking!.nacimientos.get(f.jugadorId), entrada.ranking!.hoy),
              pts: f.pts,
              victorias: f.victorias,
              derrotas: f.derrotas,
            })),
          })),
      }
    : null

  return { club: entrada.club, generado: entrada.generado, sedes, bloques, productos, ranking }
}
