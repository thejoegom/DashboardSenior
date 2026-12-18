# Supabase — Migraciones del Dashboard Senior-IA

Esquema, índices, purga, políticas RLS y utilidades para el **dashboard de
administración** de Senior-IA. Corresponde a los puntos 5b/5c, 6, 10 y 11 de
`PLAN-DASHBOARD-ADMIN.md`.

> **Importante** — el esquema base (usuarios, cuidadores, recordatorios,
> memoria_usuario, bitacora, alertas_bienestar, feedback, historial_creditos,
> logs, contratantes, historia_vida) **ya existe** y está documentado en `DB.md`
> (solo de contexto, **no** debe ejecutarse tal cual). Estas migraciones son
> **aditivas** sobre ese esquema.

---

## 1. Estructura y orden de aplicación

Las migraciones son numeradas y deben aplicarse **en orden**:

| Archivo | Qué hace | Depende de |
|---|---|---|
| `0001_llamadas.sql` | Crea `public.llamadas` + índice único `twilio_call_sid` | `public.usuarios` (existente) |
| `0002_auditoria_admin.sql` | Crea `public.auditoria_admin` + 2 índices | `auth.users` (Supabase) |
| `0003_logs_indexes.sql` | Índices faltantes en `public.logs` | `public.logs` (existente) |
| `0004_pg_cron_purga_logs.sql` | `pg_cron` + purga 72h de `logs` | `public.logs` |
| `0005_rls_politicas.sql` | Rol `admin` + RLS fail-closed | todas las tablas (0001/0002 incluidas) |
| `0006_normalizar_telefono_e164.sql` | Función E.164 para el join de llamadas | — (independiente) |
| `0007_auditoria_entidad_admin.sql` | Amplía el `CHECK` de `entidad` de `auditoria_admin` con `'admin'` | `0002_auditoria_admin.sql` |
| `0008_column_encryption.sql` | Cifrado TCE (pgsodium + Vault) de columnas sensibles | `pgsodium`/`vault` (Supabase) |
| `0009_whatsapp_mensajes.sql` | Crea `public.whatsapp_mensajes` + índices + RLS + purga 180d | `public.usuarios` (existente), rol `admin` (0005), `pg_cron` (0004) |
| `0010_reportes_auditoria_e_indice_llamadas.sql` | Amplía los `CHECK` de `accion` (`'exportar'`) y `entidad` (`'reporte'`) de `auditoria_admin` + índice `llamadas (fecha_inicio DESC)` | `0001_llamadas.sql`, `0002_auditoria_admin.sql`, `0007_auditoria_entidad_admin.sql` |
| `0011_eliminar_usuario_definitivo.sql` | Crea `telefonos_suprimidos` (hash HMAC-SHA256, sin teléfono en claro), añade `anonimizado` + triggers anti-repoblación en `llamadas`/`whatsapp_mensajes`, triggers de redacción de auditoría (antes/después del borrado de hijos) y la RPC `eliminar_usuario_definitivo` de 7 parámetros (borra perfil/salud/conversación, anonimiza por `usuario_id` y teléfono normalizado, registra la supresión y redacta la auditoría) | `0001_llamadas.sql`, `0002_auditoria_admin.sql`, `0005_rls_politicas.sql` (rol `admin`), `0006_normalizar_telefono_e164.sql`, `0007_auditoria_entidad_admin.sql`, `0010_reportes_auditoria_e_indice_llamadas.sql`; `0009_whatsapp_mensajes.sql` (condicional: si la tabla existe) |

## 2. Cómo aplicar

### Opción A — Supabase CLI (recomendada para CI/local)

```bash
# Requiere el proyecto vinculado (supabase login / supabase link)
supabase db push
# o, contra una BD remota:
supabase db push --db-url "$DATABASE_URL"
```

### Opción B — SQL Editor de Supabase

1. Abrir **Dashboard → SQL Editor**.
2. Ejecutar cada archivo en orden (0001 → 0011), o pegarlos en una sola sesión
   respetando el orden.
3. Para `0004` puede ser necesario que la extensión `pg_cron` esté habilitada
   (ver §5).

Todas las migraciones son **idempotentes** (`CREATE ... IF NOT EXISTS`,
`CREATE INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` + `CREATE POLICY`, y
`cron.schedule` con nombre hace *upsert*). Pueden re-ejecutarse sin efectos
secundarios.

---

## 3. Resumen de cada migración

- **0001 — `llamadas`**: historial de llamadas (Twilio + ElevenLabs).
  `twilio_call_sid` es `UNIQUE` (clave natural del *upsert* del worker de sync).
  Se agregan `CHECK` sobre los enums de texto (`direccion`, `tipo_llamada`,
  `estado`) para integridad de datos.
- **0002 — `auditoria_admin`**: trazabilidad de acciones de admin. `admin_id`
  referencia `auth.users(id)`. `CHECK` sobre `accion` y `entidad`. Índices
  `(created_at DESC)` y `(entidad)`.
- **0003 — índices de `logs`**: `logs_created_at_idx (created_at DESC)`,
  `logs_servicio_idx (servicio)`, `logs_nivel_idx (nivel)`.
- **0004 — purga 72h**: habilita `pg_cron` y programa `purga-logs` cada hora
  (`0 * * * *`) borrando `logs` con más de 72h.
- **0005 — RLS**: crea el rol `admin`, lo concede a `authenticator`, otorga
  privilegios de tabla y políticas RLS fail-closed (detalle en §4).
- **0006 — E.164**: función `normalizar_telefono_e164(text)` inmutable (detalle
  en §6).
- **0007 — entidad `admin`**: reemplaza el `CHECK` de `entidad` de
  `auditoria_admin` para incluir `'admin'` junto a los valores existentes
  (`usuario`, `cuidador`, `feedback`, `alerta`, `contratante`). Localiza el
  constraint por catálogo (idempotente, sin asumir el nombre auto-generado).
- **0008 — cifrado a nivel de columna**: cifra `memoria_usuario.contenido`,
  `alertas_bienestar.mensaje` e `historia_vida.contenido` con pgsodium + Vault
  (TCE). Detalle, gestión de claves, rotación y fallback en §9.
- **0009 — `whatsapp_mensajes`**: historial de mensajes de WhatsApp (Twilio).
  `sid` es `UNIQUE` (clave natural del *upsert* del worker de sync). Se liga a
  `usuarios` por teléfono normalizado a E.164 (mismo patrón que `llamadas`).
  Incluye 4 índices (por `usuario_id`, `fecha_envio DESC`, `created_at DESC` y
  compuesto `usuario_id + fecha_envio DESC`), RLS de solo lectura al rol `admin`
  y purga `pg_cron` con retención de 180 días (LFPDPPP).
- **0010 — reportes (auditoría + índice)**: amplía los `CHECK` de `accion`
  (agrega `'exportar'`) y `entidad` (agrega `'reporte'`) de `auditoria_admin`
  para el módulo "Reportes", con la misma técnica idempotente por catálogo de
  `0007` (drop del CHECK por columna + `ADD CONSTRAINT` con nombre explícito).
  Además crea `llamadas_fecha_inicio_idx (fecha_inicio DESC)` para las consultas
  por rango de fecha (recomendado desde `0001`). No modifica RLS (el insert de
  auditoría lo hace `service_role`).
- **0011 — borrado definitivo de usuarios**: crea `public.telefonos_suprimidos`
  (HMAC-SHA256 hex del teléfono normalizado, sin FK ni teléfono en claro; RLS
  fail-closed, `service_role` solo `SELECT` y la RPC escribe como owner
  `postgres`); agrega `anonimizado` a `llamadas` y (si existe) a
  `whatsapp_mensajes`; crea triggers `BEFORE INSERT OR UPDATE` que anulan la PII
  de las filas anonimizadas (resisten el *upsert* del worker por
  `twilio_call_sid`/`sid`); crea triggers de redacción de auditoría
  (`BEFORE INSERT OR UPDATE` en `auditoria_admin`, con `FOR KEY SHARE` para
  esperar al borrado, y `AFTER DELETE` en
  `cuidadores`/`feedback`/`alertas_bienestar`); añade el índice
  `llamadas_usuario_id_idx`; y crea la RPC de 7 parámetros
  `public.eliminar_usuario_definitivo` (`SECURITY DEFINER`, owner `postgres`,
  solo `service_role`) que exige hash de supresión cuando el teléfono normaliza,
  borra el perfil y sus datos de salud/conversación, anonimiza
  llamadas/WhatsApp por `usuario_id` o teléfono normalizado, registra la
  supresión y redacta los snapshots de `auditoria_admin`. Detalle y verificación
  en §10.

---

## 4. Rol `admin` y políticas RLS

### Qué se crea

- Rol Postgres `admin` (`NOLOGIN`), rol de grupo.
- `GRANT admin TO authenticator` → permite que PostgREST **asuma** el rol `admin`
  cuando el JWT lo indique.
- Políticas RLS **fail-closed** (solo `TO admin`; nada para `anon`/`authenticated`):

| Alcance | Tablas |
|---|---|
| Lectura + Escritura (`FOR ALL`) | `usuarios`, `cuidadores`, `contratantes`, `feedback`, `alertas_bienestar`, `auditoria_admin` |
| Solo lectura (`FOR SELECT`) | `recordatorios`, `memoria_usuario`, `bitacora`, `historial_creditos`, `logs`, `llamadas`, `whatsapp_mensajes` |

`historia_vida` se dejó **fuera** a propósito (no está en la lista de lectura del
plan). Si se necesita, replicar el patrón de solo lectura.

### Por qué no afecta al dashboard

El dashboard accede por **`service_role`**, que hace *bypass* de RLS. Estas
políticas son defensa en profundidad: si algún día se expone una vía con llaves
`anon`/`authenticated`, por defecto **no verán nada** (fail-closed).

### Cómo se otorga el rol `admin` a un usuario

Hay dos mecanismos complementarios:

#### a) Vía Supabase Auth (recomendado, coincide con el plan)

El plan valida el rol en el servidor con el claim `app_metadata`. Para que además
la RLS funcione por PostgREST, hay que **mapear** ese claim al rol de Postgres.
La forma oficial es un **Custom Access Token Hook**:

