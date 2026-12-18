/**
 * Módulo 13 — Reportes · Calendario de America/Mexico_City (UTC-6 fijo).
 * -----------------------------------------------------------------------------
 * Helpers de fechas para los reportes por periodo (día/semana/mes/rango
 * personalizado) y su exportación CSV/PDF.
 *
 * Decisiones:
 *   - México usa UTC-6 fijo (eliminó el horario de verano en 2022, sin DST);
 *     "medianoche local" es siempre 06:00 UTC del mismo día. Mismo concepto
 *     que `startOfTodayMexicoIso()` de `src/actions/resumen.ts` (ADR-026).
 *   - El formateo en español NO usa `Intl`/ICU (locale en Node/contenedor no es
 *     determinista): arrays propios de meses abreviados.
 *   - El rango es semiabierto [desdeIso, hastaIso): `hastaIso` nunca se incluye.
 *
 * Dependencias: tipos del contrato (`src/types/contracts.ts`) y `ValidationError`.
 */
import { ValidationError } from "@/lib/errors";
import type { GetReporteInput, PeriodoReporte, ReporteRango } from "@/types/contracts";

/** Offset fijo de México (UTC-6), en milisegundos. */
const MX_OFFSET_MS = 6 * 60 * 60 * 1000;
const MS_POR_DIA = 24 * 60 * 60 * 1000;

/** Tope duro del rango personalizado (días de calendario inclusivos). */
export const MAX_DIAS_REPORTE = 366;

/** Meses abreviados en español (determinista, sin ICU). */
const MESES_ABREV = [
  "ene",
  "feb",
  "mar",
  "abr",
  "may",
  "jun",
  "jul",
  "ago",
  "sep",
  "oct",
  "nov",
  "dic",
] as const;

/**
 * Rango resuelto SIN los campos de generación; `buildReporte` añade
 * `generadoEn`/`generadoPor` para completar `ReporteRango` del contrato.
 */
export type RangoReporteBase = Omit<ReporteRango, "generadoEn" | "generadoPor">;

interface PartesYmd {
  y: number;
  m: number; // 1–12
  d: number; // 1–31
}

/**
 * Parsea `YYYY-MM-DD` validando que sea una fecha real de calendario
 * (rechaza p. ej. 2026-02-30). Devuelve `null` si el formato o la fecha
 * son inválidos (la validación de negocio lanza `ValidationError`).
 */
export function parseYmd(ymd: string): PartesYmd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]);
  const mes = Number(m[2]);
  const d = Number(m[3]);
  if (mes < 1 || mes > 12 || d < 1 || d > 31) return null;
  const fecha = new Date(Date.UTC(y, mes - 1, d));
  // Round-trip: si el día desborda el mes, Date lo "rueda" y no coincide.
  if (
    fecha.getUTCFullYear() !== y ||
    fecha.getUTCMonth() !== mes - 1 ||
    fecha.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m: mes, d };
}

/** Fecha de hoy en el calendario de Mexico_City (`YYYY-MM-DD`). */
export function mxTodayYmd(): string {
  return new Date(Date.now() - MX_OFFSET_MS).toISOString().slice(0, 10);
}

/** Día de calendario MX (`YYYY-MM-DD`) al que pertenece un instante ISO. */
export function ymdFromInstant(iso: string): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t - MX_OFFSET_MS).toISOString().slice(0, 10);
}

/** Instante ISO de la medianoche MX (00:00:00.000) del día de calendario dado. */
export function inicioDiaMxIso(ymd: string): string {
  const p = parseYmd(ymd);
  if (!p) throw new ValidationError(`Fecha inválida: "${ymd}" (se espera YYYY-MM-DD)`);
  return new Date(Date.UTC(p.y, p.m - 1, p.d) + MX_OFFSET_MS).toISOString();
}

/** Suma (o resta, con valores negativos) días de calendario a un `YYYY-MM-DD`. */
export function addDiasYmd(ymd: string, dias: number): string {
  const p = parseYmd(ymd);
  if (!p) throw new ValidationError(`Fecha inválida: "${ymd}" (se espera YYYY-MM-DD)`);
  return new Date(Date.UTC(p.y, p.m - 1, p.d + dias)).toISOString().slice(0, 10);
}

/**
 * Diferencia en días de calendario entre dos `YYYY-MM-DD` (b - a).
 * `NaN` si alguna fecha es inválida.
 */
export function diferenciaDiasYmd(desde: string, hasta: string): number {
  const a = parseYmd(desde);
  const b = parseYmd(hasta);
  if (!a || !b) return NaN;
  return Math.round(
    (Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / MS_POR_DIA,
  );
}

/**
 * Días MX continuos del rango inclusivo [desde, hasta] (`YYYY-MM-DD`).
 * Tope defensivo de `MAX_DIAS_REPORTE` (la validación del rango personalizado
 * ya lo acota; para día/semana/mes el máximo natural es 30).
 */
export function enumerarYmd(desde: string, hasta: string): string[] {
  const a = parseYmd(desde);
  const b = parseYmd(hasta);
  if (!a || !b) return [];
  const finMs = Date.UTC(b.y, b.m - 1, b.d);
  const dias: string[] = [];
  for (let ms = Date.UTC(a.y, a.m - 1, a.d); ms <= finMs; ms += MS_POR_DIA) {
    dias.push(new Date(ms).toISOString().slice(0, 10));
    if (dias.length >= MAX_DIAS_REPORTE) break;
  }
  return dias;
}

/** "13 oct" (día + mes abreviado) para ejes y tablas compactas. */
export function etiquetaDia(ymd: string): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  return `${p.d} ${MESES_ABREV[p.m - 1]}`;
}

