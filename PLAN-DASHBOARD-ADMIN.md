# Plan — Dashboard de Administrador (Senior-IA)

> Documento de planificación para construir un **dashboard de administración** del
> proyecto **Senior-IA**. Está escrito para ser leído de forma independiente en un
> **repositorio nuevo** (`senior-ia-dashboard`), distinto del backend actual.

---

## 1. Contexto: ¿qué es Senior-IA?

**Senior-IA** es un **asistente de voz / compañero conversacional para adultos mayores
en México**, entregado por **llamada telefónica** y (en menor medida) **WhatsApp**.

El objetivo **no** es "resolver tareas", sino **acompañar**: platicar, recordar
medicamentos/citas, detectar emergencias y avisar a cuidadores.

Tiene dos "arquetipos" de personalidad/voz que el usuario elige:

- **Lía** — mujer, cálida, curiosa, empática. Agente principal/default.
- **Leo** — hombre, tranquilo, directo, humor seco.

### Stack del backend actual (repo `senior-ia`)

| Capa | Tecnología |
|---|---|
| Runtime | Node.js >= 18, Express (`src/index.js`) |
| LLM | Anthropic Claude (`claude-sonnet-4-5`) |
| Voz saliente (TTS) | ElevenLabs |
| Voz entrante (STT) | OpenAI Whisper |
| Telefonía / WhatsApp | Twilio (llamadas y WhatsApp) |
| Base de datos | Supabase (Postgres) |
| Almacenamiento de audio | Cloudinary |
| Monitoreo | Bot de Telegram (créditos, reportes, feedback) |
| Despliegue | Dokploy |

El pipeline principal de llamadas usa un **agente de ElevenLabs Conversational AI**
(STT + LLM + TTS resueltos por ElevenLabs); este backend es el **backend de soporte**
que expone webhooks (`/elevenlabs-webhook`, `/elevenlabs-post-call`) y *tools*
(`/recordatorio`, `/registrar-usuario`, `/registrar-cuidador`, `/guardar-feedback`,
etc.) que el agente invoca en medio de la llamada.

---

## 2. Objetivo del dashboard

Tener un **panel de administración** desde el cual ver y gestionar **todo** lo
relacionado al proyecto: base de datos, llamadas, mensajes, logs, errores y quejas.

**Alcance**: lectura completa + acciones de administración (resolver, editar, gestionar).
No es un reemplazo del backend; es una capa de monitoreo y gestión encima de Supabase,
Twilio y ElevenLabs.

---

## 3. Decisiones tomadas

- **Repositorio separado** para el dashboard (este repo). El backend de voz queda
  intacto salvo un cambio **aditivo** (logger). Razones: aislamiento de despliegue,
  stack distinto (frontend con build), separación de seguridad y llaves.
- **Stack**: Next.js (App Router) + TypeScript + Tailwind CSS + shadcn/ui + Recharts.
- **Auth**: Supabase Auth con **múltiples admins nominados** (cuentas individuales),
  **confirmación de email obligatoria** + **MFA Email OTP** (segundo factor). El
  **signup público queda deshabilitado**; los admins se crean únicamente vía service
  role. El rol `admin` se verifica en el servidor (claim `app_metadata` + middleware).
- **Despliegue**: Dokploy, servicio aparte (worker persistente → `setInterval` válido
  para el sync y la purga).
- **Alcance**: lectura + acciones admin (resolver quejas/alertas, editar usuarios,
  gestionar cuidadores/contratantes).
- **Logs**: tabla en Supabase con **retención de 72 horas** y purga automática, para
  no saturar la base de datos.
- **Auditoría y compliance**: tabla `auditoria_admin` para rendición de cuentas de las
  acciones del admin + medidas de protección de datos conforme a la **LFPDPPP**.

---

## 4. Arquitectura

```
                        ┌─────────────────────────────┐
                        │   Dashboard (repo nuevo)    │
                        │   Next.js + shadcn + Supabase Auth
                        └──────────────┬──────────────┘
            servidor (service role)   │  solo lectura + acciones admin
        ┌─────────────────────────────┼──────────────────────────────┐
        ▼                             ▼                              ▼
   Supabase (Postgres)         Twilio REST API               ElevenLabs REST API
   usuarios, bitacora,          llamadas, mensajes           conversaciones, créditos
   feedback, logs, etc.
```

- El dashboard **lee** Supabase directamente (service role) y consume las APIs de
  Twilio y ElevenLabs. No pasa por el backend de voz.
- El backend de voz solo agrega un **logger estructurado** que persiste en Supabase.

### Modelo de acceso (server-side only)

- **Todo** el acceso a Supabase ocurre en el servidor con **service role** (Server
  Actions / Route Handlers / Server Components). **Ningún** cliente Supabase ni
  `anon` key se expone al navegador; el navegador solo habla con el servidor.