```sql
-- Hook (pegar en Dashboard > Authentication > Hooks, tipo "Custom Access Token").
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
as $$
declare
  claims jsonb := event -> 'claims';
  is_admin boolean := false;
begin
  -- Decisión de admin: app_metadata.role = 'admin'
  is_admin := coalesce(claims -> 'app_metadata' ->> 'role', '') = 'admin';

  if is_admin then
    claims := jsonb_set(claims, '{role}', to_jsonb('admin'::text));
  end if;

  return jsonb_set(event, '{claims}', claims);
end;
$$;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;
revoke execute on function public.custom_access_token_hook(jsonb) from anon, authenticated, public;
```

> El claim `role` del JWT es el que PostgREST usa para cambiar de rol. Como el rol
> `admin` está concedido a `authenticator`, PostgREST puede asumirlo. Si el usuario
> **no** es admin, el `role` del JWT sigue siendo `authenticated` y las políticas
> `TO admin` no aplican (fail-closed).

#### b) Vía Postgres directo (GRANT literal del rol)

Para conexiones **directas** a Postgres (psql, no la API):

```sql
-- Conceder el rol admin a un rol/connection específico
GRANT admin TO <rol_postgres>;
-- Ejemplo: crear un rol de login para un admin humano
-- CREATE ROLE admin_alice WITH LOGIN PASSWORD '...';
-- GRANT admin TO admin_alice;
```

En la práctica, con Supabase Auth **no** se crean roles por usuario; el mecanismo
(a) es el camino correcto para la API.

> Alternativa sin cambiar el `role` del JWT: definir las políticas con
> `TO authenticated` y una condición `auth.jwt() -> 'app_metadata' ->> 'role' = 'admin'`.
> No es lo implementado aquí (el plan pidió un rol `admin`), pero es una opción
> válida si no se desea configurar el hook.

---

## 5. Purga automática de `logs` (72h)

- `CREATE EXTENSION IF NOT EXISTS pg_cron;` — disponible en Supabase
  (Dashboard → Database → Extensions) y en la imagen local de `supabase start`.
- Job `purga-logs` cada hora: `DELETE FROM public.logs WHERE created_at < now() - interval '72 hours'`.
- `cron.schedule('purga-logs', ...)` hace *upsert* sobre el nombre del job
  (re-ejecutar no duplica). Eliminar manualmente: `SELECT cron.unschedule('purga-logs');`.

### Fallback si `pg_cron` no está disponible

Si el plan de Supabase no permite extensiones, usar el **worker/scheduler** de
Dokploy (el plan ya contempla un `setInterval`):

```js
setInterval(async () => {
  await supabase.from('logs')
    .delete()
    .lt('created_at', new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString());
}, 60 * 60 * 1000);
```

En ese caso, aplicar solo la parte `CREATE INDEX` de `0003` y **no** aplicar `0004`.

---

## 6. Función `normalizar_telefono_e164(text)`

Normaliza números **mexicanos** a `+52XXXXXXXXXX`. Es `IMMUTABLE`, `STRICT`
(NULL entra → NULL sale), sin efectos de lado.

### Comportamiento esperado

| Entrada (ejemplo) | Dígitos resultantes | Salida | Nota |
|---|---|---|---|
| `+52 55 1234 5678` | `525512345678` | `+525512345678` | con `+`, con `52` |
| `52 55 1234 5678` | `525512345678` | `+525512345678` | sin `+`, con `52` |
| `55 1234 5678` | `5512345678` | `+525512345678` | sin `52` (nacional 10 díg.) |
| `+52 1 55 1234 5678` | `5215512345678` | `+525512345678` | `1` móvil legado → se elimina |
| `(55) 12-34-56.78` | `5512345678` | `+525512345678` | espacios/guiones/paréntesis/puntos se eliminan |
| `+1 555 123 4567` | `15551234567` | `NULL` | país `1` (EE.UU.) → no es mexicano |
| `123` / `''` / `abcdef` | — | `NULL` | no reconocible |
| `044 55 1234 5678` (legado) | `0445512345678` | `NULL` | prefijo `044/045` no cubierto |

Reglas:
1. Se elimina todo carácter no numérico (incluido `+`).
2. `52` + 10 dígitos → `+52` + últimos 10.
3. `521` + 10 dígitos (indicador móvil legado) → se elimina el `1` → `+52` + últimos 10.
4. 10 dígitos (nacional) → `+52` + dígitos.
5. Cualquier otra cosa → `NULL`.

### Por qué devuelve `NULL` (y qué implica)

Devuelve `NULL` en vez de "adivinar" un `+52` para evitar **joins incorrectos**.
Esto **no** es un fallo silencioso si el worker lo detecta:

```sql
SELECT
  u.id,
  normalizar_telefono_e164(l.from_number) AS from_norm,
  normalizar_telefono_e164(u.telefono_whatsapp) AS user_norm
FROM public.llamadas l
LEFT JOIN public.usuarios u
  ON normalizar_telefono_e164(l.from_number) = normalizar_telefono_e164(u.telefono_whatsapp);
```

- Si `from_norm` es `NULL`, el worker debe registrar una **advertencia** en `logs`
  (número no ligado) para que nadie pierda la asociación "en silencio".
- Si `user_norm` es `NULL`, significa que `usuarios.telefono_whatsapp` tiene un
  valor no mexicano → vale la pena auditar el dato de origen.

### Limitaciones conocidas

- No cubre los prefijos legados `044`/`045` (móvil antiguo). Si existen en
  `usuarios.telefono_whatsapp`, se devolverá `NULL`; normalizar esos datos en el
  onboarding o ampliar la función.
- Un `+1` de EE.UU. (Twilio puede usar números de EE.UU. para WhatsApp) **no** se
  convierte a `+52`; devuelve `NULL`. Si `from`/`to` incluyen números no mexicanos,
  filtrar/segmentar por país antes de normalizar.

---

## 7. Supuestos y decisiones

1. **CHECK de enums**: el plan anota los enums como comentarios; aquí se codifican
   como `CHECK` (mismo estilo que `DB.md`) para integridad (`direccion`,
   `tipo_llamada`, `estado`, `accion`, `entidad`). Los `CHECK` permiten `NULL`
   (solo los campos `NOT NULL` del plan lo prohíben).
2. **`llamadas` sin índices extra en 0001**: se respeta la definición del plan
   (solo el `UNIQUE` de `twilio_call_sid`). El índice `fecha_inicio DESC` se creó
   en `0010` para "Reportes" y `usuario_id` se creó en `0011` para el borrado
   definitivo. Los índices funcionales E.164 siguen pendientes de perfilar (se
   evitan a propósito por el coste en cada *upsert* del worker).
3. **`auditoria_admin` con SELECT para admin**: el plan la lista solo como
   "escritura", pero el módulo "Auditoría" necesita leerla; se otorga `FOR ALL`.
4. **`historia_vida` excluida de RLS**: no está en la lista de lectura del plan.
5. **E.164 estricto para México**: `NULL` ante cualquier número no mexicano para
   evitar falsos positivos en el join (ver §6).
6. **Orden**: tablas nuevas → índices → cron → RLS → función. RLS va después de
   `0001`/`0002` porque referencia `llamadas` y `auditoria_admin`.
7. **`pg_cron`**: se asume disponible en Supabase; hay fallback documentado (§5).

## 8. Riesgos / bloqueos para el resto del equipo

- **Habilitar RLS (0005) bloquea a clientes `anon`/`authenticated`.** Si el backend
  de voz o algún otro servicio usa esas llaves contra estas tablas, dejará de ver
  filas. **Verificar antes de aplicar en prod.** `service_role` no se afecta.
- **El hook de rol (access token)** requiere habilitación manual en
  `Dashboard → Authentication → Hooks`. Sin él, la RLS `TO admin` nunca se activa
  vía API (pero el dashboard usa `service_role`, así que no lo bloquea).
- **El worker de sync debe tratar `NULL`** de `normalizar_telefono_e164` como
  advertencia (no silenciosa), o perderá ligados de `llamadas` ↔ `usuarios`.
- **`auditoria_admin.admin_id` referencia `auth.users`**: si se borra un admin en
  Auth, la fila de auditoría queda huérfana (no hay `ON DELETE`). Valorar
  `ON DELETE SET NULL`/`RESTRICT` como política de retención de auditoría.
- **Rendimiento del join E.164**: el join con `normalizar_telefono_e164()` por fila
  no usa índice. Si `llamadas` crece, crear **índices funcionales**
  (`ON public.llamadas (normalizar_telefono_e164(from_number))` y
  `... (to_number)`, y en `usuarios (normalizar_telefono_e164(telefono_whatsapp))`).
- **`pg_cron` corre en la BD `postgres`**: confirmar que el job se ejecuta en la
  base correcta (por defecto Supabase usa `postgres`). Si se usan múltiples esquemas
  o BDs, revisar `cron.database_name`.
- **Retención de logs**: la purga de 72h es de `logs`; los errores que deban
  perdurar ya viven en `feedback` (`tipo = fallo_tecnico`), que **no** se purga.

---

## 9. Cifrado a nivel de columna (pgsodium + Vault)

La migración `0008_column_encryption.sql` aplica **Transparent Column
Encryption (TCE)** de pgsodium sobre las columnas sensibles:

| Tabla | Columna | Tipo | Sensibilidad |
|---|---|---|---|
| `memoria_usuario` | `contenido` | `text NOT NULL` | Recuerdos/personalidad del adulto mayor |
| `alertas_bienestar` | `mensaje` | `text NOT NULL` | Motivo de alerta de salud/bienestar |
| `historia_vida` | `contenido` | `text` (nullable) | Narrativa biográfica |

### 9.1 Mecanismo

- `pgsodium.create_key(name := 'senioria_tce_v1', key_type := 'aead-det')`
  crea una clave **AEAD** que se guarda en **Vault**.
- `SECURITY LABEL FOR pgsodium ON COLUMN ... IS 'ENCRYPT WITH KEY ID <id>'`
  hace que pgsodium instale un trigger que **cifra al escribir** y **descifra
  al leer** de forma transparente para el rol `service_role`.
- La clave nunca viaja por las queries de la aplicación: la gestiona Vault.

### 9.2 Gestión de claves y rotación