/** "13 oct 2026". */
export function etiquetaFechaLarga(ymd: string): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  return `${p.d} ${MESES_ABREV[p.m - 1]} ${p.y}`;
}

/**
 * Etiqueta de un rango de fechas en español, sin repetir el año cuando ambos
 * extremos son del mismo año:
 *   - mismo mes:   "7–13 oct 2026"
 *   - mismo año:   "1 sep – 13 oct 2026"
 *   - años distintos: "28 dic 2025 – 3 ene 2026"
 */
export function etiquetaRangoFechas(desde: string, hasta: string): string {
  const a = parseYmd(desde);
  const b = parseYmd(hasta);
  if (!a || !b) return `${desde} – ${hasta}`;
  const mesA = MESES_ABREV[a.m - 1];
  const mesB = MESES_ABREV[b.m - 1];
  if (a.y === b.y && a.m === b.m) {
    return a.d === b.d
      ? `${a.d} ${mesA} ${a.y}`
      : `${a.d}–${b.d} ${mesA} ${a.y}`;
  }
  if (a.y === b.y) {
    return `${a.d} ${mesA} – ${b.d} ${mesB} ${a.y}`;
  }
  return `${a.d} ${mesA} ${a.y} – ${b.d} ${mesB} ${b.y}`;
}

/**
 * Fecha y hora MX legible: "13 oct 2026, 14:35". Se usa en PDF y metadatos.
 * Entrada: instante ISO (p. ej. `generadoEn`).
 */
export function formatearFechaHoraMx(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const fecha = new Date(t - MX_OFFSET_MS);
  const p = parseYmd(fecha.toISOString().slice(0, 10));
  if (!p) return fecha.toISOString();
  const hh = String(fecha.getUTCHours()).padStart(2, "0");
  const mm = String(fecha.getUTCMinutes()).padStart(2, "0");
  return `${p.d} ${MESES_ABREV[p.m - 1]} ${p.y}, ${hh}:${mm}`;
}

/**
 * Resuelve el rango de fechas de un reporte según su periodo.
 *
 *   - `dia`          → [inicio de hoy MX, ahora]. Etiqueta "Hoy · 13 oct 2026".
 *   - `semana`       → [inicio de hace 6 días MX, ahora]. "Últimos 7 días · …".
 *   - `mes`          → [inicio de hace 29 días MX, ahora]. "Últimos 30 días · …".
 *   - `personalizado`→ [00:00 MX del `desde`, 00:00 MX del día siguiente a
 *     `hasta`) (ambos días de calendario inclusivos).
 *
 * Lanza `ValidationError` (mensaje en español) si el personalizado es inválido:
 * formato, fecha inexistente, `desde > hasta` o duración > 366 días.
 */
export function resolverRangoReporte(input: GetReporteInput): RangoReporteBase {
  const hoy = mxTodayYmd();
  const ahoraIso = new Date().toISOString();

  switch (input.periodo) {
    case "dia": {
      return {
        periodo: "dia",
        etiqueta: `Hoy · ${etiquetaFechaLarga(hoy)}`,
        desde: hoy,
        hasta: hoy,
        desdeIso: inicioDiaMxIso(hoy),
        hastaIso: ahoraIso,
      };
    }
    case "semana": {
      const desde = addDiasYmd(hoy, -6);
      return {
        periodo: "semana",
        etiqueta: `Últimos 7 días · ${etiquetaRangoFechas(desde, hoy)}`,
        desde,
        hasta: hoy,
        desdeIso: inicioDiaMxIso(desde),
        hastaIso: ahoraIso,
      };
    }
    case "mes": {
      const desde = addDiasYmd(hoy, -29);
      return {
        periodo: "mes",
        etiqueta: `Últimos 30 días · ${etiquetaRangoFechas(desde, hoy)}`,
        desde,
        hasta: hoy,
        desdeIso: inicioDiaMxIso(desde),
        hastaIso: ahoraIso,
      };
    }
    case "personalizado": {
      const { desde, hasta } = input;
      if (!desde || !hasta) {
        throw new ValidationError(
          "Para el periodo 'personalizado' se requieren 'desde' y 'hasta' (YYYY-MM-DD)",
        );
      }
      if (!parseYmd(desde)) {
        throw new ValidationError(
          `Fecha 'desde' inválida: "${desde}" (se espera una fecha real YYYY-MM-DD)`,
        );
      }
      if (!parseYmd(hasta)) {
        throw new ValidationError(
          `Fecha 'hasta' inválida: "${hasta}" (se espera una fecha real YYYY-MM-DD)`,
        );
      }
      if (desde > hasta) {
        throw new ValidationError(
          "'desde' no puede ser posterior a 'hasta'",
        );
      }
      const dias = diferenciaDiasYmd(desde, hasta) + 1; // inclusivo
      if (dias > MAX_DIAS_REPORTE) {
        throw new ValidationError(
          `El rango personalizado no puede exceder ${MAX_DIAS_REPORTE} días (recibido: ${dias})`,
        );
      }
      return {
        periodo: "personalizado",
        etiqueta: `Personalizado · ${etiquetaRangoFechas(desde, hasta)}`,
        desde,
        hasta,
        desdeIso: inicioDiaMxIso(desde),
        // Semiabierto: medianoche MX del día siguiente a `hasta`.
        hastaIso: inicioDiaMxIso(addDiasYmd(hasta, 1)),
      };
    }
    default: {
      // Inalcanzable con el typecheck; guarda para entradas no validadas.
      const nunca: never = input.periodo;
      throw new ValidationError(`Periodo desconocido: "${String(nunca)}"`);
    }
  }
}

/** Reexporta el tipo de periodo para conveniencia de los consumidores. */
export type { PeriodoReporte };
