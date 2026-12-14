import { describe, expect, it } from 'vitest'
import { armarWebPublica, nombrePublico } from './webPublica'

const base = {
  club: 'Asociación TDM Buin y Paine',
  generado: '2026-12-13T23:00:00.000Z',
  profes: [
    { id: 'p-jorge', nombre: 'Jorge Muñoz' },
    { id: 'p-rodrigo', nombre: 'Rodrigo Salazar' },
  ],
}

describe('armarWebPublica', () => {
  it('ordena la semana de lunes a domingo y recorta la hora a HH:MM', () => {
    const r = armarWebPublica({
      ...base,
      bloques: [
        { id: 'b3', nombre: 'Grupo AM', sede: 'buin', dia_semana: 'vie', hora_inicio: '09:00:00', hora_fin: '11:00:00' },
        { id: 'b1', nombre: 'Adulto – Master', sede: 'paine', dia_semana: 'lun', hora_inicio: '20:30:00', hora_fin: '22:30:00' },
        { id: 'b2', nombre: 'Todo Público 1', sede: 'buin', dia_semana: 'lun', hora_inicio: '16:30:00', hora_fin: '18:30:00' },
      ],
      relaciones: [],
      productos: null,
    })
    expect(r.bloques.map(b => `${b.dia} ${b.ini}-${b.fin} ${b.grupo}`)).toEqual([
      'lun 16:30-18:30 Todo Público 1',
      'lun 20:30-22:30 Adulto – Master',
      'vie 09:00-11:00 Grupo AM',
    ])
  })

  it('pone solo al profe a cargo: el auxiliar y el inactivo no salen', () => {
    const r = armarWebPublica({
      ...base,
      bloques: [{ id: 'b1', nombre: 'Menores Todos los Niveles', sede: 'paine', dia_semana: 'lun', hora_inicio: '18:30', hora_fin: '20:30' }],
      relaciones: [
        { bloque_id: 'b1', profesor_id: 'p-rodrigo', rol: null },          // fila vieja = principal
        { bloque_id: 'b1', profesor_id: 'p-jorge', rol: 'principal' },
        { bloque_id: 'b1', profesor_id: 'p-jorge', rol: 'principal' },     // repetida
        { bloque_id: 'b1', profesor_id: 'p-ayudante', rol: 'auxiliar' },
        { bloque_id: 'b1', profesor_id: 'p-inactivo', rol: 'principal' },  // no viene en `profes`
      ],
      productos: null,
    })
    expect(r.bloques[0].profes).toEqual(['Rodrigo Salazar', 'Jorge Muñoz'])
  })

  it('las sedes salen de los bloques del club, con su etiqueta del catálogo', () => {
    const r = armarWebPublica({
      ...base,
      bloques: [
        { id: 'b1', nombre: 'X', sede: 'paine', dia_semana: 'lun', hora_inicio: '18:30', hora_fin: '20:30' },
        { id: 'b2', nombre: 'Y', sede: 'buin', dia_semana: 'mar', hora_inicio: '17:00', hora_fin: '19:00' },
      ],
      relaciones: [],
      productos: null,
    })
    expect(r.sedes).toEqual([
      { clave: 'paine', nombre: 'Paine (Centro deportivo Fátima)' },
      { clave: 'buin', nombre: 'Buin (Aníbal Pinto 158)' },
    ])
  })

  it('la tienda sale sin precio ni stock exacto, y vacía si el club no la tiene', () => {
    const conTienda = armarWebPublica({
      ...base, bloques: [], relaciones: [],
      productos: [
        { nombre: 'Goma andro Chaos', categoria: 'gomas', stock: 3, imagen_url: 'https://x/chaos.png' },
        { nombre: 'Limpiador', categoria: 'accesorios', stock: 0, imagen_url: null },
      ],
    })
    expect(conTienda.productos).toEqual([
      { nombre: 'Goma andro Chaos', tipo: 'Gomas', imagen: 'https://x/chaos.png', hayStock: true },
      { nombre: 'Limpiador', tipo: 'Accesorios', imagen: null, hayStock: false },
    ])
    expect(JSON.stringify(conTienda)).not.toMatch(/precio|stock"/)

    expect(armarWebPublica({ ...base, bloques: [], relaciones: [], productos: null }).productos).toEqual([])
  })

  it('descarta un día que no existe en vez de romper el orden', () => {
    const r = armarWebPublica({
      ...base,
      bloques: [{ id: 'b1', nombre: 'Raro', sede: 'buin', dia_semana: 'xyz', hora_inicio: '10:00', hora_fin: '11:00' }],
      relaciones: [], productos: null,
    })
    expect(r.bloques).toEqual([])
  })
})

describe('nombres en el ranking público', () => {
  const hoy = '2026-12-14'

  it('el adulto sale completo y emparejado', () => {
    expect(nombrePublico('JORGE GONZALEZ NUÑEZ', '1980-05-02', hoy)).toBe('Jorge Gonzalez Nuñez')
  })

  it('el menor sale con nombre e inicial del apellido', () => {
    expect(nombrePublico('MARTINA ROJAS SOTO', '2014-03-01', hoy)).toBe('Martina R.')
    expect(nombrePublico('juan pablo pérez soto', '2012-03-01', hoy)).toBe('Juan P.')
    expect(nombrePublico('Benja Toro', '2015-01-01', hoy)).toBe('Benja T.')
  })

  it('el día del cumpleaños 18 ya es adulto; el día antes, no', () => {
    expect(nombrePublico('Ana Díaz Mora', '2008-12-14', hoy)).toBe('Ana Díaz Mora')
    expect(nombrePublico('Ana Díaz Mora', '2008-12-15', hoy)).toBe('Ana D.')
  })

  it('sin fecha de nacimiento se trata como menor', () => {
    expect(nombrePublico('Pedro Soto Vera', null, hoy)).toBe('Pedro S.')
    expect(nombrePublico('Pedro Soto Vera', undefined, hoy)).toBe('Pedro S.')
  })

  it('el ranking sale sin ids y se salta las categorías vacías', () => {
    const r = armarWebPublica({
      ...base, bloques: [], relaciones: [], productos: null,
      ranking: {
        hoy,
        nacimientos: new Map([['j1', '1990-01-01']]),
        categorias: [
          { categoria: 'TC', genero: null, filas: [
            { jugadorId: 'j1', nombre: 'Luis Muñoz Rey', rank: 1, pts: 500, victorias: 5, derrotas: 1 },
            { jugadorId: 'j2', nombre: 'Sofía Lagos Paz', rank: 2, pts: 400, victorias: 4, derrotas: 2 },
          ] },
          { categoria: 'Infantil', genero: 'damas', filas: [] },
        ],
      },
    })
    expect(r.ranking?.categorias.map(c => c.categoria)).toEqual(['TC'])
    expect(r.ranking?.categorias[0].filas.map(f => f.nombre)).toEqual(['Luis Muñoz Rey', 'Sofía L.'])
    expect(JSON.stringify(r)).not.toMatch(/j1|j2|jugadorId|1990/)
  })

  it('sin ranking publicado, va null', () => {
    expect(armarWebPublica({ ...base, bloques: [], relaciones: [], productos: null }).ranking).toBeNull()
  })
})