- **Clave** `senioria_tce_v1` con `aead-det` (detached nonce), sin fecha de
  expiración automática (Vault permite `key_type` y `derived_key`; no se
  configura expiración para no romper lecturas históricas de forma abrupta).
- **Rotación**: crear una clave nueva y re-etiquetar las columnas:
  ```sql
  SELECT pgsodium.create_key(name := 'senioria_tce_v2', key_type := 'aead-det');
  -- re-cifrar filas con la clave nueva (leer con v1, escribir con v2):
  --   UPDATE ... SET col = col  NO basta; pgsodium usa la clave del label.
  ```
  El procedimiento real de rotación exige **recifrar** los datos (volcar en
  claro con la clave vieja, reinsertar bajo el label de la clave nueva) y
  después retirar la clave vieja (`SELECT vault.delete_secret(...)` o
  `pgsodium.valid_key` + revoke). **Rotar claves está fuera del arranque y
  requiere verificación en el proyecto real.** Ver también Supabase docs →
  "Managing Secrets".
- **Respaldo de la clave**: exportar la clave maestra de Vault y guardarla en
  un gestor de secretos fuera de la BD (si se pierde Vault, los datos cifrados
  son irrecuperables).

### 9.3 Verificación requerida en el proyecto Supabase real

No hay credenciales en el repo; esta migración **no se validó contra un
proyecto vivo**. Antes de aplicar en producción hay que confirmar:

1. **`pgsodium` y `vault` habilitadas** (Dashboard → Database → Extensions).
   Supabase las incluye por defecto en proyectos nuevos; en proyectos antiguos
   puede haber que habilitarlas.
2. **Datos previos en claro**: si las tablas ya tienen filas, seguir el
   procedimiento de volcado/reinserción documentado al pie de `0008`.
3. **Restricciones de TCE**:
   - No se puede indexar, ordenar, hacer `LIKE`/full-text ni `GROUP BY` sobre
     la columna cifrada sin descifrar. Hoy la app lee por `id`/`usuario_id`,
     así que **no** impacta; confirmar si se añade búsqueda por contenido.
   - Los valores cifrados ocupan más espacio (overhead AEAD + base64/bytea).
   - El descifrado es transparente para `service_role`, pero verificar que
     PostgREST devuelve el texto en claro en el módulo "Usuarios"/"Alertas".

### 9.4 Fallback si `pgsodium` NO está disponible

Si el plan/entorno no expone pgsodium, la migración 0008 **falla en el
`CREATE EXTENSION`** (a propósito, falla fuerte para que se decida el plan B).
Opciones en orden de preferencia:

1. **Cifrado en la aplicación** (recomendado como fallback): cifrar/descifrar
   en el servidor con una clave gestionada por las variables de entorno de Dokploy
   (p. ej. `libsodium`/`@noble/ciphers` XChaCha20-Poly1305) y guardar el
   ciphertext en la columna. La BD nunca ve el texto en claro.
2. **pgcrypto** (último recurso): `pgp_sym_encrypt`/`pgp_sym_decrypt` con un
   trigger `BEFORE INSERT/UPDATE`. Desventaja: la clave viaja en cada query (no
   hay aislamiento Vault) y `pgcrypto` no ofrece el mismo nivel de gestión.

Ninguno de los dos fallbacks está implementado en `0008` (solo documentado)
para no duplicar mecanismos; si se activa el fallback, crear `0009_*.sql`.

---

## 10. Borrado definitivo de usuarios (0011)

`0011_eliminar_usuario_definitivo.sql` implementa el borrado definitivo del
registro de un adulto mayor en `public.usuarios`. La RPC
`public.eliminar_usuario_definitivo(...)` es el **único punto de borrado**: no
se añaden `ON DELETE CASCADE` globales ni se modifican las políticas RLS de
`0005`. El dashboard la invoca con `service_role`, que es el único rol con
`EXECUTE`; `auth.users` y `public.contratantes` **no se tocan**.

La migración implementa en el plano de BD las mitigaciones de dos riesgos de
la revisión SecDevOps:

- **C1 — reingesta de PII:** lista de supresión de teléfonos por hash HMAC;
  el worker ya la consulta y aplica el scope temporal. La RPC exige el hash
  cuando el teléfono del usuario es normalizable a E.164 (no acepta `NULL` en
  ese caso). Quedan ventanas operativas documentadas en `SECURITY.md` §5.1
  (mapa cargado antes del borrado, tabla/pepper ausente, registros posteriores,
  teléfono no normalizable).
- **C2 — redacción de auditoría:** bloqueo de hijos + triggers de redacción
  antes/después del borrado + pasada final por `entidad_id` y por JSON +
  `SELECT ... FOR KEY SHARE` en el trigger de auditoría. Ese lock es
  incompatible con el `FOR UPDATE`/`DELETE` de la RPC, de modo que una
  inserción concurrente de auditoría espera al commit/rollback y termina
  redactada si el borrado confirmó. Cierra la ventana de MVCC de versiones
  anteriores; en `REPEATABLE READ`/`SERIALIZABLE` el INSERT puede requerir
  reintento por `serialization_failure`.

El contrato del worker (cargar la supresión antes de procesar la corrida y
aplicarla por hash + timestamp a cada *upsert*) se documenta en §10.1 y §10.2.
La política completa y los riesgos residuales (copias en Twilio/ElevenLabs,
backups/PITR, logs, retención) viven en `SECURITY.md` §5.1; **no se duplican
aquí**. El detalle operativo de grants y owner de esta migración está en §10.1 y
§10.3.

> Nota de documentación: `SECURITY.md` §5.1 contiene la política y los riesgos
> residuales de C1/C2. C1 y C2 quedan **CERRADOS CON RESIDUOS**: las
> mitigaciones de BD y del worker cubren el caso normal. C2 cierra la ventana
> concurrente con `FOR KEY SHARE`; los residuos son de aislamiento (en
> `REPEATABLE READ`/`SERIALIZABLE` el INSERT concurrente puede abortar con
> `serialization_failure`/`40001` o `deadlock_detected`/`40P01` y debe
> reintentarse) y snapshots históricos/no localizables. En C1 subsisten ventanas
> operativas (carga del mapa de supresión, worker sin pepper/tabla o sin
> `BYPASSRLS`, registros posteriores al borrado y teléfono no normalizable). El
> detalle y la aceptación requerida por el PO están en `SECURITY.md` §5.1.

### 10.1 Política de datos

| Dato | Acción de la RPC |
|---|---|
| `public.usuarios` (perfil) | `DELETE` (último paso, después de anonimizar, redactar y auditar) |
| `memoria_usuario`, `recordatorios`, `bitacora`, `alertas_bienestar`, `feedback`, `cuidadores` | `DELETE` (solo filas ligadas por `usuario_id`) |
| `historia_vida` (si existe) | `DELETE` (SQL dinámico condicional con `to_regclass`) |
| `llamadas` | Se conserva la fila: `anonimizado = true` y PII a `NULL` (por `usuario_id` o por teléfono normalizado si `usuario_id IS NULL`) |
| `whatsapp_mensajes` (si existe) | Se conserva la fila: `anonimizado = true` y PII a `NULL` (misma condición) |
| `telefonos_suprimidos` | `INSERT ... ON CONFLICT` del hash HMAC del teléfono, en la misma transacción. Si el teléfono normaliza a E.164, `p_telefono_hash` es obligatorio (`NULL` produce `SQLSTATE 22023`); solo se admite `NULL` cuando no hay normalización posible y entonces no se inserta |
| `auditoria_admin` (filas previas del usuario y de sus hijas) | Se conservan; `antes` y `despues` se redactan a `NULL` (se mantiene admin, acción, entidad, fecha e IP) |
| `auditoria_admin` (fila nueva) | `accion='eliminar'`, `antes={motivo, conteos, supresion_telefono, politica}`, `despues=NULL`; sin PII estructurada. El `motivo` es texto libre: **no debe contener PII** (la UI lo advierte; no hay validación automática). |
| `contratantes`, `auth.users` | **No se tocan** |

Campos PII que anulan los triggers `BEFORE INSERT OR UPDATE`:

- `llamadas`: `usuario_id`, `from_number`, `to_number`,
  `elevenlabs_conversation_id`.
- `whatsapp_mensajes`: `usuario_id`, `from_number`, `to_number`, `cuerpo`.

Los triggers también cubren el *upsert* del worker de sync (que **no** envía la
columna `anonimizado`): la fila conserva `anonimizado = true` y el trigger
vuelve a anular cualquier PII que el sync intente repoblar por
`twilio_call_sid`/`sid`. La anonimización es irreversible: un `UPDATE` no puede
volver a marcar la fila como no anonimizada.

#### Supresión de teléfonos (C1)

`public.telefonos_suprimidos` es una lista de supresión **sin teléfono en
claro**:

| Columna | Tipo | Nota |
|---|---|---|
| `telefono_hash` | `text PRIMARY KEY` | HMAC-SHA256 en hex minúscula (64 caracteres) del teléfono normalizado E.164. `CHECK (telefono_hash ~ '^[0-9a-f]{64}$')`. |
| `eliminado_at` | `timestamptz NOT NULL` | Se actualiza en cada supresión del mismo hash (`ON CONFLICT ... DO UPDATE`). |
| `created_at` | `timestamptz NOT NULL` | Se conserva en los *upserts* posteriores. |

- **Sin FK a `public.usuarios`**: la supresión sobrevive al `DELETE` y no
  retiene/bloquea la fila del usuario.
- **RLS habilitado sin políticas** (fail-closed). `REVOKE ALL` de `PUBLIC`,
  `anon`, `authenticated`, `admin` y `service_role`; después se concede **solo
  `SELECT` a `service_role`. El worker únicamente lee la lista. La RPC escribe
  como owner `postgres` vía `SECURITY DEFINER`, por lo que no necesita
  `INSERT`/`UPDATE`/`DELETE` para `service_role`. La migración revoca primero
  los grants de escritura de una versión anterior de `0011` (idempotencia).
- El hash se calcula con **`ANONYMIZATION_PEPPER`** (variable que añade el
  backend, no esta migración). Debe tener el **mismo valor en `web` y
  `worker`**, mínimo **32 caracteres**, y **no rotarse sin rehash** de toda la
  tabla. El valor nunca se guarda en la BD ni en el repositorio. El pepper evita
  que quien lea la tabla pueda enumerar teléfonos por fuerza bruta (el espacio
  de números mexicanos es pequeño).
