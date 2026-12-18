/**
 * Punto de entrada del worker de sync (Dokploy: `npm run worker`).
 *
 * - Carga `.env` (proceso Node independiente, no pasa por Next).
 * - Ejecuta una sincronización inmediata al arrancar y luego cada
 *   WORKER_SYNC_INTERVAL_MS (por defecto 5 min).
 * - Fallback de purga de logs (72h) cada hora, SOLO si
 *   WORKER_LOGS_PURGE_ENABLED=true (pg_cron ya lo hace; ver migración 0004).
 */
import "dotenv/config";
import { getServerEnv } from "@/lib/env";
import { purgeLogsFallback, syncAll } from "@/worker/sync";

const PURGE_INTERVAL_MS = 60 * 60 * 1000; // 1 h

async function main(): Promise<void> {
  let env;
  try {
    env = getServerEnv();
  } catch (err) {
    console.error("[worker] Configuración inválida:", (err as Error).message);
    process.exit(1);
  }

  console.log(
    `[worker] Iniciando. Intervalo de sync: ${env.WORKER_SYNC_INTERVAL_MS}ms. Purga logs fallback: ${env.WORKER_LOGS_PURGE_ENABLED}`,
  );

  // Primera corrida inmediata.
  await syncAll();

  setInterval(syncAll, env.WORKER_SYNC_INTERVAL_MS);

  if (env.WORKER_LOGS_PURGE_ENABLED) {
    console.log("[worker] Purga de logs (fallback) habilitada cada 1h.");
    setInterval(async () => {
      try {
        await purgeLogsFallback();
      } catch (err) {
        console.error("[worker] Purga falló:", err);
      }
    }, PURGE_INTERVAL_MS);
  }

  // Manejo de señales para cierre limpio en contenedor (Dokploy/Docker).
  const shutdown = (signal: string) => {
    console.log(`[worker] Señal ${signal} recibida; cerrando...`);
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[worker] Error fatal:", err);
  process.exit(1);
});
