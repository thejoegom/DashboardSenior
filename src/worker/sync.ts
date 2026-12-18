/**
 * =============================================================================
 * Worker de sync — proceso separado (Dokploy, `npm run worker`).
 * -----------------------------------------------------------------------------
 * Responsabilidades:
 *   1. Sync de LLAMADAS Twilio -> `public.llamadas` (upsert idempotente por
 *      `twilio_call_sid`, cursor incremental `StartTime >`, paginación, backoff
 *      ante 429).
 *   2. Sync de MENSAJES WHATSAPP Twilio -> `public.whatsapp_mensajes` (upsert
 *      idempotente por `sid`, cursor incremental `DateSent >`, paginación,
 *      backoff ante 429; liga `usuario_id` por teléfono normalizado E.164).
 *   3. Supresión de teléfonos (C1, migración 0011): antes de cada upsert de
 *      llamadas/WhatsApp consulta `public.telefonos_suprimidos` y anonimiza
 *      los registros anteriores al borrado cuyo teléfono está suprimido.
 *   4. Muestreo de CRÉDITOS ElevenLabs -> `public.historial_creditos`.
 *   5. Fallback documentado de purga de `logs` (72h) SOLO si
 *      WORKER_LOGS_PURGE_ENABLED=true (pg_cron ya lo hace por defecto).
 *
 * Entrada ejecutable independiente: src/worker/index.ts
 * =============================================================================
 */

import { getServiceClient } from "@/lib/supabase/service";
import {
  hashTelefonoE164,
  isAnonymizationConfigured,
  maskTelefono,
} from "@/lib/anonymization";
import {
  listTwilioCalls,
  listTwilioMessages,
  type TwilioCallRecord,
  type TwilioMessageRecord,
} from "@/lib/twilio";
import { getSubscriptionUsage } from "@/lib/elevenlabs";
import { normalizarTelefonoE164 } from "@/lib/phone";
import { withNetworkTimeout } from "@/lib/withTimeout";
import type { UsuarioRow } from "@/types/contracts";

const OVERLAP_MS = 5 * 60 * 1000; // 5 min de solape para capturar late arrivals
const INITIAL_BACKFILL_MS = 24 * 60 * 60 * 1000; // primer arranque: 24h
const PAGE_SIZE = 100;
const MAX_PAGES = 1000; // tope de seguridad por corrida
const NETWORK_TIMEOUT_MS = 20_000;
// PostgREST/Supabase limita las respuestas (p. ej. a 1000 filas): la lista de
// supresión se pagina para no perder hashes antiguos y dejar C1 abierto.
const SUPPRESSION_PAGE_SIZE = 1000;

/**
 * Payload del upsert de llamadas. `anonimizado` es opcional a propósito: solo
 * se envía en la rama suprimida; en la normal se omite para no intentar
 * des-anonimizar una fila existente (el trigger de 0011 la protege).
 */
interface LlamadaUpsertPayload {
  twilio_call_sid: string;
  usuario_id: string | null;
  from_number: string | null;
  to_number: string | null;
  direccion: TwilioCallRecord["direction"];
  estado: string | null;
  duracion: number | null;
  costo: number | null;
  fecha_inicio: string | null;
  fecha_fin: string | null;
  anonimizado?: boolean;
}

/** Payload del upsert de WhatsApp; mismo criterio para `anonimizado`. */
interface WhatsAppUpsertPayload {
  sid: string;
  from_number: string | null;
  to_number: string | null;
  direccion: TwilioMessageRecord["direction"];
  cuerpo: string | null;
  estado: string | null;
  fecha_envio: string | null;
  num_media: number;
  usuario_id: string | null;
  anonimizado?: boolean;
}

/** Envuelve una operación Supabase (thenable) con timeout. */
function withSupabaseTimeout<T>(
  label: string,
  fn: () => PromiseLike<T>,
): Promise<T> {
  return withNetworkTimeout(fn, NETWORK_TIMEOUT_MS, `Supabase ${label}`);
}

