'use server'

import { DIAS_VALIDOS, diaDesdeFecha, diaLabel, esDiaHabil, hhmm, iniciosDeInscripcion } from '@/lib/domain/horario'
import { fechaChile } from '@/lib/domain/fechaChile'
import { cierreVigencia } from '@/lib/domain/vigencia'
import { SEDES } from '@/lib/domain/sedeGrupo'
import { esTipoClase } from '@/lib/domain/tiposClase'
import { requireStaffClub } from '@/lib/auth/require'

// El horario semanal lo maneja el staff (admin o profesor), no solo el admin,
// así que no sirve requireAdminClub. Delega en el guard compartido: la regla
// de quién es staff vive en un solo lugar (require.ts). Lo único propio de
// este archivo es el casteo del cliente, porque los tipos generados no traen
// las columnas de vigencia ni grupo_id.
async function requireStaff() {
  const { error, supabase, clubId } = await requireStaffClub()
  if (error || !supabase) return { error, supabase: null, clubId: null }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: null, supabase: supabase as any, clubId }
}

/**
 * Buin tiene dos sedes y a veces se cancela solo una (el recinto ocupado en
 * Paine, en Buin se entrena igual). Sin sede = todas.
 */
type SedeSuspension = 'buin' | 'paine'
function sedeValida(sede: unknown): sede is SedeSuspension | undefined {
  return sede === undefined || sede === 'buin' || sede === 'paine'
}

/** Hoy en Chile. Las vigencias son fechas, no instantes. */
function hoyISO(): string {
  return fechaChile()
}

/**
 * Con qué fecha se cierra lo que deja de valer ahora mismo: ayer.
 *
 * Cerrar con hoy no saca a nadie —`vigente_hasta` es inclusive— y dejaba al
 * jugador en la lista de asistencia del día en que lo sacaban del grupo, o en
 * los dos grupos a la vez el día que lo cambiaban de horario.
 */
function cierreISO(): string {
  return cierreVigencia(hoyISO())
}

/** Fechas de lun-dom de la semana actual en Chile (clave = dia_semana del bloque). */
function fechasDeSemanaChile(): Record<string, string> {
  // Aritmética sobre la fecha de Chile como texto, anclada al mediodía UTC: sumar
  // milisegundos a la hora real corría un día las fechas en la hora de la noche
  // que cruza un cambio de horario (el domingo salía una fecha atrás).
  const hoy = hoyISO()
  const orden = ['lun', 'mar', 'mie', 'jue', 'vie', 'sab', 'dom']
  const offsetLunes = orden.indexOf(diaDesdeFecha(hoy)) // cuántos días desde el lunes
  const base = Date.parse(`${hoy}T12:00:00Z`)
  const result: Record<string, string> = {}
  orden.forEach((dia, idx) => {
    result[dia] = new Date(base + (idx - offsetLunes) * 86400000).toISOString().slice(0, 10)
  })
  return result
}

/**
 * Devuelve el mensaje de error, o null si guardó bien.
 *
 * Devuelve en vez de tragarse el error a propósito: las horas del reporte
 * mensual salen del profesor vigente en cada fecha, así que un cierre que no se
 * aplicó le sigue sumando horas a quien ya no dicta. Es la misma regla que el
 * resto del archivo ya sigue y comenta: «es preferible el error a la mentira».
 */
async function guardarProfesores(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  bloqueId: string,
  profesorIds: string[],
  auxiliarIds: string[] = [],
): Promise<string | null> {
  // Quién dicta y con qué rol. El principal gana si alguien quedó en las dos
  // listas: es más fácil equivocarse tildando de más el auxiliar que
  // degradar a alguien sin querer.
  const quiero = new Map<string, 'principal' | 'auxiliar'>()
  for (const id of auxiliarIds) if (id) quiero.set(id, 'auxiliar')
  for (const id of profesorIds) if (id) quiero.set(id, 'principal')

  const { data: abiertas, error: errLeer } = await supabase.from('bloque_profesores')
    .select('id,profesor_id,rol').eq('bloque_id', bloqueId).is('vigente_hasta', null)
  if (errLeer) return `No se pudo leer quién dicta el bloque: ${errLeer.message}`

  type Fila = { id: string; profesor_id: string; rol: string | null }
  const filas: Fila[] = abiertas ?? []
  const actuales = filas.map(r => r.profesor_id)

  // Al que sale se le cierra el período: quién dictaba en marzo tiene que
  // seguir siendo consultable.
  const salen = filas.filter(r => !quiero.has(r.profesor_id))
  if (salen.length > 0) {
    const { error } = await supabase.from('bloque_profesores')
      .update({ vigente_hasta: cierreISO() })
      .in('id', salen.map(r => r.id))
    if (error) return `No se pudo dar de baja al profesor saliente: ${error.message}`
  }

  // El que sigue pero cambió de rol: se actualiza en su misma fila. Cerrarla y
  // abrir otra partiría en dos su historial de horas por un cambio que no es
  // una baja — el profe siguió dictando el mismo bloque todos los martes.
  //
  // `rol ?? 'principal'` porque las filas anteriores a la migración 257 no
  // tienen valor y significaban exactamente eso.
  for (const r of filas) {
    const nuevo = quiero.get(r.profesor_id)
    if (!nuevo || (r.rol ?? 'principal') === nuevo) continue
    const { error } = await supabase.from('bloque_profesores')
      .update({ rol: nuevo }).eq('id', r.id)
    if (error) return `No se pudo cambiar el rol del profesor: ${error.message}`
  }

  const entran = [...quiero.entries()].filter(([id]) => !actuales.includes(id))
  if (entran.length > 0) {
    // vigente_desde explícito: el DEFAULT current_date de la base corre en UTC
    // y de noche asignaba al profe desde "mañana", perdiendo el día en el
    // reporte de horas.
    const { error } = await supabase.from('bloque_profesores')
      .insert(entran.map(([profesor_id, rol]) => ({ bloque_id: bloqueId, profesor_id, rol, vigente_desde: hoyISO() })))
    if (error) return `No se pudo asignar al profesor: ${error.message}`
  }

  return null
}

