# MEMORIA — Dashboard de Administración Senior-IA

> Registro continuo de contexto, decisiones y estado del proyecto.
> Mantenido por el agente `memoria`. Fuentes de verdad: `PLAN-DASHBOARD-ADMIN.md`,
> `DB.md` y `supabase/` (README + migraciones).

---

## 1. Resumen ejecutivo

**Senior-IA** es un asistente de voz / compañero conversacional para **adultos
mayores en México**, entregado por **llamada telefónica** y (en menor medida)
**WhatsApp**. Su objetivo es *acompañar* (platicar, recordar medicamentos/citas,
detectar emergencias y avisar a cuidadores), no resolver tareas. Tiene dos
arquetipos de voz: **Lía** (mujer, cálida) y **Leo** (hombre, tranquilo).

Este repositorio (`AdminDashboardSeniorIA`) construye el **panel de administración**
desde el cual ver y gestionar todo lo relacionado al proyecto: base de datos,
llamadas, mensajes, logs, errores y quejas. **Alcance**: lectura completa + acciones
de administración (resolver, editar, gestionar). Es una capa de monitoreo y gestión
encima de Supabase, Twilio y ElevenLabs; **no** reemplaza al backend de voz.

> **Estado**: las fases base del proyecto siguen **completadas y verificadas**
> (BD, backend, frontend y SecDevOps). Build integrado de Next.js **verde**
> (`tsc --noEmit` sin errores, `next build` OK, 17 páginas de ruta). El **worker
> de sync está verificado funcional** (llamadas con costo + `whatsapp_mensajes`,
> sync ~3s, 0 duplicados, `logs` poblado).
>
> **Feature 0011 — borrado definitivo de usuarios (`public.usuarios`)**: está
> **implementada en código y documentación**, pero **NO habilitada en
> producción**. Falta aplicar `0011` en Supabase real, configurar
> `ANONYMIZATION_PEPPER` en `web`+`worker`, verificar grants/owner/`BYPASSRLS`/
> triggers y completar las pruebas de staging. No confundir con
> `desactivarUsuario` (baja lógica reversible). Ver §3 (ADR-027), §5 y §7.
> El trabajo de esta feature está **sin commit** (archivos modificados + nuevos);
> el resto del repo ya tiene commits de fases previas. Pendiente revisión/commit
> del orquestador.

---

## 2. Arquitectura

### Stack del dashboard
- **Next.js** (App Router) + **TypeScript** + **Tailwind CSS** + **shadcn/ui** + **Recharts**.
- **Auth**: Supabase Auth con múltiples admins nominados, confirmación de email +
  **MFA TOTP** (ver ADR-013, RESUELTA: el PO confirmó TOTP), signup público deshabilitado.
- **Despliegue**: Dokploy con **dos Applications** (`web` + `worker` persistente)
  desde el mismo repo vía `Dockerfile` multi-stage (ADR-028).

### Stack del backend actual (repo `senior-ia`, intacto salvo logger aditivo)
Node.js ≥18 + Express · Claude (`claude-sonnet-4-5`) · ElevenLabs (TTS + agente
conversacional) · OpenAI Whisper (STT) · Twilio (llamadas + WhatsApp) · Supabase
(Postgres) · Cloudinary (audio) · Telegram (monitoreo) · Railway.

### Diagrama de capas

```
                     ┌─────────────────────────────┐
                     │   Dashboard (repo nuevo)    │
                     │   Next.js + shadcn + Supabase Auth
                     └──────────────┬──────────────┘
         servidor (service role)   │  solo lectura + acciones admin
     ┌─────────────────────────────┼──────────────────────────────┐
     ▼                             ▼                              ▼
Supabase (Postgres)          Twilio REST API              ElevenLabs REST API
usuarios, bitacora,          llamadas, mensajes           conversaciones, créditos
feedback, logs, etc.
```

### Modelo de acceso (server-side only)
- Todo el acceso a Supabase ocurre en el **servidor** con **service role**
  (Server Actions / Route Handlers / Server Components). **Ninguna** `anon` key ni
  cliente Supabase se expone al navegador.
- El rol `admin` se valida en el **servidor** en **cada** operación (middleware +
  cada acción) vía claim en `app_metadata`. Un redirect en cliente no es seguridad.
- El backend de voz solo agrega un **logger estructurado** que persiste en Supabase
  (con redacción de PII y secretos antes de persistir).

---

## 3. Registro de decisiones (ADR)