- El rol `admin` se verifica en el **servidor** en **cada** operación (middleware +
  cada acción), vía claim en `app_metadata`. Un redirect en el cliente no es seguridad.
- Dokploy corre **dos Applications**: la app Next.js y un **worker** (cron de sync de
  llamadas/mensajes + purga de `logs`).

---

## 5. Cambios en el backend (repo `senior-ia`, aditivos)

Único cambio necesario: **persistir logs/errores**. La lógica de voz no se toca.

### a) Logger estructurado → tabla `logs`
- Nuevo `src/services/logger.js`: `log(servicio, nivel, mensaje, contexto)`.
  - Escribe en Supabase **y** mantiene `console.*` (para los logs del contenedor).
- Sustituir progresivamente los `console.error` críticos (rutas ElevenLabs, WhatsApp,
  emergency, scheduler, monitor) por llamadas al logger.
- **Redacción antes de persistir**: `logger.js` elimina **PII** (teléfonos → últimos 4
  dígitos, sin contenido médico/transcripciones) y **bloquea secretos** (Twilio/EL/
  Supabase keys) mediante lista negra explícita, tanto en el `mensaje` como en el
  `contexto`.

### b) Tabla `logs` (efímera, 72 h)
```sql
CREATE TABLE public.logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nivel text NOT NULL,            -- info | warn | error | debug
  servicio text NOT NULL,         -- elevenlabs | whatsapp | scheduler | monitor | emergency | llm | twilio
  mensaje text NOT NULL,
  contexto jsonb,                 -- stack, call_id, usuario_id, payload
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX logs_created_at_idx ON public.logs (created_at DESC);
CREATE INDEX logs_servicio_idx   ON public.logs (servicio);
CREATE INDEX logs_nivel_idx      ON public.logs (nivel);
```

### c) Purga automática (72 h)
Supabase soporta la extensión `pg_cron`. Opción preferida:
```sql
select cron.schedule('purga-logs', '0 * * * *',
  $$ delete from public.logs where created_at < now() - interval '72 hours' $$);
```
Fallback sin `pg_cron`: un `setInterval` en el scheduler existente que corra el
`DELETE` cada hora.

> Los errores que sí deben perdurar (fallos técnicos reportados) **ya quedan en la
> tabla `feedback`** (`tipo = fallo_tecnico`), que no se purga. `logs` es solo
> telemetría volátil.

---

## 6. Modelo de datos adicional (Supabase)

### `llamadas` (nueva)
Captura del historial de llamadas (entrantes y salientes), uniendo Twilio + ElevenLabs.