interface UsuarioMap {
  byPhone: Map<string, string>; // E.164 -> usuario_id
  /** HMAC-SHA256 hex del teléfono normalizado -> `eliminado_at` ISO. */
  suppressed: Map<string, string>;
  /** false si falta la tabla 0011 o el pepper; el sync sigue sin supresión. */
  suppressionEnabled: boolean;
}

interface TelefonoSuprimidoRow {
  telefono_hash: string;
  eliminado_at: string;
}

interface SuppressionState {
  suppressed: Map<string, string>;
  suppressionEnabled: boolean;
}

/**
 * Carga la lista de supresión (C1) sin tumbar el sync:
 * - tabla 0011 ausente (`42P01`/`PGRST205`) => warning y supresión desactivada;
 * - pepper ausente/ inválido => warning y supresión desactivada;
 * - cualquier otro fallo de lectura => warning y supresión desactivada.
 *
 * Fail-open deliberado en el worker: un problema de configuración no debe
 * detener el sync de llamadas/WhatsApp. La acción de borrado sí falla cerrada,
 * por lo que no se crean supresiones sin pepper. Los mensajes no incluyen PII.
 */
async function loadSuppressionMap(): Promise<SuppressionState> {
  const disabled = (): SuppressionState => ({
    suppressed: new Map<string, string>(),
    suppressionEnabled: false,
  });

  if (!isAnonymizationConfigured()) {
    await logWorker(
      "warn",
      "Supresión de teléfonos desactivada: ANONYMIZATION_PEPPER no está definida o no cumple el mínimo de 32 caracteres. El sync continuará sin supresión por hash.",
    );
    return disabled();
  }

  const client = getServiceClient();
  try {
    const suppressed = new Map<string, string>();
    let lastHash: string | null = null;

    // Paginación keyset estable por PK: a diferencia de offset, las altas
    // concurrentes no desplazan filas ya leídas y no dejan hashes sin cargar
    // (C1). Si la tabla supera el límite de PostgREST, un solo select dejaría
    // hashes fuera y permitiría reingestar su PII.
    for (;;) {
      const { data, error } = await withSupabaseTimeout(
        "telefonos_suprimidos.keyset",
        () => {
          let query = client
            .from("telefonos_suprimidos")
            .select("telefono_hash, eliminado_at")
            .order("telefono_hash", { ascending: true })
            .limit(SUPPRESSION_PAGE_SIZE);
          if (lastHash !== null) {
            query = query.gt("telefono_hash", lastHash);
          }
          return query;
        },
      );

      if (error) {
        if (error.code === "42P01" || error.code === "PGRST205") {
          await logWorker(
            "warn",
            "Supresión de teléfonos desactivada: no existe public.telefonos_suprimidos (aplicar la migración 0011). El sync continuará sin supresión por hash.",
          );
        } else {
          await logWorker(
            "warn",
            `No se pudo cargar la supresión de teléfonos; se desactiva en esta corrida: ${error.message}`,
          );
        }
        return disabled();
      }

      const rows = (data ?? []) as TelefonoSuprimidoRow[];
      for (const row of rows) {
        if (
          typeof row.telefono_hash === "string" &&
          typeof row.eliminado_at === "string"
        ) {
          suppressed.set(row.telefono_hash, row.eliminado_at);
        }
      }
      if (rows.length === 0) break;

      // El cursor es el último `telefono_hash` de la página. La columna es PK
      // (única), así que no hay empates que requieran un cursor compuesto.
      const lastRow = rows[rows.length - 1];
      if (typeof lastRow.telefono_hash !== "string") break; // evita un bucle si el dato es inesperado
      lastHash = lastRow.telefono_hash;

      if (rows.length < SUPPRESSION_PAGE_SIZE) break;
    }

    return { suppressed, suppressionEnabled: true };
  } catch (err) {
    await logWorker(
      "warn",
      `No se pudo cargar la supresión de teléfonos; se desactiva en esta corrida: ${(err as Error).message}`,
    );
    return disabled();
  }
}