| ID | Decisión | Justificación / contexto |
|---|---|---|
| ADR-001 | **Repositorio separado** para el dashboard | Aislamiento de despliegue, stack distinto (frontend con build), separación de seguridad y llaves. El backend de voz queda intacto salvo logger aditivo. |
| ADR-002 | **Stack Next.js** + TS + Tailwind + shadcn/ui + Recharts | Stack estándar para dashboards con build, Server Actions y server-side only. |
| ADR-003 | **Auth Supabase + MFA Email OTP** + signup off | Múltiples admins nominados, confirmación de email obligatoria, segundo factor. Admins se crean solo vía service role. ⚠️ Implementado como TOTP (ver ADR-013, RESUELTA). |
| ADR-004 | **Acceso server-side only (service role)** | Ningún `anon` key en el navegador; navegador solo habla con el servidor. Rol validado en servidor en cada operación. |
| ADR-005 | **RLS fail-closed** (`TO admin` únicamente) | Defensa en profundidad: service role hace bypass, pero si se expone `anon`/`authenticated` no verán nada. Rol `admin` como rol de grupo `NOLOGIN` concedido a `authenticator`. |
| ADR-006 | **Rol `admin` vía claim `app_metadata` + Custom Access Token Hook** | El JWT debe mapear `app_metadata.role='admin'` → `role='admin'` de Postgres. Requiere hook manual (ver §7). |
| ADR-007 | **E.164 estricto para México** (devuelve `NULL`) | Evitar joins silenciosamente incorrectos. `NULL` es "falla fuerte" que el worker debe registrar como advertencia. No cubre `044/045` legado ni `+1` de EE.UU. |
| ADR-008 | **Polling en vez de status callbacks** | Evita configurar webhooks sobre el número gestionado por ElevenLabs y permite capturar costo. Sync incremental cada 5 min con cursor `StartTime >`, paginación, upsert idempotente por `twilio_call_sid`, backoff ante `429`. |
| ADR-009 | **Retención de logs: 72h** (pg_cron cada hora) | No saturar la BD. Errores que deben perdurar viven en `feedback` (`tipo = fallo_tecnico`), que no se purga. |
| ADR-010 | **`historia_vida` excluida de RLS** | No está en la lista de lectura del plan; se cubre con cifrado a nivel de columna (ADR-020). |
| ADR-011 | **CHECK de enums** en tablas nuevas | Codifica los enums como `CHECK` (mismo estilo que `DB.md`) para integridad. Los `CHECK` permiten `NULL`. |
| ADR-012 | **Dos procesos separados** (app + worker) (superado por ADR-028: Dokploy) | El worker (cron/sync) necesita `setInterval` persistente; la app es el frontend Next.js. |
| ADR-013 | **MFA = TOTP, no Email OTP** ✅ RESUELTA | Supabase no soporta Email OTP como 2º factor nativo (solo TOTP y Phone). Se implementó TOTP (`auth.mfa.enroll/verify`). El PO **confirmó TOTP** (más seguro y nativo). Cierra la divergencia del plan "Email OTP". |
| ADR-014 | **WhatsApp persistido localmente** ✅ IMPLEMENTADA | El PO decidió **persistir** el hilo (ya no "en vivo"). `whatsapp_mensajes` (0009) creado con retención 180 días (LFPDPPP); el worker lo sincroniza (upsert por `sid`) y `getHiloWhatsApp` sirve desde BD local. Verificado: sync funcional, 0 duplicados. |
| ADR-015 | **`elevenlabs_conversation_id`: ligado en webhook** ⚠️ PARCIAL | Se implementó el ligado en el webhook `/elevenlabs-post-call` de `senior-ia` (repo aparte): busca el `usuario_id` más reciente con `elevenlabs_conversation_id IS NULL`. Funciona para llamadas **futuras**; las ~10 existentes requieren **backfill** (pendiente). El transcript sigue obteniéndose on-demand (`getTranscript`). |
| ADR-016 | **Entidad `admin` en auditoría** ✅ (0007) | `createAdmin`/`disableAdmin`/`enableAdmin` auditan acciones sobre admins. La migración 0007 añade `'admin'` al CHECK de `auditoria_admin.entidad` (idempotente vía catálogo de constraints). ⚠️ Nota: `src/actions/seguridad.ts` aún escribe `entidad='usuario'`; queda pendiente actualizar el código para usar `'admin'`. |
| ADR-017 | **CSP con nonce dinámico** ✅ RESUELTA | `src/middleware.ts` genera un `nonce` por petición (`buildCsp()`); en producción `script-src 'self' 'nonce-…'` sin `unsafe-inline`/`unsafe-eval`. `style-src 'unsafe-inline'` se mantiene por Tailwind/Radix. Arrancó relajada (dev); quedó resuelta con el nonce. |
| ADR-018 | **Ventanas de KPI (UTC rolling → Mexico_City parcial)** ⚠️ PARCIAL | "hoy" ya usa medianoche `America/Mexico_City` (UTC-6 fijo, vía `startOfTodayMexicoIso()`, ver ADR-026); "semana"/"mes" (7/30 días) y la gráfica `llamadasPorDia` siguen en UTC rodante. Falta alinear el resto a `America/Mexico_City`. |
| ADR-019 | **`npm audit`: 1 high en Next 14/15** ⚠️ ABIERTA | Solo corregible con Next 16 (breaking). Incluye `GHSA-ffhc-5mcf-pf4q` (XSS en App Router al usar CSP con nonces). Next fijado a 14.2.35; mitigación documentada. |
| ADR-020 | **Cifrado de columnas TCE (pgsodium + Vault)** (0008) | `memoria_usuario.contenido`, `alertas_bienestar.mensaje` e `historia_vida.contenido` se cifran con `pgsodium` (clave AEAD en Vault). **Sin validar contra proyecto vivo**; fallback documentado (cifrado en app / pgcrypto) no implementado. |
| ADR-021 | **Rate limiting en memoria** (multi-instancia pendiente) | `src/lib/rate-limit.ts` usa almacén por instancia; en Dokploy con varias réplicas el límite no es global. Mejora: Upstash Redis (`@upstash/ratelimit`). Se mantiene la interfaz de funciones para no tocar `auth.ts`. |
| ADR-022 | **CI no-fail `ALLOW_AUDIT_FAIL`** | `npm audit --audit-level=high --omit=dev` no rompe el pipe (var `ALLOW_AUDIT_FAIL`, por defecto `true`) mientras exista el high de Next 14/15 (ADR-019). Deja traza como warning. |
| ADR-023 | **Dominio default de Railway (`*.up.railway.app`)** ⛔ SUPERADA por ADR-028 (migración a Dokploy) | El PO decidió NO adquirir dominio propio por ahora. Implicaciones: `allowedOrigins` = dominio Railway, HSTS **sin** `preload`/`includeSubDomains`, cookies host-only (sin `COOKIE_DOMAIN`). Re-evaluar al tener dominio propio. |
| ADR-024 | **Bug crítico de paginación Twilio: parámetros camelCase** ✅ CORREGIDO | En `src/lib/twilio.ts` se pasaban params PascalCase (`PageSize`, `StartTime>`, `PageToken`) que el SDK Twilio **ignora** (espera camelCase: `pageSize`, `startTimeAfter`, `pageToken`). Causaba loop infinito en `syncWhatsAppMessages` y cuelgue en `syncLlamadas` ("worker mudo", `logs` vacío). Corregido con paginación nativa `page.nextPage()` + camelCase + `withNetworkTimeout` (20–30s). Verificado: sync ~3s, 0 duplicados, `logs` poblado. |
| ADR-025 | **Clave service_role formato nuevo `sb_secret_...`** ✅ VÁLIDA | El `.env` usa la service_role en formato nuevo (`sb_secret_...`), válido en Supabase (formato actual de claves JWT service role). URL `https://itgsvcifzkhxsnkhqkww.supabase.co`. Supabase y Twilio responden correctamente; no requiere el prefijo legacy `eyJ...`. |
| ADR-026 | **Bug `hoyIso` en `resumen.ts`** ✅ CORREGIDO | `isoDaysAgo(0)` devolvía "ahora" en vez de "inicio de hoy", dejando `llamadas.hoy`, `usuarios.nuevosHoy` y `gasto.hoy` en 0. Corregido con helper `startOfTodayMexicoIso()` (medianoche `America/Mexico_City`, UTC-6 fijo, sin DST). Ver ADR-018 (resto de ventanas siguen UTC). |
| ADR-027 | **Borrado definitivo de usuarios: hard delete, supresión por hash y auditoría redactada** 🟡 IMPLEMENTADA, PENDIENTE DE STAGING/PRODUCCIÓN | RPC transaccional única (7 parámetros) que borra perfil/salud/conversación, anonimiza llamadas/WhatsApp, registra supresión HMAC-SHA256 y redacta la auditoría; worker con keyset y scope temporal; `ANONYMIZATION_PEPPER` compartido web/worker. Alternativas descartadas: `ON DELETE CASCADE` global, solo baja lógica, snapshots con PII y supresión con teléfono en claro. Quedan residuos C1-R1–C1-R9 y C2-R1–C2-R4. Ver detalle abajo. |
| ADR-028 | **Migración Railway → Dokploy con dos Applications y Dockerfile multi-stage** 🟡 IMPLEMENTADA EN REPO, PENDIENTE DEPLOY | Dokploy no tiene Procfile de dos procesos: se usa un `Dockerfile` multi-stage con targets `web` (`next start`, puerto 3000, healthcheck `/api/health`) y `worker` (`npm run worker`, sin puerto). Dos Applications desde el mismo repo; `NEXT_PUBLIC_SUPABASE_URL` como Build Time Argument (se incrusta en el bundle) y en Environment; el resto de variables solo en Environment. Sin datos locales que migrar (todo en Supabase): el cutover es DNS y el rollback es repuntar a Railway. `railway.json`/`Procfile` se conservan hasta ~48 h de estabilidad. HSTS pasa a `includeSubDomains` (dominio propio; `preload` opcional); `allowedOrigins` queda con TODO hasta conocer el hostname real. |

### ADR-027 — Borrado definitivo de usuarios: hard delete, supresión por hash y auditoría redactada