- **Guarda de hash obligatorio:** si `usuarios.telefono_whatsapp` normaliza a
  E.164 y `p_telefono_hash` llega `NULL`, la RPC aborta con `SQLSTATE 22023`
  (`El teléfono del usuario es normalizable; se requiere p_telefono_hash para
  registrar la supresión`) **antes** de cualquier escritura. El backend ya
  calcula el hash en ese caso; un `NULL` indica un fallo de integración, no un
  caso degradado.
- Si `usuarios.telefono_whatsapp` **no** es normalizable a E.164, no existe
  supresión por hash posible: se permite `p_telefono_hash = NULL`, no se
  inserta supresión y la auditoría registra `supresion_telefono: false`.

**Contrato del worker (obligatorio para cerrar C1).** Antes de procesar la
corrida, el worker carga la lista de supresión y, para cada *upsert* de
`llamadas`/`whatsapp_mensajes`, calcula el hash del teléfono normalizado con el
pepper y consulta el mapa (equivalente a):

```sql
SELECT EXISTS (
  SELECT 1
  FROM public.telefonos_suprimidos
  WHERE telefono_hash = '<HASH_HMAC_SHA256>'
) AS suprimido;
```

Si el hash está suprimido y el registro es **anterior** a `eliminado_at`
(`timestamp < eliminado_at`), el worker debe persistirlo con
`anonimizado = true` y PII a `NULL` (`usuario_id` incluido). El worker comprueba
**ambos** números normalizados (`from_number` y `to_number`); si cualquiera
está suprimido, aplica la supresión. No exige que la fila esté previamente sin
ligar: si el teléfono se comparte o se reutiliza, un registro anterior al
borrado puede anonimizarse aunque el mapa de usuarios lo resolviera a otro
usuario. Es una decisión de privacidad que puede **sobre-anonimizar** historial
legítimo de un tercero; la RPC, en cambio, solo toca filas con
`usuario_id IS NULL` en la rama por teléfono. Los registros posteriores o
iguales a `eliminado_at` no se suprimen (el número puede reutilizarse). La BD
**no puede** calcular el HMAC sin el pepper; el worker ya implementa este
contrato, pero quedan ventanas residuales (mapa cargado antes del borrado,
tabla/pepper ausente, filas posteriores y teléfono no normalizable) descritas
en `SECURITY.md` §5.1.

#### Anonimización por `usuario_id` y por teléfono (C1)

La RPC anonimiza exactamente las filas que cumplen:

```sql
usuario_id = p_usuario_id
OR (
  usuario_id IS NULL
  AND (
    public.normalizar_telefono_e164(from_number)
      = public.normalizar_telefono_e164(v_telefono)
    OR public.normalizar_telefono_e164(to_number)
      = public.normalizar_telefono_e164(v_telefono)
  )
)
```

- Cubre llamadas/mensajes **no ligados** (`usuario_id IS NULL`) cuyo `from` o
  `to` pertenece al teléfono del usuario.
- **No toca** filas ligadas a **otro** usuario con el mismo teléfono.
- Los conteos devueltos usan esa misma condición.
- La migración crea `llamadas_usuario_id_idx` para la rama por `usuario_id`.
  No crea índices funcionales E.164: encarecerían cada *upsert* del worker y el
  borrado es una operación excepcional.

#### Redacción de auditoría y cierre de la carrera (C2)

La RPC:

1. Bloquea la fila del usuario con `SELECT ... FOR UPDATE` y las filas hijas
   con `PERFORM 1 FROM public.{cuidadores|feedback|alertas_bienestar}
   WHERE usuario_id = p_usuario_id FOR UPDATE;` antes de contarlas/borrarlas.
   Esto serializa actualizaciones concurrentes sobre esas entidades.
2. Captura los IDs de `cuidadores`, `feedback` y `alertas_bienestar`.
3. Borra los hijos (sus triggers `AFTER DELETE` redactan la auditoría en ese
   instante).
4. Anonimiza llamadas/WhatsApp (los triggers `BEFORE INSERT OR UPDATE` anulan
   la PII).
5. Ejecuta una **pasada final** de redacción explícita por `entidad`/
   `entidad_id` **y** por JSON:
   `antes->>'usuario_id' = p_usuario_id::text OR
    despues->>'usuario_id' = p_usuario_id::text`.
6. Inserta su fila de auditoría (sin PII) **antes** del
   `DELETE FROM public.usuarios`, que es el último paso de datos. Esa fila es
   la única excepción del trigger, y solo en `INSERT`.

Los triggers que cierran las dos ventanas de carrera son:

| Trigger | Momento | Qué hace |
|---|---|---|
| `auditoria_admin_redactar_entidad_eliminada` | `BEFORE INSERT OR UPDATE` en `auditoria_admin` | Comprueba la entidad (`usuario`, `cuidador`, `feedback`, `alerta`) y el `usuario_id` del snapshot con `SELECT ... FOR KEY SHARE`; redacta si ya no existen. La excepción `accion='eliminar' AND entidad='usuario'` aplica **solo a `TG_OP='INSERT'`**: un `UPDATE` posterior sí se redacta si el usuario ya no existe. |
| `cuidadores_redactar_auditoria` | `AFTER DELETE` en `cuidadores` | Pone `antes=NULL`, `despues=NULL` en la auditoría de ese `OLD.id::text`. |
| `feedback_redactar_auditoria` | `AFTER DELETE` en `feedback` | Ídem. |
| `alertas_bienestar_redactar_auditoria` | `AFTER DELETE` en `alertas_bienestar` | Ídem. |

Así:

- Si la auditoría del hijo se insertó **antes** de su borrado, el `AFTER DELETE`
  la redacta.
- Si se intenta insertar **durante** el borrado, el trigger adquiere
  `FOR KEY SHARE` sobre la fila hija (o sobre el usuario). Ese lock es
  incompatible con el `FOR UPDATE`/`DELETE` de la RPC: el `INSERT` **espera** al
  commit o rollback. Si la RPC confirma el borrado, `FOUND = false` y el
  snapshot se inserta ya redactado. Si la RPC revierte, la fila sigue existiendo
  y el snapshot se conserva (el borrado no ocurrió).
- La comprobación usa `FOUND`, no `NOT EXISTS`, precisamente porque
  `PERFORM ... FOR KEY SHARE` devuelve 0 filas cuando la transacción bloqueante
  confirmó el `DELETE`.
- La redacción por JSON cubre snapshots de hijos **ya borrados o reasignados
  antes** de esta migración, cuyo `entidad_id` ya no se puede descubrir por
  `usuario_id`.

El lock de auditoría se mantiene hasta el commit de la transacción que inserta
la fila. Es la contrapartida de cerrar la carrera: una transacción de auditoría
anormalmente larga puede hacer esperar al `FOR UPDATE` de la RPC. El trigger
evalúa primero el `usuario_id` del snapshot y después la entidad, replicando el
orden de locks de la RPC (usuario → hijos) para no formar un ciclo de deadlock
con su `FOR UPDATE`. En `READ COMMITTED` (default de PostgREST) el `INSERT`
concurrente espera y sigue; en `REPEATABLE READ`/`SERIALIZABLE` puede abortar
con `serialization_failure` (`SQLSTATE 40001`). Si otra transacción borra un
hijo y audita en paralelo, PostgreSQL puede detectar un ciclo de locks y
abortar una transacción con `deadlock_detected` (`SQLSTATE 40P01`); en ambos
casos el cliente debe reintentar. En ningún caso conserva el snapshot de una
fila que ya fue borrada.

Los triggers no recursan: el `BEFORE` solo modifica `NEW` (no escribe en
`auditoria_admin`); el `AFTER DELETE` actualiza `auditoria_admin`, lo que dispara
el `BEFORE UPDATE`, que a su vez solo modifica `NEW`. No se añade un
`AFTER DELETE` en `public.usuarios` (borraría o redactaría la constancia del
propio borrado).

### 10.2 Dependencias y contrato

Dependencias:

- `0001_llamadas.sql` (tabla `llamadas`).
- `0002_auditoria_admin.sql`, `0007_auditoria_entidad_admin.sql` y
  `0010_reportes_auditoria_e_indice_llamadas.sql` (tabla y `CHECK`s de
  auditoría).
- `0005_rls_politicas.sql` (rol `admin`, necesario para los `REVOKE`).
- `0006_normalizar_telefono_e164.sql` (**obligatoria**): la RPC compara
  `from_number`/`to_number` normalizados contra el teléfono del usuario para
  anonimizar filas con `usuario_id IS NULL`.
- `0009_whatsapp_mensajes.sql` es **condicional**: se detecta con
  `to_regclass('public.whatsapp_mensajes')`. Si `0009` se aplica **después** de
  `0011`, re-ejecutar `0011` para crear la columna `anonimizado`, el trigger
  de WhatsApp y los triggers de auditoría.
- Rol **`postgres`** (owner de las tablas en Supabase): la migración fija las
  funciones `SECURITY DEFINER` a ese owner y aborta explícitamente si el rol no
  existe. El rol que aplica la migración debe poder cederle el ownership.

Firma (7 parámetros; reemplaza la anterior de 5):

```sql
public.eliminar_usuario_definitivo(
  p_usuario_id        uuid,
  p_admin_id          uuid,
  p_motivo            text,
  p_confirmacion      text,
  p_telefono_hash     text,
  p_telefono_esperado text,
  p_ip                inet
) RETURNS jsonb
```

La migración hace `DROP FUNCTION IF EXISTS` de la firma antigua
`(uuid, uuid, text, text, inet)` antes de crear esta. Así no queda una sobrecarga
ejecutable que borre sin registrar la supresión. Los `REVOKE`/`GRANT` se aplican
solo a la firma nueva.

Ejemplo de invocación:

```sql
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Solicitud de eliminación del titular',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => '<HASH_HMAC_SHA256_HEX_64>',
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => '203.0.113.10'::inet
);
```

