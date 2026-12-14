import { createAdminClient } from '@/lib/supabase/admin'
import { soloVigentes } from '@/lib/supabase/vigentes'
import { fechaChile } from '@/lib/domain/fechaChile'
import { armarWebPublica, type RankingEntrada } from '@/lib/domain/webPublica'
import { cargarRankingDelClub } from '@/lib/supabase/rankingClub'

// Los datos de la página web pública del club: la web aparte, en su propio
// dominio, que muestra el horario y la tienda sin que nadie los copie a mano.
//
// Mismo molde que /api/ranking-publico, con los mismos dos candados del lado
// del club y no de quien pregunta:
//   1. el código público del club (`clubes.codigo_publico`, migración 270),
//      que es lo único que va en la URL;
//   2. el módulo `web_publica` encendido. Sin él responde 404 aunque alguien
//      tenga el código: publicar el horario fuera de la app lo decide el club.
//
// Usa el cliente de servicio porque quien pregunta es una página sin sesión.
// Por eso mismo lo que devuelve es lo mínimo (ver `armarWebPublica`): nada de
// fichas, precios ni ids. El ranking, con los menores abreviados, va solo si el
// club además tiene `qr_publico`, o sea, si ya publica esos nombres en el QR.
//
// Si una consulta falla responde 500 y no una lista vacía: la web, al ver el
// error, sigue mostrando lo último que tenía. Una lista vacía la dejaría con
// el horario en blanco.
const CODIGO = /^[A-Z0-9]{6,16}$/

// La web vive en otro dominio. Son datos públicos, sin cookies ni sesión, así
// que se dejan leer desde cualquier origen.
const CORS = { 'Access-Control-Allow-Origin': '*' }

const noExiste = () => Response.json({ error: 'No existe' }, { status: 404, headers: CORS })
const fallo = (que: string) => Response.json({ error: 'No se pudo leer ' + que }, { status: 500, headers: CORS })

export async function GET(_req: Request, ctx: { params: Promise<{ codigo: string }> }) {
  const { codigo: crudo } = await ctx.params
  const codigo = String(crudo ?? '').toUpperCase()
  if (!CODIGO.test(codigo)) return noExiste()

  // Los tipos generados van atrás de la base (vigencias, `rol`, `codigo_publico`).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any

  const { data: club, error: errClub } = await db
    .from('clubes')
    .select('id, nombre, modulos_habilitados')
    .eq('codigo_publico', codigo)
    .maybeSingle()
  if (errClub) return fallo('el club')

  const modulos: string[] = club?.modulos_habilitados ?? []
  if (!club || !modulos.includes('web_publica')) return noExiste()

  // `activo` no alcanza: dar de baja un grupo le cierra la vigencia y deja
  // `activo` en true. Mismo filtro que la pantalla /horario.
  const [{ data: bloques, error: errBloques }, { data: profes, error: errProfes }] = await Promise.all([
    soloVigentes(db.from('bloques_horario')
      .select('id, nombre, sede, dia_semana, hora_inicio, hora_fin')
      .eq('club_id', club.id).eq('activo', true), fechaChile()),
    db.from('profesores').select('id, nombre').eq('club_id', club.id).eq('activo', true),
  ])
  if (errBloques) return fallo('el horario')
  if (errProfes) return fallo('los entrenadores')

  // La tabla de relaciones no tiene club: se acota a los bloques de este club.
  // Y guarda las asignaciones cerradas, así que solo las vigentes.
  const ids = (bloques ?? []).map((b: { id: string }) => b.id)
  let relaciones: unknown[] = []
  if (ids.length) {
    const { data, error } = await db
      .from('bloque_profesores')
      .select('bloque_id, profesor_id, rol')
      .in('bloque_id', ids)
      .is('vigente_hasta', null)
    if (error) return fallo('los entrenadores')
    relaciones = data ?? []
  }

  // La "Tienda Buin" es el módulo `tienda_asociacion` (ver modulos-rutas.ts).
  let productos = null
  if (modulos.includes('tienda_asociacion')) {
    const { data, error } = await db
      .from('tienda_asociacion_productos')
      .select('nombre, categoria, stock, imagen_url')
      .eq('club_id', club.id)
      .order('categoria').order('nombre')
    if (error) return fallo('la tienda')
    productos = data ?? []
  }

  // Mismo cálculo que /ranking y que el QR, para que no existan dos rankings.
  let ranking: RankingEntrada | null = null
  if (modulos.includes('qr_publico')) {
    const { categorias } = await cargarRankingDelClub(db, club.id)
    const { data, error } = await db
      .from('jugadores')
      .select('id, fecha_nacimiento')
      .eq('club_id', club.id)
    // Sin las fechas no se sabe quién es menor: mejor no publicar nada.
    if (error) return fallo('el ranking')
    ranking = {
      categorias,
      nacimientos: new Map((data as { id: string; fecha_nacimiento: string | null }[]).map(j => [j.id, j.fecha_nacimiento])),
      hoy: fechaChile(),
    }
  }

  const respuesta = armarWebPublica({
    club: club.nombre,
    generado: new Date().toISOString(),
    bloques: bloques ?? [],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    relaciones: relaciones as any,
    profes: profes ?? [],
    productos,
    ranking,
  })

  return Response.json(respuesta, {
    // El horario cambia cada tanto, no cada segundo: cinco minutos de caché
    // alcanzan y le ahorran la base a cada visita de la web.
    headers: { ...CORS, 'Cache-Control': 'public, max-age=300' },
  })
}