- **Decisión**: un único punto de borrado, la RPC
  `public.eliminar_usuario_definitivo(...)` (7 parámetros, `SECURITY DEFINER`,
  owner `postgres`, `EXECUTE` solo `service_role`), ejecuta en **una
  transacción** el hard delete de perfil/salud/conversación, la anonimización
  de `llamadas`/`whatsapp_mensajes`, la supresión del teléfono por
  HMAC-SHA256 en `telefonos_suprimidos` y la auditoría atómica sin PII. El
  worker aplica la supresión con paginación keyset y scope temporal
  (`timestamp < eliminado_at`); `ANONYMIZATION_PEPPER` debe ser el mismo en
  `web` y `worker`. Nada de esto toca `auth.users` ni `contratantes`.
- **Alternativas descartadas**: `ON DELETE CASCADE` global (borra en cadena sin
  política explícita y puede arrastrar datos de otros titulares); borrado solo
  lógico (no cumple la cancelación); retener snapshots de auditoría con PII; y
  supresión por teléfono en claro (enumerable y con más riesgo para el titular).
- **Consecuencias/riesgos**: C1 y C2 quedan **cerrados con residuos**
  (C1-R1–C1-R9 y C2-R1–C2-R4): ventana del mapa de supresión, fail-open del
  worker/BYPASSRLS, pepper distinto/rotado/comprometido, registros posteriores,
  teléfono no normalizable, sobre-anonimización, copias externas/backups,
  upserts fallidos/retención, reintentos `40001`/`40P01`, snapshots históricos y
  `motivo` libre. Tampoco cubre `auth.users`, `contratantes`, caches,
  exportaciones ni copias de terceros; no hay AAL2/reauth ni rol `dev` separado.
  Detalle y aceptación requerida en `SECURITY.md` §5.1.

---

## 4. Mapa de progreso

| Área / Módulo | Estado | Responsable | Notas |
|---|---|---|---|
| BD — migraciones (0001–0006) | ✅ Completado | `bd` | `llamadas`, `auditoria_admin`, índices `logs`, `pg_cron` 72h, RLS `admin`, E.164. |
| BD — README + riesgos | ✅ Completado | `bd` | `supabase/README.md` §7 decisiones, §8 riesgos, §9 cifrado/rotación. |
| BD — follow-up (0007) | ✅ Completado | `bd` | `'admin'` en CHECK `auditoria_admin.entidad` (idempotente vía catálogo). |
| Backend (dashboard) | ✅ Completado | `backend` | Scaffold + capa server-side (service role, auth, audit, guard anti-IDOR, zod, phone E.164, pagination, twilio backoff, elevenlabs) + 13 server actions + worker sync + middleware + `contracts.ts`. |
| Backend — follow-up | ✅ Completado | `backend` | `getLlamada({id})`, `mfaEnabled` real (`auth.admin.mfa.listFactors`), joins `usuario_nombre`/`usuario_telefono` (`*ListItem` + `src/lib/join.ts`), serie `llamadasPorDia`. |
| Frontend | ✅ Completado | `frontend` | shadcn/ui (init manual clásico, Tailwind 3.4 + Radix), app shell + 12 módulos + login TOTP, Recharts, `qrcode.react`, accesible, español. |
| Frontend — polish | ✅ Completado | `frontend` | `/llamadas/[id]` usa `getLlamada` (sin hack), nombres de usuario en tablas, gráfica de tendencia en `/resumen`. |
| SecDevOps | ✅ Completado | `secdevops` | CSP dinámica nonce, HSTS/nosniff/DENY, rate limiting + lockout, cifrado columnas 0008, `railway.json`, CI, `SECURITY.md`, `CLAUDE.md`, `.eslintrc.json`. |
| Memoria | ✅ Al día | `memoria` | Este archivo. |
| BD — persistencia WhatsApp (0009) | ✅ Completado | `bd` | `whatsapp_mensajes` creado (`sid` UNIQUE, `direccion` `entrante`/`saliente`, RLS `admin`, índices, purga 180 días vía `pg_cron`). Ver ADR-014. |
| Backend — sync WhatsApp + `getHiloWhatsApp` local | ✅ Completado | `backend` | `syncWhatsAppMessages` persiste (upsert por `sid`) y `getHiloWhatsApp` sirve desde BD. Verificado con sync funcional. |
| Worker de sync (llamadas + WhatsApp) | ✅ Funcional (verificado) | `backend` | Paginación nativa Twilio (camelCase) + `withNetworkTimeout`; sync ~3s, 0 duplicados, `logs` poblado. Ver ADR-024. |
| Feature 0011 — borrado definitivo de usuarios | 🟡 Implementado; **pendiente staging/producción** | `bd`/`backend`/`frontend` | Migración `0011`, RPC de 7 parámetros, supresión por hash, worker keyset/scope temporal, acciones `getUsuarioEliminarImpacto`/`eliminarUsuario` y diálogo de doble confirmación. Falta aplicar en Supabase real, pepper web/worker, verificación de grants/owner/`BYPASSRLS`/triggers y pruebas. Ver ADR-027. |
| SecDevOps — migración Dokploy | 🟡 Repo listo; pendiente deploy | `secdevops` | `Dockerfile` multi-stage (`web`/`worker`), `.dockerignore`, `next.config.mjs` sin hostname Railway y con HSTS `includeSubDomains`, docs actualizadas. Falta crear las 2 Applications en Dokploy, variables/build args, dominio real en `allowedOrigins` y cutover DNS. Ver ADR-028 y `CLAUDE.md` §4. |
| Admins nominados (alta) | ⏳ Pendiente | `secdevops`/orquestador | Bootstrap 1º admin + alta de 4 (1 admin + 3 devs) vía `createAdmin`; emails pendientes. |

> **⚠️ Estado del repo**: el trabajo de la **feature 0011** está **sin commit**
> (archivos modificados + nuevos: migración, `anonymization.ts`, diálogo, acciones,
> worker, contratos y documentación). El resto del repo ya tiene commits de fases
> previas. Pendiente revisión y **commit/push del orquestador** (`master`).

### Orden de delegación
`master` (orquestador) → `bd` → `backend` → `frontend` → `secdevops`, con `memoria`
manteniendo el registro en paralelo. Las delegaciones de las fases principales están
**cerradas**; tras las decisiones del PO se reabrieron tareas derivadas (BD 0009,
sync WhatsApp, migración a Dokploy, alta de admins).

---

## 5. Contratos de integración

### Contrato de API (backend, entregado — fuente: `src/types/contracts.ts`)

**Envelope estándar** de toda Server Action:

```ts
type ActionResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };
interface ApiError { code: ErrorCode; message: string }
type ErrorCode = "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION"
  | "CONFLICT" | "RATE_LIMITED" | "EXTERNAL" | "INTERNAL";
```

`safeAction()` captura `AppError` y devuelve siempre el envelope (nunca lanza al cliente;
los errores inesperados se registran en servidor y devuelven `INTERNAL`).

**Convenciones**: fechas como string ISO-8601 (`timestamptz`); ids UUID string; enums
como union types coincidentes con los `CHECK`; paginación `Paginated<T>` =
`{ items, total, page, pageSize, totalPages }` con `PaginationInput = { page?, pageSize? }`.

**Rutas**: Server Actions (no REST). `/login` + resto bajo `/` (protegido por
middleware). El middleware refresca sesión y hace gate `admin`, pero la seguridad
real está en cada acción vía `requireAdmin()`.

**Server actions por módulo** (13 archivos, ~38 funciones exportadas; firma resumida):