- `p_telefono_esperado` debe ser el valor **actual** de
  `usuarios.telefono_whatsapp` (la UI ya lo muestra; se compara con `btrim`).
  Si cambió entre la previsualización y la confirmación, la RPC aborta con
  `SQLSTATE P0001`.
- `p_telefono_hash` es el HMAC-SHA256 hex (minúsculas, 64 caracteres) del
  teléfono **normalizado E.164** con `ANONYMIZATION_PEPPER`. Si el teléfono
  normaliza, es **obligatorio**: `NULL` aborta con `SQLSTATE 22023`. Solo se
  admite `NULL` cuando `normalizar_telefono_e164(telefono)` devuelve `NULL`
  (no hay supresión posible).
- El hash debe calcularse con el **mismo pepper** en `web` y `worker`
  (`ANONYMIZATION_PEPPER`, mínimo 32 caracteres). No rotarlo sin rehash.

Ejemplo de cálculo (solo referencia; no modifica el worker):

```sql
-- Requiere pgcrypto habilitada en la BD de prueba:
SELECT encode(
  hmac(
    public.normalizar_telefono_e164('<TELEFONO_ACTUAL_DEL_USUARIO>'),
    '<ANONYMIZATION_PEPPER>',
    'sha256'
  ),
  'hex'
) AS hash;
```

En Node:

```js
import { createHmac } from "node:crypto";
const hash = createHmac("sha256", process.env.ANONYMIZATION_PEPPER)
  .update(normalizarTelefonoE164(telefono))
  .digest("hex");
```

Retorno (las claves de `conteos` son exactamente las de la tabla; `llamadas` y
`whatsapp_mensajes` incluyen las filas no ligadas que coinciden por teléfono):

```json
{
  "id": "00000000-0000-0000-0000-000000000000",
  "conteos": {
    "memoria": 12,
    "recordatorios": 3,
    "cuidadores": 2,
    "bitacora": 40,
    "alertas": 1,
    "feedback": 5,
    "historia_vida": 4,
    "llamadas": 18,
    "whatsapp_mensajes": 22
  }
}
```

Validaciones y errores:

- Parámetros `p_usuario_id`, `p_admin_id`, `p_motivo` y `p_confirmacion` no
  nulos; motivo con `btrim` de 5 a 500 caracteres; confirmación no vacía
  (`SQLSTATE 22023`).
- `p_telefono_esperado` nulo o vacío: `SQLSTATE 22023`.
- `p_telefono_hash` no nulo y sin cumplir `^[0-9a-f]{64}$`: `SQLSTATE 22023`.
- Teléfono del usuario normalizable y `p_telefono_hash` `NULL`: `SQLSTATE 22023`
  (`El teléfono del usuario es normalizable; se requiere p_telefono_hash para
  registrar la supresión`). La comprobación ocurre tras validar que
  `p_telefono_esperado` coincide con el teléfono actual y antes de cualquier
  escritura.
- Usuario inexistente: `SQLSTATE P0002` (`No existe el usuario con id ...`).
- Confirmación distinta de `lower(btrim(usuarios.nombre))`: `SQLSTATE P0001`
  (`La confirmación no coincide con el nombre del usuario`).
- Teléfono distinto de `btrim(usuarios.telefono_whatsapp)`: `SQLSTATE P0001`
  (`El teléfono del usuario cambió; recarga el detalle e inténtalo de nuevo.`).
- Cualquier fallo de FK, de la supresión o de la inserción de auditoría
  revierte **todo** el borrado (la RPC es una única transacción). En
  particular, `p_admin_id` debe existir en `auth.users` porque
  `auditoria_admin.admin_id` tiene FK.

> Nota de coordinación (obligatoria antes de desplegar): la firma cambió a 7
> parámetros. La Server Action ya envía `p_telefono_hash` y
> `p_telefono_esperado` (`src/actions/usuarios.ts`), y el worker ya consulta la
> supresión. Coordinar migración y despliegue en el mismo release; si queda
> desplegado un backend viejo que invoca la firma de 5 argumentos, PostgREST
> devolverá `PGRST202`. Un backend que use la firma nueva pero envíe
> `p_telefono_hash = NULL` para un teléfono normalizable recibirá `SQLSTATE
> 22023`: es intencional (no se registra un borrado sin supresión). Asimismo,
> `anonimizado` es una columna nueva en
> `llamadas`/`whatsapp_mensajes`: los contratos que lean con `select('*')` la
> reciben; `LlamadaRow` ya la declara en TypeScript. Tras aplicar la migración, si
> PostgREST no ve la firma nueva o la columna, ejecutar
> `NOTIFY pgrst, 'reload schema';` o reiniciar el servicio.
>
> La previsualización de impacto (`getUsuarioEliminarImpacto`) sigue contando
> solo por `usuario_id`; la RPC cuenta además las filas no ligadas por teléfono
> normalizado. Por eso el diálogo presenta los conteos como estimación.

**Worker y C1:** el worker ya implementa el contrato:

1. Calcula el hash del teléfono normalizado con `ANONYMIZATION_PEPPER`.
2. Carga `public.telefonos_suprimidos` con paginación keyset por
   `telefono_hash` (sin `offset`) antes de procesar la corrida.
3. Si el hash existe y el registro es anterior a `eliminado_at`, fuerza
   `anonimizado = true`, PII a `NULL` y `usuario_id = NULL`; en la rama normal
   omite `anonimizado` para no des-anonimizar una fila existente.

Quedan ventanas residuales: el mapa se carga una vez por corrida (un borrado
confirmado después de esa carga no se ve hasta el siguiente sync); si falta la
tabla/pepper o falla la lectura, el worker degrada con `suppressionEnabled =
false` y sigue sincronizando (fail-open de disponibilidad); los registros con
timestamp `>= eliminado_at` no se suprimen por diseño; y un teléfono no
normalizable no genera hash. La BD no puede calcular el HMAC sin el pepper.
Ver `SECURITY.md` §5.1.

**Owner de las funciones `SECURITY DEFINER`:** la migración fija el owner a
`postgres` de forma explícita con `ALTER FUNCTION ... OWNER TO postgres` para
las tres funciones:

- `public.eliminar_usuario_definitivo(uuid,uuid,text,text,text,text,inet)`
- `public.redactar_auditoria_entidad_eliminada()`
- `public.redactar_auditoria_hijo_eliminado()`

En Supabase, `postgres` es dueño de las tablas y, por ownership, la función no
queda sujeta a las políticas RLS de `0005`. El `ALTER` se ejecuta después de
todos los `CREATE OR REPLACE`. **Requisito de despliegue:** el rol `postgres`
debe existir y el rol que aplica la migración debe poder cederle el ownership.
Si no existe o no hay permiso, la migración **falla de forma visible**; no hay
bloque `DO` ni fallback que lo silencie. Verificar con:

```sql
SELECT p.oid::regprocedure AS firma,
       pg_get_userbyid(p.proowner) AS owner
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND p.proname IN (
    'eliminar_usuario_definitivo',
    'redactar_auditoria_entidad_eliminada',
    'redactar_auditoria_hijo_eliminado'
  )
ORDER BY 1;
-- Esperado: 3 filas con owner = postgres.
```

**Rendimiento:** `0011` crea `llamadas_usuario_id_idx (usuario_id)`. La RPC
filtra/actualiza por esa columna y el `DELETE` del usuario comprueba la FK. El
`CREATE INDEX` de la migración (sin `CONCURRENTLY`) toma un lock de escritura
breve sobre `llamadas`; aplicar en ventana de baja carga si la tabla es grande.
Si se prefiere evitar el lock, crear el índice antes de aplicar `0011` con
`CONCURRENTLY` (fuera de una transacción); luego la migración lo detecta con
`IF NOT EXISTS`.

No se crean índices funcionales sobre `normalizar_telefono_e164(from/to)`: el
borrado es una operación excepcional y esos índices encarecerían cada *upsert*
del worker. La rama por teléfono solo recorre filas con `usuario_id IS NULL`.

### 10.3 Verificación manual (Supabase SQL Editor)

Sustituir los placeholders `<UUID_...>` / `<ID_...>` por valores reales. Los
pasos 1–5 se ejecutan **antes** del borrado real (el usuario debe existir); el
Paso 6 es el borrado real y se ejecuta sobre un usuario sintético de staging.
Ejecutar como `postgres` (SQL Editor) o `service_role`: el rol `admin` solo
tiene lectura sobre `llamadas`/`whatsapp_mensajes` y no puede hacer los INSERT
de prueba.

#### Paso 1 — Preparar filas de prueba y capturar conteos/IDs

Usar un usuario **sintético** de staging. Antes del borrado, insertar una
llamada y (si `0009` existe) un mensaje **no ligados** (`usuario_id = NULL`)
cuyo `from`/`to` sea el teléfono actual del usuario. Esto permite verificar C1
(anonimización por teléfono, no solo por `usuario_id`).

```sql
-- 1a. Fila de llamada NO ligada, con el teléfono del usuario en from_number.
INSERT INTO public.llamadas (
  twilio_call_sid, usuario_id, from_number, to_number,
  direccion, estado, fecha_inicio
) VALUES (
  'TEST-C1-LLAMADA-NO-LIGADA', NULL,
  '<TELEFONO_ACTUAL_DEL_USUARIO>', '+525500000099',
  'entrante', 'completed', now()
);

-- 1b. Solo si 0009 está aplicada: mensaje NO ligado con el teléfono en to_number.
INSERT INTO public.whatsapp_mensajes (
  sid, usuario_id, from_number, to_number, direccion, cuerpo, estado, fecha_envio
) VALUES (
  'TEST-C1-WA-NO-LIGADO', NULL,
  '+525500000099', '<TELEFONO_ACTUAL_DEL_USUARIO>',
  'entrante', 'contenido sensible de prueba', 'received', now()
);
```

Conteos con la **misma condición** que usa la RPC (los de `llamadas` y
`whatsapp_mensajes` deben incluir las filas no ligadas):