```sql
CREATE TABLE public.llamadas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  twilio_call_sid text UNIQUE,
  elevenlabs_conversation_id text,
  usuario_id uuid REFERENCES public.usuarios(id),  -- nullable (se liga por teléfono)
  from_number text,
  to_number text,
  direccion text,            -- entrante | saliente
  tipo_llamada text,         -- normal | recordatorio | emergencia
  estado text,               -- queued | ringing | in-progress | completed | busy | failed | no-answer | canceled
  duracion integer,          -- segundos
  costo numeric,
  fecha_inicio timestamptz,
  fecha_fin timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

### `auditoria_admin` (nueva)
Rendición de cuentas de las acciones del admin (distinta de `logs`, que es telemetría
del backend de voz).

```sql
CREATE TABLE public.auditoria_admin (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES auth.users(id),
  accion text NOT NULL,          -- crear | editar | desactivar | resolver | eliminar
  entidad text NOT NULL,         -- usuario | cuidador | feedback | alerta | contratante
  entidad_id text,
  antes jsonb,                   -- snapshot previo
  despues jsonb,                 -- snapshot posterior
  ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auditoria_admin_created_at_idx ON public.auditoria_admin (created_at DESC);
CREATE INDEX auditoria_admin_entidad_idx  ON public.auditoria_admin (entidad);
```

> **Normalización de teléfonos**: antes de unir `llamadas.from/to` con
> `usuarios.telefono_whatsapp`, normalizar ambos a formato **E.164** para evitar que
> el join falle silenciosamente.

### Tablas existentes que ya cubren otros módulos
- `usuarios`, `cuidadores`, `recordatorios`, `memoria_usuario`, `bitacora`,
  `alertas_bienestar`, `historial_creditos`, `feedback`, `contratantes`, `historia_vida`.

---

## 7. Captura de llamadas y mensajes (desde el dashboard, sin tocar el backend de voz)

- **Job de sync** (worker en Dokploy, `setInterval` cada 5 min): consulta
  `GET /2010-04-01/Accounts/{SID}/Calls.json` de Twilio y hace *upsert* en `llamadas`
  por `twilio_call_sid`, uniendo `from`/`to` contra `usuarios.telefono_whatsapp`
  (normalizado a E.164). El sync es **incremental** (cursor por `StartTime >`),
  con **paginación**, **upsert idempotente** y **backoff/rate-limit** ante `429` de
  Twilio.
- **Mensajes WhatsApp**: sync de `Messages.json` de Twilio (hilo por usuario).
- **Transcript**: vía API de conversaciones de ElevenLabs usando `conversation_id`.

> Se elige *polling* en lugar de *status callbacks* para no depender de configurar
> webhooks sobre el número gestionado por ElevenLabs, y para capturar costo.

---

## 8. Módulos del dashboard

1. **Login** (Supabase Auth, rol `admin`, confirmación de email + MFA Email OTP).
2. **Resumen/KPI**: usuarios totales/activos, llamadas y mensajes del día, duración
   promedio, alertas abiertas, créditos restantes, gasto diario/semanal/mensual
   (reutiliza la lógica de `monitor.js` del backend).
3. **Usuarios**: tabla + detalle (perfil, memoria, recordatorios, cuidadores,
   bitácora, alertas). Acciones: editar, desactivar, cambiar arquetipo.
4. **Llamadas**: lista filtrable (número, dirección, estado, tipo) + transcript.
5. **Mensajes WhatsApp**: hilo por usuario.
6. **Quejas/Feedback**: bandeja con filtros (tipo, origen, sentimiento) y acción
   **resolver** (`feedback.resuelta = true`).
7. **Alertas de bienestar**: lista + resolver.
8. **Créditos**: estado actual + gráfica histórica (`historial_creditos`).
9. **Logs/Errores**: búsqueda y filtros sobre `logs` (solo últimos 72 h).
10. **Cuidadores/Contratantes**: gestión.
11. **Auditoría**: historial de acciones admin, filtrable por admin/entidad/fecha.
12. **Seguridad/Perfil**: gestión de admins nominados, MFA, cierre de sesión global.

---

## 9. Fases de ejecución

1. **Backend**: logger con redacción + tabla `logs` + purga 72 h (reemplazar
   `console.error` clave).
2. **Scaffold + auth dura**: Next.js + shadcn + Supabase Auth (confirmación de email,
   MFA Email OTP, signup off, claims de rol, middleware, RLS).
3. **Worker de sync** (Dokploy) Twilio→`llamadas` + mensajes WhatsApp + transcripts +
   tabla `auditoria_admin`.
4. **Módulos de lectura**: KPIs, usuarios, llamadas, feedback, créditos, logs,
   auditoría.
5. **Acciones admin**: resolver feedback/alertas, editar usuarios, gestionar
   cuidadores/contratantes, con validación `zod` + anti-IDOR + escritura en auditoría.
6. **Hardening + deploy + docs**: headers CSP/HSTS, rate-limit, cifrado a nivel de
   columna, Dokploy, variables de entorno, actualizar `CLAUDE.md`.

---

## 10. Despliegue y variables de entorno

- **Dashboard**: Dokploy (dos Applications), con app Next.js + worker.
- **Variables** (dashboard):
  - `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (solo servidor)
  - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (solo servidor)
  - `ELEVENLABS_API_KEY` (solo servidor)
- **Variables** (backend, para el logger): ya usa `SUPABASE_URL` / `SUPABASE_SERVICE_KEY`.

### Nota de seguridad
Con Supabase Auth conviene definir **políticas RLS de solo-lectura** para el rol
`admin` (defensa en profundidad), aunque el acceso sea por service role en el servidor.

---

## 11. Seguridad (medidas obligatorias)

- **Acceso**: modelo server-side only (sin `anon` key en el navegador). El rol `admin`
  se valida en el servidor en cada operación; signup público deshabilitado.
- **Autenticación**: confirmación de email + MFA Email OTP, rate limiting + lockout en
  el login, cookies `HttpOnly`/`Secure`/`SameSite`, rotación de refresh tokens y
  expiración corta.
- **Autorización**: claims `app_metadata` verificadas en middleware y en cada acción;
  validación de entrada con `zod` y anti-IDOR en todas las acciones de escritura.
- **Redacción de logs**: sin PII ni secretos en `logs`; auditoría separada en
  `auditoria_admin`.
- **Cifrado**: TDE de Supabase en reposo (por defecto) + cifrado a nivel de columna
  para `memoria_usuario`, `alertas_bienestar`, `historia_vida`.
- **Transporte**: HTTPS, headers CSP + HSTS, `allowedOrigins` en Server Actions.
- **Secretos**: rotación, entornos dev/staging/prod separados, nunca en el bundle del
  cliente ni en el repo.
- **Cumplimiento LFPDPPP**: aviso de privacidad, consentimiento, minimización de datos,
  política de retención por tabla y backups.
- **Dependencias**: `npm audit` y parches de Next.js en CI (CVEs de middleware/SSRF).