| Módulo | Actions | Entrada → Salida |
|---|---|---|
| 1 Auth | `loginWithPassword` | `LoginInput` → `ActionResult<LoginResult>` (`ok` \| `mfa_required`) |
| | `verifyMfaOtp` | `{ factorId, code }` → `ActionResult<{ email }>` |
| | `logout` / `getCurrentAdminAction` | `LogoutInput?` → `null`; `()` → `AdminInfo \| null` |
| 2 Resumen | `getResumen` | `()` → `ActionResult<ResumenKpi>` |
| 3 Usuarios | `listUsuarios` / `getUsuario` | `ListUsuariosInput` → `Paginated<UsuarioRow>`; `{ id }` → `UsuarioDetalle` |
| | `updateUsuario` / `desactivarUsuario` | `UpdateUsuarioInput` → `UsuarioRow`; `DesactivarUsuarioInput` → `{ id, activo }` (baja lógica reversible) |
| | `getUsuarioEliminarImpacto` / `eliminarUsuario` | `{ id }` → `UsuarioEliminarImpacto` (solo lectura, estimación); `EliminarUsuarioInput` → `EliminarUsuarioResultado` (borrado definitivo 0011, RPC transaccional) |
| 4 Llamadas | `listLlamadas` / `getLlamada` / `getTranscript` | `ListLlamadasInput` → `Paginated<LlamadaListItem>`; `{ id }` → `LlamadaRow`; `{ conversationId }` → `Transcript` |
| 5 WhatsApp | `getHiloWhatsApp` | `GetHiloWhatsAppInput` → `WhatsAppHilo` (sirve desde BD local `whatsapp_mensajes`, ADR-014/0009) |
| 6 Feedback | `listFeedback` / `resolverFeedback` | `ListFeedbackInput` → `Paginated<FeedbackListItem>`; `ResolverFeedbackInput` → `FeedbackRow` |
| 7 Alertas | `listAlertas` / `resolverAlerta` | `ListAlertasInput` → `Paginated<AlertaListItem>`; `ResolverAlertaInput` → `AlertaRow` |
| 8 Créditos | `getCreditos` / `listHistorialCreditos` | `()` → `CreditosActuales`; `ListHistorialCreditosInput` → `Paginated<HistorialCreditosRow>` |
| 9 Logs | `listLogs` | `ListLogsInput` → `Paginated<LogRow>` (filtro 72h) |
| 10a Cuidadores | `listCuidadores` / `createCuidador` / `updateCuidador` / `deleteCuidador` | CRUD → `Paginated<CuidadorRow>` / `CuidadorRow` / `{ id }` |
| 10b Contratantes | `listContratantes` / `createContratante` / `updateContratante` / `deleteContratante` | CRUD → `Paginated<ContratanteRow>` / `ContratanteRow` / `{ id }` |
| 11 Auditoría | `listAuditoria` | `ListAuditoriaInput` → `Paginated<AuditoriaRow>` |
| 12 Seguridad | `listAdmins` / `createAdmin` / `disableAdmin` / `enableAdmin` | gestión de admins vía service role |
| | `enrollMfa` / `verifyMfaEnrollment` / `listMfaFactors` / `unEnrollMfa` | MFA TOTP |
| | `logoutAll` | `()` → `null` (revoca refresh tokens) |

**Capa server-side (`src/lib/`)**: `env` (zod perezoso), `errors` (`AppError` + subclases
por `ErrorCode`), `result` (`safeAction`), `supabase/service` (service role) y
`supabase/auth` (`requireAdmin`, `createSessionClient`, `toAdminInfo`), `audit`
(`registrarAuditoria`, `getClientIp` con `isIP`), `guard` (anti-IDOR: `requireRow` /
`requireUsuario` / `requireContratante` / `assertNotResolved`), `validation` (zod
schemas, incluido `eliminarUsuarioSchema`), `phone` (E.164 espejo JS), `pagination`,
`twilio` (backoff ante 429), `elevenlabs`, `join` (`resolverUsuarios`,
`conUsuarioResuelto`), `rate-limit` (login/MFA + lockout) y `anonymization`
(`hashTelefonoE164`, `maskTelefono`, `isAnonymizationConfigured`; solo servidor/worker).

**Worker (`src/worker/`)**: `index.ts` (entrada Dokploy/Docker `npm run worker`, `setInterval`
configurable por `WORKER_SYNC_INTERVAL_MS`, primera corrida inmediata) + `sync.ts`
(`syncLlamadas` upsert idempotente por `twilio_call_sid` con cursor `StartTime >` y
solape 5 min + backfill inicial 24h; `syncWhatsAppMessages` persiste en `whatsapp_mensajes`
(upsert por `sid`, ligado E.164); `syncCreditos` muestrea ElevenLabs solo si cambió;
`purgeLogsFallback` opcional). **Supresión C1 (0011)**: carga
`telefonos_suprimidos` con keyset (sin offset) y anonimiza los registros anteriores a
`eliminado_at`; si falta tabla/pepper degrada con warning (fail-open controlado) y
enmascara teléfonos en logs. Paginación nativa Twilio (`nextPage()`) +
`withNetworkTimeout` (`src/lib/withTimeout.ts`) para no colgarse. Ver ADR-014/015/024/027.

### Contratos añadidos en el follow-up de backend

- **`getLlamada({ id })`** → `ActionResult<LlamadaRow>`: lectura de una llamada por
  id para la vista de detalle (`/llamadas/[id]`). Devuelve el Row base (sin join
  decorativo de nombre/teléfono).
- **Tipos `*ListItem`** (joins decorativos de solo lectura): `LlamadaListItem`,
  `FeedbackListItem`, `AlertaListItem`, definidos como `XRow & UsuarioResuelto`.
  `UsuarioResuelto = { usuario_nombre?: string | null; usuario_telefono?: string | null }`.
  Se rellenan con `src/lib/join.ts` (`resolverUsuarios` hace **una** consulta por
  página — evita N+1 — y `conUsuarioResuelto` mezcla los campos; si el join falla se
  devuelve el listado sin esos campos, no se tumba la acción).
- **`AdminInfo.mfaEnabled` real**: `listAdmins` ya no infiere `false`; consulta
  `auth.admin.mfa.listFactors({ userId })` por admin y devuelve `true` si existe al
  menos un factor `verified` (mejor-esfuerzo: si GoTrue falla, queda `false`).
- **`ResumenKpi.llamadasPorDia?`**: serie `{ fecha: string; total: number }[]` de los
  últimos 7 días (UTC) para graficar tendencia. Tipado opcional, pero `getResumen`
  **siempre** lo devuelve (rellena días sin llamadas con `total: 0`).

### Esquema de BD (nuevo, entregado por `bd`)

#### `public.llamadas` (0001)
Historial de llamadas (Twilio + ElevenLabs).
- `id uuid PK`, `twilio_call_sid text UNIQUE` (clave natural del upsert),
  `elevenlabs_conversation_id text`, `usuario_id uuid REFERENCES usuarios(id)` (nullable,
  se liga por teléfono E.164), `from_number text`, `to_number text`,
  `direccion` CHECK (`entrante`|`saliente`), `tipo_llamada` CHECK (`normal`|`recordatorio`|`emergencia`),
  `estado` CHECK (`queued`|`ringing`|`in-progress`|`completed`|`busy`|`failed`|`no-answer`|`canceled`),
  `duracion integer` (segundos), `costo numeric`, `fecha_inicio timestamptz`, `fecha_fin timestamptz`,
  `created_at timestamptz DEFAULT now()`.

