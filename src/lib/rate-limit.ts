import "server-only";
import { getClientIp } from "@/lib/audit";
import { RateLimitError } from "@/lib/errors";

/**
 * =============================================================================
 * Rate limiting + lockout server-side para LOGIN y MFA (TOTP).
 * -----------------------------------------------------------------------------
 * - Por IP y por email (login) / por IP y factorId (MFA).
 * - Ventana deslizante simple (fixed window) con TTL + lockout tras N fallos.
 * - Configurable por variables de entorno (límites, ventana y lockout).
 *
 * ⚠️ LIMITACIÓN CONOCIDA (despliegue multi-instancia):
 *    Este almacén es EN MEMORIA (por proceso/instancia). En Dokploy con varias
 *    réplicas de `web`, cada réplica mantiene su propio contador, por lo que el
 *    límite NO es global y un atacante podría rotar réplicas (aunque el límite
 *    por email persiste dentro de cada réplica que lo atiende).
 *
 *    MEJORA RECOMENDADA para producción multi-instancia: mover este almacén a
 *    un KV compartido. La opción canónica es Upstash Redis con
 *    `@upstash/ratelimit` (sliding window), o bien una tabla de Postgres con
 *    upsert atómico. Se mantiene la misma interfaz de funciones para que el
 *    cambio sea transparente a los consumidores (src/actions/auth.ts).
 *    Ver SECURITY.md y CLAUDE.md.
 * =============================================================================
 */

interface Bucket {
  /** Intentos fallidos acumulados en la ventana actual. */
  count: number;
  /** Fin de la ventana actual (epoch ms). */
  resetAt: number;
  /** 0 = sin lockout activo; en otro caso, epoch ms hasta el desbloqueo. */
  lockedUntil: number;
}

interface Limits {
  max: number;
  windowMs: number;
  lockoutMs: number;
}

const store = new Map<string, Bucket>();
const now = () => Date.now();

function intEnv(name: string, def: number): number {
  const raw = process.env[name];
  if (!raw) return def;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function limits(): { login: Limits; mfa: Limits } {
  return {
    login: {
      max: intEnv("RATE_LIMIT_LOGIN_MAX_ATTEMPTS", 5),
      windowMs: intEnv("RATE_LIMIT_LOGIN_WINDOW_MS", 15 * 60 * 1000),
      lockoutMs: intEnv("RATE_LIMIT_LOCKOUT_MS", 15 * 60 * 1000),
    },
    mfa: {
      max: intEnv("RATE_LIMIT_MFA_MAX_ATTEMPTS", 5),
      windowMs: intEnv("RATE_LIMIT_MFA_WINDOW_MS", 15 * 60 * 1000),
      lockoutMs: intEnv("RATE_LIMIT_MFA_LOCKOUT_MS", 15 * 60 * 1000),
    },
  };
}

async function ipKey(): Promise<string | null> {
  const ip = await getClientIp();
  return ip ? `ip:${ip}` : null;
}

function emailKey(email?: string): string | null {
  const e = email?.trim().toLowerCase();
  return e ? `email:${e}` : null;
}

/** Barrido periódico de buckets vencidos para no acumular memoria. */
let lastSweep = 0;
function sweep(): void {
  const t = now();
  if (t - lastSweep < 60_000) return;
  lastSweep = t;
  for (const [k, b] of store) {
    if (b.lockedUntil && t > b.lockedUntil) store.delete(k);
    else if (!b.lockedUntil && t > b.resetAt) store.delete(k);
  }
}

function assertNotBlocked(keys: string[], l: Limits): void {
  const t = now();
  for (const k of keys) {
    const b = store.get(k);
    if (!b) continue;
    if (b.lockedUntil && t < b.lockedUntil) {
      const secs = Math.ceil((b.lockedUntil - t) / 1000);
      throw new RateLimitError(
        `Demasiados intentos fallidos. Cuenta bloqueada temporalmente; reintenta en ~${secs}s.`,
      );
    }
    if (b.count >= l.max) {
      b.lockedUntil = t + l.lockoutMs;
      throw new RateLimitError(
        `Demasiados intentos fallidos. Cuenta bloqueada temporalmente; reintenta en ~${Math.ceil(l.lockoutMs / 1000)}s.`,
      );
    }
  }
}

function recordFailure(keys: string[], l: Limits): void {
  const t = now();
  for (const k of keys) {
    const b = store.get(k);
    if (!b || t > b.resetAt) {
      store.set(k, { count: 1, resetAt: t + l.windowMs, lockedUntil: 0 });
      continue;
    }
    b.count += 1;
    if (b.count >= l.max) {
      b.lockedUntil = t + l.lockoutMs;
    }
  }
}

function clear(keys: string[]): void {
  for (const k of keys) store.delete(k);
}

async function ipAndEmailKeys(email?: string): Promise<string[]> {
  const keys: string[] = [];
  const ip = await ipKey();
  if (ip) keys.push(ip);
  const em = emailKey(email);
  if (em) keys.push(em);
  return keys;
}

async function ipAndFactorKeys(factorId?: string): Promise<string[]> {
  const keys: string[] = [];
  const ip = await ipKey();
  if (ip) keys.push(ip);
  if (factorId) keys.push(`factor:${factorId}`);
  return keys;
}

/* ------------------------------- Login ---------------------------------- */

/** Bloquea si la IP/email está en lockout o superó el límite (ANTES del intento). */
export async function guardLogin(email?: string): Promise<void> {
  sweep();
  assertNotBlocked(await ipAndEmailKeys(email), limits().login);
}

/** Registra un intento fallido de login (credenciales inválidas). */
export async function recordLoginFailure(email?: string): Promise<void> {
  recordFailure(await ipAndEmailKeys(email), limits().login);
}

/** Reinicia el contador tras un login (o primer factor) correcto. */
export async function recordLoginSuccess(email?: string): Promise<void> {
  clear(await ipAndEmailKeys(email));
}

/* -------------------------------- MFA ----------------------------------- */

/** Bloquea si la IP/factor superó el límite de intentos de OTP. */
export async function guardMfa(factorId?: string): Promise<void> {
  sweep();
  assertNotBlocked(await ipAndFactorKeys(factorId), limits().mfa);
}

export async function recordMfaFailure(factorId?: string): Promise<void> {
  recordFailure(await ipAndFactorKeys(factorId), limits().mfa);
}

export async function recordMfaSuccess(factorId?: string): Promise<void> {
  clear(await ipAndFactorKeys(factorId));
}
