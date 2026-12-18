/**
 * Configuración de Next.js — Senior-IA Dashboard.
 *
 * Aquí se declaran los headers de seguridad ESTÁTICOS (iguales para toda
 * petición). La `Content-Security-Policy` se genera DINÁMICAMENTE en
 * `src/middleware.ts` con un `nonce` único por petición (necesario porque
 * Next.js App Router inyecta scripts inline en producción; sin nonce, una CSP
 * `script-src 'self'` estricta rompería la hidratación). Ver la función
 * `buildCsp()` en el middleware para la política completa.
 *
 * HSTS: en Dokploy se despliega bajo dominio propio (p. ej. admin.senior-ia.mx),
 * por lo que se envía `max-age=63072000; includeSubDomains`. `preload` queda
 * pendiente hasta registrar el dominio en hstspreload.org (es irreversible a
 * corto plazo). Si se usara un dominio compartido/genérico (p. ej. `*.sslip.io`),
 * quitar `includeSubDomains`.
 */

/**
 * Orígenes permitidos para invocar Server Actions (anti-CSRF de Next.js).
 * El valor por defecto es "same-origin". Aquí se lista el entorno local y se
 * deja un TODO claro para el hostname público de Dokploy.
 */
const ALLOWED_ACTION_ORIGINS = [
  "http://localhost:3000",
  // TODO(Dokploy): agregar aquí el hostname público real del servicio `web`
  // (SIN protocolo), p. ej. "admin.senior-ia.mx". Next.js 14.2 compara el
  // `host` del header `Origin`. Con Traefik preservando el Host, same-origin
  // ya funciona; este listado cubre proxys que reescriben el Host.
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Strict-Transport-Security",
            // Dominio propio en Dokploy. Confirmar que TODOS los subdominios
            // sirven HTTPS antes de mantener `includeSubDomains`; `preload`
            // se agrega solo tras registrar el dominio en hstspreload.org.
            value: "max-age=63072000; includeSubDomains",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value:
              "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
          },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
    ];
  },

  experimental: {
    serverActions: {
      allowedOrigins: ALLOWED_ACTION_ORIGINS,
      bodySizeLimit: "2mb",
    },
  },
};

export default nextConfig;