```sql
WITH p AS (
  SELECT '<UUID_USUARIO>'::uuid AS uid,
         '<TELEFONO_ACTUAL_DEL_USUARIO>'::text AS tel
)
SELECT
  (SELECT count(*) FROM public.memoria_usuario   WHERE usuario_id = p.uid) AS memoria,
  (SELECT count(*) FROM public.recordatorios     WHERE usuario_id = p.uid) AS recordatorios,
  (SELECT count(*) FROM public.cuidadores        WHERE usuario_id = p.uid) AS cuidadores,
  (SELECT count(*) FROM public.bitacora          WHERE usuario_id = p.uid) AS bitacora,
  (SELECT count(*) FROM public.alertas_bienestar WHERE usuario_id = p.uid) AS alertas,
  (SELECT count(*) FROM public.feedback          WHERE usuario_id = p.uid) AS feedback,
  (SELECT count(*)
     FROM public.llamadas l, p
    WHERE l.usuario_id = p.uid
       OR (
            l.usuario_id IS NULL
            AND (
              public.normalizar_telefono_e164(l.from_number)
                = public.normalizar_telefono_e164(p.tel)
              OR public.normalizar_telefono_e164(l.to_number)
                = public.normalizar_telefono_e164(p.tel)
            )
          )) AS llamadas
FROM p;

-- Solo si 0009 está aplicada (misma condición, por teléfono):
SELECT count(*) AS whatsapp_mensajes
FROM public.whatsapp_mensajes w,
     (SELECT '<TELEFONO_ACTUAL_DEL_USUARIO>'::text AS tel) p
WHERE w.usuario_id = '<UUID_USUARIO>'::uuid
   OR (
        w.usuario_id IS NULL
        AND (
          public.normalizar_telefono_e164(w.from_number)
            = public.normalizar_telefono_e164(p.tel)
          OR public.normalizar_telefono_e164(w.to_number)
            = public.normalizar_telefono_e164(p.tel)
        )
      );

-- `historia_vida` si existe en el esquema base:
SELECT count(*) AS historia_vida
FROM public.historia_vida
WHERE usuario_id = '<UUID_USUARIO>'::uuid;
```

Capturar IDs para comparar después:

```sql
SELECT array_agg(id) AS llamadas_ligadas_ids
FROM public.llamadas
WHERE usuario_id = '<UUID_USUARIO>'::uuid;

SELECT id AS llamada_no_ligada_id
FROM public.llamadas
WHERE twilio_call_sid = 'TEST-C1-LLAMADA-NO-LIGADA';

SELECT id AS whatsapp_no_ligado_id
FROM public.whatsapp_mensajes
WHERE sid = 'TEST-C1-WA-NO-LIGADO';  -- solo si 0009

SELECT array_agg(id) AS cuidadores_ids
FROM public.cuidadores
WHERE usuario_id = '<UUID_USUARIO>'::uuid;

SELECT array_agg(id) AS feedback_ids
FROM public.feedback
WHERE usuario_id = '<UUID_USUARIO>'::uuid;

SELECT array_agg(id) AS alertas_ids
FROM public.alertas_bienestar
WHERE usuario_id = '<UUID_USUARIO>'::uuid;
```

Guarda los conteos y los IDs: el retorno de la RPC debe coincidir con los
conteos y las filas de prueba deben quedar anonimizadas. Usa los IDs devueltos
para sustituir los placeholders `<ID_LLAMADA_1>`, `<ID_WA_1>`,
`<ID_CUIDADOR>`, `<ID_FEEDBACK>` y `<ID_ALERTA>` de los pasos siguientes.

#### Paso 2 — Verificar columnas, tabla de supresión, triggers y grants

```sql
-- Columnas de anonimización.
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND column_name = 'anonimizado'
  AND table_name IN ('llamadas', 'whatsapp_mensajes');
-- Esperado: llamadas siempre; whatsapp_mensajes solo si 0009 está aplicada.
-- En ambos casos: boolean, NOT NULL, default false (si la columna ya existía
-- con otro esquema, ADD COLUMN IF NOT EXISTS no la corrige: revisar).

-- Tabla de supresión: estructura, RLS activo y SIN políticas.
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'telefonos_suprimidos'
ORDER BY ordinal_position;
-- Esperado: telefono_hash (text, NOT NULL), eliminado_at, created_at.

SELECT relrowsecurity AS rls_activo
FROM pg_class
WHERE oid = 'public.telefonos_suprimidos'::regclass;
-- Esperado: t.

SELECT count(*) AS politicas
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename = 'telefonos_suprimidos';
-- Esperado: 0 (fail-closed).

SELECT
  has_table_privilege('anon',          'public.telefonos_suprimidos', 'SELECT') AS anon_select,
  has_table_privilege('authenticated', 'public.telefonos_suprimidos', 'SELECT') AS authenticated_select,
  has_table_privilege('admin',         'public.telefonos_suprimidos', 'SELECT') AS admin_select,
  has_table_privilege('service_role',  'public.telefonos_suprimidos', 'SELECT') AS service_role_select,
  has_table_privilege('service_role',  'public.telefonos_suprimidos', 'INSERT') AS service_role_insert,
  has_table_privilege('service_role',  'public.telefonos_suprimidos', 'UPDATE') AS service_role_update,
  has_table_privilege('service_role',  'public.telefonos_suprimidos', 'DELETE') AS service_role_delete;
-- Esperado: f, f, f, t, f, f, f (service_role solo lee; escribe la RPC).

-- service_role debe hacer bypass de RLS; si no, el SELECT devuelve 0 filas
-- aunque el grant sea correcto y el worker creería que no hay supresiones.
SELECT rolbypassrls
FROM pg_roles
WHERE rolname = 'service_role';
-- Esperado: t (comportamiento estándar de Supabase).

-- El owner de la tabla debe ser postgres para que la RPC SECURITY DEFINER
-- inserte/actualice con privilegios de ownership (sin depender de los grants).
SELECT pg_get_userbyid(relowner) AS owner
FROM pg_class
WHERE oid = 'public.telefonos_suprimidos'::regclass;
-- Esperado: postgres.

-- Triggers de anonimización y de redacción de auditoría.
SELECT c.relname AS tabla, t.tgname AS trigger_name
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND t.tgname IN (
    'llamadas_anonimizar',
    'whatsapp_mensajes_anonimizar',
    'auditoria_admin_redactar_entidad_eliminada',
    'cuidadores_redactar_auditoria',
    'feedback_redactar_auditoria',
    'alertas_bienestar_redactar_auditoria'
  )
  AND NOT t.tgisinternal
ORDER BY 1, 2;
-- Esperado: llamadas_anonimizar siempre; el resto según tablas aplicadas.

-- Firma vigente: debe existir SOLO la de 7 parámetros.
SELECT p.oid::regprocedure AS firma
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'eliminar_usuario_definitivo';

-- La sobrecarga antigua de 5 parámetros no debe existir.
SELECT to_regprocedure(
  'public.eliminar_usuario_definitivo(uuid,uuid,text,text,inet)'
) IS NULL AS firma_antigua_ausente;
-- Esperado: t.

-- Privilegios de la firma nueva (esperado: f, f, f, t).
-- PUBLIC se revoca en la migración; para inspeccionar su ACL usa `proacl`.
SELECT
  has_function_privilege('anon',          'public.eliminar_usuario_definitivo(uuid,uuid,text,text,text,text,inet)', 'EXECUTE') AS anon,
  has_function_privilege('authenticated', 'public.eliminar_usuario_definitivo(uuid,uuid,text,text,text,text,inet)', 'EXECUTE') AS authenticated,
  has_function_privilege('admin',         'public.eliminar_usuario_definitivo(uuid,uuid,text,text,text,text,inet)', 'EXECUTE') AS admin,
  has_function_privilege('service_role',  'public.eliminar_usuario_definitivo(uuid,uuid,text,text,text,text,inet)', 'EXECUTE') AS service_role;

-- Owner esperado: postgres en las tres funciones SECURITY DEFINER.
SELECT p.oid::regprocedure AS firma,
       pg_get_userbyid(p.proowner) AS owner
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND p.proname IN (
    'eliminar_usuario_definitivo',
    'redactar_auditoria_entidad_eliminada',
    'redactar_auditoria_hijo_eliminado'
  )
ORDER BY 1;
```

#### Paso 3 — Probar triggers de anonimización y redacción (C1/C2)

**3a. Trigger de anonimización + upsert estilo worker:**

```sql
-- INSERT con anonimizado=true: el trigger debe anular la PII.
INSERT INTO public.llamadas (
  twilio_call_sid, usuario_id, from_number, to_number,
  elevenlabs_conversation_id, anonimizado
) VALUES (
  'TEST-ANON-LLAMADA-001', '<UUID_USUARIO>'::uuid,
  '+525512345678', '+525598765432', 'conv-test', true
);

SELECT twilio_call_sid, usuario_id, from_number, to_number,
       elevenlabs_conversation_id, anonimizado
FROM public.llamadas
WHERE twilio_call_sid = 'TEST-ANON-LLAMADA-001';
-- Esperado: usuario_id/from/to/elevenlabs = NULL, anonimizado = true.

-- Simular el upsert del worker: NO envía anonimizado.
-- La fila ya anonimizada no debe recuperar la PII.
INSERT INTO public.llamadas (
  twilio_call_sid, usuario_id, from_number, to_number,
  elevenlabs_conversation_id
) VALUES (
  'TEST-ANON-LLAMADA-001', '<UUID_USUARIO>'::uuid,
  '+525500000001', '+525500000002', 'conv-test-2'
)
ON CONFLICT (twilio_call_sid) DO UPDATE
SET usuario_id = EXCLUDED.usuario_id,
    from_number = EXCLUDED.from_number,
    to_number = EXCLUDED.to_number,
    elevenlabs_conversation_id = EXCLUDED.elevenlabs_conversation_id;

SELECT twilio_call_sid, usuario_id, from_number, to_number,
       elevenlabs_conversation_id, anonimizado
FROM public.llamadas
WHERE twilio_call_sid = 'TEST-ANON-LLAMADA-001';
-- Esperado: PII NULL y anonimizado = true (el trigger ganó al upsert).

DELETE FROM public.llamadas WHERE twilio_call_sid = 'TEST-ANON-LLAMADA-001';
```

Si `whatsapp_mensajes` existe, repetir el mismo patrón con `sid`,
`from_number`, `to_number` y `cuerpo`:

```sql
INSERT INTO public.whatsapp_mensajes (
  sid, usuario_id, from_number, to_number, cuerpo, anonimizado
) VALUES (
  'TEST-ANON-WA-001', '<UUID_USUARIO>'::uuid,
  '+525512345678', '+525598765432', 'contenido sensible', true
);

INSERT INTO public.whatsapp_mensajes (
  sid, usuario_id, from_number, to_number, cuerpo
) VALUES (
  'TEST-ANON-WA-001', '<UUID_USUARIO>'::uuid,
  '+525500000003', '+525500000004', 'contenido nuevo'
)
ON CONFLICT (sid) DO UPDATE
SET usuario_id = EXCLUDED.usuario_id,
    from_number = EXCLUDED.from_number,
    to_number = EXCLUDED.to_number,
    cuerpo = EXCLUDED.cuerpo;

SELECT sid, usuario_id, from_number, to_number, cuerpo, anonimizado
FROM public.whatsapp_mensajes
WHERE sid = 'TEST-ANON-WA-001';
-- Esperado: PII NULL y anonimizado = true.

DELETE FROM public.whatsapp_mensajes WHERE sid = 'TEST-ANON-WA-001';
```

**3b. BEFORE INSERT de auditoría (hijo ya borrado antes de la RPC):**

```sql
-- entidad_id inexistente => el trigger debe redactar en el INSERT.
INSERT INTO public.auditoria_admin (
  admin_id, accion, entidad, entidad_id, antes, despues
) VALUES (
  '<UUID_ADMIN_AUTH>'::uuid,
  'editar',
  'cuidador',
  '00000000-0000-0000-0000-0000000000aa',
  jsonb_build_object(
    'nombre', 'PII de prueba',
    'usuario_id', '<UUID_USUARIO>'
  ),
  NULL
)
RETURNING antes, despues;
-- Esperado: antes = NULL, despues = NULL.
```

**3c. AFTER DELETE de auditoría (hijo existente que se borra):**

Crear un cuidador temporal, insertar su auditoría con PII y borrarlo. El
trigger `AFTER DELETE` debe redactar la auditoría en ese instante.

```sql
INSERT INTO public.cuidadores (nombre, telefono_whatsapp, usuario_id)
VALUES ('Cuidador temporal C2', '+525500000098', '<UUID_USUARIO>'::uuid)
RETURNING id;  -- guardar como <ID_CUIDADOR_TEMP>

INSERT INTO public.auditoria_admin (
  admin_id, accion, entidad, entidad_id, antes, despues
) VALUES (
  '<UUID_ADMIN_AUTH>'::uuid,
  'editar',
  'cuidador',
  '<ID_CUIDADOR_TEMP>',
  jsonb_build_object(
    'nombre', 'PII temporal',
    'telefono_whatsapp', '+525500000098',
    'usuario_id', '<UUID_USUARIO>'
  ),
  NULL
);

DELETE FROM public.cuidadores WHERE id = '<ID_CUIDADOR_TEMP>'::uuid;

SELECT antes, despues
FROM public.auditoria_admin
WHERE entidad = 'cuidador'
  AND entidad_id = '<ID_CUIDADOR_TEMP>';
-- Esperado: antes = NULL, despues = NULL (lo redactó el AFTER DELETE).

-- Repetir el patrón para feedback y alertas_bienestar:
--   INSERT INTO public.feedback (usuario_id, contenido) VALUES (...);
--   INSERT INTO public.alertas_bienestar (usuario_id, mensaje) VALUES (...);
--   INSERT en auditoria_admin + DELETE del hijo + SELECT de verificación.
```

**3d. Concurrencia de auditoría con `FOR KEY SHARE` (ventana C2):**

Requiere **dos conexiones independientes** (dos terminales `psql`, o dos
pestañas del SQL Editor que mantengan sesiones distintas). Si el editor no
mantiene abierta una transacción `BEGIN` sin `COMMIT`, usar `psql`.

Preparar un cuidador temporal (conexión de setup, autocommit):

```sql
INSERT INTO public.cuidadores (nombre, telefono_whatsapp, usuario_id)
VALUES ('Cuidador concurrencia C2', '+525500000097', '<UUID_USUARIO>'::uuid)
RETURNING id;  -- guardar como <ID_CUIDADOR_CONC>
```

**Sesión 1** — borra el hijo y deja la transacción abierta:

```sql
BEGIN;
DELETE FROM public.cuidadores
WHERE id = '<ID_CUIDADOR_CONC>'::uuid;
-- NO ejecutar COMMIT todavía. El DELETE mantiene el lock de la fila y el
-- trigger BEFORE INSERT de auditoría de la otra sesión debe esperar.
```

**Sesión 2** — inserta la auditoría con PII; debe quedar bloqueada:

```sql
INSERT INTO public.auditoria_admin (
  admin_id, accion, entidad, entidad_id, antes, despues
) VALUES (
  '<UUID_ADMIN_AUTH>'::uuid,
  'editar',
  'cuidador',
  '<ID_CUIDADOR_CONC>',
  jsonb_build_object(
    'nombre', 'PII concurrente',
    'usuario_id', '<UUID_USUARIO>'
  ),
  NULL
)
RETURNING antes, despues;
```

La sentencia **no debe terminar** mientras la sesión 1 no confirme o revierta.
En una tercera conexión se puede comprobar la espera:

```sql
SELECT pid, wait_event_type, wait_event, state, query
FROM pg_stat_activity
WHERE query ILIKE '%INSERT INTO public.auditoria_admin%'
  AND state <> 'idle';
-- Esperado: wait_event_type = 'Lock' (la sentencia está esperando el lock).
```

**Sesión 1** — confirmar el borrado:

```sql
COMMIT;
```

Al desbloquearse, la sesión 2 debe devolver `antes = NULL, despues = NULL`
porque el `PERFORM ... FOR KEY SHARE` ya no encuentra la fila (`FOUND = false`).
Verificar:

```sql
SELECT entidad_id, antes, despues
FROM public.auditoria_admin
WHERE entidad = 'cuidador'
  AND entidad_id = '<ID_CUIDADOR_CONC>';
-- Esperado: antes = NULL, despues = NULL (redactado tras esperar el DELETE).
```

Variante de control: si la sesión 1 ejecuta `ROLLBACK` en lugar de `COMMIT`, la
sesión 2 se desbloquea y **conserva** el snapshot, porque el cuidador sigue
existiendo (el borrado no ocurrió). Limpiar después el cuidador y su auditoría
de prueba.

Limpieza:

```sql
DELETE FROM public.auditoria_admin
WHERE entidad = 'cuidador'
  AND entidad_id = '<ID_CUIDADOR_CONC>';

DELETE FROM public.cuidadores
WHERE id = '<ID_CUIDADOR_CONC>'::uuid;  -- si la variante ROLLBACK lo conservó
```

> Si no es posible abrir dos sesiones concurrentes en el entorno, este
> procedimiento queda documentado como prueba manual obligatoria en staging. La
> garantía es estructural: el `FOR KEY SHARE` del trigger es incompatible con el
> `FOR UPDATE`/`DELETE` de la RPC; no depende de un temporizador.

#### Paso 4 — Casos de error (firma de 7 parámetros)

Ejecutar cada bloque por separado: SQL Editor se detiene en el primer error.

```sql
-- Usuario inexistente: ERROR esperado P0002.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '00000000-0000-0000-0000-000000000000'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => 'Nombre de prueba',
  p_telefono_hash     => NULL,
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);

-- Confirmación incorrecta: ERROR esperado P0001.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => '__NO_COINCIDE__',
  p_telefono_hash     => NULL,
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);

-- Teléfono distinto del actual: ERROR P0001 con el mensaje
-- "El teléfono del usuario cambió; recarga el detalle e inténtalo de nuevo."
-- Se envía un hash válido para comprobar que NO se registra la supresión.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => repeat('c', 64),
  p_telefono_esperado => '+525500000000',
  p_ip                => NULL
);

SELECT count(*) AS supresion_telefono_obsoleto
FROM public.telefonos_suprimidos
WHERE telefono_hash = repeat('c', 64);
-- Esperado: 0 (la validación abortó antes del INSERT).
-- Si el hash ya existía de una prueba anterior, usar otro hash de 64 hex.

-- Teléfono esperado vacío: ERROR esperado 22023.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => NULL,
  p_telefono_esperado => '   ',
  p_ip                => NULL
);

-- Hash con formato inválido: ERROR esperado 22023.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => 'xyz',
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);

-- Guarda de hash obligatorio. Solo aplica si el teléfono actual normaliza:
SELECT public.normalizar_telefono_e164('<TELEFONO_ACTUAL_DEL_USUARIO>')
       IS NOT NULL AS telefono_normalizable;
-- Esperado: t para ejecutar la llamada siguiente.

-- ERROR esperado 22023:
-- "El teléfono del usuario es normalizable; se requiere p_telefono_hash
--  para registrar la supresión".
-- No debe insertarse ninguna fila en telefonos_suprimidos ni modificarse datos.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Motivo de prueba válido',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => NULL,
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);
```

#### Paso 5 — Probar atomicidad (rollback total)

Este paso debe ejecutarse **antes** del borrado real (el usuario debe existir).

```sql
-- 5a. Elegir un UUID que NO exista en auth.users (la FK de auditoría fallará).
SELECT count(*) FROM auth.users
WHERE id = '00000000-0000-0000-0000-000000000001'::uuid;
-- Esperado: 0. Si no lo es, usar otro UUID.

-- 5b. Verificar que el hash de prueba no existe antes.
SELECT count(*) AS supresion_previa
FROM public.telefonos_suprimidos
WHERE telefono_hash = repeat('b', 64);
-- Esperado: 0 (si no, usar otro hash de 64 hex).

-- 5c. Llamar a la RPC con admin inexistente y un hash de prueba válido.
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '00000000-0000-0000-0000-000000000001'::uuid,
  p_motivo            => 'Prueba de atomicidad',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => repeat('b', 64),
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);
-- ERROR esperado: violación de FK en auditoria_admin.admin_id.

-- 5d. Todo debe seguir intacto (rollback), incluida la supresión.
SELECT count(*) FROM public.usuarios WHERE id = '<UUID_USUARIO>'::uuid;
-- Esperado: 1.

SELECT count(*) AS supresion_tras_rollback
FROM public.telefonos_suprimidos
WHERE telefono_hash = repeat('b', 64);
-- Esperado: 0.

SELECT count(*) AS llamadas_anonimizadas
FROM public.llamadas l,
     (SELECT '<TELEFONO_ACTUAL_DEL_USUARIO>'::text AS tel) p
WHERE (
        l.usuario_id = '<UUID_USUARIO>'::uuid
        OR (
             l.usuario_id IS NULL
             AND (
               public.normalizar_telefono_e164(l.from_number)
                 = public.normalizar_telefono_e164(p.tel)
               OR public.normalizar_telefono_e164(l.to_number)
                 = public.normalizar_telefono_e164(p.tel)
             )
           )
      )
  AND l.anonimizado = true;
-- Esperado: 0 (nada se anonimizó).

SELECT count(*) AS auditoria_eliminar
FROM public.auditoria_admin
WHERE entidad = 'usuario'
  AND entidad_id = '<UUID_USUARIO>'
  AND accion = 'eliminar';
-- Esperado: 0.
```