async function buildUsuarioMap(): Promise<UsuarioMap> {
  const client = getServiceClient();

  // Usuarios y supresión se cargan en paralelo; `loadSuppressionMap` nunca
  // lanza, así que un fallo de la tabla opcional no afecta a los usuarios.
  const [usuarios, supresion] = await Promise.all([
    withSupabaseTimeout("usuarios.select", () =>
      client.from("usuarios").select("id, telefono_whatsapp"),
    ),
    loadSuppressionMap(),
  ]);

  const { data, error } = usuarios;
  if (error) throw new Error(`No se pudo cargar usuarios: ${error.message}`);

  const byPhone = new Map<string, string>();
  for (const u of (data ?? []) as Pick<UsuarioRow, "id" | "telefono_whatsapp">[]) {
    const norm = normalizarTelefonoE164(u.telefono_whatsapp);
    if (norm) byPhone.set(norm, u.id);
    // Si norm es NULL, el dato de origen es inválido; se audita al ligar.
  }
  return { byPhone, ...supresion };
}

async function logWorker(
  nivel: "info" | "warn" | "error",
  mensaje: string,
  contexto?: Record<string, unknown>,
): Promise<void> {
  const client = getServiceClient();
  try {
    await withSupabaseTimeout("logs.insert", () =>
      client.from("logs").insert({
        nivel,
        servicio: "dashboard-worker",
        mensaje,
        contexto: contexto ?? null,
      }),
    );
  } catch {
    // no rompemos el loop por un fallo de logging
  }
  const fn = nivel === "error" ? console.error : nivel === "warn" ? console.warn : console.log;
  fn(`[worker] ${mensaje}`, contexto ?? "");
}

async function getLastCursor(): Promise<string> {
  const client = getServiceClient();
  const { data } = await withSupabaseTimeout("llamadas.cursor", () =>
    client
      .from("llamadas")
      .select("fecha_inicio")
      .order("fecha_inicio", { ascending: false })
      .limit(1),
  );
  const last = (data?.[0]?.fecha_inicio as string | null | undefined) ?? null;
  if (last) {
    return new Date(new Date(last).getTime() - OVERLAP_MS).toISOString();
  }
  return new Date(Date.now() - INITIAL_BACKFILL_MS).toISOString();
}

/**
 * Cursor incremental para mensajes WhatsApp: `fecha_envio` máximo ya persistido
 * en `whatsapp_mensajes`, menos un solape (captura late arrivals y cambios de
 * estado de los mensajes recientes). Si la tabla está vacía, se hace un
 * backfill inicial de `INITIAL_BACKFILL_MS`.
 */
async function getLastWhatsAppCursor(): Promise<string> {
  const client = getServiceClient();
  const { data } = await withSupabaseTimeout("whatsapp_mensajes.cursor", () =>
    client
      .from("whatsapp_mensajes")
      .select("fecha_envio")
      .order("fecha_envio", { ascending: false, nullsFirst: false })
      .limit(1),
  );
  const last = (data?.[0]?.fecha_envio as string | null | undefined) ?? null;
  if (last) {
    return new Date(new Date(last).getTime() - OVERLAP_MS).toISOString();
  }
  return new Date(Date.now() - INITIAL_BACKFILL_MS).toISOString();
}

/**
 * Decide si un registro debe persistirse anonimizado por la lista de supresión.
 *
 * Scope temporal: solo se suprimen registros ANTERIORES al borrado
 * (`timestamp < eliminado_at`). Un teléfono puede reutilizarse por un usuario
 * nuevo; sus registros posteriores o iguales se conservan y se ligan con
 * normalidad. Si el timestamp falta o es inválido, se trata como anterior al
 * borrado (fail-closed para la PII).
 */