/**
 * Marca —o desmarca— que en una fecha no hubo clases.
 *
 * Feriados, suspensiones, el día que no se abrió. Afecta a todos los grupos que
 * funcionaban ese día de la semana, que es como lo piensa el profe: no dice
 * "el martes 17:00 no hay", dice "el 18 de septiembre no hay".
 *
 * Sin esto, un feriado aparece como entrenamiento pendiente de registrar para
 * todos los inscritos y ensucia los porcentajes de ese mes.
 */
/**
 * Cómo está hoy una fecha: cuántos grupos se dictan y cuántos están suspendidos.
 *
 * Existe porque el modal pedía apretar a ciegas. "Marcar" y "Deshacer" son
 * botones que hacen lo contrario y no había forma de saber cuál correspondía,
 * así que la única manera de averiguarlo era apretar uno.
 */
export async function estadoDiaSinClase(params: { fecha: string; sede?: SedeSuspension }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }
  if (!sedeValida(params.sede)) return { error: 'Sede inválida' }

  const dia = diaDesdeFecha(params.fecha)

  let qBloques = supabase.from('bloques_horario')
    .select('id').eq('club_id', clubId).eq('dia_semana', dia)
    .lte('vigente_desde', params.fecha)
    .or(`vigente_hasta.is.null,vigente_hasta.gte.${params.fecha}`)
  if (params.sede) qBloques = qBloques.eq('sede', params.sede)
  const { data: bloques, error: errBloques } = await qBloques
  if (errBloques) return { error: 'No se pudo leer el horario: ' + errBloques.message }

  const ids = (bloques ?? []).map((b: { id: string }) => b.id)
  if (ids.length === 0) return { dia, grupos: 0, suspendidos: 0, motivo: null }

  const { data: exc, error: errExc } = await supabase.from('bloque_excepciones')
    .select('motivo').in('bloque_id', ids).eq('fecha', params.fecha)
  if (errExc) return { error: 'No se pudieron leer las suspensiones: ' + errExc.message }

  const motivos = (exc ?? []).map((e: { motivo: string | null }) => e.motivo).filter(Boolean)
  return {
    dia,
    grupos: ids.length,
    suspendidos: (exc ?? []).length,
    motivo: (motivos[0] as string | undefined) ?? null,
  }
}

export async function marcarDiaSinClase(params: { fecha: string; motivo?: string; deshacer?: boolean; sede?: SedeSuspension }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }
  if (!sedeValida(params.sede)) return { error: 'Sede inválida' }

  const dia = diaDesdeFecha(params.fecha)

  // Deshacer va primero y por su cuenta: borra las suspensiones de esa fecha
  // sin fijarse en qué grupos funcionan hoy ese día de la semana.
  //
  // Antes compartía la consulta de abajo, así que si el horario había cambiado
  // —el grupo se cerró, se movió de día, se le puso fecha de fin— el día
  // quedaba suspendido para siempre: no había ningún bloque vigente que
  // encontrar y la función se iba con "No hay grupos que funcionen los mar".
  if (params.deshacer) {
    let qTodos = supabase.from('bloques_horario').select('id').eq('club_id', clubId)
    if (params.sede) qTodos = qTodos.eq('sede', params.sede)
    const { data: todos, error: errTodos } = await qTodos
    if (errTodos) return { error: 'No se pudo leer el horario: ' + errTodos.message }
    const idsClub = (todos ?? []).map((b: { id: string }) => b.id)
    if (idsClub.length === 0) return { success: true, grupos: 0, deshecho: true }

    const { error } = await supabase.from('bloque_excepciones')
      .delete().in('bloque_id', idsClub).eq('fecha', params.fecha)
    if (error) return { error: 'No se pudo deshacer: ' + error.message }
    return { success: true, grupos: idsClub.length, deshecho: true }
  }

  let qBloques = supabase.from('bloques_horario')
    .select('id').eq('club_id', clubId).eq('dia_semana', dia)
    .lte('vigente_desde', params.fecha)
    .or(`vigente_hasta.is.null,vigente_hasta.gte.${params.fecha}`)
  if (params.sede) qBloques = qBloques.eq('sede', params.sede)
  const { data: bloques, error: errBloques } = await qBloques
  if (errBloques) return { error: 'No se pudo leer el horario: ' + errBloques.message }
  if (!bloques?.length) {
    const nombre = diaLabel(dia).toLowerCase()
    const enSede = params.sede === 'paine' ? ' en Paine' : params.sede === 'buin' ? ' en Buin' : ''
    return { error: `No hay grupos que funcionen los ${nombre.endsWith('s') ? nombre : nombre + 's'}${enSede}` }
  }

  const ids = bloques.map((b: { id: string }) => b.id)

  const { error } = await supabase.from('bloque_excepciones')
    .upsert(
      ids.map((bloque_id: string) => ({ bloque_id, fecha: params.fecha, motivo: params.motivo?.trim() || null })),
      { onConflict: 'bloque_id,fecha' },
    )
  if (error) return { error: 'No se pudo marcar el día: ' + error.message }

  return { success: true, grupos: ids.length }
}

