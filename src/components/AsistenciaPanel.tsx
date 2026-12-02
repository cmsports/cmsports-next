'use client'

// ponytail: extraído tal cual desde src/app/asistencia/page.tsx para poder
// embeberlo como tab dentro de Jugadores. El wrapper AppLayout ahora vive
// afuera (en la página que lo usa).

import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
import {
  asignarMontoClaseExtraordinaria, corregirAsistencia, eliminarAsistencia, eliminarClaseExtraordinaria,
  registrarAsistenciaAction, registrarClaseExtraordinaria,
} from '@/app/actions/asistencia'
import { montoIngresado, SIN_CUOTA } from '@/lib/domain/mensualidades'
import { useOnlineStatus } from '@/lib/offline/useOnlineStatus'
import { fechaChile, horaChile } from '@/lib/domain/fechaChile'
import { diaDesdeFecha, hhmm, rangoHorario, ventanaAbierta } from '@/lib/domain/horario'
import { entrenaEnSede, sedeLabel } from '@/lib/domain/sedeGrupo'
import { cargarHistorialClub, cargarHistorialJugador } from '@/lib/supabase/historial'
import { indexar, sesionesDelMes, calendarioJugador, indicadores, type SesionesMes, type DiaCalendario, type EstadoDia, type Indicadores } from '@/lib/domain/historialAsistencia'
import { sumarDias } from '@/lib/domain/cuposDia'
import {
  guardarJugadoresCache,
  obtenerJugadoresCache,
  encolarAsistencia,
  obtenerCola,
  quitarDeCola,
  type AsistenciaPendiente,
} from '@/lib/offline/db'
import { cachedFetch } from '@/lib/query-cache'
import { useEnVivo } from '@/lib/useEnVivo'
import { useModulos } from '@/lib/hooks/useModulos'

// El gráfico arrastra chart.js + react-chartjs-2 (~190 KB) y queda bajo el
// fold, pero al importarlo estático entraba en el bundle de esta pantalla: había
// que descargarlo y parsearlo antes de poder marcar una asistencia, que es lo
// único que el profe viene a hacer acá. Diferido se carga recién cuando ya hay
// algo con qué interactuar. Mismo patrón que `QRCodeSVG` en torneos.
// `ssr: false` porque chart.js necesita el canvas del navegador.
const GraficoAsistencia = dynamic(() => import('@/components/GraficoAsistencia'), {
  ssr: false,
  // Alto aproximado del gráfico (card de 170 + padding + encabezado), para que
  // al aparecer no empuje hacia abajo lo que viene después.
  loading: () => <div style={{ height: 258 }} />,
})

const supabase = createClient()

const card = { background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 14, boxShadow: '0 4px 16px rgba(15,23,42,0.18)', animation: 'entraTarjeta var(--normal) var(--curva) both' } as const
const text = '#0f172a'
const muted = '#64748b'
const hint = '#94a3b8'

const nombresMes = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']
function formatFechaLarga(fecha: string) {
  return new Date(fecha + 'T12:00:00').toLocaleDateString('es-CL', { weekday: 'long', day: 'numeric', month: 'long' })
}

const DIA_CORTO: Record<string, string> = { lun: 'Lun', mar: 'Mar', mie: 'Mié', jue: 'Jue', vie: 'Vie', sab: 'Sáb', dom: 'Dom' }
function fechaCorta(iso: string, dia: string): string {
  const [, m, d] = iso.split('-')
  return `${DIA_CORTO[dia] ?? dia} ${Number(d)} ${nombresMes[Number(m) - 1]?.slice(0, 3).toLowerCase() ?? m}`
}
// Mismos colores que el calendario histórico. Antes la clase extra iba en
// morado acá y amarilla allá; el morado quedó para el día suspendido.
const ESTADO_ASISTENCIA: Record<EstadoDia, { label: string; color: string; bg: string }> = {
  presente: { label: 'Asistió', color: '#16a34a', bg: '#f0fdf4' },
  ausente: { label: 'Faltó', color: '#dc2626', bg: '#fef2f2' },
  pendiente: { label: 'Por marcar', color: '#2563eb', bg: '#eff6ff' },
  extraordinaria: { label: 'Clase extra', color: '#a16207', bg: '#fefce8' },
  suspendido: { label: 'Suspendido', color: '#7c3aed', bg: '#f5f3ff' },
}

function marcaTiempoActual() {
  return Date.now()
}

/** Un bloque que se dicta hoy, con lo justo para elegirlo en pantalla. */
type BloqueDelDia = {
  id: string
  nombre: string
  sede: string
  hora_inicio: string
  hora_fin: string
  dia_semana: string
}

/** Una clase extra ya registrada hoy. */
type ClaseExtraHoy = {
  id: string
  jugador_id: string
  bloque_id: string | null
  hora: string | null
  monto: number | null
}

// Día de la semana de hoy en el formato del horario ('lun'..'vie').
function diaDeHoy(): string {
  return ['dom', 'lun', 'mar', 'mie', 'jue', 'vie', 'sab'][
    new Date(fechaChile() + 'T12:00:00').getDay()
  ]
}