#### `public.auditoria_admin` (0002, ampliada en 0007)
Rendición de cuentas de acciones admin (distinta de `logs`).
- `id uuid PK`, `admin_id uuid NOT NULL REFERENCES auth.users(id)`,
  `accion` CHECK (`crear`|`editar`|`desactivar`|`resolver`|`eliminar`),
  `entidad` CHECK (`usuario`|`cuidador`|`feedback`|`alerta`|`contratante`|`admin`),
  `entidad_id text`, `antes jsonb`, `despues jsonb`, `ip inet`, `created_at timestamptz`.
- Índices: `(created_at DESC)`, `(entidad)`.
- 0007 reemplaza el CHECK de `entidad` (localizado por catálogo, idempotente) para
  incluir `'admin'`.

#### Índices de `logs` (0003)
`logs_created_at_idx (created_at DESC)`, `logs_servicio_idx (servicio)`, `logs_nivel_idx (nivel)`.

#### Purga 72h (0004)
`pg_cron` job `purga-logs` cada hora (`0 * * * *`): `DELETE FROM public.logs WHERE created_at < now() - interval '72 hours'`.

#### RLS rol `admin` (0005)
- Rol `admin` `NOLOGIN` concedido a `authenticator`; `USAGE` en `public`.
- **Lectura + escritura (FOR ALL)**: `usuarios`, `cuidadores`, `contratantes`, `feedback`, `alertas_bienestar`, `auditoria_admin`.
- **Solo lectura (SELECT)**: `recordatorios`, `memoria_usuario`, `bitacora`, `historial_creditos`, `logs`, `llamadas`.
- `historia_vida` **excluida** (cubierta por cifrado 0008, ADR-010/020).

#### Función E.164 (0006)
`public.normalizar_telefono_e164(text) → text` — `IMMUTABLE`, `STRICT`, `PARALLEL SAFE`.
Normaliza números **mexicanos** a `+52XXXXXXXXXX`; devuelve `NULL` si no es
reconocible como mexicano (reglas: `52`+10, `521`+10, 10 nacionales). No cubre
`044`/`045` ni `+1` EE.UU.

#### Cifrado de columnas TCE (0008)
`pgsodium` + Vault (`senioria_tce_v1`, AEAD `aead-det`) sobre:
`memoria_usuario.contenido`, `alertas_bienestar.mensaje`, `historia_vida.contenido`.
Cifra al escribir y descifra al leer (transparente para `service_role`). Requiere
`pgsodium`/`vault` habilitadas y manejo de datos previos en claro (volcado/reinserción).
Ver ADR-020 y `supabase/README.md` §9.

#### `public.whatsapp_mensajes` (0009)
Historial local persistente de mensajes WhatsApp (decisión del PO, ADR-014). **Creada**
(0009). Forma final (espejo del contrato `WhatsAppMensaje` y de los campos de Twilio):
- `id uuid PK`, `sid text UNIQUE` (Twilio Message SID, clave natural del upsert del worker),
  `usuario_id uuid REFERENCES usuarios(id)` (nullable, se liga por E.164),
  `from_number text`, `to_number text`, `direccion` CHECK (`entrante`|`saliente`),
  `cuerpo text`, `estado text`, `num_media integer NOT NULL DEFAULT 0`, `fecha_envio timestamptz`,
  `created_at timestamptz DEFAULT now()`.
- Índices: `(usuario_id)`, `(fecha_envio DESC)`, `(created_at DESC)`, `(usuario_id, fecha_envio DESC)`.
- RLS: solo lectura al rol `admin` (patrón 0005); escribe el worker vía `service_role`.
- **Retención 180 días** (LFPDPPP): purga vía `pg_cron` (`purga-whatsapp-mensajes`, cada hora).

### Borrado definitivo de usuarios (0011) — implementación

> **Estado**: implementado en código y documentación; **no habilitado en
> producción**. Falta aplicar `0011` en Supabase real, configurar
> `ANONYMIZATION_PEPPER` en web+worker, verificar grants/owner/`BYPASSRLS`/
> triggers y completar staging. Política y riesgos: `SECURITY.md` §5.1; detalle
> SQL y verificación: `supabase/README.md` §10.

**Alcance y autorización**

- Borra el registro de `public.usuarios` (adulto mayor): perfil, salud y
  conversación. **No** toca `auth.users` (admins) ni `public.contratantes`.
- Es distinto de `desactivarUsuario`: la baja lógica (`activo=false`) es
  **reversible** y conserva perfil, memoria, historial y vínculos; el borrado
  definitivo es **irreversible desde el dashboard**.
- `getUsuarioEliminarImpacto` y `eliminarUsuario` llaman a `requireAdmin()`
  antes de tocar datos. Admin y devs comparten `app_metadata.role='admin'`;
  **no se introdujo un rol `dev` nuevo**. La UI es solo UX: no hay ruta API
  nueva ni cliente Supabase en el navegador. Sin AAL2/reauth MFA ni aprobación
  de dos personas.

**Migración `0011_eliminar_usuario_definitivo.sql`**

- RPC
  `public.eliminar_usuario_definitivo(p_usuario_id, p_admin_id, p_motivo,
  p_confirmacion, p_telefono_hash, p_telefono_esperado, p_ip)` (7 parámetros),
  `SECURITY DEFINER`, `search_path=''`, owner `postgres` y `EXECUTE` solo para
  `service_role`. `DROP FUNCTION` de la firma antigua de 5
  `(uuid,uuid,text,text,inet)` para que no quede una vía sin supresión. Si el
  teléfono normaliza y `p_telefono_hash` llega `NULL`, aborta con `22023`
  **antes de cualquier escritura**; `p_telefono_esperado` debe coincidir con el
  teléfono de la fila bloqueada.
- `public.telefonos_suprimidos`: `telefono_hash` PK con CHECK de 64 hex,
  `eliminado_at` y `created_at`; RLS **sin políticas**, `service_role` **solo
  `SELECT`** (`INSERT/UPDATE/DELETE=false`) y owner esperado `postgres` (verificar
  en Supabase). Sin FK a `usuarios`; la RPC escribe como owner vía
  `SECURITY DEFINER`.
- `anonimizado boolean NOT NULL DEFAULT false` en `llamadas` y (si existe)
  `whatsapp_mensajes`; triggers `llamadas_anonimizar` y
  `whatsapp_mensajes_anonimizar` (`BEFORE INSERT OR UPDATE`) anulan PII y hacen
  irreversible la anonimización, incluso ante el upsert del worker.
- Triggers de auditoría: `auditoria_admin_redactar_entidad_eliminada`
  (`BEFORE INSERT OR UPDATE`, `SELECT ... FOR KEY SHARE`, excepción solo en
  `INSERT` para la constancia del propio borrado) y
  `cuidadores_redactar_auditoria`, `feedback_redactar_auditoria`,
  `alertas_bienestar_redactar_auditoria` (`AFTER DELETE`).
- Índice `llamadas_usuario_id_idx`. La RPC ejecuta todo en una transacción:
  validaciones → `FOR UPDATE` del usuario → guarda/supresión → bloqueo y
  conteo de hijos → borrado de hijos → anonimización → pasada final de
  redacción → auditoría sin PII → `DELETE` del usuario como último paso.