function debeAnonimizar(
  map: UsuarioMap,
  numerosNormalizados: (string | null)[],
  timestamp: string | null,
): boolean {
  if (!map.suppressionEnabled || map.suppressed.size === 0) return false;

  const registradoMs = timestamp ? Date.parse(timestamp) : Number.NaN;
  // Si falta o no es parseable, se asume anterior al borrado.
  const timestampInvalido = !Number.isFinite(registradoMs);

  // Se evalúan ambos números: basta con que uno esté suprimido y su
  // `eliminado_at` sea posterior al registro para anonimizar.
  for (const numero of numerosNormalizados) {
    if (!numero) continue;
    const hash = hashTelefonoE164(numero);
    if (!hash) continue;
    const eliminadoAt = map.suppressed.get(hash);
    if (!eliminadoAt) continue;

    if (timestampInvalido) return true;
    const eliminadoMs = Date.parse(eliminadoAt);
    if (!Number.isFinite(eliminadoMs)) return true;
    if (registradoMs < eliminadoMs) return true;
  }
  return false;
}

function linkUsuario(
  call: TwilioCallRecord,
  map: UsuarioMap,
): { usuarioId: string | null; anonimizar: boolean; advertencias: string[] } {
  const advertencias: string[] = [];
  const fromNorm = normalizarTelefonoE164(call.from);
  const toNorm = normalizarTelefonoE164(call.to);

  if (call.from && !fromNorm) {
    advertencias.push(
      `from_number no normalizable a E.164 (mexicano): "${maskTelefono(call.from)}" (call ${call.sid})`,
    );
  }
  if (call.to && !toNorm) {
    advertencias.push(
      `to_number no normalizable a E.164 (mexicano): "${maskTelefono(call.to)}" (call ${call.sid})`,
    );
  }

  const usuarioId =
    (fromNorm && map.byPhone.get(fromNorm)) ||
    (toNorm && map.byPhone.get(toNorm)) ||
    null;

  // Supresión por hash (C1): se comprueban ambos números normalizados.
  const anonimizar = debeAnonimizar(
    map,
    [fromNorm, toNorm],
    call.startTime,
  );

  return { usuarioId, anonimizar, advertencias };
}

/**
 * Liga un mensaje WhatsApp a un usuario por teléfono normalizado E.164.
 * Replica el patrón de `linkUsuario` de llamadas, con una diferencia: si los
 * números SÍ normalizan pero no corresponden a ningún usuario, se registra
 * advertencia explícita (no se pierde el ligado en silencio; el mensaje queda
 * con `usuario_id` NULL y no aparecería en ningún hilo).
 */
function linkUsuarioMensaje(
  msg: TwilioMessageRecord,
  map: UsuarioMap,
): { usuarioId: string | null; anonimizar: boolean; advertencias: string[] } {
  const advertencias: string[] = [];
  const fromNorm = normalizarTelefonoE164(msg.from);
  const toNorm = normalizarTelefonoE164(msg.to);

  if (msg.from && !fromNorm) {
    advertencias.push(
      `from_number no normalizable a E.164 (mexicano): "${maskTelefono(msg.from)}" (mensaje ${msg.sid})`,
    );
  }
  if (msg.to && !toNorm) {
    advertencias.push(
      `to_number no normalizable a E.164 (mexicano): "${maskTelefono(msg.to)}" (mensaje ${msg.sid})`,
    );
  }

  const usuarioId =
    (fromNorm && map.byPhone.get(fromNorm)) ||
    (toNorm && map.byPhone.get(toNorm)) ||
    null;

  // Supresión por hash (C1): se comprueban ambos números normalizados.
  const anonimizar = debeAnonimizar(map, [fromNorm, toNorm], msg.dateSent);

  // Números válidos pero sin usuario ligado: advertir, no perder en silencio.
  // Si el registro se anonimiza por supresión, no aplica (y el warning no
  // llevaría PII); se omite para no duplicar ruido.
  if (!usuarioId && (fromNorm || toNorm) && !anonimizar) {
    advertencias.push(
      `Mensaje sin usuario ligado: from="${maskTelefono(msg.from)}" to="${maskTelefono(msg.to)}" (mensaje ${msg.sid})`,
    );
  }

  return { usuarioId, anonimizar, advertencias };
}