/**
 * Los días que el club tiene marcados sin clase, del más nuevo al más viejo.
 *
 * Existe para arreglar un error de tipeo. Marcar el día equivocado se arregla
 * solo si te acordás de cuál marcaste: había que escribir la fecha exacta en el
 * campo para recién ahí ver que estaba suspendida. Si te equivocaste de día, no
 * tenías cómo encontrarlo.
 */
export async function diasSinClase() {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  const { data: bloques, error: errBloques } = await supabase.from('bloques_horario')
    .select('id,sede').eq('club_id', clubId)
  if (errBloques) return { error: 'No se pudo leer el horario: ' + errBloques.message }

  const sedeDe = new Map<string, string>((bloques ?? []).map((b: { id: string; sede: string }) => [b.id, b.sede]))
  const ids = [...sedeDe.keys()]
  if (ids.length === 0) return { dias: [] }

  const { data: exc, error: errExc } = await supabase.from('bloque_excepciones')
    .select('bloque_id,fecha,motivo').in('bloque_id', ids).order('fecha', { ascending: false })
  if (errExc) return { error: 'No se pudieron leer las suspensiones: ' + errExc.message }

  // Una fecha suspendida son varias filas, una por grupo. El profe piensa en
  // días y sedes, no en grupos: se agrupan por fecha + sede y se cuenta cuántos
  // cayeron. Si se cancelaron las dos sedes salen dos filas, cada una
  // restaurable por separado.
  const porFecha = new Map<string, { fecha: string; sede: string; motivo: string | null; grupos: number }>()
  for (const e of (exc ?? []) as { bloque_id: string; fecha: string; motivo: string | null }[]) {
    const sede = sedeDe.get(e.bloque_id) ?? ''
    const clave = `${e.fecha}|${sede}`
    const ya = porFecha.get(clave)
    if (ya) { ya.grupos += 1; ya.motivo = ya.motivo ?? e.motivo }
    else porFecha.set(clave, { fecha: e.fecha, sede, motivo: e.motivo, grupos: 1 })
  }

  return {
    dias: [...porFecha.values()].map(d => ({ ...d, dia: diaDesdeFecha(d.fecha) })),
  }
}

export type DiaDeGrupo = { dia_semana: string; hora_inicio: string; hora_fin: string }

/**
 * Crea o actualiza un grupo completo con los días que se marcaron.
 *
 * Antes había que llenar el formulario una vez por día: "Menores Avanzado" son
 * tres días y había que crearlo tres veces. Acá se marca el grupo una sola vez
 * y se tildan sus días, cada uno con su horario —en Buin el lunes parte 16:30 y
 * el martes 17:00, así que la hora no puede ser una sola para todo el grupo—.
 *
 * Los días que se destildan no se borran: se les cierra la vigencia, con sus
 * inscripciones. La historia de ese día tiene que seguir siendo consultable.
 */
