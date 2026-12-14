import { describe, expect, it } from 'vitest'
import { armarWebPublica } from './webPublica'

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