export async function syncLlamadas(): Promise<{
  upserts: number;
  advertencias: number;
}> {
  const client = getServiceClient();

  const cursor = await getLastCursor();
  let upserts = 0;
  let advertencias = 0;
  let maxStartTime = cursor;

  // La paginación es interna en listTwilioCalls (nextPage() nativo del SDK).
  const { items, truncated } = await listTwilioCalls({
    startTime: cursor,
    pageSize: PAGE_SIZE,
    maxPages: MAX_PAGES,
  });

  // Se carga después de Twilio para reducir la ventana en la que un borrado
  // concurrente todavía no aparece en `telefonos_suprimidos` (C1).
  const usuarioMap = await buildUsuarioMap();

  for (const call of items) {
    const {
      usuarioId,
      anonimizar,
      advertencias: warns,
    } = linkUsuario(call, usuarioMap);

    for (const w of warns) {
      await logWorker("warn", w, { twilio_call_sid: call.sid });
      advertencias += 1;
    }

    // Supresión por hash (C1): si el teléfono está suprimido y la llamada es
    // anterior al borrado, se persiste sin PII y con `anonimizado=true`.
    // El trigger de 0011 impide repoblar PII en filas ya anonimizadas y las
    // filas nuevas de un teléfono suprimido nacen anonimizadas. En la rama
    // normal NO se envía `anonimizado` para no intentar des-anonimizar.
    const payload: LlamadaUpsertPayload = anonimizar
      ? {
          twilio_call_sid: call.sid,
          usuario_id: null,
          from_number: null,
          to_number: null,
          direccion: call.direction,
          estado: call.status || null,
          duracion: call.durationSecs,
          costo: call.price,
          fecha_inicio: call.startTime,
          fecha_fin: call.endTime,
          anonimizado: true,
        }
      : {
          twilio_call_sid: call.sid,
          usuario_id: usuarioId,
          from_number: call.from || null,
          to_number: call.to || null,
          direccion: call.direction,
          estado: call.status || null,
          duracion: call.durationSecs,
          costo: call.price,
          fecha_inicio: call.startTime,
          fecha_fin: call.endTime,
        };

    const { error } = await withSupabaseTimeout("llamadas.upsert", () =>
      client
        .from("llamadas")
        .upsert(payload, { onConflict: "twilio_call_sid" }),
    );
    if (error) {
      await logWorker("error", `Upsert fallido: ${error.message}`, {
        twilio_call_sid: call.sid,
      });
    } else {
      upserts += 1;
    }

    if (call.startTime && call.startTime > maxStartTime) {
      maxStartTime = call.startTime;
    }
  }

  if (truncated) {
    await logWorker("warn", "Tope de páginas alcanzado en sync de llamadas", {
      maxStartTime,
    });
  }

  return { upserts, advertencias };
}