export async function guardarGrupo(params: {
  grupoId?: string
  nombre: string
  sede: string
  cupoMaximo: number
  cupoLibres: number
  profesorIds: string[]
  /** Los que acompañan al principal. Vacío en los clubes sin 'tipos_clase'. */
  auxiliarIds?: string[]
  /** grupal | competitivo | particular | adultos | paralimpico | arriendo. */
  tipoClase?: string | null
  /** Plantilla de la sesión: FK a `tecnico_planes`. */
  planId?: string | null
  /** true = no se descuenta de la mensualidad (particulares). */
  seCobraAparte?: boolean
  dias: DiaDeGrupo[]
}) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  const nombre = params.nombre.trim()
  if (!nombre) return { error: 'El nombre del grupo es obligatorio' }
  // Contra el catálogo, no contra una lista escrita acá. Estaba fijo en
  // ['buin','paine'] y `SEDES` ya tenía 'spinhouse' desde la migración 232:
  // el club podía ver sus bloques pero no guardar uno, y el mensaje era
  // "Sede inválida" sobre su propia sede.
  if (!SEDES.some(s => s.value === params.sede)) return { error: 'Sede inválida' }
  if (params.dias.length === 0) return { error: 'Marca al menos un día' }
  if (params.cupoMaximo < 0 || params.cupoLibres < 0) return { error: 'Los cupos no pueden ser negativos' }
  // Una clave que no está en el catálogo la rechazaría el CHECK de la base con
  // un error de Postgres crudo. Mejor decirlo acá y en español.
  if (params.tipoClase && !esTipoClase(params.tipoClase)) return { error: 'Tipo de clase inválido' }

  for (const d of params.dias) {
    if (!DIAS_VALIDOS.includes(d.dia_semana)) return { error: 'Día inválido' }
    if (!d.hora_inicio || !d.hora_fin) return { error: `Falta el horario del ${diaLabel(d.dia_semana)}` }
    if (hhmm(d.hora_fin) <= hhmm(d.hora_inicio)) {
      return { error: `En ${diaLabel(d.dia_semana)}, la hora de fin debe ser posterior a la de inicio` }
    }
  }

  // Solo se mandan a la base los campos que el formulario trajo. Un club sin
  // el módulo 'tipos_clase' no manda ninguno, y sus bloques no se tocan: sin
  // esto, guardar un grupo de Buin le escribiría `tipo_clase: null` y
  // `se_cobra_aparte: false` en cada guardado, que es ruido en el historial y
  // pisaría el dato si algún día alguien lo carga por otra vía.
  const camposDeTipo: Record<string, unknown> = {}
  if (params.tipoClase !== undefined)     camposDeTipo.tipo_clase = params.tipoClase || null
  if (params.planId !== undefined)        camposDeTipo.plan_id = params.planId || null
  if (params.seCobraAparte !== undefined) camposDeTipo.se_cobra_aparte = params.seCobraAparte

  // ── El grupo ──
  let grupoId = params.grupoId
  if (grupoId) {
    const { error } = await supabase.from('grupos_entrenamiento')
      .update({ nombre, sede: params.sede }).eq('id', grupoId).eq('club_id', clubId)
    if (error) {
      return { error: error.code === '23505'
        ? 'Ya existe un grupo con ese nombre en esa sede'
        : 'No se pudo guardar el grupo: ' + error.message }
    }
  } else {
    const { data, error } = await supabase.from('grupos_entrenamiento')
      .insert({ club_id: clubId, nombre, sede: params.sede }).select('id').single()
    if (error) {
      return { error: error.code === '23505'
        ? 'Ya existe un grupo con ese nombre en esa sede'
        : 'No se pudo crear el grupo: ' + error.message }
    }
    grupoId = data.id
  }

  // ── Sus días ──
  const { data: existentes } = await supabase.from('bloques_horario')
    .select('id,dia_semana,vigente_hasta').eq('grupo_id', grupoId)

  type BloqueExistente = { id: string; dia_semana: string; vigente_hasta: string | null }
  const previos: BloqueExistente[] = existentes ?? []
  const quiero = new Map(params.dias.map(d => [d.dia_semana, d]))

  for (const b of previos) {
    const pedido = quiero.get(b.dia_semana)
    if (pedido) {
      const estabaCerrado = b.vigente_hasta !== null
      // Sigue estando: se actualiza el horario y se reabre si estaba cerrado.
      const { error } = await supabase.from('bloques_horario').update({
        hora_inicio: pedido.hora_inicio,
        hora_fin: pedido.hora_fin,
        cupo_maximo: params.cupoMaximo,
        cupo_libres: params.cupoLibres,
        ...camposDeTipo,
        vigente_hasta: null,
      }).eq('id', b.id)
      // Si esto falla en silencio, la pantalla dice "guardado" y el horario
      // quedó como estaba. Es preferible el error a la mentira.
      if (error) {
        return { error: error.code === '23505'
          ? `Ya hay otro grupo en ${params.sede} el ${diaLabel(b.dia_semana)} a las ${hhmm(pedido.hora_inicio)}`
          : `No se pudo guardar el ${diaLabel(b.dia_semana)}: ${error.message}` }
      }
      // Reabrir el día no reabría a su gente: al destildarlo se cierran las
      // inscripciones (más abajo), y al volver a tildarlo solo se reabría el
      // bloque. El grupo reaparecía vacío, y con la regla de "día vencido sin
      // lista = falta" eso no es cosmético: nadie figura inscrito, así que
      // nadie acumula la falta y los cupos muestran cero.
      //
      // Se reabren las inscripciones que se cerraron con este mismo bloque, y
      // solo esas: las que ya estaban cerradas de antes (alguien que dejó el
      // grupo por su cuenta) siguen cerradas.
      if (estabaCerrado && b.vigente_hasta) {
        const { error: errReabrir } = await supabase.from('bloque_jugadores')
          .update({ vigente_hasta: null })
          .eq('bloque_id', b.id).eq('vigente_hasta', b.vigente_hasta)
        if (errReabrir) {
          return { error: `El ${diaLabel(b.dia_semana)} se reabrió pero sus inscripciones no: ${errReabrir.message}` }
        }
      }
      const errProfes = await guardarProfesores(supabase, b.id, params.profesorIds, params.auxiliarIds ?? [])
      if (errProfes) return { error: errProfes }
      quiero.delete(b.dia_semana)
    } else if (b.vigente_hasta === null) {
      // Se destildó: se cierra, junto con sus inscripciones.
      const { error } = await supabase.from('bloques_horario')
        .update({ vigente_hasta: cierreISO() }).eq('id', b.id)
      if (error) return { error: `No se pudo dar de baja el ${diaLabel(b.dia_semana)}: ${error.message}` }

      const { error: errIns } = await supabase.from('bloque_jugadores')
        .update({ vigente_hasta: cierreISO() }).eq('bloque_id', b.id).is('vigente_hasta', null)
      if (errIns) return { error: `El día se cerró pero las inscripciones no: ${errIns.message}` }
    }
  }

  // Los días nuevos.
  for (const d of quiero.values()) {
    const { data, error } = await supabase.from('bloques_horario').insert({
      club_id: clubId,
      grupo_id: grupoId,
      nombre,
      sede: params.sede,
      dia_semana: d.dia_semana,
      hora_inicio: d.hora_inicio,
      hora_fin: d.hora_fin,
      cupo_maximo: params.cupoMaximo,
      cupo_libres: params.cupoLibres,
      ...camposDeTipo,
    }).select('id').single()
    if (error) {
      return { error: error.code === '23505'
        ? `Ya hay otro grupo en ${params.sede} el ${diaLabel(d.dia_semana)} a las ${hhmm(d.hora_inicio)}`
        : 'No se pudo crear el día: ' + error.message }
    }
    const errProfes = await guardarProfesores(supabase, data.id, params.profesorIds, params.auxiliarIds ?? [])
    if (errProfes) return { error: errProfes }
  }

  return { success: true, grupoId }
}

