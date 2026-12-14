// Lo que CMsports le entrega a la página web pública de un club (la web
// aparte, en su propio dominio). Es una foto de solo lectura del horario y de
// la tienda: la web la pide al abrirse y, si no llega, muestra la última que
// tenía guardada.
//
// Lo que NO sale de acá, a propósito: nada de jugadores (ni nombres, ni RUT,
// ni asistencia, ni inscritos por bloque), ni precios, ni ids. La página es
// pública y la indexa Google; solo va lo que el club ya pega en la sede.
//
// La consulta vive en la ruta (`/api/web-publica/[codigo]`); acá solo se arma
// la respuesta, para poder probarla sin base.

import { DIAS } from '@/lib/domain/horario'
import { SEDES } from '@/lib/domain/sedeGrupo'
import { labelCategoriaTienda } from '@/lib/domain/tiendaCategorias'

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

export type WebPublica = {
  club: string
  generado: string
  sedes: { clave: string; nombre: string }[]
  bloques: { sede: string; dia: string; ini: string; fin: string; grupo: string; profes: string[] }[]
  productos: { nombre: string; tipo: string; imagen: string | null; hayStock: boolean }[]
}

const ORDEN_DIA = new Map<string, number>(DIAS.map((d, i) => [d.value, i]))
const hhmm = (t: string) => String(t ?? '').slice(0, 5)

export function armarWebPublica(entrada: {
  club: string
  generado: string
  bloques: BloqueFila[]
  relaciones: RelacionProfeFila[]
  profes: ProfeFila[]
  /** null = el club no tiene la tienda encendida: no se publica ninguna. */
  productos: ProductoFila[] | null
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

  return { club: entrada.club, generado: entrada.generado, sedes, bloques, productos }
}
