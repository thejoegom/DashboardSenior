import { NextResponse } from "next/server";

/**
 * Health check para Dokploy/Docker (el middleware lo excluye de auth).
 * No requiere credenciales: solo confirma que el proceso web está vivo.
 */
export async function GET() {
  return NextResponse.json(
    { ok: true, service: "senior-ia-dashboard", time: new Date().toISOString() },
    { status: 200 },
  );
}