export default function AsistenciaPanel({ perfil }: { perfil: any }) {
  // Pasar lista optimizado para la cancha: el profe está de pie, con el
  // teléfono en una mano y una pelota en la otra. Es un módulo y no una mejora
  // para todos porque cambia cómo se ve la pantalla que Buin usa todos los
  // días, y eso se enciende cuando el club lo pide, no de sorpresa.
  //
  // Sin sesión —el marcador público de /asistencia/[codigo]— no hay club, los
  // módulos llegan vacíos y `tiene` da false: se comporta como siempre.
  const { tiene } = useModulos()
  const listaRapida = tiene('pasar_lista_rapido')

  const [jugadores, setJugadores] = useState<any[]>([])
  // Sesiones del mes por jugador, derivadas de sus bloques. Las columnas
  // `sesiones_usadas`/`sesiones_limite` no sirven: arrastran el mes anterior y
  // el límite sale de un campo manual que inscribir en un grupo no actualiza.
  const [sesionesPorJug, setSesionesPorJug] = useState<Record<string, SesionesMes>>({})
  const [asistencias, setAsistencias] = useState<any[]>([])
  const [busqueda, setBusqueda] = useState('')
  const [loading, setLoading] = useState(true)
  const [registrando, setRegistrando] = useState<string | null>(null)
  const [registrandoAusente, setRegistrandoAusente] = useState<string | null>(null)
  const [eliminando, setEliminando] = useState<string | null>(null)
  const [jugadorPropio, setJugadorPropio] = useState<any>(null)
  const [yaRegistroHoy, setYaRegistroHoy] = useState(false)
  const [mensaje, setMensaje] = useState<{ tipo: 'ok' | 'error'; texto: string } | null>(null)
  // Vista del jugador: sus últimos 40 días con fecha, no solo el día de hoy.
  // Mismo motor que Asistencia Histórica (calendarioJugador), así que un día
  // vencido sin registro cuenta como falta acá también.
  const [diasMiAsistencia, setDiasMiAsistencia] = useState<DiaCalendario[]>([])
  const [indMiAsistencia, setIndMiAsistencia] = useState<Indicadores | null>(null)

  const [pendientesCount, setPendientesCount] = useState(0)
  // Asistencias de la cola offline que el servidor rechazó definitivamente.
  const [rechazosSync, setRechazosSync] = useState<string[]>([])

  // Los bloques que se dictan hoy y quiénes están inscritos en cada uno. Sirven
  // para achicar la lista al pasar lista; no mandan sobre la asistencia, que
  // sigue siendo tocar un nombre.
  // Dos listas y a propósito. Los filtros muestran toda la semana, para poder
  // buscar a cualquiera. Pero "hoy entrena o no" tiene que salir solo de los
  // bloques de hoy: si sale de todos, nadie es candidato a clase extra nunca.
  const [bloquesDelDia, setBloquesDelDia] = useState<BloqueDelDia[]>([])
  const [inscritosDe,   setInscritosDe]   = useState<Record<string, string[]>>({})
  // Los grupos de la fecha elegida que el club marcó sin clase.
  const [suspendidosDia, setSuspendidosDia] = useState<Set<string>>(() => new Set())
  const [sedeSel,      setSedeSel]      = useState('')
  const [bloqueSel,    setBloqueSel]    = useState('')

  // Los que vinieron a un grupo que no es el suyo. Van aparte de `asistencias`
  // porque no descuentan sesión ni cuentan en el porcentaje: se cobran aparte.
  const [extrasHoy,    setExtrasHoy]    = useState<ClaseExtraHoy[]>([])
  const [filtrosAbiertos, setFiltrosAbiertos] = useState(false)
  const [sedeFiltraTabla, setSedeFiltraTabla] = useState('')
  const [mostrarOtros, setMostrarOtros] = useState(false)
  // Salida de emergencia para el día sin grupos: si el horario quedó mal
  // cargado, el profe igual tiene que poder pasar lista.
  const [verTodosIgual, setVerTodosIgual] = useState(false)
  const [buscaOtro,    setBuscaOtro]    = useState('')

  const [modalMonto,   setModalMonto]   = useState<ClaseExtraHoy | null>(null)
  const [montoTexto,   setMontoTexto]   = useState('')
  const [errorMonto,   setErrorMonto]   = useState('')
  const [guardandoMonto, setGuardandoMonto] = useState(false)

  // Modal previo al registro: el profesor elige si la clase tiene cargo o no.
  const [pendienteExtra, setPendienteExtra] = useState<{ jugadorId: string; bloqueId?: string | null } | null>(null)

  // Los bloques de hoy del propio jugador, para saber si puede marcarse.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [misBloquesHoy, setMisBloquesHoy] = useState<any[] | null>(null)
  // Le tocaba entrenar hoy, pero el día está marcado sin clase.
  // Lo mismo pero para el staff, sobre el día que está mirando.
  const [suspension,    setSuspension]    = useState<{ grupos: number; motivo: string | null; sedes: string[] } | null>(null)
  // Sube cada vez que llega un cambio en vivo. Es lo que obliga a recalcular
  // los grupos del día y sus inscritos, que viven en un efecto aparte.
  const [revision, setRevision] = useState(0)

  const [fechaVista, setFechaVista] = useState(() => fechaChile())
  const [asistenciasDia, setAsistenciasDia] = useState<any[]>([])
  const [cargandoDia, setCargandoDia] = useState(false)

  const router = useRouter()
  const online = useOnlineStatus()
  const hoy = fechaChile()
  const hora = horaChile()
  const clubId = perfil?.club_id ?? null
  const esAdminOProfesor = perfil?.rol === 'admin' || perfil?.rol === 'profesor' || perfil?.rol === 'superadmin'
  // El profesor marca la clase extra; el precio lo decide un administrador.
  const puedeMontos = perfil?.rol === 'admin' || perfil?.rol === 'superadmin'
  // El calendario llega a los días que todavía no pasan, para poder revisar qué
  // grupo se dicta y quiénes están inscritos. Pero ahí no se pasa lista: marcar
  // presente en una clase que no ocurrió descuenta una sesión y entra en el
  // porcentaje. El servidor ya lo rechaza (`fechaFutura`); esto es para que el
  // botón no prometa algo que la acción va a negar.
  const esFuturo = fechaVista > hoy

  const sincronizarCola = useCallback(async (cid?: string) => {
    const id = cid || clubId
    if (!id) return
    const cola = await obtenerCola()
    const pendientes = cola.filter(c => c.clubId === id)
    const rechazados: string[] = []

    for (const item of pendientes) {
      try {
        const result = await registrarAsistenciaAction(item.clubId, item.jugadorId, item.fecha, item.hora, item.bloqueId)
        if (!result.error) { await quitarDeCola(item.id); continue }
        // El servidor contestó y dijo que no. Eso no se arregla reintentando:
        // pasa cuando al jugador lo borraron o lo traspasaron a otro club
        // mientras su asistencia esperaba en la cola. Antes el ítem se quedaba
        // para siempre, se reintentaba en cada reconexión y el cartel de
        // "N pendientes" no se limpiaba nunca. Se saca y se avisa de quién es.
        await quitarDeCola(item.id)
        rechazados.push(`${item.jugadorNombre} (${item.fecha}): ${result.error}`)
      } catch {
        // Se cayó la conexión a mitad de camino: este sí es transitorio, así
        // que el ítem se queda en la cola para el próximo intento.
      }
    }

    setRechazosSync(rechazados)
  }, [clubId])

  const cargarDatos = useCallback(async (cid?: string) => {
    const id = cid || clubId
    if (!id) return
    const cola = await obtenerCola()
    const pendientesHoy: AsistenciaPendiente[] = cola.filter(c => c.clubId === id && c.fecha === hoy)
    setPendientesCount(cola.filter(c => c.clubId === id).length)

    if (!navigator.onLine) {
      const cached = await obtenerJugadoresCache(id)
      setJugadores((cached as any[]) || [])
      setAsistencias(pendientesHoy.map(p => ({ id: p.id, jugador_id: p.jugadorId, hora: p.hora, pendienteSync: true })))
      if (perfil?.jugador_id) {
        setYaRegistroHoy(pendientesHoy.some(p => p.jugadorId === perfil.jugador_id))
      }
      return
    }

    const jugKey = perfil?.rol === 'jugador' && perfil.jugador_id
      ? `asist:jug:${perfil.jugador_id}`
      : `asist:jugs:${id}`

    let j: any[]
    try {
      // El padrón completo del club, no solo los que hoy tienen bloque. Esta
      // lista es el universo: de acá salen los nombres de la tabla de arriba y
      // los candidatos a clase extra, que por definición son los que NO están
      // en el grupo. Quién aparece para pasar lista lo decide `inscritosDe`,
      // que sí se calcula contra la fecha que se está mirando.
      j = await cachedFetch(jugKey, async () => {
        let q = supabase.from('jugadores')
          .select('id,nombre,categoria,horario,entrena_lun,entrena_mar,entrena_mie,entrena_jue,entrena_vie,sede')
          .eq('club_id', id).eq('estado', 'activo')
          // Las visitas de torneos y ligas (es_externo) no son del padrón: sin
          // este filtro llenaban la lista con "55", "56", "6"... como clase extra.
          .or('es_externo.is.null,es_externo.eq.false').order('nombre')
        if (perfil?.rol === 'jugador' && perfil.jugador_id) q = q.eq('id', perfil.jugador_id)
        const { data, error } = await q
        if (error) throw error
        return data || []
      }, 60_000, ['jugadores'])
    } catch (e: any) {
      setMensaje({ tipo: 'error', texto: e?.message || 'No fue posible cargar los jugadores' })
      return
    }

    const { data: a, error: asistenciasError } = await supabase
      .from('asistencia').select('id,jugador_id,hora,fecha,estado')
      .eq('club_id', id).eq('fecha', hoy).order('hora', { ascending: false })
    if (asistenciasError) {
      setMensaje({ tipo: 'error', texto: asistenciasError.message })
      return
    }
    setJugadores(j)
    await guardarJugadoresCache(id, j || [])

    const yaSincronizadas = new Set((a || []).map((x: any) => x.jugador_id))
    const pendientesSinSincronizar = pendientesHoy
      .filter(p => !yaSincronizadas.has(p.jugadorId))
      .map(p => ({ id: p.id, jugador_id: p.jugadorId, hora: p.hora, pendienteSync: true }))
    const asistenciasHoy = [...(a || []), ...pendientesSinSincronizar]
    setAsistencias(asistenciasHoy)

    if (perfil?.jugador_id) {
      setYaRegistroHoy((a || []).some((as: any) => as.jugador_id === perfil.jugador_id) || pendientesHoy.some(p => p.jugadorId === perfil.jugador_id))
    }

    // Una sola consulta para todo el club y después se reparte en memoria: una
    // por jugador serían decenas de viajes para pintar la misma lista.
    const [anioMes, mesNum] = hoy.split('-').map(Number)
    const historialMes = await cargarHistorialClub(
      id,
      `${hoy.slice(0, 7)}-01`,
      `${hoy.slice(0, 7)}-${new Date(anioMes, mesNum, 0).getDate()}`,
    )
    const datosMes = { ...historialMes, hoy }
    const indice = indexar(datosMes)
    setSesionesPorJug(Object.fromEntries(
      (j || []).map((x: any) => [x.id, sesionesDelMes(x.id, datosMes, hoy, indice)]),
    ))
  }, [clubId, hoy, perfil])

  // Las clases extra del día que se está mirando. Si la migración 098 todavía
  // no corrió, esto devuelve error y data null: el `?? []` lo absorbe y la
  // pantalla queda como antes.
  // Las de la fecha elegida. Antes cargaba dos fechas porque la lista de
  // registro escribía siempre en hoy aunque se mirara otro día; ahora manda una
  // sola fecha en toda la pantalla y esa distinción sobra.
  const cargarExtras = useCallback(async (fecha: string, cid?: string) => {
    const id = cid || clubId
    if (!id) return
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any).from('clases_extraordinarias')
      .select('id,jugador_id,bloque_id,hora,monto')
      .eq('club_id', id).eq('fecha', fecha)
    setExtrasHoy((data ?? []) as ClaseExtraHoy[])
  }, [clubId])

  // El staff marca el día sin clase en Horario y acá no había ninguna señal:
  // se podía pasar lista de un día que el club dio por suspendido, y esas
  // asistencias no las descuenta nadie. Es aviso, no control: marcarlo y
  // deshacerlo se sigue haciendo en Horario, que es donde vive el horario.
  const cargarSuspension = useCallback(async (fecha: string, cid?: string) => {
    const id = cid || clubId
    if (!id || !esAdminOProfesor) return
    // Un solo viaje en vez de dos. Antes se traían todos los bloques del club
    // solo para quedarse con sus ids y volver a preguntar por las excepciones
    // de esa fecha; el `!inner` deja que Postgres haga ese cruce por la clave
    // foránea `bloque_id` y filtre por club del otro lado. Desde el navegador
    // cada viaje son ~320 ms, y esto se llama cada vez que se cambia de día.
    const { data } = await supabase.from('bloque_excepciones')
      .select('motivo,bloques_horario!inner(club_id,sede)')
      .eq('fecha', fecha)
      .eq('bloques_horario.club_id', id)
    const filas = (data ?? []) as unknown as { motivo: string | null; bloques_horario: { sede: string } | null }[]
    // Buin a veces cancela un recinto y el otro no: el aviso dice cuál.
    const sedes = [...new Set(filas.map(f => f.bloques_horario?.sede).filter(Boolean))] as string[]
    setSuspension(filas.length === 0
      ? null
      : { grupos: filas.length, motivo: filas.map(f => f.motivo).find(Boolean) ?? null, sedes })
  }, [clubId, esAdminOProfesor])

  const cargarAsistenciasDia = useCallback(async (fecha: string) => {
    if (!clubId) return
    setCargandoDia(true)
    const { data, error } = await supabase.from('asistencia').select('id,jugador_id,hora,fecha,estado').eq('club_id', clubId).eq('fecha', fecha).order('hora', { ascending: false })
    if (error) setMensaje({ tipo: 'error', texto: error.message })
    setAsistenciasDia(data || [])
    setCargandoDia(false)
  }, [clubId])

  // Los últimos 40 días del jugador, para su propia vista. Separado de
  // `cargarDatos` porque ese trae el padrón del día para pasar lista y este
  // trae el calendario de una sola persona a 40 días — cosas distintas que
  // conviene poder refrescar por separado.
  const cargarMiHistorial = useCallback(async () => {
    if (!perfil?.jugador_id || !clubId) return
    const desde = sumarDias(hoy, -40)
    const historial = await cargarHistorialJugador(clubId, perfil.jugador_id, desde, hoy)
    const dias = calendarioJugador(perfil.jugador_id, desde, hoy, { ...historial, hoy })
    setDiasMiAsistencia(dias.slice().reverse())
    setIndMiAsistencia(indicadores(dias))
  }, [clubId, perfil?.jugador_id, hoy])

  useEffect(() => {
    async function cargar() {
      if (!perfil) { router.push('/login'); return }
      if (perfil.rol === 'jugador' && perfil.jugador_id) {
        const cliente = createClient()
        const { data: j } = await cliente.from('jugadores').select('id,nombre').eq('id', perfil.jugador_id).single()
        setJugadorPropio(j)
        void cargarMiHistorial()
      }
      if (perfil.club_id) {
        if (navigator.onLine) await sincronizarCola(perfil.club_id)
        await cargarDatos(perfil.club_id)
        await cargarExtras(fechaChile(), perfil.club_id)
      }
      setLoading(false)
    }
    void cargar()
  }, [cargarDatos, cargarExtras, cargarMiHistorial, perfil, router, sincronizarCola])

  // Las extras y el aviso de día suspendido se recargan al cambiar el día que
  // se está mirando.
  useEffect(() => {
    if (!clubId || !fechaVista) return
    void cargarExtras(fechaVista)
    void cargarSuspension(fechaVista)
  }, [cargarExtras, cargarSuspension, clubId, fechaVista])

  useEffect(() => {
    if (online && clubId) {
      void sincronizarCola(clubId).then(() => cargarDatos(clubId))
    }
  }, [cargarDatos, clubId, online, sincronizarCola])


  // Los bloques que se dictan hoy y sus inscritos. Es lo que permite pasar
  // lista de a un grupo en vez de buscar veinte nombres entre ciento tres.
  //
  // Si esta consulta falla o el día no tiene bloques, la pantalla se queda con
  // la lista completa y sin filtros: es exactamente como funcionaba antes, y
  // el profe nunca se queda sin poder pasar lista.
  // Todo se calcula para la FECHA ELEGIDA, no para hoy. Es lo que permite
  // completar el dia que se olvido: los grupos que se dictaban ese dia y los
  // que estaban inscritos ENTONCES, que no son necesariamente los de ahora.
  useEffect(() => {
    if (!clubId || !esAdminOProfesor || !fechaVista) return
    let vigente = true
    void (async () => {
      const dia = diaDesdeFecha(fechaVista)

      const { data: bloques } = await supabase.from('bloques_horario')
        .select('id,nombre,sede,hora_inicio,hora_fin,dia_semana')
        .eq('club_id', clubId).eq('dia_semana', dia)
        .lte('vigente_desde', fechaVista)
        .or(`vigente_hasta.is.null,vigente_hasta.gte.${fechaVista}`)
        .order('hora_inicio')
      if (!vigente) return

      const delDia = (bloques ?? []) as BloqueDelDia[]
      if (delDia.length === 0) { setBloquesDelDia([]); setInscritosDe({}); setSuspendidosDia(new Set()); return }

      // Las inscripciones tal como estaban esa fecha, no las abiertas de hoy:
      // alguien pudo haber salido del grupo la semana pasada y ese dia si
      // entrenaba.
      //
      // Acotada a los grupos de este club y de este día. Antes venía sin filtro
      // y se descartaba en el navegador: son cuatro clubes en la misma base, así
      // que traía las inscripciones de todos para usar las de uno.
      const [{ data: rel }, { data: exc }] = await Promise.all([
        supabase.from('bloque_jugadores')
          .select('bloque_id,jugador_id')
          .in('bloque_id', delDia.map(b => b.id))
          .lte('vigente_desde', fechaVista)
          .or(`vigente_hasta.is.null,vigente_hasta.gte.${fechaVista}`),
        // Cuáles de esos grupos están marcados sin clase: a sus inscritos no
        // se les ofrece Presente/Ausente. Así se llegó a las faltas de Paine
        // del 13 y 27 de noviembre: el día estaba suspendido y la lista
        // dejaba marcar igual.
        supabase.from('bloque_excepciones').select('bloque_id')
          .in('bloque_id', delDia.map(b => b.id)).eq('fecha', fechaVista),
      ])
      if (!vigente) return

      const porBloque: Record<string, string[]> = {}
      for (const r of rel ?? []) {
        ;(porBloque[r.bloque_id] ??= []).push(r.jugador_id)
      }
      setBloquesDelDia(delDia)
      setInscritosDe(porBloque)
      setSuspendidosDia(new Set((exc ?? []).map((e: { bloque_id: string }) => e.bloque_id)))
    })()
    return () => { vigente = false }
  }, [clubId, esAdminOProfesor, fechaVista, revision])

  // Los bloques que le tocan hoy al propio jugador.
  useEffect(() => {
    if (!perfil?.jugador_id || esAdminOProfesor) return
    let vigente = true
    void (async () => {
      const { data } = await supabase.from('bloque_jugadores')
        .select('bloques_horario(id,nombre,dia_semana,hora_inicio,hora_fin,activo,vigente_desde,vigente_hasta)')
        .eq('jugador_id', perfil.jugador_id).is('vigente_hasta', null)
      if (!vigente) return
      const dia = diaDeHoy()
      const suyos = (data ?? [])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((r: any) => r.bloques_horario)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((b: any) => b && b.activo && b.dia_semana === dia
          && b.vigente_desde <= hoy && (b.vigente_hasta === null || b.vigente_hasta >= hoy))

      // Lo mismo que comprueba el servidor antes de dejar marcar: si el día
      // está sin clase, no hay entrenamiento que anunciar. Si el panel dijera
      // "tu entrenamiento es a las 17:00" y el botón contestara "hoy no hay
      // clase", el alumno pensaría que la app está rota.
      const { data: susp } = suyos.length > 0
        ? await supabase.from('bloque_excepciones').select('bloque_id')
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .in('bloque_id', suyos.map((b: any) => b.id)).eq('fecha', hoy)
        : { data: [] }
      if (!vigente) return
      const sinClase = new Set((susp ?? []).map((e: { bloque_id: string }) => e.bloque_id))

      setMisBloquesHoy(suyos
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((b: any) => !sinClase.has(b.id))
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .sort((a: any, b: any) => hhmm(a.hora_inicio).localeCompare(hhmm(b.hora_inicio))))
    })()
    return () => { vigente = false }
  }, [perfil?.jugador_id, esAdminOProfesor, hoy])

  useEffect(() => {
    if (!clubId || !fechaVista || fechaVista === hoy) return
    const carga = window.setTimeout(() => { void cargarAsistenciasDia(fechaVista) }, 0)
    return () => window.clearTimeout(carga)
  }, [cargarAsistenciasDia, clubId, fechaVista, hoy])

  // Antes acá había un canal armado a mano que escuchaba solo `asistencia` y
  // `clases_extraordinarias`. Tenía dos agujeros que juntos explicaban casi
  // todos los reportes de "la lista muestra cualquier cosa":
  //
  // Nadie escuchaba `bloque_jugadores`, así que quitarle un grupo a alguien en
  // su ficha no movía nada acá hasta recargar a mano.
  //
  // Y el canal nunca invalidaba el caché. Llegaba el evento, se volvía a pedir
  // la lista, y `cachedFetch` devolvía lo mismo que ya tenía guardado: la
  // pantalla se enteraba del cambio y repintaba lo viejo, que se ve idéntico a
  // un bug de datos.
  //
  // `useEnVivo` hace las dos cosas —tira el caché de esas tablas y agrupa la
  // ráfaga— y es lo que usa el resto del sistema.
  const refrescar = useCallback(() => {
    if (!clubId) return
    void cargarDatos(clubId)
    void cargarExtras(fechaVista)
    void cargarSuspension(fechaVista)
    if (fechaVista !== hoy) void cargarAsistenciasDia(fechaVista)
    if (perfil?.rol === 'jugador') void cargarMiHistorial()
    // Los grupos del día y sus inscritos viven en otro efecto, con la fecha en
    // las dependencias. Sin este contador no se enteran de un cambio de
    // inscripciones, que es justo lo que hay que reflejar.
    setRevision(r => r + 1)
  }, [cargarAsistenciasDia, cargarDatos, cargarExtras, cargarMiHistorial, cargarSuspension, clubId, fechaVista, hoy, perfil?.rol])

  useEnVivo(
    ['asistencia', 'clases_extraordinarias', 'bloque_jugadores', 'bloques_horario', 'bloque_excepciones'],
    clubId,
    refrescar,
    // `bloque_jugadores` y `bloque_excepciones` cuelgan del bloque y no llevan
    // club, así que esas dos van sin filtro: llega el eco de los otros clubes,
    // que es mucho más barato que perderse un cambio propio.
    { conClub: ['asistencia', 'clases_extraordinarias', 'bloques_horario'] },
  )

  /**
   * El jugador vino a un grupo que no es el suyo. Se cobra aparte.
   *
   * El bloque es opcional: si hay un horario elegido se usa ese, y si no queda
   * sin grupo hasta que alguien lo complete. Marcar que alguien vino tiene que
   * ser un toque; de qué grupo fue y cuánto cuesta se resuelve después.
   */
  async function registrarExtra(jugadorId: string, bloqueId?: string | null, monto?: number | null) {
    setRegistrando(jugadorId)
    const delFiltro = bloquesDelDia.some(b => b.id === bloqueSel) ? bloqueSel : ''
    const bloque = (bloqueId ?? delFiltro) || null
    const res = await registrarClaseExtraordinaria({
      jugadorId, fecha: fechaVista, bloqueId: bloque,
      hora: fechaVista !== hoy && bloqueElegido ? hhmm(bloqueElegido.hora_inicio) : hora,
      monto: monto ?? null,
    })
    setRegistrando(null)
    if (res.error) {
      setMensaje({ tipo: 'error', texto: res.error })
      setTimeout(() => setMensaje(null), 6000)
      return
    }
    setBuscaOtro('')
    // La fecha que se está mirando, no hoy: la clase extra se escribió en
    // `fechaVista`, así que recargar hoy dejaba la que se acababa de anotar sin
    // aparecer mientras se completaba un día pasado.
    await cargarExtras(fechaVista)
  }

  async function guardarMonto() {
    if (!modalMonto) return
    const monto = montoIngresado(montoTexto)
    if (monto != null && monto < 0) { setErrorMonto('El monto no puede ser negativo.'); return }
    setGuardandoMonto(true)
    setErrorMonto('')
    const res = await asignarMontoClaseExtraordinaria({ id: modalMonto.id, monto })
    setGuardandoMonto(false)
    if (res.error) { setErrorMonto(res.error); return }
    setModalMonto(null)
    await cargarExtras(fechaVista)
  }

  async function borrarExtra(id: string) {
    if (!confirm('¿Borrar esta clase extra?')) return
    setEliminando(id)
    const res = await eliminarClaseExtraordinaria({ id })
    setEliminando(null)
    if (res.error) { setMensaje({ tipo: 'error', texto: res.error }); setTimeout(() => setMensaje(null), 6000); return }
    setModalMonto(null)
    await cargarExtras(fechaVista)
  }

  async function registrarAsistencia(jugadorId: string) {
    if (yaRegistrado.has(jugadorId)) return

    // Quien ese día no tiene ningún bloque no puede tener una asistencia
    // normal: no había clase suya que cumplir. Se registra directo como clase
    // extra, sin preguntar nada. Antes esto le descontaba una sesión del plan y
    // el día ni siquiera aparecía en su calendario, porque no estaba programado.
    if (esAdminOProfesor && bloquesDelDia.length > 0 && !tieneBloqueEseDia(jugadorId)) {
      await registrarExtra(jugadorId, null)
      return
    }

    setRegistrando(jugadorId)

    // La hora sale del bloque elegido cuando se completa un día pasado: poner
    // la hora actual dejaría una llegada a las once de la noche en una clase de
    // las cinco de la tarde.
    const horaRegistro = fechaVista !== hoy && bloqueElegido
      ? hhmm(bloqueElegido.hora_inicio)
      : hora

    // Sin conexión solo se encola el día de hoy: la cola se pensó para pasar
    // lista en la cancha, y completar un día viejo desde ahí sería adivinar.
    if (!navigator.onLine && fechaVista === hoy) {
      const jug = jugadores.find(j => j.id === jugadorId)
      const item: AsistenciaPendiente = {
        id: `pending-${jugadorId}-${hoy}`,
        clubId: clubId!,
        jugadorId,
        fecha: hoy,
        hora,
        jugadorNombre: jug?.nombre || '',
        creadoEn: marcaTiempoActual(),
        bloqueId: bloqueDeHoyPara(jugadorId),
      }
      await encolarAsistencia(item)
      setAsistencias(prev => [...prev, { id: item.id, jugador_id: jugadorId, hora, pendienteSync: true }])
      setPendientesCount(prev => prev + 1)
      setRegistrando(null)
      setBusqueda('')
      return
    }

    const result = await registrarAsistenciaAction(clubId!, jugadorId, fechaVista, horaRegistro, bloqueDeHoyPara(jugadorId))
    if (result.error) {
      setMensaje({ tipo: 'error', texto: result.error })
      setRegistrando(null)
      return
    }
    // El día que se está mirando, como hace `registrarAusente`: la asistencia se
    // escribió en `fechaVista`, así que recargar hoy dejaba el nombre sin pasar
    // a "Registrado" mientras se completaba un día pasado.
    if (fechaVista === hoy) await cargarDatos()
    else await cargarAsistenciasDia(fechaVista)
    setRegistrando(null)
    setBusqueda('')
  }

  async function registrarAusente(jugadorId: string) {
    setRegistrandoAusente(jugadorId)
    const result = await corregirAsistencia({ jugadorId, fecha: fechaVista, estado: 'ausente' })
    if (result.error) {
      setMensaje({ tipo: 'error', texto: result.error })
      setTimeout(() => setMensaje(null), 6000)
    } else {
      if (fechaVista === hoy) await cargarDatos()
      else await cargarAsistenciasDia(fechaVista)
    }
    setRegistrandoAusente(null)
  }

  async function handleEliminar(asistenciaId: string, nombreJugador: string) {
    if (!confirm(`¿Eliminar asistencia de ${nombreJugador}?`)) return
    setEliminando(asistenciaId)
    const result = await eliminarAsistencia(asistenciaId)
    if (result.error) {
      setMensaje({ tipo: 'error', texto: result.error })
    } else if (fechaVista === hoy) {
      await cargarDatos()
    } else {
      await cargarAsistenciasDia(fechaVista)
    }
    setEliminando(null)
  }

  const esJugador = perfil?.rol === 'jugador'

  // El grupo que le toca hoy, solo para saludarlo con el nombre. Ya no decide
  // nada: el jugador no marca, así que no hay ventana que calcular.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const miBloqueAbierto = misBloquesHoy?.find((b: any) => ventanaAbierta(b.hora_inicio, b.hora_fin, hora)) ?? null
  // Recinto y horario, en ese orden: es como el profe piensa el día. Llega a
  // una sede, a una hora, y tiene a ese grupo enfrente.
  //
  // Solo los grupos de HOY. Antes salían los de toda la semana y eran diecisiete
  // pastillas un martes que tiene dos grupos: elegir una era encontrarse con
  // gente que hoy no entrena. Y esta lista escribe en la fecha de hoy, así que
  // ofrecer el grupo del jueves es invitar a marcar presente a quien no vino.
  //
  // Para alguien de otro grupo está "Vino alguien de otro grupo", que se busca
  // por nombre y queda como clase extra.
  // Lo de acá abajo se recalculaba en cada render, y pasar lista son veinte
  // clics seguidos: cada marca cambia `asistencias` y arrastraba consigo estos
  // `Set`, `sort` y `filter` que no dependen de eso. Memoizados, un clic solo
  // rehace lo que de verdad cambió.
  const sedesHoy = useMemo(() => [...new Set(bloquesDelDia.map(b => b.sede))].sort(), [bloquesDelDia])
  // Con una sola sede no hay nada que elegir: el paso sobra y se salta.
  const sedeEfectiva = sedesHoy.length === 1 ? sedesHoy[0] : sedeSel
  const bloquesDeLaSede = useMemo(() => (sedeEfectiva
    ? bloquesDelDia.filter(b => b.sede === sedeEfectiva)
    : bloquesDelDia
  ).slice().sort((a, b) => hhmm(a.hora_inicio).localeCompare(hhmm(b.hora_inicio))), [bloquesDelDia, sedeEfectiva])

  const inscritosDelBloque = useMemo(
    () => bloqueSel ? new Set(inscritosDe[bloqueSel] ?? []) : null,
    [bloqueSel, inscritosDe])

  // El campo se actualiza al instante y la lista se filtra en segundo plano,
  // interrumpible si llega otra tecla. Y el `toLowerCase()` de la búsqueda sale
  // del callback: se estaba haciendo una vez por jugador.
  const busquedaDiferida = useDeferredValue(busqueda)
  const filtrados = useMemo(() => {
    const q = busquedaDiferida.toLowerCase()
    return jugadores.filter(j =>
      j.nombre?.toLowerCase().includes(q) &&
      (!inscritosDelBloque || inscritosDelBloque.has(j.id))
    )
  }, [jugadores, busquedaDiferida, inscritosDelBloque])

  const bloqueElegido = bloquesDelDia.find(b => b.id === bloqueSel) ?? null

  // Ese día no se dicta nada: feriado, un día sin grupos (un club que no abre el fin de semana), o el horario sin cargar.
  const sinGruposEseDia = esAdminOProfesor && bloquesDelDia.length === 0

  // Cambiar de día resetea el grupo elegido y la salida de emergencia: los dos
  // son decisiones sobre el día que se estaba mirando, no sobre el siguiente.
  function irAFecha(fecha: string) {
    setFechaVista(fecha)
    setBloqueSel('')
    setVerTodosIgual(false)
  }

  // Los que ese día no están en ningún bloque: para ellos, venir es una clase
  // extra. Sale de los bloques de la fecha elegida, no de la semana entera: si
  // contara toda la semana, nadie sería candidato nunca.
  const conBloqueEseDia = new Set(Object.values(inscritosDe).flat())
  function tieneBloqueEseDia(jugadorId: string) {
    return conBloqueEseDia.has(jugadorId)
  }
  /** Todos sus grupos de ese día están suspendidos: no hay clase a la que venir ni faltar. */
  function suspendidoEseDia(jugadorId: string) {
    if (suspendidosDia.size === 0) return false
    const suyos = Object.entries(inscritosDe).filter(([, ids]) => ids.includes(jugadorId)).map(([b]) => b)
    return suyos.length > 0 && suyos.every(b => suspendidosDia.has(b))
  }

  /**
   * A qué bloque atribuirle la asistencia que se está por marcar — para que
   * el reporte de Reportes pueda decir "vino a Martes 18:00, Sede Centro" en
   * vez de tener que adivinarlo después.
   *
   * Si hay un bloque elegido en el filtro y el jugador está inscrito ahí, es
   * ese. Si no hay filtro pero el jugador solo tiene un bloque hoy, es ese
   * (el caso normal, un socio con un solo horario). Si está en más de uno y
   * no hay filtro que desempate, se manda `null` en vez de adivinar cuál: un
   * dato ausente se nota en el reporte, uno incorrecto no.
   */
  function bloqueDeHoyPara(jugadorId: string): string | null {
    if (bloqueSel && inscritosDelBloque?.has(jugadorId)) return bloqueSel
    const suyos = Object.entries(inscritosDe).filter(([, ids]) => ids.includes(jugadorId))
    return suyos.length === 1 ? suyos[0][0] : null
  }

  // Candidatos a clase extra: cualquiera que no esté inscrito en el bloque
  // elegido. La base vuelve a comprobarlo antes de escribir.
  const yaTieneExtra = useMemo(() => new Set(extrasHoy.map(e => e.jugador_id)), [extrasHoy])
  const buscaOtroDiferido = useDeferredValue(buscaOtro)
  const otrosJugadores = useMemo(() => {
    if (!bloqueSel) return []
    const q = buscaOtroDiferido.toLowerCase()
    return jugadores.filter(j =>
      !inscritosDelBloque?.has(j.id) &&
      !yaTieneExtra.has(j.id) &&
      j.nombre?.toLowerCase().includes(q))
  }, [bloqueSel, jugadores, inscritosDelBloque, yaTieneExtra, buscaOtroDiferido])

  const extrasMostradas = extrasHoy
  // Un mapa en vez de `jugadores.find(...)`: esto se llama una vez por clase
  // extra en pantalla, y cada `find` recorría la lista entera del club.
  const nombrePorJugador = useMemo(() => {
    const m = new Map<string, string>()
    for (const j of jugadores) m.set(j.id, j.nombre ?? '—')
    return m
  }, [jugadores])
  const nombreDe = (id: string) => nombrePorJugador.get(id) ?? '—'
  const fmtMonto = (n: number | null) => n == null ? null : '$' + Number(n).toLocaleString('es-CL')

  const asistenciasMostradas = fechaVista === hoy ? asistencias : asistenciasDia

  // Quién ya está marcado en la fecha elegida. La lista de registro manual se
  // apaga con esto, así que tiene que salir del día que se está pasando y no
  // siempre de hoy.
  const yaRegistrado = new Set(asistenciasMostradas.map(a => a.jugador_id))

  const sedesDisponibles = useMemo(() =>
    [...new Set(jugadores.map((j: any) => j.sede).filter((s: string) => s && s !== 'ambos'))].sort() as string[]
  , [jugadores])

  const jugadorBloqueNombreMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const [bloqueId, ids] of Object.entries(inscritosDe)) {
      const bloque = bloquesDelDia.find(b => b.id === bloqueId)
      if (!bloque) continue
      for (const jid of ids) { if (!map.has(jid)) map.set(jid, bloque.nombre) }
    }
    return map
  }, [inscritosDe, bloquesDelDia])

  const asistenciasFiltradas = useMemo(() =>
    sedeFiltraTabla
      ? asistenciasMostradas.filter(a => {
          const jug = jugadores.find((j: any) => j.id === a.jugador_id)
          return jug && entrenaEnSede(jug.sede, sedeFiltraTabla)
        })
      : asistenciasMostradas
  , [asistenciasMostradas, sedeFiltraTabla, jugadores])

  if (loading) return (
    <div style={{ padding: 40, textAlign: 'center', color: hint }}>Cargando...</div>
  )

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600, color: text, marginBottom: 4 }}>📋 Asistencia</h2>
        <p style={{ fontSize: 13, color: muted }}>Hoy {hoy} · ✅ {asistencias.length} registros</p>
      </div>

      {!online && (
        <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 12, padding: '12px 16px', marginBottom: 16, fontSize: 13, color: '#92400e', fontWeight: 600 }}>
          📡 Sin conexión — los registros se guardan localmente y se sincronizan automáticamente al recuperar internet
        </div>
      )}
      {/* Lo que la cola offline no pudo guardar y no va a poder: hay que
          decirlo, o esa asistencia se pierde sin que nadie se entere. */}
      {rechazosSync.length > 0 && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 12, padding: '12px 16px', marginBottom: 16, fontSize: 13, color: '#dc2626' }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>
            No se pudo guardar {rechazosSync.length === 1 ? 'una asistencia' : `${rechazosSync.length} asistencias`} de las que quedaron sin conexión:
          </div>
          {rechazosSync.map((r, i) => <div key={i} style={{ fontSize: 12, marginTop: 2 }}>· {r}</div>)}
          <button onClick={() => setRechazosSync([])} style={{ marginTop: 8, background: 'transparent', border: '1px solid #fecaca', borderRadius: 8, padding: '4px 10px', color: '#dc2626', fontSize: 12, cursor: 'pointer' }}>
            Entendido
          </button>
        </div>
      )}
      {online && pendientesCount > 0 && (
        <div style={{ background: '#ede9fe', border: '1px solid #c4b5fd', borderRadius: 12, padding: '12px 16px', marginBottom: 16, fontSize: 13, color: '#3730a3', fontWeight: 600 }}>
          🔄 Sincronizando {pendientesCount} {pendientesCount === 1 ? 'registro pendiente' : 'registros pendientes'}...
        </div>
      )}

      {mensaje && (
        <div style={{
          background: mensaje.tipo === 'ok' ? '#f0fdf4' : '#fef2f2',
          border: `1px solid ${mensaje.tipo === 'ok' ? '#bbf7d0' : '#fecaca'}`,
          borderRadius: 12, padding: '14px 18px', marginBottom: 16, textAlign: 'center',
          fontSize: 14, fontWeight: 600, color: mensaje.tipo === 'ok' ? '#16a34a' : '#dc2626',
        }}>
          {mensaje.texto}
        </div>
      )}

      {/* Día que todavía no llega. Se puede mirar —qué grupos se dictan, quién
          está inscrito— pero no marcar. */}
      {esAdminOProfesor && esFuturo && (
        <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 12,
          padding: '12px 16px', marginBottom: 16, fontSize: 13, color: '#1e40af' }}>
          <strong>👁️ Día futuro — solo vista previa</strong>
          <div style={{ fontSize: 12, marginTop: 3, color: muted }}>
            Se ve qué grupos se dictan y quiénes están inscritos, para revisar el horario antes de que llegue el día.
            La asistencia se pasa el mismo día o después.
          </div>
        </div>
      )}

      {/* El día está marcado sin clase desde Horario. Acá solo se avisa: sin
          esto se podía pasar lista de un día que el club dio por suspendido. */}
      {esAdminOProfesor && suspension && (
        <div style={{ background: '#fff7ed', border: '1px solid #fed7aa', borderRadius: 12,
          padding: '12px 16px', marginBottom: 16, fontSize: 13, color: '#c2410c' }}>
          <strong>🚫 Este día está marcado sin clase{suspension.sedes.length === 1
            ? ` en ${suspension.sedes[0] === 'paine' ? 'Paine' : 'Buin'}` : ''}</strong>
          {suspension.motivo ? ` — ${suspension.motivo}` : ''}
          {` · ${suspension.grupos} grupo${suspension.grupos === 1 ? '' : 's'}.`}
          <div style={{ fontSize: 12, marginTop: 3, color: muted }}>
            No cuenta para el porcentaje de nadie. Si al final sí hubo clase, se restaura desde Horario → Día sin clase.
          </div>
        </div>
      )}

      {/* ESTADO DEL JUGADOR — sin botón: la asistencia la pasa el profe */}
      {esJugador && jugadorPropio && (
        <div style={{ ...card, padding: 24, marginBottom: 20, textAlign: 'center' }}>
          {yaRegistroHoy ? (
            <>
              <div style={{ fontSize: 48, marginBottom: 12 }}>✅</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#16a34a', marginBottom: 6 }}>Asistencia registrada</div>
              <div style={{ fontSize: 13, color: muted }}>Tu profesor ya te marcó hoy. ¡Buen entrenamiento!</div>
            </>
          ) : (
            <>
              <div style={{ fontSize: 48, marginBottom: 12 }}>🏓</div>
              <div style={{ fontSize: 16, color: text, marginBottom: 6 }}>Hola, {jugadorPropio.nombre?.split(' ')[0]}</div>
              <div style={{ fontSize: 13, color: muted }}>
                {miBloqueAbierto
                  ? `Hoy te toca ${miBloqueAbierto.nombre}.`
                  : 'Todavía no tienes asistencia registrada hoy.'}
              </div>
            </>
          )}
          <div style={{
            background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 12,
            padding: '12px 16px', marginTop: 16, fontSize: 13, color: '#1e40af', lineHeight: 1.5,
          }}>
            La asistencia ahora la registra tu profesor al pasar lista. Si crees que falta
            un día tuyo, avísale a él o al administrador del club.
          </div>
        </div>
      )}

      {/* MI ASISTENCIA (jugador) — últimos 40 días con fecha, no solo hoy */}
      {esJugador && (
        <div style={{ ...card, overflow: 'hidden', marginBottom: 24 }}>
          <div style={{ padding: '14px 20px', borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: text }}>Mi asistencia</span>
            <span style={{ fontSize: 11, color: hint }}>Últimos 40 días</span>
          </div>

          {indMiAsistencia && indMiAsistencia.programados > 0 && (
            <div style={{ display: 'flex', padding: '16px 20px', borderBottom: '1px solid #f1f5f9', background: '#f8fafc' }}>
              {([
                [
                  indMiAsistencia.porcentaje === null ? '—' : `${indMiAsistencia.porcentaje}%`,
                  'Asistencia',
                  indMiAsistencia.porcentaje === null ? muted : indMiAsistencia.porcentaje >= 75 ? '#16a34a' : indMiAsistencia.porcentaje >= 50 ? '#d97706' : '#dc2626',
                ],
                [String(indMiAsistencia.presentes), 'Asistió', '#16a34a'],
                [String(indMiAsistencia.ausentes), 'Faltó', '#dc2626'],
              ] as const).map(([valor, label, color], i) => (
                <div key={label} style={{ flex: 1, textAlign: 'center', borderLeft: i > 0 ? '1px solid #e2e8f0' : 'none' }}>
                  <div style={{ fontSize: 22, fontWeight: 800, color, fontVariantNumeric: 'tabular-nums' }}>{valor}</div>
                  <div style={{ fontSize: 10, color: muted, marginTop: 2 }}>{label}</div>
                </div>
              ))}
            </div>
          )}

          {diasMiAsistencia.length === 0 ? (
            <div style={{ padding: 30, textAlign: 'center', color: hint, fontSize: 13 }}>Sin entrenamientos programados en los últimos 40 días</div>
          ) : (
            <div style={{ maxHeight: 420, overflowY: 'auto' }}>
              {diasMiAsistencia.map(d => {
                const info = ESTADO_ASISTENCIA[d.estado]
                return (
                  <div key={d.fecha} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 20px', borderBottom: '1px solid #f1f5f9' }}>
                    <div>
                      <div style={{ fontSize: 13, color: text, fontWeight: 600 }}>{fechaCorta(d.fecha, d.dia)}</div>
                      {d.bloques.length > 0 && <div style={{ fontSize: 11, color: hint, marginTop: 1 }}>{d.bloques.join(' · ')}{d.motivo ? ` — ${d.motivo}` : ''}</div>}
                    </div>
                    <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 20, background: info.bg, color: info.color, whiteSpace: 'nowrap' }}>
                      {info.label}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ASISTENCIAS DEL DÍA (Admin/Profesor) */}
      {!esJugador && (
      <div style={{ ...card, overflow: 'hidden', marginBottom: 24 }}>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid #e2e8f0', fontSize: 13, fontWeight: 600, color: text, textTransform: 'capitalize' }}>
          Asistencias {fechaVista === hoy ? 'de hoy' : `del ${formatFechaLarga(fechaVista)}`} ({asistenciasFiltradas.length})
          {extrasMostradas.length > 0 && (
            <span style={{ marginLeft: 8, fontWeight: 600, color: '#a16207' }}>
              · {extrasMostradas.length} clase{extrasMostradas.length === 1 ? '' : 's'} extra
            </span>
          )}
        </div>
        {sedesDisponibles.length > 1 && (
          <div style={{ display: 'flex', gap: 6, padding: '8px 16px', borderBottom: '1px solid #e2e8f0' }}>
            {(['', ...sedesDisponibles] as string[]).map(s => {
              const label = s === '' ? 'Todas' : s === 'paine' ? 'Fátima' : s.charAt(0).toUpperCase() + s.slice(1)
              const activo = s === sedeFiltraTabla
              return (
                <button key={s} onClick={() => setSedeFiltraTabla(s)}
                  style={{ padding: '4px 12px', fontSize: 12, fontWeight: 600, borderRadius: 20, cursor: 'pointer',
                    border: `1px solid ${activo ? '#4f46e5' : '#e2e8f0'}`,
                    background: activo ? '#ede9fe' : '#fff', color: activo ? '#4f46e5' : muted }}>
                  {label}
                </button>
              )
            })}
          </div>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 260 }}>
            {cargandoDia ? (
              <div style={{ padding: 40, textAlign: 'center', color: hint, fontSize: 13 }}>Cargando...</div>
            ) : asistenciasMostradas.length === 0 && extrasMostradas.length === 0 ? (
              <div style={{ padding: 40, textAlign: 'center', color: hint, fontSize: 13 }}>Sin asistencias registradas este día</div>
            ) : (
              <div style={{ maxHeight: 420, overflowY: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead style={{ position: 'sticky', top: 0, zIndex: 1 }}>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                    <th style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: muted, fontWeight: 600, textTransform: 'uppercase' }}>Jugador</th>
                    <th style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: muted, fontWeight: 600, textTransform: 'uppercase' }}>Hora</th>
                    {bloquesDelDia.length > 0 && <th style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: muted, fontWeight: 600, textTransform: 'uppercase' }}>Bloque</th>}
                    {esAdminOProfesor && <th style={{ padding: '10px 16px', width: 60 }}></th>}
                  </tr>
                </thead>
                <tbody>
                  {asistenciasFiltradas.map(a => {
                    const jug = jugadores.find(j => j.id === a.jugador_id)
                    const ausente = a.estado === 'ausente'
                    return (
                      <tr key={a.id} style={{ borderBottom: '1px solid #f1f5f9', background: ausente ? '#fff1f2' : undefined }}>
                        <td style={{ padding: '12px 16px', fontWeight: 600, color: ausente ? '#dc2626' : text }}>
                          {jug?.nombre || '—'}
                          {ausente && <span style={{ marginLeft: 8, background: '#fee2e2', color: '#dc2626', padding: '2px 6px', borderRadius: 20, fontSize: 10, fontWeight: 700 }}>AUSENTE</span>}
                        </td>
                        <td style={{ padding: '12px 16px', fontSize: 13, color: muted, fontVariantNumeric: 'tabular-nums' }}>{a.hora?.slice(0, 5)}</td>
                        {bloquesDelDia.length > 0 && (
                          <td style={{ padding: '12px 16px', fontSize: 12, color: hint }}>
                            {jugadorBloqueNombreMap.get(a.jugador_id) ?? '—'}
                          </td>
                        )}
                        {esAdminOProfesor && (
                          <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                            {a.pendienteSync ? (
                              <span style={{ background: '#ede9fe', color: '#3730a3', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>⏳ pendiente</span>
                            ) : (
                              <button onClick={() => handleEliminar(a.id, jug?.nombre || '')} disabled={eliminando === a.id} style={{ background: 'none', border: 'none', color: '#dc262688', cursor: eliminando === a.id ? 'not-allowed' : 'pointer', fontSize: 13, padding: '4px 8px', borderRadius: 6, opacity: eliminando === a.id ? 0.4 : 1 }} title="Eliminar asistencia">✕</button>
                            )}
                          </td>
                        )}
                      </tr>
                    )
                  })}

                  {/* Las clases extra, en amarillo. Tocar el nombre abre el
                      monto: es donde el profe se acuerda de cobrarla. */}
                  {extrasMostradas.map(e => (
                    <tr key={e.id} style={{ borderBottom: '1px solid #f1f5f9', background: '#fefce8' }}>
                      <td style={{ padding: '12px 16px', fontWeight: 600, color: text }}>
                        {nombreDe(e.jugador_id)}
                        <span style={{ marginLeft: 8, background: '#eab308', color: '#422006',
                          padding: '2px 8px', borderRadius: 20, fontSize: 10, fontWeight: 700 }}>
                          CLASE EXTRA
                        </span>
                      </td>
                      <td style={{ padding: '12px 16px', fontSize: 13, color: muted, fontVariantNumeric: 'tabular-nums' }}>
                        {e.hora?.slice(0, 5)}
                      </td>
                      {esAdminOProfesor && (
                        <td style={{ padding: '12px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {puedeMontos ? (
                            <button
                              onClick={() => { setModalMonto(e); setMontoTexto(e.monto != null ? String(e.monto) : ''); setErrorMonto('') }}
                              style={{ background: e.monto != null ? '#fff' : '#fff7ed',
                                border: `1px solid ${e.monto != null ? '#e2e8f0' : '#fed7aa'}`,
                                borderRadius: 6, padding: '2px 7px', fontSize: 10, fontWeight: 600,
                                color: e.monto != null ? text : '#c2410c', cursor: 'pointer' }}>
                              {fmtMonto(e.monto) ?? SIN_CUOTA}
                            </button>
                          ) : (
                            // El profesor la ve registrada pero no le pone precio.
                            <span style={{ fontSize: 11, color: hint }}>
                              {fmtMonto(e.monto) ?? 'la cobra el admin'}
                            </span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>

          {esAdminOProfesor && clubId && (
            <div style={{ borderLeft: '1px solid #e2e8f0', padding: 16 }}>
              <MiniCalendarioAsistencia clubId={clubId} fechaSeleccionada={fechaVista} onSeleccionar={irAFecha} hoy={hoy} />
            </div>
          )}
        </div>
      </div>
      )}

      {/* GRÁFICO DE ASISTENCIA (Admin/Profesor) */}
      {esAdminOProfesor && clubId && (
        <div style={{ marginBottom: 24 }}>
          <GraficoAsistencia clubId={clubId} modo="completo" fechaSeleccionada={fechaVista} inscritosDe={inscritosDe} />
        </div>
      )}

      {/* REGISTRO MANUAL (Admin/Profesor) */}
      {esAdminOProfesor && (
        <div style={{ ...card, padding: 16, marginBottom: 16 }}>
          <div style={{ display:'flex', alignItems:'baseline', justifyContent:'space-between', gap:10, marginBottom: 12, flexWrap:'wrap' }}>
            {/* Dice "de hoy" porque escribe en la fecha de hoy aunque arriba se
                esté mirando otro día: sin decirlo, el profe cree que está
                completando el día que tiene a la vista. */}
            <div style={{ fontSize: 13, fontWeight: 600, color: text }}>
              ✏️ Registro manual {fechaVista !== hoy && <span style={{ fontWeight: 400, color: '#c2410c', textTransform: 'capitalize' }}>— {formatFechaLarga(fechaVista)}</span>}
            </div>
            <div style={{ fontSize: 12, color: muted }}>
              {bloqueElegido
                ? `${filtrados.filter(j => yaRegistrado.has(j.id)).length} de ${filtrados.length} en ${bloqueElegido.nombre}`
                : `${yaRegistrado.size} de ${jugadores.length} registrados`}
            </div>
          </div>
          <input
            style={{ width: '100%', boxSizing:'border-box', background: '#f4f7fa', border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 12px', color: text, fontSize: 14, outline: 'none', marginBottom: 10 }}
            placeholder="Buscar por nombre para achicar la lista..."
            value={busqueda} onChange={e => setBusqueda(e.target.value)}
          />

          {/* Los filtros van plegados: sin abrirlos se ve la lista completa,
              que es lo que el profe usa la mayoría de las veces. */}
          <button onClick={() => setFiltrosAbiertos(a => !a)}
            style={{ display: 'flex', alignItems: 'center', gap: 7, background: 'none', border: 'none',
              padding: '2px 0 8px', cursor: 'pointer', fontSize: 12, fontWeight: 600, color: muted }}>
            <span style={{ display: 'inline-block', transition: 'transform var(--rapido) var(--curva)',
              transform: filtrosAbiertos ? 'rotate(90deg)' : 'none' }}>▸</span>
            Filtros
            {(fechaVista !== hoy || bloqueElegido) && (
              <span style={{ background: '#ede9fe', color: '#3730a3', borderRadius: 20, padding: '2px 9px', fontSize: 11 }}>
                {fechaVista !== hoy ? formatFechaLarga(fechaVista) : ''}
                {fechaVista !== hoy && bloqueElegido ? ' · ' : ''}
                {bloqueElegido?.nombre ?? ''}
              </span>
            )}
          </button>

          {filtrosAbiertos && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10,
              background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: 12 }}>

              {/* La fecha manda sobre todo lo demás: cambia qué grupos existen,
                  quiénes estaban inscritos entonces y dónde se escribe. */}
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <span style={{ fontSize: 11, color: hint, fontWeight: 600, minWidth: 54 }}>Día</span>
                <input type="date" value={fechaVista}
                  onChange={e => { if (e.target.value) irAFecha(e.target.value) }}
                  style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8,
                    padding: '7px 10px', color: text, fontSize: 13, outline: 'none' }} />
                {fechaVista !== hoy && (
                  <button onClick={() => irAFecha(hoy)}
                    style={{ background: 'none', border: 'none', color: '#4f46e5', fontSize: 12,
                      fontWeight: 600, cursor: 'pointer' }}>
                    Volver a hoy
                  </button>
                )}
              </div>

              {bloquesDelDia.length === 0 && (
                <div style={{ fontSize: 11, color: hint }}>
                  Ese día no funciona ningún grupo.
                </div>
              )}
            </div>
          )}

          {/* Recinto y horario del día elegido. Elegir uno deja en la lista
              exactamente a sus inscritos, y a nadie más. */}
          {filtrosAbiertos && bloquesDelDia.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10,
              background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: 12 }}>
              {sedesHoy.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <span style={{ fontSize: 11, color: hint, fontWeight: 600, minWidth: 54 }}>Recinto</span>
                  {sedesHoy.map(s => {
                    // Con una sola sede el recinto igual se muestra: es el dato
                    // de dónde se juega hoy. Va prendido y no se puede apagar,
                    // porque apagarlo no cambiaría la lista y solo confunde.
                    const unica = sedesHoy.length === 1
                    const activo = unica || sedeSel === s
                    return (
                      <button key={s} disabled={unica}
                        onClick={() => { setSedeSel(activo ? '' : s); setBloqueSel('') }}
                        style={{ padding: '5px 11px', fontSize: 12, fontWeight: 600, borderRadius: 20,
                          cursor: unica ? 'default' : 'pointer',
                          border: `1px solid ${activo ? '#4f46e5' : '#e2e8f0'}`,
                          background: activo ? 'linear-gradient(135deg, #6366f1, #8b5cf6)' : '#ffffff',
                          color: activo ? '#ffffff' : muted }}>
                        {sedeLabel(s)}
                      </button>
                    )
                  })}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <span style={{ fontSize: 11, color: hint, fontWeight: 600, minWidth: 54 }}>Horario</span>
                <button onClick={() => setBloqueSel('')}
                  style={{ padding: '5px 11px', fontSize: 12, fontWeight: 600, borderRadius: 20, cursor: 'pointer',
                    border: `1px solid ${bloqueSel === '' ? '#4f46e5' : '#e2e8f0'}`,
                    background: bloqueSel === '' ? 'linear-gradient(135deg, #6366f1, #8b5cf6)' : '#ffffff',
                    color: bloqueSel === '' ? '#ffffff' : muted }}>
                  Todos ({jugadores.length})
                </button>
                {bloquesDeLaSede.map(b => {
                  const activo = bloqueSel === b.id
                  const cuantos = (inscritosDe[b.id] ?? []).length
                  const susp = suspendidosDia.has(b.id)
                  // El nombre del grupo va en la pastilla: dos grupos del mismo
                  // día pueden empezar a la misma hora en sedes distintas, y por
                  // la hora sola no se distinguen.
                  return (
                    <button key={b.id} onClick={() => setBloqueSel(activo ? '' : b.id)}
                      style={{ padding: '5px 11px', fontSize: 12, fontWeight: 600, borderRadius: 20, cursor: 'pointer',
                        border: `1px solid ${activo ? '#4f46e5' : susp ? '#c4b5fd' : '#e2e8f0'}`,
                        background: activo ? 'linear-gradient(135deg, #6366f1, #8b5cf6)' : susp ? '#f5f3ff' : '#ffffff',
                        color: activo ? '#ffffff' : susp ? '#7c3aed' : muted }}>
                      {rangoHorario(b.hora_inicio, b.hora_fin)} · {b.nombre} · {cuantos}{susp ? ' · suspendido' : ''}
                    </button>
                  )
                })}
              </div>

              {bloqueElegido && (
                <div style={{ fontSize: 11, color: hint }}>
                  {sedeLabel(bloqueElegido.sede)} · {filtrados.length} inscritos
                </div>
              )}
            </div>
          )}
          {/* Un día sin ningún grupo —feriado, fin de semana sin grupos, o el horario
              todavía sin cargar— mostraba igual el padrón entero con el botón
              Presente al lado de cada nombre. Y como la marca de "ese día no
              entrena" depende de que haya grupos, tampoco aparecía: ciento
              catorce personas ofrecidas para pasarles lista de una clase que no
              existe. Se dice lo que pasa, y el que igual necesita marcar tiene
              cómo. */}
          {sinGruposEseDia && !verTodosIgual ? (
            <div style={{ background: '#f4f7fa', border: '1px solid #e2e8f0', borderRadius: 8,
              padding: '28px 20px', textAlign: 'center' }}>
              <div style={{ fontSize: 13, color: text, fontWeight: 600 }}>
                Ese día no funciona ningún grupo
              </div>
              <div style={{ fontSize: 12, color: muted, marginTop: 4, maxWidth: 380, marginInline: 'auto', lineHeight: 1.5 }}>
                No hay a quién pasarle lista. Los grupos y sus horarios se arman en Cupos/bloques.
              </div>
              <button onClick={() => setVerTodosIgual(true)}
                style={{ marginTop: 14, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8,
                  padding: '7px 13px', fontSize: 12, fontWeight: 600, color: muted, cursor: 'pointer' }}>
                Mostrar el listado igual
              </button>
            </div>
          ) : (
          <>
          {/* Cuánto falta, sin tener que contar.
              Va pegado arriba de la lista y no en la cabecera de la pantalla:
              el profe hace scroll mientras marca, y un contador que se va con
              el scroll obliga justo a lo que este contador viene a evitar. */}
          {listaRapida && filtrados.length > 0 && (() => {
            // Los de grupos suspendidos no tienen clase: no faltan ni son ausentes.
            const conClase  = filtrados.filter(j => !suspendidoEseDia(j.id))
            const marcados  = conClase.filter(j => yaRegistrado.has(j.id) || yaTieneExtra.has(j.id))
            const ausentes  = marcados.filter(j =>
              asistenciasMostradas.find(a => a.jugador_id === j.id)?.estado === 'ausente').length
            const faltan    = conClase.length - marcados.length
            const completo  = faltan === 0
            return (
              <div style={{
                position: 'sticky', top: 0, zIndex: 2,
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                background: completo ? '#f0fdf4' : '#ffffff',
                border: `1px solid ${completo ? '#bbf7d0' : '#e2e8f0'}`,
                borderRadius: 8, padding: '10px 14px', marginBottom: 8,
              }}>
                <span style={{ fontSize: 15, fontWeight: 700, color: completo ? '#16a34a' : text, fontVariantNumeric: 'tabular-nums' }}>
                  {marcados.length} de {conClase.length}
                </span>
                <span style={{ fontSize: 12, color: completo ? '#16a34a' : muted }}>
                  {completo
                    ? '✓ Lista completa'
                    : `faltan ${faltan}${ausentes > 0 ? ` · ${ausentes} ausente${ausentes !== 1 ? 's' : ''}` : ''}`}
                </span>
              </div>
            )
          })()}
          <div style={{ background: '#f4f7fa', border: '1px solid #e2e8f0', borderRadius: 8, overflow: 'hidden', maxHeight: 520, overflowY: 'auto' }}>
              {filtrados.map(j => {
                const ya = yaRegistrado.has(j.id)
                const yaExtra = yaTieneExtra.has(j.id)
                // Quien ese día no tiene ningún grupo no puede tener asistencia
                // normal: lo suyo es siempre una clase extra. El botón lo dice
                // desde antes de apretarlo, en vez de avisarlo después.
                const esExtra = bloquesDelDia.length > 0 && !tieneBloqueEseDia(j.id)
                const susp = suspendidoEseDia(j.id)
                const marca = asistenciasMostradas.find(a => a.jugador_id === j.id)?.estado
                const hecho = ya || yaExtra
                return (
                  <div key={j.id} onClick={() => !hecho && !esExtra && !esFuturo && !susp && registrarAsistencia(j.id)}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px',
                      minHeight: listaRapida ? 56 : undefined,
                      borderBottom: '1px solid #e2e8f0', cursor: hecho || esExtra || esFuturo || susp ? 'default' : 'pointer', opacity: hecho ? 0.6 : 1,
                      background: susp ? '#faf5ff' : esExtra && !hecho ? '#fffbeb' : undefined }}>
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600, color: text }}>{j.nombre}</div>
                      <div style={{ fontSize: 11, color: muted }}>
                        {sesionesPorJug[j.id]?.limite
                          ? `${sesionesPorJug[j.id].usadas}/${sesionesPorJug[j.id].limite} sesiones · `
                          : ''}{j.categoria}
                        {esExtra && <span style={{ color: '#a16207', fontWeight: 600 }}> · ese día no entrena</span>}
                      </div>
                    </div>
                    {yaExtra
                      ? <span style={{ background: '#fef9c3', color: '#713f12', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>🟡 Clase extra</span>
                      // Su grupo no tuvo clase. Si ya le habían puesto ausente,
                      // tampoco se muestra como falta: no cuenta en ningún lado.
                      : susp && marca !== 'presente'
                      ? <span style={{ background: '#f5f3ff', color: '#7c3aed', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>Suspendido</span>
                      : ya
                        ? (asistenciasMostradas.find(a => a.jugador_id === j.id)?.estado === 'ausente'
                            ? <span style={{ background: '#fee2e2', color: '#dc2626', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 700 }}>✗ Ausente</span>
                            : <span style={{ background: '#f0fdf4', color: '#16a34a', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>✅ Registrado</span>)
                        : (registrando === j.id || registrandoAusente === j.id)
                          ? <span style={{ color: muted, fontSize: 12 }}>{registrandoAusente === j.id ? 'Marcando ausente...' : 'Registrando...'}</span>
                          : esFuturo
                          // El día no llega: se dice quién tiene clase y quién
                          // no, sin botón que ofrezca marcarlo. "Le toca" para
                          // todos daría lo mismo estar inscrito que no estarlo.
                          ? (esExtra
                              ? <span style={{ color: hint, fontSize: 11 }}>no entrena</span>
                              : <span style={{ background: '#eff6ff', color: '#1e40af', padding: '4px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600 }}>Le toca</span>)
                          : esExtra
                            ? <button onClick={e => { e.stopPropagation(); setPendienteExtra({ jugadorId: j.id, bloqueId: null }) }} style={{ background: '#eab308', color: '#422006', border: 'none', borderRadius: 6, padding: '6px 12px', fontSize: 12, cursor: 'pointer', fontWeight: 700 }}>🟡 Clase extra</button>
                            // Con la lista rápida los dos botones miden 44 px de
                            // alto, que es el mínimo táctil accesible: el profe
                            // marca con el dedo, de pie y con poca luz, no con
                            // un puntero. Sin el módulo quedan como estaban.
                            : <div style={{ display: 'flex', gap: 6 }} onClick={e => e.stopPropagation()}>
                                <button onClick={() => registrarAsistencia(j.id)} style={{ background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', color: 'white', border: 'none', borderRadius: 6, padding: listaRapida ? '0 14px' : '6px 10px', minHeight: listaRapida ? 44 : undefined, fontSize: listaRapida ? 13 : 12, cursor: 'pointer', fontWeight: 600 }}>✅ Presente</button>
                                <button onClick={() => registrarAusente(j.id)} style={{ background: '#fee2e2', color: '#dc2626', border: 'none', borderRadius: 6, padding: listaRapida ? '0 14px' : '6px 10px', minHeight: listaRapida ? 44 : undefined, fontSize: listaRapida ? 13 : 12, cursor: 'pointer', fontWeight: 700 }}>✗ Ausente</button>
                              </div>
                    }
                  </div>
                )
              })}
              {filtrados.length === 0 && <div style={{ padding: 16, color: muted, fontSize: 13, textAlign: 'center' }}>Sin resultados</div>}
          </div>
          </>
          )}

          {/* Vino alguien que no es de este grupo. Necesita un bloque elegido:
              sin saber a qué horario vino no se puede cobrar la clase. Sirve
              también para días pasados, porque escribe en la fecha elegida.
              En días futuros no: "vino" es pasado, y además se cobra. */}
          {bloqueElegido && !esFuturo && (
            <div style={{ marginTop: 12, borderTop: '1px solid #e2e8f0', paddingTop: 12 }}>
              {!mostrarOtros ? (
                <button onClick={() => setMostrarOtros(true)}
                  style={{ background: '#fefce8', border: '1px solid #fde047', borderRadius: 8,
                    padding: '8px 13px', fontSize: 12, fontWeight: 600, color: '#713f12', cursor: 'pointer' }}>
                  ＋ Vino alguien de otro grupo
                </button>
              ) : (
                <>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 8 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#713f12' }}>Clase extra</div>
                    <button onClick={() => { setMostrarOtros(false); setBuscaOtro('') }}
                      style={{ background: 'none', border: 'none', color: muted, fontSize: 12, cursor: 'pointer' }}>
                      Cerrar
                    </button>
                  </div>
                  <div style={{ fontSize: 11, color: hint, marginBottom: 8 }}>
                    Queda registrada en {rangoHorario(bloqueElegido.hora_inicio, bloqueElegido.hora_fin)}.
                    No le descuenta sesiones y se cobra aparte.
                  </div>
                  <input
                    style={{ width: '100%', boxSizing: 'border-box', background: '#fffbeb', border: '1px solid #fde047',
                      borderRadius: 8, padding: '9px 12px', color: text, fontSize: 13, outline: 'none', marginBottom: 8 }}
                    placeholder="Buscar al jugador que vino..."
                    value={buscaOtro} onChange={e => setBuscaOtro(e.target.value)}
                  />
                  {buscaOtro.trim().length > 0 && (
                    <div style={{ border: '1px solid #fde047', borderRadius: 8, overflow: 'hidden', maxHeight: 260, overflowY: 'auto' }}>
                      {otrosJugadores.slice(0, 25).map(j => (
                        <div key={j.id} onClick={() => setPendienteExtra({ jugadorId: j.id, bloqueId: bloqueElegido?.id })}
                          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                            padding: '10px 14px', borderBottom: '1px solid #fef9c3', cursor: 'pointer', background: '#fffbeb' }}>
                          <span style={{ fontSize: 13, fontWeight: 600, color: text }}>{j.nombre}</span>
                          {registrando === j.id
                            ? <span style={{ color: muted, fontSize: 12 }}>Registrando...</span>
                            : <span style={{ background: '#eab308', color: '#422006', border: 'none', borderRadius: 6,
                                padding: '5px 11px', fontSize: 11, fontWeight: 700 }}>Clase extra</span>}
                        </div>
                      ))}
                      {otrosJugadores.length === 0 && (
                        <div style={{ padding: 14, color: muted, fontSize: 12, textAlign: 'center', background: '#fffbeb' }}>
                          Sin resultados
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Cuánto se le cobra por la clase extra */}
      {modalMonto && (
        <div className="anim-fondo" onClick={e => { if (e.target === e.currentTarget) setModalMonto(null) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex',
            alignItems: 'center', justifyContent: 'center', padding: 16, zIndex: 100 }}>
          <div className="anim-modal" style={{ ...card, padding: 22, width: '100%', maxWidth: 340 }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: text }}>Clase extra</div>
            <div style={{ fontSize: 12, color: muted, marginTop: 2, marginBottom: 16 }}>
              {nombreDe(modalMonto.jugador_id)}
            </div>

            <label style={{ fontSize: 12, color: muted, display: 'block', marginBottom: 5 }}>Monto a cobrar (CLP)</label>
            <input type="number" autoFocus
              style={{ width: '100%', boxSizing: 'border-box', background: '#f4f7fa', border: '1px solid #e2e8f0',
                borderRadius: 8, padding: '10px 12px', color: text, fontSize: 14, outline: 'none' }}
              value={montoTexto} onChange={e => setMontoTexto(e.target.value)} />
            <div style={{ fontSize: 11, color: hint, marginTop: 6, marginBottom: 16 }}>
              Vacío = pendiente ({SIN_CUOTA}). Pon <strong>0</strong> si el profe debe esta clase y no se cobra.
            </div>

            {errorMonto && (
              <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8,
                padding: '9px 12px', marginBottom: 12, fontSize: 12, color: '#dc2626', fontWeight: 600 }}>
                {errorMonto}
              </div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <button onClick={() => setModalMonto(null)}
                style={{ flex: 1, padding: 11, background: 'transparent', border: '1px solid #e2e8f0',
                  borderRadius: 8, color: muted, fontSize: 13, cursor: 'pointer' }}>
                Cancelar
              </button>
              <button onClick={guardarMonto} disabled={guardandoMonto}
                style={{ flex: 1, padding: 11, background: 'linear-gradient(135deg, #6366f1, #8b5cf6)',
                  border: 'none', borderRadius: 8, color: '#fff', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
                {guardandoMonto ? 'Guardando...' : 'Guardar'}
              </button>
            </div>

            <button onClick={() => borrarExtra(modalMonto.id)} disabled={eliminando === modalMonto.id}
              style={{ width: '100%', padding: '9px 14px', marginTop: 10, borderRadius: 8, fontSize: 12,
                border: 'none', background: 'transparent', color: '#dc2626', cursor: 'pointer' }}>
              {eliminando === modalMonto.id ? 'Borrando...' : 'Borrar esta clase extra'}
            </button>
          </div>
        </div>
      )}

      {/* Confirmar cargo antes de registrar la clase extra */}
      {pendienteExtra && (
        <div className="anim-fondo" onClick={e => { if (e.target === e.currentTarget) setPendienteExtra(null) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex',
            alignItems: 'center', justifyContent: 'center', padding: 16, zIndex: 100 }}>
          <div className="anim-modal" style={{ ...card, padding: 22, width: '100%', maxWidth: 310 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: text }}>Clase extra</div>
            <div style={{ fontSize: 12, color: muted, marginTop: 2, marginBottom: 18 }}>
              {nombreDe(pendienteExtra.jugadorId)} — ¿esta clase tiene cargo?
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                onClick={() => { const p = pendienteExtra; setPendienteExtra(null); void registrarExtra(p.jugadorId, p.bloqueId, null) }}
                disabled={registrando !== null}
                style={{ padding: '10px 14px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)',
                  border: 'none', borderRadius: 8, color: '#fff', fontSize: 13, fontWeight: 700,
                  cursor: 'pointer', textAlign: 'left' }}>
                Sí — el admin asignará el precio
              </button>
              <button
                onClick={() => { const p = pendienteExtra; setPendienteExtra(null); void registrarExtra(p.jugadorId, p.bloqueId, 0) }}
                disabled={registrando !== null}
                style={{ padding: '10px 14px', background: '#fef9c3', border: '1px solid #fde047',
                  borderRadius: 8, color: '#713f12', fontSize: 13, fontWeight: 700,
                  cursor: 'pointer', textAlign: 'left' }}>
                No — sin cargo (el profe debe esta clase)
              </button>
            </div>
            <button onClick={() => setPendienteExtra(null)}
              style={{ background: 'none', border: 'none', padding: '10px 0 0', fontSize: 12,
                color: muted, cursor: 'pointer', width: '100%', textAlign: 'center', display: 'block' }}>
              Cancelar
            </button>
          </div>
        </div>
      )}

    </div>
  )
}

/* ── Mini calendario para elegir el día a revisar ── */
function MiniCalendarioAsistencia({ clubId, fechaSeleccionada, onSeleccionar, hoy }: {
  clubId: string
  fechaSeleccionada: string
  onSeleccionar: (fecha: string) => void
  hoy: string
}) {
  const [mes, setMes] = useState(new Date().getMonth())
  const [anio, setAnio] = useState(new Date().getFullYear())
  const [diasConDatos, setDiasConDatos] = useState<Set<string>>(new Set())

  useEffect(() => {
    async function cargar() {
      const supabase = createClient()
      // Armadas como texto, no con toISOString(): eso pasa por UTC y corre el
      // borde del mes según la zona del navegador. Es la misma forma en que se
      // arma `fecha` más abajo, así que los puntitos caen donde deben.
      const mm = String(mes + 1).padStart(2, '0')
      const inicio = `${anio}-${mm}-01`
      const fin = `${anio}-${mm}-${String(new Date(anio, mes + 1, 0).getDate()).padStart(2, '0')}`
      // Sin `limit`: acá viene UNA FILA POR ASISTENCIA, no un día por fila. Con
      // 116 activos y veinte días de clase son ~2.000 filas, así que el
      // `limit(200)` que había cortaba el mes por la mitad —y sin `order`, el
      // corte era impredecible—: los días del final se quedaban sin punto y el
      // calendario mostraba que no hubo clases. Es una sola columna de texto,
      // así que traerlas todas pesa nada; el Set las reduce a los días únicos.
      const { data } = await supabase.from('asistencia')
        .select('fecha')
        .eq('club_id', clubId)
        .gte('fecha', inicio).lte('fecha', fin)
        .order('fecha')
      const dias = new Set((data || []).map((d: any) => d.fecha))
      setDiasConDatos(dias)
    }
    if (clubId) cargar()

    const canal = supabase
      .channel(`asistencia-calendario-${clubId}-${anio}-${mes}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'asistencia', filter: `club_id=eq.${clubId}`,
      }, () => { void cargar() })
      .subscribe()

    return () => { void supabase.removeChannel(canal) }
  }, [clubId, mes, anio])

  function cambiarMes(dir: number) {
    let nuevoMes = mes + dir
    let nuevoAnio = anio
    if (nuevoMes > 11) { nuevoMes = 0; nuevoAnio++ }
    if (nuevoMes < 0) { nuevoMes = 11; nuevoAnio-- }
    setMes(nuevoMes)
    setAnio(nuevoAnio)
  }

  const primerDia = new Date(anio, mes, 1).getDay()
  const diasEnMes = new Date(anio, mes + 1, 0).getDate()
  const nombresDias = ['Su', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá']

  return (
    <div style={{ width: 230 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <button onClick={() => cambiarMes(-1)} style={{ background: 'transparent', border: '1px solid #e2e8f0', borderRadius: 6, color: muted, cursor: 'pointer', width: 22, height: 22 }}>‹</button>
        <span style={{ fontSize: 12, fontWeight: 600, color: text }}>{nombresMes[mes]} {anio}</span>
        <button onClick={() => cambiarMes(1)} style={{ background: 'transparent', border: '1px solid #e2e8f0', borderRadius: 6, color: muted, cursor: 'pointer', width: 22, height: 22 }}>›</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)' }}>
        {nombresDias.map(d => (
          <div key={d} style={{ textAlign: 'center', fontSize: 9, color: hint, fontWeight: 600, padding: '2px 0' }}>{d}</div>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', rowGap: 2 }}>
        {Array.from({ length: primerDia }).map((_, i) => <div key={`e-${i}`} />)}
        {Array.from({ length: diasEnMes }).map((_, i) => {
          const dia = i + 1
          const fecha = `${anio}-${String(mes + 1).padStart(2, '0')}-${String(dia).padStart(2, '0')}`
          const esHoy = fecha === hoy
          const esSeleccionado = fecha === fechaSeleccionada
          const tieneDatos = diasConDatos.has(fecha)
          // Se puede entrar igual: sirve para revisar quién tiene clase antes de
          // que llegue el día. Van apagados para que se note que ahí no se marca.
          const esFuturo = fecha > hoy
          return (
            <div key={dia} onClick={() => onSeleccionar(fecha)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, cursor: 'pointer', padding: '2px 0' }}>
              <div style={{
                width: 24, height: 24, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 11, fontWeight: esSeleccionado || esHoy ? 700 : 400,
                background: esSeleccionado ? '#4f46e5' : esHoy ? '#ede9fe' : 'transparent',
                color: esSeleccionado ? 'white' : esHoy ? '#3730a3' : esFuturo ? hint : text,
              }}>
                {dia}
              </div>
              <span style={{ width: 4, height: 4, borderRadius: '50%', background: tieneDatos ? '#4f46e5' : 'transparent' }} />
            </div>
          )
        })}
      </div>
    </div>
  )
}