- Dependencias: `0001`, `0002`, `0005`, `0006` (obligatoria), `0007`, `0010`;
  `0009` es condicional (si se aplica después, re-ejecutar `0011`). Owner
  `postgres` en las **tres** funciones `SECURITY DEFINER`
  (`eliminar_usuario_definitivo`, `redactar_auditoria_entidad_eliminada`,
  `redactar_auditoria_hijo_eliminado`). Tras el DDL, recargar PostgREST
  (`NOTIFY pgrst, 'reload schema'` o reinicio).

**Backend**

- `getUsuarioEliminarImpacto` (solo lectura, no audita): conteos estimados por
  `usuario_id`; si faltan tablas opcionales (`historia_vida`,
  `whatsapp_mensajes`) falla en vez de mostrar un 0 engañoso. La RPC cuenta
  además filas no ligadas por teléfono, por lo que el total es una estimación.
- `eliminarUsuario`: valida con zod, lee el teléfono, calcula el hash HMAC,
  llama a la RPC y mapea errores `PGRST202`/`42P01`/`PGRST205` (migración o
  PostgREST), `22023` (motivo/hash/guarda), `23503` (FK no contemplada o
  concurrente), `P0002` (usuario inexistente/doble borrado) y `P0001`
  (confirmación o teléfono cambiado). No duplica la auditoría: la escribe la
  RPC.
- `src/lib/anonymization.ts`: `hashTelefonoE164` (HMAC-SHA256 hex),
  `maskTelefono` (`***1234`) e `isAnonymizationConfigured`; solo
  servidor/worker.
- `ANONYMIZATION_PEPPER` en `src/lib/env.ts` y `.env.example` (mínimo 32
  caracteres; mismo valor web/worker). `getClientIp` valida con `isIP` de
  `node:net`; `LlamadaRow` declara `anonimizado: boolean`.
- Contratos/validación: `UsuarioEliminarImpacto`, `UsuarioEliminarConteos`,
  `EliminarUsuarioInput`, `EliminarUsuarioResultado` y
  `eliminarUsuarioSchema` (motivo 5–500; confirmación por nombre).

**Worker (`src/worker/sync.ts`)**

- Carga `telefonos_suprimidos` antes de procesar la corrida con paginación
  **keyset** por `telefono_hash` (`ORDER BY`, `> último`, límite 1000, **sin
  offset**), para que las altas concurrentes no desplacen páginas.
- Antes de cada upsert calcula el HMAC de `from`/`to`; si el hash está
  suprimido y el registro es **anterior** a `eliminado_at`, persiste
  `anonimizado=true`, con la PII y `usuario_id` en `NULL`. Si el timestamp falta
  o es inválido, anonimiza (fail-closed para PII); los registros posteriores o
  iguales **no** se suprimen (el número puede reutilizarse).
- En la rama normal **no envía** `anonimizado`, para no intentar
  des-anonimizar una fila existente; el trigger de 0011 bloquea cualquier
  repoblación de PII.
- Fail-open controlado: si falta la tabla, el pepper o falla la lectura, emite
  warning y sigue sincronizando con `suppressionEnabled=false`; los teléfonos
  de los warnings se enmascaran (`***1234`).

**Frontend**

- `src/components/usuarios/eliminar-usuario-dialog.tsx`: carga el impacto al
  abrir, muestra conteos de lo que se elimina vs. lo que se conserva
  anonimizado, exige el **nombre exacto** y un **motivo obligatorio**
  (5–500), usa copy condicional (teléfono válido para supresión, copias en
  Twilio/ElevenLabs y respaldos) y bloquea el cierre mientras ejecuta.
- `/usuarios/[id]` incluye la **Zona de peligro** que separa “Desactivar”
  (reversible) de “Eliminar definitivamente” (irreversible). **No hay botón de
  borrado en el listado** de usuarios.

---

## 6. Bloqueos y riesgos

### Riesgos de SecDevOps (consolidados)

1. **`npm audit`: 1 high en Next 14/15** — solo corregible con **Next 16** (breaking).
   Incluye `GHSA-ffhc-5mcf-pf4q` (XSS en App Router al usar CSP con nonces, mecanismo
   que implementa `src/middleware.ts`). Next fijado a **14.2.35**. Mitigación: no exponer
   el dashboard sin el resto de controles (auth dura, CSP, RLS, service-role only) y
   programar migración a Next 16. Ver ADR-019 y `CLAUDE.md` §7.
2. **Migración 0008 sin validar** — pgsodium/Vault no se probó contra un proyecto
   Supabase vivo. Requiere: extensiones habilitadas, manejo de **datos previos en claro**
   (volcado/reinserción), y confirmar que PostgREST devuelve el texto descifrado. Fallback
   (cifrado en app / pgcrypto) **documentado pero no implementado**. Ver ADR-020.
3. **Rate limiting en memoria** — almacén por instancia; en Dokploy multi-instancia el
   límite **no es global** (un atacante podría rotar réplicas). Mejora: Upstash Redis.
   Ver ADR-021, `SECURITY.md` §11 y `CLAUDE.md` §8.
4. **MFA TOTP vs Email OTP** — ✅ resuelto por el PO (TOTP confirmado). Ver ADR-013.
5. **Hostname de Dokploy en `allowedOrigins`** — `next.config.mjs` ya no tiene el host de
   Railway y HSTS usa `includeSubDomains` (dominio propio; confirmar que todos los
   subdominios sirven HTTPS). Falta agregar el hostname público real del servicio `web`
   en `ALLOWED_ACTION_ORIGINS` antes del deploy. Ver ADR-028 y `CLAUDE.md` §4.
6. **`glob` (dev-only)** — el audit completo (con dev) añade 3 high más vía `glob@10`
   arrastrado por `eslint-config-next@14`. Solo build/CI, no runtime; excluido del audit
   de CI con `--omit=dev`. Ver `CLAUDE.md` §7.
7. **Persistencia WhatsApp (0009)** ✅ — `whatsapp_mensajes` creado, worker sincroniza
   (upsert por `sid`) y `getHiloWhatsApp` sirve desde BD. Ver ADR-014.
8. **Alta de admins nominados pendiente** — 1 admin + 3 devs (todos rol `admin`), emails
   por recibir; falta bootstrap del primer admin. Ver §8.
9. **Backfill de `elevenlabs_conversation_id` pendiente** — ~10 llamadas existentes sin
   ligar; el webhook de `senior-ia` solo liga llamadas futuras. Ver ADR-015.
10. **Ligado E.164 solo cubre números mexicanos** — números `whatsapp:+521...` (prefijo
    legado) o no mexicanos quedan sin ligar a usuario y se loguea warning (llamadas/mensajes
    con `usuario_id NULL`, no aparecen en ningún hilo). Evaluar cobertura internacional.
    Ver ADR-007.

### Feature 0011 — riesgos residuales (resumen)

`SECURITY.md` §5.1 cierra C1 y C2 **con residuos**; el detalle y la aceptación
requerida viven allí y no se duplican aquí. La feature **no debe habilitarse en
producción** sin completar el checklist de §7.

- **C1-R1–C1-R9**: ventana del mapa de supresión (incluida la paginación
  keyset), fail-open del worker/`BYPASSRLS`, pepper distinto/rotado/comprometido,
  registros posteriores al borrado, teléfono no normalizable, sobre-anonimización
  por número compartido, copias en Twilio/ElevenLabs y backups, upserts
  fallidos/cursor y retención sin purga definida.
- **C2-R1–C2-R4**: reintentos `40001`/`40P01` (la Server Action **no** los
  reintenta), snapshots históricos o no localizables, excepción por forma (no
  por origen) y `motivo` de texto libre que podría contener PII.
