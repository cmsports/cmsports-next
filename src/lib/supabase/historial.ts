import { createClient } from '@/lib/supabase/client'
import type { DatosHistorial, Excepcion, InscripcionVigente, RegistroAsistencia } from '@/lib/domain/historialAsistencia'

const supabase = createClient()

const PAGINA = 1000

/**
 * Trae todas las filas de una consulta, de a 1000.
 *
 * PostgREST corta en 1000 filas y no avisa: no da error, devuelve las primeras
 * mil y la aplicación cree que eso es todo. El 2026-08-29 el reporte de
 * asistencia por bloque de un mes ya pedía 1008 filas de `asistencia`, así que
 * ocho jornadas presentes llegaban sin registro y el cálculo las contaba como
 * faltas. Crece con el club: no es un caso raro, es de acá en adelante.
 */
async function todas<T>(consulta: { range: (a: number, b: number) => PromiseLike<{ data: T[] | null }> }): Promise<T[]> {
  const out: T[] = []
  for (let desde = 0; ; desde += PAGINA) {
    const { data } = await consulta.range(desde, desde + PAGINA - 1)
    out.push(...(data ?? []))
    if (!data || data.length < PAGINA) return out
  }
}

/**
 * Los días sin clase del club en el rango, con su motivo.
 *
 * Paginada y filtrada por club: es una fila por grupo y por día, así que pasa
 * las mil sola, y si PostgREST la corta los feriados perdidos vuelven a contar
 * como falta. El club se filtra del lado del bloque (la tabla no tiene club_id).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function excepcionesDelClub(db: any, clubId: string, desde: string, hasta: string): Promise<Excepcion[]> {
  return todas<Excepcion>(db.from('bloque_excepciones')
    .select('bloque_id,fecha,motivo,bloques_horario!inner(club_id)')
    .eq('bloques_horario.club_id', clubId)
    .gte('fecha', desde).lte('fecha', hasta)
    .order('fecha').order('bloque_id'))
}

/**
 * Trae todo lo que el motor de asistencia necesita para un jugador y un rango.
 *
 * Vive acá y no dentro de cada pantalla para que el calendario histórico, la
 * ficha del jugador y los reportes lean exactamente los mismos datos. Si cada
 * uno armara su propia consulta, alcanzaría con que a una se le olvidara filtrar
 * por vigencia para que mostraran números distintos.
 */
export async function cargarHistorialJugador(
  clubId: string,
  jugadorId: string,
  desde: string,
  hasta: string,
): Promise<DatosHistorial> {
  // Los tipos generados de Supabase no traen las columnas de vigencia ni estado.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any

  const [{ data: bloques }, { data: inscripciones }, { data: asistencias }, excepciones, { data: extras }] =
    await Promise.all([
      db.from('bloques_horario')
        .select('id,nombre,sede,dia_semana,hora_inicio,hora_fin,vigente_desde,vigente_hasta')
        .eq('club_id', clubId),
      db.from('bloque_jugadores')
        .select('bloque_id,jugador_id,vigente_desde,vigente_hasta')
        .eq('jugador_id', jugadorId),
      db.from('asistencia')
        .select('jugador_id,fecha,estado')
        .eq('jugador_id', jugadorId).gte('fecha', desde).lte('fecha', hasta),
      excepcionesDelClub(db, clubId, desde, hasta),
      // Si la migración 098 todavía no corrió, esto devuelve error y data null.
      // El `?? []` lo absorbe: el calendario queda como antes en vez de romperse.
      db.from('clases_extraordinarias')
        .select('id,jugador_id,fecha,bloque_id,monto')
        .eq('jugador_id', jugadorId).gte('fecha', desde).lte('fecha', hasta),
    ])

  return {
    bloques: bloques ?? [],
    inscripciones: inscripciones ?? [],
    asistencias: asistencias ?? [],
    excepciones,
    extraordinarias: extras ?? [],
  }
}

/**
 * Solo lo necesario para `sinFaltasSuspendidas`: bloques, inscripciones y días
 * sin clase. Si en el rango no hay ningún día suspendido, ni siquiera pide las
 * inscripciones, que es lo pesado.
 */
export async function cargarSuspensiones(
  clubId: string,
  desde: string,
  hasta: string,
  jugadorIds?: string[],
): Promise<DatosHistorial> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  const excepciones = await excepcionesDelClub(db, clubId, desde, hasta)
  if (excepciones.length === 0) return { bloques: [], inscripciones: [], asistencias: [], excepciones }

  let qIns = db.from('bloque_jugadores').select('bloque_id,jugador_id,vigente_desde,vigente_hasta')
  if (jugadorIds) qIns = qIns.in('jugador_id', jugadorIds)
  const [{ data: bloques }, inscripciones] = await Promise.all([
    db.from('bloques_horario')
      .select('id,nombre,sede,dia_semana,vigente_desde,vigente_hasta')
      .eq('club_id', clubId),
    todas<InscripcionVigente>(qIns.order('bloque_id').order('jugador_id')),
  ])
  return { bloques: bloques ?? [], inscripciones, asistencias: [], excepciones }
}

/** Lo mismo pero para todo el club, cuando hay que rankear o promediar. */
export async function cargarHistorialClub(
  clubId: string,
  desde: string,
  hasta: string,
): Promise<DatosHistorial> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any

  // Las dos grandes van paginadas: son de todo el club y ya pasan las mil filas.
  const [{ data: bloques }, inscripciones, asistencias, excepciones, { data: extras }] =
    await Promise.all([
      db.from('bloques_horario')
        .select('id,nombre,sede,dia_semana,hora_inicio,hora_fin,vigente_desde,vigente_hasta')
        .eq('club_id', clubId),
      todas<InscripcionVigente>(db.from('bloque_jugadores')
        .select('bloque_id,jugador_id,vigente_desde,vigente_hasta')
        .order('bloque_id').order('jugador_id')),
      todas<RegistroAsistencia>(db.from('asistencia')
        .select('jugador_id,fecha,estado')
        .eq('club_id', clubId).gte('fecha', desde).lte('fecha', hasta)
        .order('fecha').order('jugador_id')),
      excepcionesDelClub(db, clubId, desde, hasta),
      db.from('clases_extraordinarias')
        .select('jugador_id,fecha')
        .eq('club_id', clubId).gte('fecha', desde).lte('fecha', hasta),
    ])

  return {
    bloques: bloques ?? [],
    inscripciones,
    asistencias,
    excepciones,
    extraordinarias: extras ?? [],
  }
}
