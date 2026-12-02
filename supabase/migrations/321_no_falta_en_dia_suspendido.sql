-- Una falta en un día sin clase no se puede registrar.
--
-- ── Qué pasó ───────────────────────────────────────────────────────────────
-- Los viernes 13 y 27 de noviembre de 2026 no hubo clase en Fátima (Paine). El
-- día se marca sin clase en Horario (`bloque_excepciones`), pero nada en la
-- base impedía pasarle "ausente" a los inscritos de ese grupo, y la pantalla de
-- Asistencia lo ofrecía igual. La única guarda que existía era la de avisos y
-- recuperaciones (231).
--
-- ── Qué hace ───────────────────────────────────────────────────────────────
-- Un trigger sobre `asistencia` rechaza escribir 'ausente' cuando el jugador no
-- tenía clase ese día:
--   · si la fila trae `bloque_id` (desde la 242), ese bloque está suspendido;
--   · si no, TODOS sus bloques vigentes de ese día de la semana lo están.
--     Si alguno sí se dictó (otra sede, otro horario), la falta vale.
-- Es la misma regla que `calendarioJugador` en historialAsistencia.ts.
--
-- Va como trigger y no reescribiendo `registrar_asistencia_manual`: el texto de
-- las funciones en el repo puede ir atrás de la base (ver la 320), y así cubre
-- cualquier vía que escriba en `asistencia`.
--
-- ── Qué NO hace ────────────────────────────────────────────────────────────
-- · No toca filas existentes: el 'ausente' que ya está guardado sigue ahí (la
--   app ya no lo cuenta). Restaurar el día lo vuelve a contar.
-- · 'presente' sigue permitido: si alguien vino igual, es un hecho.
-- · Pasar de 'ausente' a otra cosa, o borrar, sigue permitido.
--
-- No escribe ninguna fila, por eso va para todos los clubes.
--
-- EJECUCIÓN MANUAL: Supabase Dashboard > SQL Editor.
-- Corrida el: ____________  (anotar la fecha al aplicarla)

BEGIN;
SELECT _migracion_nueva('321_no_falta_en_dia_suspendido');
SELECT _migracion_para_todos_los_clubes('agrega un trigger de validación, no escribe ninguna fila');

CREATE OR REPLACE FUNCTION public.asistencia_no_falta_en_dia_suspendido()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_dia      text;
  v_bloques  int;
  v_susp     int;
BEGIN
  IF NEW.estado IS DISTINCT FROM 'ausente' THEN
    RETURN NEW;
  END IF;
  -- Una falta que ya existía y no cambia de día no se revalida: editar otra
  -- columna de esa fila no tiene por qué fallar.
  IF TG_OP = 'UPDATE' AND OLD.estado = 'ausente' AND OLD.fecha = NEW.fecha THEN
    RETURN NEW;
  END IF;

  IF NEW.bloque_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM bloque_excepciones e
               WHERE e.bloque_id = NEW.bloque_id AND e.fecha = NEW.fecha) THEN
      RAISE EXCEPTION 'Ese día su grupo está marcado sin clase: no se puede marcar ausente. Si sí hubo clase, se restaura desde Horario → Día sin clase.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  v_dia := (ARRAY['lun','mar','mie','jue','vie','sab','dom'])[extract(isodow FROM NEW.fecha)::int];

  SELECT count(DISTINCT b.id), count(DISTINCT e.bloque_id)
    INTO v_bloques, v_susp
  FROM bloque_jugadores bj
  JOIN bloques_horario b ON b.id = bj.bloque_id
  LEFT JOIN bloque_excepciones e ON e.bloque_id = b.id AND e.fecha = NEW.fecha
  WHERE bj.jugador_id = NEW.jugador_id
    AND b.club_id = NEW.club_id
    AND b.dia_semana = v_dia
    AND bj.vigente_desde <= NEW.fecha AND (bj.vigente_hasta IS NULL OR bj.vigente_hasta >= NEW.fecha)
    AND b.vigente_desde  <= NEW.fecha AND (b.vigente_hasta  IS NULL OR b.vigente_hasta  >= NEW.fecha);

  IF v_bloques > 0 AND v_susp = v_bloques THEN
    RAISE EXCEPTION 'Ese día su grupo está marcado sin clase: no se puede marcar ausente. Si sí hubo clase, se restaura desde Horario → Día sin clase.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.asistencia_no_falta_en_dia_suspendido() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS asistencia_no_falta_en_dia_suspendido ON public.asistencia;
CREATE TRIGGER asistencia_no_falta_en_dia_suspendido
  BEFORE INSERT OR UPDATE OF estado, fecha, bloque_id ON public.asistencia
  FOR EACH ROW EXECUTE FUNCTION public.asistencia_no_falta_en_dia_suspendido();

COMMIT;