- **Fuera de alcance**: `auth.users`, `contratantes`, caches del backend de voz,
  analítica, exportaciones ya descargadas, correos y copias de terceros. Sin
  AAL2/reauth MFA ni separación admin/dev.

### Observaciones menores (frontend / backend follow-up)

- **Icono semántico en `/llamadas`**: el enlace "ver detalle" usa `MessageSquareText`
  (semántica de mensaje/transcript), cuando debería ser un icono de navegación
  (p. ej. `ArrowUpRight` / `Eye`). Cosmético/accesibilidad.
- **`getLlamada` sin `usuario_nombre`**: devuelve `LlamadaRow` (sin join decorativo),
  por lo que el detalle de llamada muestra solo números y no el nombre resuelto del
  usuario (el join sí se aplica en el listado).
- **`llamadasPorDia` opcional vs siempre devuelto**: tipado como `?` en `ResumenKpi`,
  pero `getResumen` lo devuelve siempre; el frontend lo renderiza siempre. Inconsistencia
  menor de contrato.
- **Zona horaria UTC en gráfica**: `llamadasPorDia` usa `toISOString().slice(0,10)`
  (días UTC), etiquetado "UTC". Vinculado a ADR-018 (ventanas UTC).
- **`seguridad.ts` aún audita con `entidad='usuario'`**: aunque 0007 ya permite `'admin'`
  en el CHECK, las acciones de admin siguen escribiendo `'usuario'`. Pendiente actualizar
  el código para usar `'admin'`. Ver ADR-016.
- **`resumen.ts` conserva bucle de paginación manual muerto**: tras la corrección de
  `listTwilioMessages` (agrega todas las páginas internamente y devuelve
  `nextPageToken: null`), el `do/while` con `pageToken` de `getResumen` ejecuta una sola
  iteración. Funcional (conteo correcto con tope de páginas), pero el param `pageToken`
  está deprecado y se ignora; limpiar.
- **Copy desactualizada en `/mensajes`**: `src/app/(dashboard)/mensajes/page.tsx` aún dice
  "Hilos de WhatsApp por usuario (en vivo desde Twilio)" cuando `getHiloWhatsApp` ya sirve
  desde BD local (`whatsapp_mensajes`). Cosmético; actualizar el texto.

### Riesgos / pendientes generales (heredados del plan)
- Cifrado a nivel de columna aplicado (0008), pero **sin validar** en proyecto real.
- Headers CSP/HSTS + rate-limit + lockout implementados; **rate-limit es en memoria**.
- Cumplimiento LFPDPPP: aviso de privacidad, consentimiento, minimización, retención por
  tabla y backups documentados en `SECURITY.md`; quedan pendientes organizativos
  (aviso formal, responsable de datos, canal ARCO, borrado seguro).
- `npm audit` + parches de Next.js en CI (no-fail configurable, ADR-022).

---

## 7. Checklist de configuración manual (Supabase Dashboard)

> Pendientes de verificar/ejecutar por `secdevops` u orquestador en el entorno real.
> `[x]` = **confirmado como requerido por el backend** (aún por ejecutar en el entorno real).

- [x] **MFA TOTP** (✅ confirmado por el PO, ver ADR-013): Dashboard → Authentication → Multi-factor auth → habilitar **TOTP**.
- [x] **Confirmación de email obligatoria**: el login exige email confirmado; `createAdmin` usa `email_confirm: true` (service role).
- [x] **Signup público deshabilitado**: Authentication → Providers → Email → desactivar "Allow new users to sign up".
- [x] **Custom Access Token Hook** (mapea `app_metadata.role='admin'` → `role='admin'`):
  pegar en Authentication → Hooks el SQL del README §4a
  (`public.custom_access_token_hook(event jsonb)`), y `GRANT EXECUTE` a `supabase_auth_admin`.
- [x] **Extensión `pg_cron` habilitada**: Database → Extensions → `pg_cron` (o confirmar disponible).
- [x] **Aplicar migraciones en orden** (0001–0011) vía Supabase CLI `db push` o SQL Editor (0009 = `whatsapp_mensajes`; 0010 = reportes; 0011 = borrado definitivo, **después de 0010**).
- [x] **Extensiones `pgsodium` + `vault` habilitadas** (para 0008): Database → Extensions.
- [ ] **Verificar que el backend de voz no usa llaves `anon`/`authenticated`** contra las tablas con RLS antes de aplicar 0005 en prod.
- [ ] **Migración 0008 con datos previos**: confirmar datos en claro en las columnas a cifrar
      y ejecutar el procedimiento de volcado/reinserción (ver `0008` y README §9) antes de aplicar.
- [ ] **Variables de entorno** (Dokploy, dashboard): `NEXT_PUBLIC_SUPABASE_URL`,
      `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` (opcional), `TWILIO_ACCOUNT_SID`,
      `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `ELEVENLABS_API_KEY`,
      `ELEVENLABS_AGENT_ID`, `WORKER_SYNC_INTERVAL_MS`, `WORKER_LOGS_PURGE_ENABLED`,
      `RATE_LIMIT_LOGIN_*`, `RATE_LIMIT_MFA_*`, `ANONYMIZATION_PEPPER` (0011; mínimo 32,
      **mismo valor en web y worker**), y opcionales de cookie (`COOKIE_SECURE=true`;
      **sin** `COOKIE_DOMAIN`, cookies host-only). Ver `.env.example`.
- [ ] **Dokploy — dos Applications** (`web` + `worker`) con Build Type = Dockerfile,
      Dockerfile Path = `Dockerfile`, Context = `.`: `web` con Build Stage `web` (o vacío),
      dominio Let's Encrypt al puerto 3000 y healthcheck `/api/health`; `worker` con
      Build Stage `worker`, sin dominio ni puerto/healthcheck HTTP. Ver `Dockerfile` y
      `CLAUDE.md` §4.
- [ ] **`NEXT_PUBLIC_SUPABASE_URL` como Build Time Argument** en la app `web` (además de
      Environment): Next la incrusta en el bundle cliente en `npm run build`. No pasar
      secretos como build args.
- [ ] **`allowedOrigins` en `next.config.mjs`**: agregar el hostname público real del
      servicio `web` en `ALLOWED_ACTION_ORIGINS` (sin `https://`) antes del deploy en prod;
      el hostname de Railway fue eliminado. HSTS usa `includeSubDomains` (confirmar que
      todos los subdominios sirven HTTPS; `preload` solo tras registrar el dominio).
- [ ] **Cutover**: desplegar en Dokploy con dominio temporal, probar login+MFA, server
      actions, PDF (logo `src/assets/logo.png`), `/api/health` y worker; cambiar DNS con
      TTL bajo; apagar Railway tras ~48 h estables y eliminar `railway.json`/`Procfile`.
      Rollback = repuntar DNS a Railway.
- [ ] **CI**: confirmar var de repo `ALLOW_AUDIT_FAIL` (por defecto `true`) para el paso de
      audit no-fail (ADR-022).
- [ ] **Alta de admins nominados**: bootstrap del 1º admin y alta de los 4 (1 admin +
      3 devs) vía `createAdmin` (emails pendientes de recibir). Todos rol `admin`.

### 0011 — borrado definitivo (pendientes de staging/producción)