// crearBloque y editarBloque se fueron: el formulario ahora guarda el grupo
// entero con sus días de una vez, y eso lo hace guardarGrupo.

export async function eliminarBloque(params: { id: string }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  // El bloque no se borra: se le cierra la vigencia. Su historia —quién
  // estaba inscrito, quién lo dictaba, quién asistió— tiene que seguir siendo
  // consultable aunque el grupo deje de funcionar.
  const { error } = await supabase.from('bloques_horario')
    .update({ vigente_hasta: cierreISO() })
    .eq('id', params.id).eq('club_id', clubId)
  if (error) return { error: 'No se pudo dar de baja el bloque: ' + error.message }

  // Y con él, las inscripciones que tenía abiertas.
  await supabase.from('bloque_jugadores')
    .update({ vigente_hasta: cierreISO() })
    .eq('bloque_id', params.id).is('vigente_hasta', null)
  return { success: true }
}

// `generarSemana` se eliminó junto con el módulo Clases (2026-07-29): la tabla
// `clases` ya no existe. El horario semanal vive en bloques_horario y la
// asistencia se pasa directo sobre los bloques.

export async function agregarJugadorABloque(params: { bloqueId: string; jugadorId: string }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  // El bloque y el jugador tienen que ser del club de quien lo hace.
  const [{ data: bloque }, { data: jugador }] = await Promise.all([
    supabase.from('bloques_horario').select('id,cupo_maximo,vigente_hasta').eq('id', params.bloqueId).eq('club_id', clubId).maybeSingle(),
    supabase.from('jugadores').select('id').eq('id', params.jugadorId).eq('club_id', clubId).maybeSingle(),
  ])
  if (!bloque) return { error: 'Bloque no encontrado' }
  if (!jugador) return { error: 'Jugador no encontrado' }
  // Un bloque cerrado (vigente_hasta pasada) no acepta inscripciones nuevas:
  // sin esto se podia sumar gente a un grupo que ya no se dicta.
  if (bloque.vigente_hasta && bloque.vigente_hasta < hoyISO()) {
    return { error: 'Este bloque ya no está vigente, no se pueden agregar jugadores' }
  }

  const { error } = await supabase.from('bloque_jugadores')
    .insert({ bloque_id: params.bloqueId, jugador_id: params.jugadorId, vigente_desde: hoyISO() })

  // 23505 = ya tiene una inscripción abierta en este bloque. No es un error
  // para quien lo está usando: el resultado es el que quería.
  if (error && error.code !== '23505') {
    return { error: 'No se pudo agregar al bloque: ' + error.message }
  }

  // El cupo no bloquea: el club a veces pasa de doce y prefiere verlo avisado
  // antes que no poder registrarlo. Solo cuentan las inscripciones abiertas.
  const { count } = await supabase.from('bloque_jugadores')
    .select('id', { count: 'exact', head: true })
    .eq('bloque_id', params.bloqueId).is('vigente_hasta', null)

  return { success: true, inscritos: count ?? 0, sobreCupo: (count ?? 0) > bloque.cupo_maximo }
}