#### Paso 6 — Borrado real y comprobaciones posteriores

Calcular el hash del teléfono normalizado con `ANONYMIZATION_PEPPER` (ver §10.2)
y sustituirlo en `p_telefono_hash`:

```sql
SELECT public.eliminar_usuario_definitivo(
  p_usuario_id        => '<UUID_USUARIO>'::uuid,
  p_admin_id          => '<UUID_ADMIN_AUTH>'::uuid,
  p_motivo            => 'Solicitud de eliminación del titular',
  p_confirmacion      => '<NOMBRE_EXACTO_DEL_USUARIO>',
  p_telefono_hash     => '<HASH_HMAC_SHA256_HEX_64>',
  p_telefono_esperado => '<TELEFONO_ACTUAL_DEL_USUARIO>',
  p_ip                => NULL
);
-- Esperado: jsonb { id, conteos } con los conteos del Paso 1.
```

```sql
-- Perfil eliminado.
SELECT count(*) AS usuario_restante
FROM public.usuarios
WHERE id = '<UUID_USUARIO>'::uuid;
-- Esperado: 0.

-- El historial se conserva, pero ya no ligado al usuario.
SELECT count(*) AS llamadas_del_usuario
FROM public.llamadas
WHERE usuario_id = '<UUID_USUARIO>'::uuid;
-- Esperado: 0 (usuario_id quedó NULL).

-- Filas ligadas capturadas en el Paso 1.
SELECT id, usuario_id, from_number, to_number,
       elevenlabs_conversation_id, anonimizado
FROM public.llamadas
WHERE id = ANY ('{<ID_LLAMADA_1>,<ID_LLAMADA_2>}'::uuid[]);
-- Esperado: filas conservadas, PII NULL, anonimizado = true.

-- C1: fila NO ligada con el teléfono del usuario.
SELECT id, usuario_id, from_number, to_number, anonimizado
FROM public.llamadas
WHERE twilio_call_sid = 'TEST-C1-LLAMADA-NO-LIGADA';
-- Esperado: fila conservada, usuario_id/from/to NULL, anonimizado = true.

-- Solo si 0009 está aplicada: fila ligada y fila NO ligada.
SELECT id, usuario_id, from_number, to_number, cuerpo, anonimizado
FROM public.whatsapp_mensajes
WHERE id = ANY ('{<ID_WA_1>,<ID_WA_2>}'::uuid[])
   OR sid = 'TEST-C1-WA-NO-LIGADO';
-- Esperado: filas conservadas, PII NULL, anonimizado = true.
```

Supresión (C1):

```sql
SELECT telefono_hash, eliminado_at, created_at
FROM public.telefonos_suprimidos
WHERE telefono_hash = '<HASH_HMAC_SHA256_HEX_64>';
-- Esperado: 1 fila; ninguna columna contiene el teléfono en claro.

-- Decisión que debe tomar el worker antes de reingestar:
SELECT EXISTS (
  SELECT 1
  FROM public.telefonos_suprimidos
  WHERE telefono_hash = '<HASH_HMAC_SHA256_HEX_64>'
) AS telefono_suprimido;
-- Esperado: t. Si es t, el worker debe forzar anonimizado=true (o no persistir PII).
```

Auditoría (C2):

```sql
SELECT accion, entidad, entidad_id, antes, despues, ip, created_at
FROM public.auditoria_admin
WHERE entidad = 'usuario'
  AND entidad_id = '<UUID_USUARIO>'
ORDER BY created_at DESC;
-- La fila más reciente: accion='eliminar', despues=NULL,
-- antes = { motivo, conteos, supresion_telefono, politica } sin PII.
-- Las filas anteriores del usuario: antes y despues NULL (redactadas).

SELECT count(*) AS snapshots_sin_redactar
FROM public.auditoria_admin
WHERE (
        entidad_id IN ('<UUID_USUARIO>', '<ID_CUIDADOR>', '<ID_FEEDBACK>', '<ID_ALERTA>')
        OR antes->>'usuario_id' = '<UUID_USUARIO>'
        OR despues->>'usuario_id' = '<UUID_USUARIO>'
      )
  AND (antes IS NOT NULL OR despues IS NOT NULL)
  AND NOT (
        entidad = 'usuario'
        AND accion = 'eliminar'
        AND entidad_id = '<UUID_USUARIO>'
      );
-- Esperado: 0 (ni por entidad_id ni por usuario_id en el JSON).

-- C2 después del borrado: una auditoría nueva de un hijo ya inexistente
-- debe redactarse en el INSERT (BEFORE INSERT).
INSERT INTO public.auditoria_admin (
  admin_id, accion, entidad, entidad_id, antes, despues
) VALUES (
  '<UUID_ADMIN_AUTH>'::uuid,
  'editar',
  'feedback',
  '00000000-0000-0000-0000-0000000000bb',
  jsonb_build_object(
    'contenido', 'PII de prueba posterior',
    'usuario_id', '<UUID_USUARIO>'
  ),
  NULL
)
RETURNING antes, despues;
-- Esperado: antes = NULL, despues = NULL.

-- La constancia del borrado se preserva (excepción del trigger).
SELECT entidad, accion, entidad_id, antes, despues
FROM public.auditoria_admin
WHERE entidad = 'usuario'
  AND accion = 'eliminar'
  AND entidad_id = '<UUID_USUARIO>'
ORDER BY created_at DESC
LIMIT 1;
-- Esperado: antes no NULL (motivo/conteos), despues NULL.

-- La excepción es solo para INSERT: un UPDATE posterior de la constancia
-- (con el usuario ya inexistente) debe redactarla. Se ejecuta en una
-- transacción con ROLLBACK para no destruir la evidencia de la prueba.
BEGIN;
UPDATE public.auditoria_admin
   SET antes = antes || jsonb_build_object('pii_de_prueba', 'x')
 WHERE entidad = 'usuario'
   AND accion = 'eliminar'
   AND entidad_id = '<UUID_USUARIO>'
RETURNING antes, despues;
-- Esperado: antes = NULL, despues = NULL (el BEFORE UPDATE lo redactó).
ROLLBACK;
```

> Nota C1: el worker ya consulta `telefonos_suprimidos`; una fila nueva con el
> teléfono suprimido y timestamp anterior al borrado debe nacer
> `anonimizado = true`. Los triggers solo actúan cuando la bandera ya es
> `true`, por lo que la ventana entre la carga del mapa y el upsert, la
> ausencia de pepper/tabla y los registros posteriores al borrado siguen siendo
> riesgos residuales documentados en `SECURITY.md` §5.1.

#### Paso 7 — Idempotencia

Re-ejecutar `0011_eliminar_usuario_definitivo.sql` (o `supabase db push`) una
segunda vez. Debe completar sin errores: la tabla usa `IF NOT EXISTS`, las
funciones se reemplazan, el `DROP FUNCTION IF EXISTS` no falla si la firma
antigua ya no existe, los triggers se sueltan/re-crean, los `REVOKE` retiran
cualquier escritura previa de `service_role` sobre `telefonos_suprimidos` y los
`ALTER FUNCTION ... OWNER TO postgres` se re-aplican.

Verificar después de la re-ejecución (repetir también las consultas de grants y
owner del Paso 2):

```sql
-- Solo debe existir la firma de 7 parámetros.
SELECT p.oid::regprocedure AS firma
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'eliminar_usuario_definitivo';
-- Esperado: 1 fila.

SELECT to_regprocedure(
  'public.eliminar_usuario_definitivo(uuid,uuid,text,text,inet)'
) IS NULL AS firma_antigua_ausente;
-- Esperado: t.

-- La supresión y las filas anonimizadas se conservan.
SELECT count(*) FROM public.telefonos_suprimidos
WHERE telefono_hash = '<HASH_HMAC_SHA256_HEX_64>';
-- Esperado: 1.

SELECT count(*) FROM public.llamadas
WHERE twilio_call_sid = 'TEST-C1-LLAMADA-NO-LIGADA'
  AND anonimizado = true;
-- Esperado: 1.
```

Si `0009` se aplicó **después** de `0011`, esta re-ejecución es la que instala
la columna `anonimizado`, el trigger de WhatsApp y los triggers de auditoría
sobre las tablas nuevas.

#### Paso 8 — Limpieza de datos de prueba

```sql
DELETE FROM public.llamadas
WHERE twilio_call_sid IN ('TEST-C1-LLAMADA-NO-LIGADA', 'TEST-ANON-LLAMADA-001');

-- Solo si 0009 está aplicada:
DELETE FROM public.whatsapp_mensajes
WHERE sid IN ('TEST-C1-WA-NO-LIGADO', 'TEST-ANON-WA-001');

DELETE FROM public.auditoria_admin
WHERE entidad_id IN (
  '00000000-0000-0000-0000-0000000000aa',
  '00000000-0000-0000-0000-0000000000bb',
  '<ID_CUIDADOR_TEMP>',
  '<ID_CUIDADOR_CONC>'
);

-- Por si la prueba de concurrencia (3d) no llegó a limpiar su cuidador:
DELETE FROM public.cuidadores
WHERE id = '<ID_CUIDADOR_CONC>'::uuid;
```

No borrar la fila de auditoría del borrado real si se quiere conservar la
evidencia de la prueba.