> Resumen operativo; el detalle SQL está en `supabase/README.md` §10.3 y la
> política/riesgos en `SECURITY.md` §5.1. **No habilitar en producción** sin
> completar estos puntos y la aceptación escrita de riesgos.

- [ ] **Aplicar `0011` después de `0010`** (y de `0001`–`0009`). Si `0009` se
      aplica después, re-ejecutar `0011`. Confirmar la precondición de `0006`,
      el rol `postgres` y las FKs de las tablas hijas; recargar PostgREST
      (`NOTIFY pgrst, 'reload schema'` o reinicio).
- [ ] **`ANONYMIZATION_PEPPER`**: mínimo 32 caracteres, **mismo valor** en
      `web` y `worker`; reiniciar ambos. **No rotar sin rehash** de
      `telefonos_suprimidos`. Configurar alerta si el worker emite el warning
      de supresión desactivada. Sin pepper válido, el borrado de un teléfono
      normalizable falla cerrado y el worker no suprime.
- [ ] **Verificar `telefonos_suprimidos`**: RLS activo, **0 políticas**,
      `anon`/`authenticated`/`admin` sin privilegios, `service_role` **solo
      `SELECT`** (`INSERT/UPDATE/DELETE=false`) y `BYPASSRLS`; owner
      `postgres`.
- [ ] **Verificar triggers, columnas y firma**: `anonimizado` en `llamadas` y
      (si existe) `whatsapp_mensajes`; los triggers de anonimización y
      redacción; **solo** la firma de 7 parámetros (ausente la de 5);
      `EXECUTE` solo `service_role`; owner `postgres` en las **tres** funciones
      `SECURITY DEFINER`.
- [ ] **Staging con usuario sintético**: previsualización, confirmación
      inválida, motivo inválido, usuario inexistente, doble borrado y
      atomicidad; guarda de hash (`NULL`/formato inválido ⇒ `22023` sin
      escrituras); supresión de un registro **anterior** al borrado y no
      supresión de uno **posterior**; upsert que no repuebla PII; auditoría
      antes/después y concurrencia con `FOR KEY SHARE`; documentar
      `40001`/`40P01` como reintentables.
- [ ] **Tablas opcionales**: confirmar `0009` (`whatsapp_mensajes`) y
      `historia_vida`; si faltan, la previsualización falla y el borrado desde
      la UI no está disponible.
- [ ] **Logs del worker**: sin teléfonos completos (solo `***1234`), sin
      warning repetido de supresión desactivada; revisar errores de
      Supabase/Twilio y retención de Dokploy/Docker.
- [ ] **Aprobación escrita de PO/legal**: riesgos residuales
      C1-R1–C1-R9 y C2-R1–C2-R4, alcance (no cubre `auth.users`,
      `contratantes` ni copias externas) y política de retención. Sin esta
      aprobación, no habilitar en producción.

---

## 8. Decisiones del PO (estado)

> Estado de las 5 preguntas abiertas tras la ronda de decisiones del PO (2026-09-02).

| # | Pregunta | Estado | Resolución |
|---|---|---|---|
| 1 | MFA: TOTP vs Email OTP | ✅ RESUELTA | **TOTP** (más seguro y nativo en Supabase). Ver ADR-013. |
| 2 | Admins nominados | 🟡 PARCIALMENTE RESUELTA | **1 admin + 3 devs**, todos con **permisos completos** (rol único `admin`; la distinción admin/dev es humana, no de permisos). **Emails pendientes de recibir**; falta bootstrap del primer admin + alta de los 4 vía `createAdmin`/script. Sin rol "dev" diferenciado por ahora. |
| 3 | Dominio de producción | 🔄 REABIERTA por migración a Dokploy | Antes: dominio default Railway (ADR-023, superada). Ahora: Dokploy bajo dominio propio; falta definir el hostname real y ponerlo en `allowedOrigins`. HSTS `includeSubDomains` (sin `preload`), cookies host-only (`COOKIE_DOMAIN` vacío). Ver ADR-028. |
| 4 | Persistencia de WhatsApp | ✅ RESUELTA | **Persistir localmente**: tabla `whatsapp_mensajes` (0009) + sync en el worker + retención 180 días (LFPDPPP). Ver ADR-014. |
| 5 | Origen de `elevenlabs_conversation_id` | 🟡 PARCIAL | Implementado el ligado en el webhook `/elevenlabs-post-call` de `senior-ia` (por `usuario_id` más reciente con `elevenlabs_conversation_id IS NULL`). Cubre llamadas **futuras**; **backfill pendiente** de ~10 llamadas existentes. Ver ADR-015. |

### Pendientes restantes (consolidado)
1. **Emails de los 4 admins** (1 admin + 3 devs) — pendientes de recibir; luego bootstrap
   del primer admin y alta vía `createAdmin`/script (todos rol `admin`).
2. **Backfill de `elevenlabs_conversation_id`** — ~10 llamadas existentes sin ligar; el
   webhook de `senior-ia` solo liga llamadas futuras (ADR-015).
3. **Ajuste de dominio Dokploy**: setear el hostname real en `next.config.mjs`
   (`ALLOWED_ACTION_ORIGINS`) y confirmar cookies host-only. HSTS quedó con
   `includeSubDomains` (sin `preload`); confirmar HTTPS en subdominios. Ver ADR-028.
4. **Números no mexicanos / `whatsapp:+521...` sin ligar** — el ligado por E.164 solo
   cubre mexicanos; se loguea warning y el registro queda con `usuario_id NULL`. Evaluar
   cobertura para números internacionales (ADR-007/ADR-015).
5. **Commit de la feature 0011** — los archivos de la feature están **sin commit**
   (modificados + nuevos); el resto del repo ya tiene commits de fases previas. Pendiente
   revisión/commit/push del orquestador.
6. **Feature 0011 — staging/producción** — aplicar `0011` después de `0010`, configurar
   `ANONYMIZATION_PEPPER` (mismo valor web/worker), verificar grants/owner/`BYPASSRLS`/
   triggers y ejecutar las pruebas sintéticas antes de habilitar. Ver §7.
7. **Aprobación de riesgos residuales 0011** — PO/legal deben aceptar por escrito
   C1-R1–C1-R9 y C2-R1–C2-R4 (copias externas/backups, fail-open, pepper, registros
   posteriores, teléfono no normalizable, etc.). Ver `SECURITY.md` §5.1.

---

*Última actualización: 2026-12-18 — **migración Railway → Dokploy (ADR-028)** preparada en
el repo: `Dockerfile` multi-stage (`web`/`worker`), `.dockerignore`, `next.config.mjs` sin
hostname Railway (HSTS con `includeSubDomains`, TODO de `allowedOrigins` para el hostname
real de Dokploy), docs/checklist actualizados. Pendiente: crear las dos Applications en
Dokploy, cargar variables/build args, dominio real y cutover DNS. Sin cambios de datos
(todo en Supabase).*

*Estado previo (2026-10-19) — feature **0011 (borrado definitivo de usuarios)**
documentada como **implementada en código y documentación, pendiente de staging/producción**:
RPC de 7 parámetros, supresión por hash HMAC (`telefonos_suprimidos`), anonimización de
llamadas/WhatsApp, auditoría redactada, worker con keyset/scope temporal y diálogo de doble
confirmación. Falta aplicar `0011` en Supabase real, configurar `ANONYMIZATION_PEPPER` en
web+worker, verificar grants/owner/`BYPASSRLS`/triggers y ejecutar las pruebas de staging;
la feature **no está habilitada en producción**.*