/**
 * Define de una vez a qué bloques pertenece un jugador, desde su ficha.
 *
 * Hace las dos cosas juntas —la inscripción a los bloques y los campos de días
 * y sede de la ficha— porque tenerlas separadas fue el problema: se editaba una
 * y la otra quedaba contradiciéndola. Acá salen siempre del mismo dato.
 */
export async function asignarBloquesJugador(params: { jugadorId: string; bloqueIds: string[] }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  const { data: jugador } = await supabase.from('jugadores')
    .select('id,club_id,horario,entrena_lun,entrena_mar,entrena_mie,entrena_jue,entrena_vie,entrena_sab,entrena_dom')
    .eq('id', params.jugadorId).eq('club_id', clubId).maybeSingle()
  if (!jugador) return { error: 'Jugador no encontrado' }

  // Solo bloques del club: los ids llegan del navegador y no son de fiar.
  const ids = [...new Set(params.bloqueIds)].filter(Boolean)
  let bloques: { id: string; nombre: string; sede: string; dia_semana: string; hora_inicio: string; hora_fin: string; cupo_maximo: number | null; vigente_hasta: string | null }[] = []
  if (ids.length > 0) {
    const { data, error } = await supabase.from('bloques_horario')
      .select('id,nombre,sede,dia_semana,hora_inicio,hora_fin,cupo_maximo,vigente_hasta')
      .eq('club_id', clubId).in('id', ids)
    if (error) return { error: 'No se pudieron leer los bloques: ' + error.message }
    bloques = data ?? []
  }
  if (bloques.length !== ids.length) return { error: 'Alguno de los bloques no es de este club' }
  const vencidos = bloques.filter(b => b.vigente_hasta && b.vigente_hasta < hoyISO())
  if (vencidos.length > 0) {
    return { error: `Hay ${vencidos.length} bloque(s) fuera de vigencia entre los elegidos. No se pueden asignar.` }
  }

  // Se calcula la diferencia contra lo que ya tenía abierto, en vez de borrar
  // y volver a insertar. Borrar perdería desde cuándo está en los grupos que
  // no cambió, que es justo lo que el calendario necesita saber.
  const { data: abiertas, error: leerErr } = await supabase.from('bloque_jugadores')
    .select('id,bloque_id').eq('jugador_id', params.jugadorId).is('vigente_hasta', null)
  if (leerErr) return { error: 'No se pudo leer su asignación actual: ' + leerErr.message }

  type Abierta = { id: string; bloque_id: string }
  const yaEstaba = (abiertas ?? []).map((r: Abierta) => r.bloque_id)
  const salen = (abiertas ?? []).filter((r: Abierta) => !ids.includes(r.bloque_id))
  const entran = ids.filter(id => !yaEstaba.includes(id))

  if (salen.length > 0) {
    const { error } = await supabase.from('bloque_jugadores')
      .update({ vigente_hasta: cierreISO() })
      .in('id', salen.map((r: Abierta) => r.id))
    if (error) return { error: 'No se pudo cerrar la asignación anterior: ' + error.message }
  }

  const semana = fechasDeSemanaChile()

  // Los grupos que deja, para cruzarlos con los que toma. Se leen antes de
  // insertar porque de ese cruce sale desde cuándo vale cada inscripción nueva.
  const { data: bloquesSalen } = salen.length > 0
    ? await supabase.from('bloques_horario')
        .select('id,dia_semana,hora_inicio')
        .in('id', salen.map((r: Abierta) => r.bloque_id))
    : { data: [] as { id: string; dia_semana: string; hora_inicio: string }[] }

  // Desde cuándo vale cada inscripción nueva. La regla vive en el dominio, con
  // sus propias pruebas: acá adentro no se puede probar el fin de semana, que es
  // justo donde estaba el agujero.
  const inicioDe = iniciosDeInscripcion({
    hoy: hoyISO(),
    semana,
    salen: ((bloquesSalen ?? []) as { id: string; dia_semana: string; hora_inicio: string }[])
      .map(b => ({ id: b.id, dia_semana: b.dia_semana, hora_inicio: b.hora_inicio })),
    entran: bloques.filter(b => entran.includes(b.id))
      .map(b => ({ id: b.id, dia_semana: b.dia_semana, hora_inicio: b.hora_inicio })),
  })

  if (entran.length > 0) {
    const { error } = await supabase.from('bloque_jugadores')
      .insert(entran.map(bloque_id => ({
        bloque_id,
        jugador_id: params.jugadorId,
        vigente_desde: inicioDe.get(bloque_id) ?? hoyISO(),
      })))
    if (error) return { error: 'No se pudo asignar a los bloques: ' + error.message }
  }

  // Transferir asistencias de esta semana cuando un día cambia por otro del mismo horario.
  // Ej: sale miércoles 17:00, entra martes 17:00 → mueve la asistencia del mie al mar.
  //
  // Solo en día hábil, por lo mismo que la inscripción no retrocede el fin de
  // semana: el sábado y el domingo `semana` apunta a una semana ya cerrada, y
  // mover una asistencia de ahí es reescribir algo que ya pasó y se contó.
  const asistenciasSinMover: string[] = []
  if (salen.length > 0 && entran.length > 0 && esDiaHabil(hoyISO())) {
    for (const bSale of (bloquesSalen ?? [])) {
      const bEntra = bloques.find(b => entran.includes(b.id) && b.hora_inicio === bSale.hora_inicio)
      if (!bEntra || bEntra.dia_semana === bSale.dia_semana) continue

      const fechaVieja = semana[bSale.dia_semana]
      const fechaNueva = semana[bEntra.dia_semana]
      if (!fechaVieja || !fechaNueva) continue
      // Una asistencia no se muda a un día que todavía no llegó: ya pasaba con
      // un viernes futuro, y con bloques de fin de semana es más fácil topársela
      // (sale lun 17:00, entra sáb 17:00 un miércoles).
      if (fechaNueva > hoyISO()) continue

      const { data: asistVieja } = await supabase.from('asistencia')
        .select('id').eq('jugador_id', params.jugadorId).eq('fecha', fechaVieja).maybeSingle()
      if (!asistVieja) continue

      const { data: asistNueva } = await supabase.from('asistencia')
        .select('id').eq('jugador_id', params.jugadorId).eq('fecha', fechaNueva).maybeSingle()
      if (asistNueva) continue // ya hay asistencia ese día, no sobreescribir

      const { error: errMueve } = await supabase.from('asistencia').update({ fecha: fechaNueva }).eq('id', asistVieja.id)
      if (errMueve) asistenciasSinMover.push(fechaVieja)
    }
  }

  // La inscripción arranca a las 00:00 de hoy, así que alcanza para atrás las
  // clases que ya ocurrieron hoy. Si a esta persona le anotaron una "visita" a
  // uno de los grupos al que recién entra, esa visita deja de tener sentido —no
  // se visita el grupo propio— y el día queda diciendo dos cosas opuestas: en la
  // ficha es del grupo, en el registro es de afuera.
  //
  // Es exactamente lo que pasa con el alumno nuevo: viene, entrena, el profe lo
  // anota como extra porque todavía no está en la nómina, y recién después lo
  // inscriben. Convertirla acá cierra el caso sin que nadie tenga que acordarse.
  const convertidas: string[] = []
  const trabadas: string[] = []
  if (entran.length > 0) {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const db = supabase as any
    const { data: visitas } = await db.from('clases_extraordinarias')
      .select('id,fecha,pagada_en,cobrada_en')
      .eq('jugador_id', params.jugadorId)
      .in('bloque_id', entran)
      .gte('fecha', hoyISO())

    for (const v of (visitas ?? []) as { id: string; fecha: string; pagada_en: string | null; cobrada_en: string | null }[]) {
      // Si ya se cobró, hay plata de por medio: eso se revierte desde Finanzas,
      // a mano y a la vista, no como efecto secundario de guardar un horario.
      if (v.pagada_en || v.cobrada_en) { trabadas.push(v.fecha); continue }

      const { error: errMarca } = await db.rpc('registrar_asistencia_manual', {
        p_jugador_id: params.jugadorId,
        p_fecha:      v.fecha,
        p_estado:     'presente',
        p_motivo:     'Entró al grupo: la clase extra de ese día pasó a ser asistencia normal',
      })
      if (errMarca) { trabadas.push(v.fecha); continue }

      const { error: errBorra } = await db.rpc('eliminar_clase_extraordinaria', { p_id: v.id })
      if (errBorra) { trabadas.push(v.fecha); continue }

      convertidas.push(v.fecha)
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
  }

  // Los días, la sede y el horario de la ficha ya no se escriben desde acá:
  // los recalcula la base (migración 111) cada vez que cambia una inscripción,
  // y cualquier escritura manual la corrige en silencio. Acá solo se leen de
  // vuelta, para cortar el tramo del historial si algo cambió.
  const { data: actualizado } = await supabase.from('jugadores')
    .select('horario,entrena_lun,entrena_mar,entrena_mie,entrena_jue,entrena_vie,entrena_sab,entrena_dom,sede')
    .eq('id', params.jugadorId).single()
  const campos = {
    horario:     actualizado?.horario ?? null,
    entrena_lun: actualizado?.entrena_lun ?? false,
    entrena_mar: actualizado?.entrena_mar ?? false,
    entrena_mie: actualizado?.entrena_mie ?? false,
    entrena_jue: actualizado?.entrena_jue ?? false,
    entrena_vie: actualizado?.entrena_vie ?? false,
    entrena_sab: actualizado?.entrena_sab ?? false,
    entrena_dom: actualizado?.entrena_dom ?? false,
    sede:       actualizado?.sede ?? null,
  }

  // `jugador_horario_historial` es una bitácora de "qué días entrenaba esta
  // persona en tal fecha".
  //
  // Aclaración importante, porque el comentario anterior decía otra cosa:
  // HOY NO LA LEE NADIE. `grep -rn "jugador_horario_historial" src/` devuelve
  // solo estas dos escrituras y las listas de respaldo. El cálculo real de
  // asistencia (lib/domain/historialAsistencia.ts) deriva todo de las vigencias
  // de `bloque_jugadores`, que es la fuente de verdad. Se mantiene como
  // bitácora, no como insumo de ningún cálculo.
  //
  // Solo se corta el tramo si algo cambió.
  const cambio = campos.horario !== (jugador.horario ?? null) ||
    campos.entrena_lun !== (jugador.entrena_lun ?? false) ||
    campos.entrena_mar !== (jugador.entrena_mar ?? false) ||
    campos.entrena_mie !== (jugador.entrena_mie ?? false) ||
    campos.entrena_jue !== (jugador.entrena_jue ?? false) ||
    campos.entrena_vie !== (jugador.entrena_vie ?? false) ||
    campos.entrena_sab !== (jugador.entrena_sab ?? false) ||
    campos.entrena_dom !== (jugador.entrena_dom ?? false)

  if (cambio) {
    // En Chile, no en UTC: desde las 20:00 el toISOString ya iba un día
    // adelante y el tramo del historial nacía mañana mientras la inscripción
    // (hoyISO) nacía hoy — las dos fechas de la misma operación no coincidían.
    const hoy  = hoyISO()

    // Un tramo que arrancó HOY y ya se está reemplazando hoy no cubrió ningún
    // día: se borra en vez de cerrarse. Antes se lo salteaba con
    // `.lt('vigente_desde', hoy)`, así que cambiarle el horario a alguien dos
    // veces el mismo día dejaba DOS tramos abiertos a la vez y la bitácora
    // pasaba a decir dos cosas distintas sobre la misma fecha.
    const { error: errHoy } = await supabase.from('jugador_horario_historial')
      .delete()
      .eq('jugador_id', params.jugadorId).is('vigente_hasta', null).gte('vigente_desde', hoy)
    if (errHoy) return { error: 'No se pudo actualizar el historial de horarios: ' + errHoy.message }

    // Y los tramos que sí cubrieron días se cierran con ayer, nunca con hoy.
    const { error: errCierre } = await supabase.from('jugador_horario_historial')
      .update({ vigente_hasta: cierreISO() })
      .eq('jugador_id', params.jugadorId).is('vigente_hasta', null)
    if (errCierre) return { error: 'No se pudo cerrar el historial de horarios: ' + errCierre.message }

    const { error: errNuevo } = await supabase.from('jugador_horario_historial').insert({
      jugador_id: params.jugadorId, club_id: clubId,
      horario: campos.horario,
      entrena_lun: campos.entrena_lun, entrena_mar: campos.entrena_mar,
      entrena_mie: campos.entrena_mie, entrena_jue: campos.entrena_jue,
      entrena_vie: campos.entrena_vie,
      entrena_sab: campos.entrena_sab, entrena_dom: campos.entrena_dom,
      vigente_desde: hoy,
    })
    if (errNuevo) return { error: 'No se pudo anotar el cambio en el historial de horarios: ' + errNuevo.message }
  }

  // Qué grupos quedaron sobre su cupo. El cupo no bloquea —el club a veces pasa
  // de doce y prefiere verlo avisado antes que no poder inscribir—, pero avisar
  // solo sirve si alguien lo dice: `agregarJugadorABloque` ya devolvía este dato
  // y ninguna pantalla lo leía, y esta vía ni siquiera lo miraba. Resultado: dos
  // grupos de Menores llegaron a 31 y 32 sobre 30 sin que nada lo mencionara.
  const sobreCupo: { nombre: string; inscritos: number; cupo: number }[] = []
  for (const b of bloques.filter(x => entran.includes(x.id))) {
    if (!b.cupo_maximo) continue
    const { count } = await supabase.from('bloque_jugadores')
      .select('id', { count: 'exact', head: true })
      .eq('bloque_id', b.id).is('vigente_hasta', null)
    if ((count ?? 0) > b.cupo_maximo) {
      sobreCupo.push({ nombre: b.nombre, inscritos: count ?? 0, cupo: b.cupo_maximo })
    }
  }

  return { success: true, campos, extrasConvertidas: convertidas, extrasTrabadas: trabadas, asistenciasSinMover, sobreCupo }
}

export async function quitarJugadorDeBloque(params: { bloqueId: string; jugadorId: string }) {
  const { error: authErr, supabase, clubId } = await requireStaff()
  if (authErr || !supabase || !clubId) return { error: authErr ?? 'Acceso denegado' }

  const { data: bloque } = await supabase.from('bloques_horario')
    .select('id').eq('id', params.bloqueId).eq('club_id', clubId).maybeSingle()
  if (!bloque) return { error: 'Bloque no encontrado' }

  // No se borra: se cierra el período. Que alguien haya dejado el grupo no
  // borra que estuvo, ni las asistencias que tuvo mientras estaba.
  const { error } = await supabase.from('bloque_jugadores')
    .update({ vigente_hasta: cierreISO() })
    .eq('bloque_id', params.bloqueId).eq('jugador_id', params.jugadorId)
    .is('vigente_hasta', null)
  if (error) return { error: 'No se pudo quitar del bloque: ' + error.message }

  return { success: true }
}

// `editarClase` se fue con el módulo Clases: no queda tabla que editar.
