import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";
import { getServiceClient } from "@/lib/supabase/service";
import type { AuditoriaRow } from "@/types/contracts";

export type AccionAuditoria = AuditoriaRow["accion"];
export type EntidadAuditoria = AuditoriaRow["entidad"];

export interface RegistroAuditoriaInput {
  adminId: string;
  accion: AccionAuditoria;
  entidad: EntidadAuditoria;
  entidadId?: string | null;
  /** Snapshot previo (jsonb). */
  antes?: Record<string, unknown> | null;
  /** Snapshot posterior (jsonb). */
  despues?: Record<string, unknown> | null;
  ip?: string | null;
}

/**
 * Extrae la primera IP de `x-forwarded-for` (o `x-real-ip`) y la valida con
 * `isIP` de `node:net`. Acepta solo IPv4/IPv6 reales; cualquier otro valor
 * (hostnames, puertos, basura) se descarta como `null`.
 */
function parseIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const candidate = raw.split(",")[0]?.trim();
  if (!candidate) return null;
  return isIP(candidate) !== 0 ? candidate : null;
}

/** IP del cliente, desde los headers de proxy (Dokploy/Traefik/Vercel). */
export async function getClientIp(): Promise<string | null> {
  const h = await headers();
  return parseIp(h.get("x-forwarded-for") ?? h.get("x-real-ip"));
}

/**
 * Escribe en `public.auditoria_admin`. Debe usarse en TODA acción de escritura
 * del admin (crear/editar/desactivar/resolver/eliminar).
 *
 * No lanza: si la auditoría falla, se registra en consola (telemetría del
 * servidor) para no romper la acción principal.
 */
export async function registrarAuditoria(
  input: RegistroAuditoriaInput,
): Promise<void> {
  const client = getServiceClient();
  const { error } = await client.from("auditoria_admin").insert({
    admin_id: input.adminId,
    accion: input.accion,
    entidad: input.entidad,
    entidad_id: input.entidadId ?? null,
    antes: input.antes ?? null,
    despues: input.despues ?? null,
    ip: input.ip ?? null,
  });
  if (error) {
    console.error("[auditoria] no se pudo registrar:", error.message);
  }
}