export async function syncWhatsAppMessages(): Promise<{
  upserts: number;
  advertencias: number;
}> {
  const client = getServiceClient();

  const cursor = await getLastWhatsAppCursor();
  let upserts = 0;
  let advertencias = 0;
  let maxDateSent = cursor;

  // La paginación es interna en listTwilioMessages (nextPage() nativo del SDK).
  const { items, truncated } = await listTwilioMessages({
    dateSent: cursor,
    pageSize: PAGE_SIZE,
    maxPages: MAX_PAGES,
  });

  // Se carga después de Twilio para reducir la ventana en la que un borrado
  // concurrente todavía no aparece en `telefonos_suprimidos` (C1).
  const usuarioMap = await buildUsuarioMap();

  for (const m of items) {
    const {
      usuarioId,
      anonimizar,
      advertencias: warns,
    } = linkUsuarioMensaje(m, usuarioMap);

    for (const w of warns) {
      await logWorker("warn", w, { sid: m.sid });
      advertencias += 1;
    }

    // Supresión por hash (C1): mismo criterio que en llamadas, aplicado también
    // al cuerpo del mensaje. Sin `anonimizado` en la rama normal para no
    // des-anonimizar filas existentes (el trigger 0011 las protege).
    const payload: WhatsAppUpsertPayload = anonimizar
      ? {
          sid: m.sid,
          from_number: null,
          to_number: null,
          direccion: m.direction,
          cuerpo: null,
          estado: m.status || null,
          fecha_envio: m.dateSent,
          num_media: m.numMedia ?? 0,
          usuario_id: null,
          anonimizado: true,
        }
      : {
          sid: m.sid,
          from_number: m.from || null,
          to_number: m.to || null,
          direccion: m.direction,
          cuerpo: m.body || null,
          estado: m.status || null,
          fecha_envio: m.dateSent,
          num_media: m.numMedia ?? 0,
          usuario_id: usuarioId,
        };

    const { error } = await withSupabaseTimeout("whatsapp_mensajes.upsert", () =>
      client.from("whatsapp_mensajes").upsert(payload, { onConflict: "sid" }),
    );
    if (error) {
      await logWorker("error", `Upsert de mensaje fallido: ${error.message}`, {
        sid: m.sid,
      });
    } else {
      upserts += 1;
    }

    if (m.dateSent && m.dateSent > maxDateSent) {
      maxDateSent = m.dateSent;
    }
  }

  if (truncated) {
    await logWorker("warn", "Tope de páginas alcanzado en sync de WhatsApp", {
      maxDateSent,
    });
  }

  return { upserts, advertencias };
}

export async function syncCreditos(): Promise<void> {
  const client = getServiceClient();
  try {
    const sub = await withNetworkTimeout(
      () => getSubscriptionUsage(),
      NETWORK_TIMEOUT_MS,
      "ElevenLabs subscription",
    );
    if (sub.character_limit == null) return;

    // Solo inserta si cambió respecto del último registro (evita spam).
    const { data: last } = await withSupabaseTimeout("historial_creditos.select", () =>
      client
        .from("historial_creditos")
        .select("usados, total")
        .order("created_at", { ascending: false })
        .limit(1),
    );

    const usados = sub.character_count ?? 0;
    const total = sub.character_limit;
    const prev = last?.[0] as { usados: number; total: number } | undefined;

    if (!prev || Number(prev.usados) !== usados || Number(prev.total) !== total) {
      const { error } = await withSupabaseTimeout("historial_creditos.insert", () =>
        client.from("historial_creditos").insert({ usados, total }),
      );
      if (error) {
        await logWorker("error", `No se pudo muestrear créditos: ${error.message}`);
      }
    }
  } catch (err) {
    await logWorker("warn", `Sync de créditos omitido: ${(err as Error).message}`);
  }
}

export async function purgeLogsFallback(): Promise<number> {
  const client = getServiceClient();
  const cutoff = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  const { error } = await withSupabaseTimeout("logs.delete", () =>
    client.from("logs").delete().lt("created_at", cutoff),
  );
  if (error) {
    await logWorker("error", `Purga de logs falló: ${error.message}`);
    return 0;
  }
  return 1;
}

export async function syncAll(): Promise<void> {
  try {
    const llamadas = await syncLlamadas();
    await logWorker("info", "Sync de llamadas completado", {
      upserts: llamadas.upserts,
      advertencias: llamadas.advertencias,
    });
  } catch (err) {
    await logWorker("error", `Sync de llamadas falló: ${(err as Error).message}`);
  }

  try {
    const wa = await syncWhatsAppMessages();
    await logWorker("info", "Sync de mensajes WhatsApp completado", {
      upserts: wa.upserts,
      advertencias: wa.advertencias,
    });
  } catch (err) {
    await logWorker("error", `Sync de WhatsApp falló: ${(err as Error).message}`);
  }

  try {
    await syncCreditos();
  } catch {
    // syncCreditos ya maneja su propio error
  }
}
