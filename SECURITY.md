# SECURITY.md — Seguridad y cumplimiento LFPDPPP

> Dashboard de administración **Senior-IA** (adultos mayores, México).
> Este documento describe la postura de seguridad, el tratamiento de datos
> personales conforme a la **LFPDPPP** (Ley Federal de Protección de Datos
> Personales en Posesión de los Particulares) y el plan de respuesta. Es la
> fuente de referencia para auditoría y para el equipo de operación.

---

## 1. Modelo de amenazas y superficie de ataque

| Activo | Riesgo principal | Mitigación |
|---|---|---|
| Credenciales de admin | Credential stuffing / brute force | Rate limiting + lockout, MFA TOTP, contraseña ≥12, signup off |
| PII de adultos mayores | Exposición / acceso indebido | Acceso server-side only (service role), RLS fail-closed, cifrado de columnas sensibles |
| Secretos (Twilio, ElevenLabs, Supabase) | Fuga en logs o bundle | Nunca en cliente; redacción de logs; solo variables server-side |
| Integridad de datos | IDOR / acciones no autorizadas | `requireAdmin()` en cada acción, validación `zod`, auditoría de escritura |
| Cancelación / borrado definitivo | PII residual en historial, backups o procesadores | RPC transaccional + anonimización + auditoría redactada (0011); riesgos residuales en §5.1 |
| Transporte | MITM / clickjacking / XSS | HTTPS, HSTS, CSP con nonce, `X-Frame-Options: DENY` |
| Sesión | Secuestro | Cookies HttpOnly/Secure/SameSite, refresh tokens rotativos, logout global |

El navegador **solo** habla con el servidor Next.js. No se expone ninguna
`anon` key ni cliente Supabase al navegador.

> **Dominio (migración a Dokploy)**: el dashboard se despliega en Dokploy bajo
> dominio propio. HSTS se emite con `max-age=63072000; includeSubDomains` (sin
> `preload` hasta registrar el dominio en hstspreload.org; si se usara un
> dominio genérico compartido, quitar `includeSubDomains`). Cookies **host-only**
> (`COOKIE_DOMAIN` vacío, `COOKIE_SECURE=true`). Agregar el hostname público
> real del servicio `web` en `allowedOrigins`. Ver `next.config.mjs`,
> `CLAUDE.md` §4 y ADR-028 en `MEMORIA.md`.

---

## 2. Aviso de privacidad (resumen LFPDPPP)

Senior-IA es el **responsable** del tratamiento de los datos personales de los
adultos mayores (usuarios) y de sus cuidadores/contratantes. Los datos se
tratan con las siguientes finalidades:

1. **Necesarias**: operación del servicio de acompañamiento por voz/WhatsApp
   (nombre, teléfono, recordatorios, memoria, alertas de bienestar).
2. **De administración**: gestión del dashboard por personal autorizado
   (consultas, resolución de quejas/alertas, edición de registros).

Derechos ARCO (Acceso, Rectificación, Cancelación, Oposición) del titular:
- **Acceso/Rectificación**: vía el módulo de usuarios del dashboard.
- **Cancelación**: dos vías:
  1. **Baja lógica** (`activo=false`): reversible; conserva el perfil y el
     historial.
  2. **Borrado definitivo** (RPC `eliminar_usuario_definitivo`, migración 0011):
     elimina el perfil y los datos ligados, anonimiza el historial operativo y
     redacta los snapshots de auditoría. Ver §5.1.
  El borrado físico no se ejecuta si existe una obligación legal de
  conservación; en ese caso se documenta y se limita el tratamiento.
- **Oposición**: limitación del tratamiento de datos no esenciales.

El aviso de privacidad **completo** (texto legal, domicilio del responsable,
medios de contacto) debe publicarse como documento formal por la organización;
este repositorio documenta las **medidas técnicas** que lo sustentan.

---

## 3. Consentimiento

- El consentimiento del usuario se recaba en el **onboarding** del backend de
  voz (repositorio `senior-ia`); el dashboard **no** recaba consentimiento
  nuevo, solo administra datos ya consentidos.
- La creación de admins nominados **no** requiere consentimiento del titular
  (es una relación laboral/proveedor), pero sí **control de acceso mínimo**.

---

## 4. Minimización de datos

- El dashboard consume **solo lectura + acciones administrativas acotadas**;
  no crea datos de usuarios finales salvo lo explícitamente requerido.
- `logs` (telemetría volátil) se **redacta**: sin PII ni secretos. Los
  teléfonos se reducen a últimos 4 dígitos; sin contenido médico ni
  transcripciones (redacción en `logger.js` del backend de voz).
- El worker de sync liga llamadas/mensajes por **E.164**. Si un número no
  normaliza, registra una advertencia con el teléfono enmascarado
  (`***1234`), pero el registro de Twilio se persiste igual con el valor
  recibido; no se puede ligar ni suprimir por hash. Es un riesgo residual de
  minimización (ver §5.1, riesgo 8).

---

## 5. Política de retención por tabla

| Tabla | Retención | Mecanismo | Fundamento |
|---|---|---|---|
| `logs` | **72 h** | `pg_cron` cada hora (migración 0004); fallback worker | Telemetría volátil; minimización |
| `auditoria_admin` | **Sin purga** | — | Rendición de cuentas / trazabilidad; snapshots redactados en 0011 |
| `feedback` (fallos técnicos) | **Sin purga** | — | Errores persistentes que deben perdurar |
| `usuarios` / `memoria_usuario` / `bitacora` / `alertas_bienestar` / `historia_vida` / `recordatorios` / `cuidadores` | Duración del servicio; baja lógica o borrado definitivo (0011) | `DELETE` en 0011 (solo filas ligadas por `usuario_id`) | Finalidad necesaria |
| `llamadas` | Duración del servicio; anonimización en 0011 | Sin purga automática; filas anonimizadas se conservan por trazabilidad | Finalidad operativa / reportes |
| `whatsapp_mensajes` | **180 días** (0009); anonimización en 0011 | `pg_cron` de 0009 + anonimización 0011 | Finalidad operativa |
| `telefonos_suprimidos` | Sin purga definida (mientras se requiera bloquear la reingesta) | `INSERT/UPDATE` solo en la RPC 0011; `service_role` solo `SELECT`; RLS sin políticas | Supresión de reingesta; HMAC-SHA256 sin teléfono en claro. El PO debe fijar el plazo y el procedimiento de rehash/purga. |
| `historial_creditos` | Sin vínculo con el titular | — | Métrica de consumo |
| `contratantes` | Duración de la relación contractual | No se toca en 0011 | Finalidad contractual (otro titular) |

> **Regla**: `logs` es efímero (72 h). Lo que deba perdurar se audita en
> `auditoria_admin` o se registra en `feedback` (`tipo = fallo_tecnico`), que
> no se purga.
>
> **Borrado definitivo (0011)**: las filas anonimizadas de `llamadas`/
> `whatsapp_mensajes` y la auditoría redactada se conservan por trazabilidad.
> El plazo de conservación de llamadas anonimizadas y de auditoría debe
> aprobarlo el PO; ver §5.1.

### 5.1 Borrado definitivo de usuarios (migración 0011)

**Estado final de la remediación (verificación SecDevOps, oct 2026).**

| Bloqueante | Estado | Resumen |
|---|---|---|
| **C1 — reingesta de PII** | **CERRADO CON RESIDUOS** | Lista de supresión `telefonos_suprimidos` (HMAC-SHA256), guarda de hash obligatoria en la RPC, registro atómico, y worker con paginación keyset, scope temporal y enmascarado de logs. Quedan ventanas operativas (C1-R1–C1-R9). |
| **C2 — carrera de redacción de auditoría** | **CERRADO CON RESIDUOS** | Bloqueo `FOR UPDATE` de usuario/hijos, `SELECT ... FOR KEY SHARE` en el trigger de auditoría, triggers `AFTER DELETE`, pasada final por ID/JSON y excepción limitada a `TG_OP='INSERT'`. La ventana concurrente normal queda cerrada; quedan residuos de aislamiento/reintento e históricos (C2-R1–C2-R4). |

La funcionalidad **no debe habilitarse en producción** sin completar el
checklist de «Verificación y aprobación» y sin la aceptación escrita de los
riesgos residuales. El detalle SQL de staging está en `supabase/README.md`
§10.3.

**Alcance.** La migración `0011_eliminar_usuario_definitivo.sql` añade la RPC
`public.eliminar_usuario_definitivo(uuid, uuid, text, text, text, text, inet)`
(7 parámetros), único punto de borrado de un registro de `public.usuarios`
(adulto mayor). **No** borra `auth.users` (cuentas de administrador) ni
`public.contratantes`; tampoco sustituye a la baja lógica. La firma anterior de
5 parámetros `(uuid, uuid, text, text, inet)` se elimina con
`DROP FUNCTION IF EXISTS` para que no quede una vía ejecutable que borre sin
registrar la supresión.

| Vía | Efecto | Reversible |
|---|---|---|
| Desactivación (`activo=false`) | Baja lógica; conserva perfil, memoria, historial y vínculos; el backend deja de programar llamadas. | Sí (reactivar) |
| Borrado definitivo (0011) | Elimina el perfil y los datos ligados; anonimiza llamadas/WhatsApp; redacta snapshots de auditoría. | No desde el dashboard |

**Autorización y superficie.** Las dos Server Actions
(`getUsuarioEliminarImpacto` y `eliminarUsuario`, `src/actions/usuarios.ts`)
llaman a `requireAdmin()` antes de tocar datos. La UI (diálogo de doble
confirmación) es solo UX, no un control de seguridad. No hay ruta API nueva ni
cliente Supabase en el navegador; el `service_role` sigue siendo
exclusivamente servidor. **Admin y dev comparten `app_metadata.role='admin'`**:
no existe un rol `dev` separado, por lo que cualquier persona con rol admin
puede ejecutar el borrado.

La RPC es `SECURITY DEFINER`, con `search_path=''`, nombres calificados con
`public.`, SQL dinámico solo con nombres de tabla fijos y parámetros vía
`USING`, y `EXECUTE` revocado de `PUBLIC`/`anon`/`authenticated`/`admin` y
concedido solo a `service_role`. Las tres funciones `SECURITY DEFINER`
(`eliminar_usuario_definitivo`, `redactar_auditoria_entidad_eliminada` y
`redactar_auditoria_hijo_eliminado`) se fijan explícitamente con
`ALTER FUNCTION ... OWNER TO postgres`; la migración aborta si el rol no
existe. El owner `postgres` es dueño de las tablas y, por ownership, no queda
sujeto a las políticas RLS de `0005`. Si se aplicara con otro owner, la función
podría ver menos filas o fallar: el `ALTER` es un requisito de despliegue, no un
detalle. La Server Action pasa el `admin.id` autenticado y la IP; la RPC valida
UUID, motivo (5–500), confirmación del nombre (sin distinguir mayúsculas ni
espacios), existencia con `FOR UPDATE`, teléfono esperado y doble borrado
(`P0002`). Todo ocurre en una transacción: si falla una FK o la inserción de
auditoría, revierte todo.

**Modelo de supresión (C1).** `public.telefonos_suprimidos` guarda únicamente
`telefono_hash` (HMAC-SHA256 hex minúscula de 64 caracteres), `eliminado_at` y
`created_at`. No contiene el teléfono en claro, no tiene FK a `usuarios` y
sobrevive al `DELETE`. RLS está habilitado **sin políticas** (fail-closed); se
revocan todos los privilegios de `PUBLIC`/`anon`/`authenticated`/`admin` y de
`service_role`, y después se concede **solo `SELECT` a `service_role`**. El
worker únicamente lee la lista; la RPC escribe como owner `postgres` vía
`SECURITY DEFINER`, sin depender de grants de escritura. La migración revoca
primero los grants de versiones anteriores (idempotencia).

> **Dependencia de `BYPASSRLS`:** con RLS sin políticas, `service_role` debe
> tener `BYPASSRLS` (comportamiento estándar de Supabase) para que su `SELECT`
> devuelva filas. Si no lo tiene, la lectura devuelve **0 filas sin error**, el
> worker cree que no hay supresiones y C1 queda inactivo **sin warning**.
> Verificarlo en el checklist (`pg_roles.rolbypassrls`).

Contrato del hash:

```
telefono_hash = lower(hex(HMAC-SHA256(
  key = ANONYMIZATION_PEPPER,
  msg = normalizar_telefono_e164(telefono)
)))
```

`ANONYMIZATION_PEPPER` es un secreto **solo servidor**, mínimo 32 caracteres,
con el **mismo valor en web y worker**. Sin un pepper válido, la acción de
borrado falla cerrada (cuando el teléfono es normalizable) y el worker
desactiva la supresión. La rotación exige rehash de toda la tabla; los hashes
antiguos dejarían de coincidir y C1 quedaría desactivado de facto. La RPC
inserta/actualiza la supresión en la **misma transacción** del borrado.

**Guarda de hash obligatorio.** Si
`public.normalizar_telefono_e164(v_telefono) IS NOT NULL` y
`p_telefono_hash IS NULL`, la RPC aborta con `SQLSTATE 22023` **antes de
cualquier escritura**. Solo se admite `NULL` cuando el teléfono no normaliza
(no hay supresión posible); en ese caso no se inserta fila y la auditoría
registra `supresion_telefono=false`. El backend calcula el hash si y solo si
normaliza; un `NULL` con teléfono normalizable es un fallo de integración, no un
caso degradado. La RPC también valida el formato del hash
(`^[0-9a-f]{64}$`) y que `p_telefono_esperado` sea el valor actual del usuario
bloqueado. La BD no puede verificar que el hash corresponda al teléfono (no
tiene el pepper): esa correspondencia es responsabilidad del backend y de la
integridad del `service_role`.

**Datos eliminados, anonimizados y conservados.**

- **Se eliminan** (solo filas ligadas por `usuario_id`): `usuarios`,
  `memoria_usuario`, `recordatorios`, `cuidadores`, `bitacora`,
  `alertas_bienestar`, `feedback` e `historia_vida` (si existe).
- **Se anonimizan** (se conserva la fila operativa): `llamadas` y
  `whatsapp_mensajes` (si existe). La condición es:
  `usuario_id = p_usuario_id OR (usuario_id IS NULL AND
  normalizar_telefono_e164(from_number|to_number) =
  normalizar_telefono_e164(telefono_del_usuario))`. Cubre filas no ligadas por
  teléfono y **no toca filas ligadas a otro usuario**. La RPC marca
  `anonimizado=true`; los triggers `llamadas_anonimizar` y
  `whatsapp_mensajes_anonimizar` (`BEFORE INSERT OR UPDATE`) anulan:
  - `llamadas`: `usuario_id`, `from_number`, `to_number`,
    `elevenlabs_conversation_id`. Se conservan SID, fechas, duración, costo,
    estado y dirección.
  - `whatsapp_mensajes`: `usuario_id`, `from_number`, `to_number`, `cuerpo`.
    Se conservan `sid`, fechas, estado, dirección y `num_media`.
  El worker no envía `anonimizado` en la rama normal; al conflicto, la fila
  conserva `true` y el trigger vuelve a anular cualquier PII que el upsert
  intente repoblar. Un `UPDATE` normal no puede volver a `false` una fila ya
  anonimizada (`OLD.anonimizado = true` se impone).
- **Se conservan**: `contratantes` (otro titular), `auth.users` (admins),
  `historial_creditos` (métrica sin vínculo), `auditoria_admin` (metadata),
  `telefonos_suprimidos` (hash) y las filas no ligadas que se describen en
  riesgos residuales. `logs` sigue su retención de 72 h.

**Comportamiento del worker (C1).** El worker obtiene primero los registros de
Twilio (llamadas/mensajes) y, antes del bucle de *upserts*, carga
`telefonos_suprimidos` con **paginación keyset** por `telefono_hash`
(`ORDER BY telefono_hash`, `telefono_hash > último`, límite 1000; **sin
`offset`**). Así las altas concurrentes no desplazan páginas ya leídas. Para
cada registro calcula el HMAC de `from`/`to` normalizados y consulta el mapa.
Si el hash está suprimido y el registro es **anterior** a `eliminado_at`
(`timestamp < eliminado_at`), persiste la fila con PII a `NULL`,
`usuario_id=NULL` y `anonimizado=true`. Si el timestamp falta o es inválido,
anonimiza (fail-closed para la PII). Los registros posteriores o iguales a
`eliminado_at` se tratan como de un posible usuario nuevo y no se suprimen. En
la rama normal no envía `anonimizado` (evita des-anonimizar una fila existente).
El worker degrada sin tumbar el sync si falta la tabla (`42P01`/`PGRST205`),
falta un pepper válido o falla la lectura (`suppressionEnabled=false` +
warning); es un **fail-open de disponibilidad** deliberado. La acción de
borrado, en cambio, falla cerrada si el teléfono es normalizable y falta el
pepper. Los teléfonos de los warnings se enmascaran (`***1234`).

**Auditoría y redacción (C2).** La RPC ejecuta, en este orden y en una sola
transacción: bloqueo de la fila de usuario (`FOR UPDATE`); validación de
nombre/teléfono; guarda/registro de supresión; bloqueo `FOR UPDATE` de
`cuidadores`/`feedback`/`alertas_bienestar`; conteo e IDs; borrado de hijos;
anonimización; pasada final de redacción por `entidad`/`entidad_id` y por JSON
(`antes/despues->>'usuario_id'`); inserción de la fila de auditoría del borrado;
y `DELETE` del usuario como último paso. Los triggers son:

- `auditoria_admin_redactar_entidad_eliminada` (`BEFORE INSERT OR UPDATE`):
  la excepción `accion='eliminar' AND entidad='usuario'` aplica **solo a
  `TG_OP='INSERT'`** (constancia del propio borrado). Cualquier otro caso
  comprueba el `usuario_id` del snapshot y la entidad (`usuario`, `cuidador`,
  `feedback`, `alerta`) con `SELECT ... FOR KEY SHARE`; si la fila ya no existe,
  redacta `antes`/`despues` a `NULL`. Un `UPDATE` posterior de la constancia sí
  se redacta si el usuario ya no existe.
- `cuidadores_redactar_auditoria`, `feedback_redactar_auditoria` y
  `alertas_bienestar_redactar_auditoria` (`AFTER DELETE`): redactan la
  auditoría del hijo en el instante del `DELETE`.

No hay recursión: el `BEFORE` solo modifica `NEW` y no escribe en
`auditoria_admin`; el `AFTER DELETE` actualiza `auditoria_admin`, lo que dispara
el `BEFORE UPDATE`, que a su vez solo modifica `NEW`. La constancia del borrado
se inserta antes del `DELETE` del usuario y el trigger la exceptúa.

**Cierre de la ventana concurrente normal (C2).** El `FOR KEY SHARE` del
trigger es incompatible con el `FOR UPDATE`/`DELETE` de la RPC: si una
transacción inserta auditoría mientras el borrado mantiene el lock, la inserción
**espera** al commit/rollback. Si el borrado confirma, la fila ya no existe,
`FOUND=false` y el snapshot se inserta redactado; si revierte, la fila existe y
el snapshot se conserva. Esto cubre tanto la auditoría insertada antes del
`DELETE` del hijo (la redacta el `AFTER DELETE`) como la insertada durante el
borrado. En `READ COMMITTED` (default de PostgREST) la espera termina y la
transacción continúa.

En `REPEATABLE READ`/`SERIALIZABLE`, la inserción concurrente puede abortar con
`serialization_failure` (`SQLSTATE 40001`); un ciclo de locks con un
borrado/auditoría concurrente de un hijo puede abortar con
`deadlock_detected` (`SQLSTATE 40P01`). **Ambos son reintentables**: la
transacción abortada no deja PII ni escrituras parciales y debe reintentarse.
La Server Action actual **no reintenta automáticamente** `40001`/`40P01`; el
operador ve un error genérico y debe volver a intentar. El lock del trigger se
mantiene hasta el commit de la transacción de auditoría: una transacción
anormalmente larga puede hacer esperar al `FOR UPDATE` de la RPC. El trigger
evalúa primero el `usuario_id` del snapshot y después la entidad, replicando el
orden usuario → hijos para no formar ciclos con la RPC.

**Backend y frontend.** Ambas acciones validan con `zod` en servidor, exigen
`requireAdmin`, leen el usuario y calculan el hash; la confirmación y el
teléfono se revalidan dentro de la RPC. No hay confianza en la validación
cliente. Los errores se mapean así: `P0002` → `NOT_FOUND`; `P0001` →
`CONFLICT` (confirmación o teléfono cambiado);
`PGRST202`/`42P01`/`PGRST205` → `CONFLICT` (migración 0011 no aplicada o
PostgREST sin recargar); `22023` → `VALIDATION` (motivo/hash/guarda); `23503`
→ `CONFLICT` (FK no contemplada o concurrente). No se duplica la auditoría en
la acción. `getClientIp` valida con `isIP` de `node:net` (IPv4/IPv6) y descarta
valores no-IP. `service.ts` no importa `server-only` a propósito para que el
worker (`tsx`) pueda usarlo; el comentario y la separación de imports deben
mantenerse. El diálogo solo invoca Server Actions, no Supabase. `LlamadaRow`
declara `anonimizado: boolean`; los `select('*')` lo reciben igual.

**Copy alineado con el alcance.** La zona de peligro de la página y el diálogo
condicionan la supresión: «cuando el teléfono sea válido para el sistema» se
registra el hash; si no normaliza, no se registra y el historial no ligado puede
conservar PII. El diálogo advierte además que pueden existir **copias en
proveedores externos (Twilio/ElevenLabs) y respaldos** sujetos a retención. El
copy no promete borrado total de esas copias ni supresión incondicional. La
previsualización presenta los conteos como estimación (la RPC cuenta además
filas no ligadas por teléfono).

**Operación y regresiones.** `0011` es idempotente (`CREATE TABLE/INDEX IF NOT
EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP TRIGGER IF
EXISTS`, `DROP FUNCTION IF EXISTS`, `REVOKE` antes de `GRANT`, `ALTER FUNCTION
... OWNER TO postgres`). Depende de `0001`, `0002`, `0005` (rol `admin`),
`0006` (obligatoria), `0007`, `0010`; `0009` es condicional y, si se aplica
después, hay que re-ejecutar `0011`. `CREATE INDEX`/`ALTER TABLE` toman locks
breves: aplicar en ventana de baja carga. Tras el DDL, PostgREST debe recargar
el esquema (`NOTIFY pgrst, 'reload schema'` o reinicio) para ver la firma de 7
parámetros y `anonimizado`. Los reportes/resumen siguen funcionando con filas
anonimizadas (números/fechas nulos se muestran como «—»); `LlamadaRow` ya
declara `anonimizado`. No hay dependencias nuevas ni cambios en `package.json`;
`npm audit --omit=dev` sigue reportando 9 avisos (1 critical, 6 high, 2
moderate) de Next y su cadena, sin cambio por esta feature.

**Riesgos residuales (el PO debe aceptarlos por escrito antes de producción).**

**C1 — supresión de teléfonos**

- **C1-R1 — snapshot del mapa y paginación keyset.** El worker carga el mapa
  una vez por corrida y lo usa hasta el final. Un borrado confirmado **durante o
  después** de esa carga no se ve hasta el siguiente sync; la fila pudo quedar
  con PII en esa ventana. La paginación keyset elimina el desplazamiento de
  `offset`, pero un hash insertado **detrás del cursor** durante el recorrido
  tampoco entra en esa corrida. Si el límite de filas de PostgREST es inferior a
  `SUPPRESSION_PAGE_SIZE` (1000), la condición de corte puede dejar hashes sin
  cargar; verificar ese límite en el despliegue. Mitigación: cargar lo más
  tarde posible (ya se hace), no ejecutar borrados durante un backfill largo y
  monitorear la latencia entre el borrado y el siguiente sync.
- **C1-R2 — fail-open del worker.** Si falta `telefonos_suprimidos`
  (`42P01`/`PGRST205`), falta un pepper válido o falla la lectura, el worker
  desactiva la supresión y sigue sincronizando. Si `service_role` no tiene
  `BYPASSRLS`, el `SELECT` devuelve 0 filas **sin error** y el mapa queda vacío
  sin warning. Es imprescindible verificar el bypass, alertar sobre el warning
  de supresión desactivada y no operar producción sin tabla/pepper. La acción de
  borrado sí falla cerrada para teléfonos normalizables.
- **C1-R3 — pepper distinto, rotado o comprometido.** Si web y worker usan
  valores distintos, los hashes no coinciden y la supresión queda inactiva. La
  rotación exige rehash completo y ventana coordinada; si el pepper se filtra,
  el espacio de teléfonos mexicanos permite enumeración offline de la tabla de
  hashes. Restringir el secreto y documentar el runbook.
- **C1-R4 — registros posteriores al borrado.** Por diseño, los registros con
  timestamp `>= eliminado_at` no se suprimen (el teléfono puede reutilizarse).
  Si el mismo titular vuelve a llamar/escribir después, su PII se ingesta de
  nuevo y queda `usuario_id=NULL`. La supresión no es un bloqueo permanente del
  número. La comparación depende de los relojes de Twilio y de la BD; un
  registro en el borde puede quedar fuera.
- **C1-R5 — teléfono no normalizable.** Si el teléfono no es mexicano o es
  inválido, no hay hash posible: la RPC solo anonimiza por `usuario_id`, el
  worker no puede suprimir por teléfono y el copy ya lo advierte. El operador
  debe revisar manualmente las filas no ligadas.
- **C1-R6 — sobre-anonimización en teléfonos compartidos/reutilizados.** El
  worker suprime por hash y fecha cualquier registro anterior al borrado,
  aunque el número se comparta o se haya reutilizado; puede perder historial
  legítimo de otro titular. La RPC, en cambio, no toca filas ligadas a otro
  usuario en la rama por teléfono. Es una decisión de privacidad que debe
  validarse con negocio.
- **C1-R7 — copias externas y backups.** Twilio conserva llamadas,
  grabaciones, mensajes y media; ElevenLabs conserva
  conversaciones/transcripciones/audio. La RPC solo anonimiza la copia local.
  Backups/PITR/WAL y versiones MVCC previas al vacuum pueden reintroducir PII.
  Se requiere proceso de supresión con proveedores y retención de backups
  aprobada (ver §6).
- **C1-R8 — upserts fallidos y cursor.** Si un upsert falla por FK `23503`
  durante el borrado y ya se guardaron llamadas más nuevas, el cursor
  (`max(fecha_inicio) - 5 min`) puede dejar atrás la llamada fallida; el worker
  la registra en `logs`, pero no la reintenta. Mantener una cola de fallidos o
  reintentar de forma controlada. Un borrado concurrente también puede producir
  `23503`; se recupera en el siguiente sync si el registro vuelve a caer en la
  ventana del cursor.
- **C1-R9 — retención.** `telefonos_suprimidos`, las llamadas anonimizadas y
  `auditoria_admin` no tienen purga definida. El PO debe fijar plazos y
  justificación LFPDPPP. Los identificadores pseudónimos (`twilio_call_sid`,
  `sid`, UUID, IP) siguen siendo correlacionables.

**C2 — redacción de auditoría**

- **C2-R1 — reintentos por aislamiento/deadlock.** La ventana concurrente
  normal queda cerrada por `FOR KEY SHARE`, pero en
  `REPEATABLE READ`/`SERIALIZABLE` el `INSERT` puede abortar con
  `serialization_failure` (`40001`) y, en un ciclo de locks, con
  `deadlock_detected` (`40P01`). Son reintentables y no dejan PII; la Server
  Action **no** los reintenta automáticamente (error genérico al operador). Una
  transacción de auditoría larga puede, además, bloquear el `FOR UPDATE` de la
  RPC.
- **C2-R2 — snapshots históricos o no localizables.** La redacción por JSON
  solo mira `usuario_id` de primer nivel y el trigger evalúa un único
  `usuario_id` (`coalesce(antes, despues)`). Snapshots antiguos sin esa clave,
  con la clave anidada, con más de una referencia o de entidades no cubiertas
  (`contratante`, `admin`, `reporte`) pueden conservar PII. La pasada final solo
  alcanza las filas del usuario que se está borrando.
- **C2-R3 — excepción basada en forma, no en origen.** La excepción
  `accion='eliminar' AND entidad='usuario'` se limita a `INSERT`, pero no
  distingue la fila de la RPC de otra inserción con la misma forma. Un rol con
  `INSERT` en `auditoria_admin` (el rol `admin` de `0005` lo tiene) podría
  conservar un snapshot con esa etiqueta. La constancia del borrado es
  necesaria; el riesgo debe aceptarse o restringirse por permisos/procedimiento.
- **C2-R4 — `motivo` de texto libre.** El motivo de la fila de auditoría no se
  valida contra PII; la UI advierte, pero un operador podría escribirlas. No es
  un fallo de la redacción, pero debe incluirse en la aceptación de riesgos.

**Riesgos generales (fuera de C1/C2)**

- Filas con `usuario_id IS NULL` en `feedback`, `bitacora`, `memoria_usuario`,
  `recordatorios`, `cuidadores` o `historia_vida` no se borran; si contienen
  PII, permanecen. En `llamadas`/`whatsapp_mensajes` sí se anonimizan si el
  teléfono normaliza y coincide; las no normalizables y las ligadas a otro
  usuario no se tocan.
- La protección contra inserciones concurrentes de hijos depende de que las
  tablas hijas tengan FK a `public.usuarios`: el `FOR UPDATE` del usuario
  bloquea el chequeo de FK y la inserción falla tras el borrado. Si alguna tabla
  acepta `usuario_id` sin FK, una inserción concurrente podría sobrevivir al
  `DELETE`; verificar las FKs del esquema base.
- `logs` se purga a las 72 h y el worker enmascara teléfonos en sus warnings,
  pero los mensajes de error de Supabase/Twilio, los logs de Dokploy/Next y los
  SIDs pueden contener datos correlacionables. Revisar retención y acceso.
- `auth.users`, `contratantes` (aunque el adulto sea el contratante), caches del
  backend de voz, analítica, exportaciones ya descargadas, correos y copias de
  terceros no se borran. Verificar si el adulto tiene cuenta en `auth.users` y
  si comparte identidad con un contratante.
- Sin separación de funciones / AAL2: no hay rol `dev` separado ni
  reautenticación MFA en cada acción; cualquier admin puede borrar. Para un
  borrado destructivo se recomienda exigir AAL2 y aprobación de dos personas.

**Verificación y aprobación (checklist manual de producción).**

1. Aplicar `0001`–`0010` y después `0011` (Supabase CLI o SQL Editor). Si
   `0009` se aplica después, re-ejecutar `0011`. Confirmar que la precondición
   de `0006` pasa, que el rol `postgres` existe y que las tablas hijas tienen FK
   a `public.usuarios` (el `FOR UPDATE` del usuario bloquea el chequeo de FK);
   el `ALTER FUNCTION ... OWNER TO postgres` debe completar sin error.
2. Verificar `telefonos_suprimidos`: columnas, RLS activo, **0 políticas**,
   `anon/authenticated/admin` sin privilegios y `service_role` **solo con
   `SELECT`** (`INSERT/UPDATE/DELETE=false`). Confirmar que el owner de la
   tabla es `postgres` (la RPC escribe por ownership). Confirmar que
   `service_role` tiene `BYPASSRLS` (`pg_roles.rolbypassrls=true`); sin bypass,
   RLS sin políticas devuelve 0 filas y el worker cree que no hay supresiones.
3. Verificar columnas `anonimizado` en `llamadas` y (si existe)
   `whatsapp_mensajes` (`boolean NOT NULL DEFAULT false`), y los triggers
   `llamadas_anonimizar`,
   `whatsapp_mensajes_anonimizar`, `auditoria_admin_redactar_entidad_eliminada`,
   `cuidadores_redactar_auditoria`, `feedback_redactar_auditoria` y
   `alertas_bienestar_redactar_auditoria`.
4. Verificar la firma: **solo** debe existir la de 7 parámetros; la de 5
   `(uuid,uuid,text,text,inet)` debe estar ausente. Revisar `proacl`/grants
   (`EXECUTE` solo `service_role`) y que el owner sea `postgres` en las **tres**
   funciones `SECURITY DEFINER`, no solo en la RPC. Ejecutar
   `NOTIFY pgrst, 'reload schema';` o reiniciar PostgREST.
5. Configurar `ANONYMIZATION_PEPPER` (mínimo 32 caracteres aleatorios) con el
   **mismo valor** en el servicio `web` y en el `worker`; reiniciar ambos.
   Confirmar que el worker no emite el warning de supresión desactivada y que
   la acción de borrado no falla por pepper ausente. Definir la **alerta
   operativa** de ese warning y el runbook de rotación/rehash.
6. Probar la guarda de hash: con un usuario sintético cuyo teléfono normalice,
   invocar la RPC con `p_telefono_hash=NULL` y confirmar `SQLSTATE 22023` sin
   escrituras (ni supresión, ni anonimización, ni auditoría). Repetir con un
   hash de formato inválido.
7. Probar la supresión con un usuario sintético: borrar, verificar la fila de
   hash (sin teléfono en claro), y simular/esperar un sync de una llamada o
   mensaje **anterior** al borrado con ese teléfono; debe quedar
   `anonimizado=true` y sin PII. Verificar que un upsert posterior no repuebla
   PII en una fila ya anonimizada y que un registro **posterior** al borrado no
   se suprime por diseño. Confirmar que el worker pagina por keyset (sin
   offset) y que no hay hashes sin cargar.
8. Probar la auditoría antes/después: insertar auditoría de un hijo antes de su
   `DELETE` (debe redactarla el `AFTER DELETE`), después del `DELETE` (debe
   redactarla el `BEFORE INSERT`) y una fila concurrente en la ventana normal
   (debe esperar al `FOR KEY SHARE` y quedar redactada). Confirmar que la fila
   `accion='eliminar', entidad='usuario'` se conserva sin PII y que un `UPDATE`
   posterior sí se redacta. Documentar el resultado de `40001`/`40P01` si se
   prueba con aislamiento superior: deben reintentarse.
9. Probar errores y atomicidad: usuario inexistente (`P0002`), confirmación
   incorrecta/teléfono cambiado (`P0001`), hash inválido o guarda de hash
   (`22023`), `p_telefono_esperado` vacío (`22023`) y admin inexistente
   (rollback total, sin supresión ni anonimización).
10. Revisar reportes, resumen, listado de llamadas y detalle con filas
    anonimizadas (números/fechas nulos) y confirmar que no hay supuestos de
    no-null; `LlamadaRow.anonimizado` debe estar tipado.
11. Revisar `logs` del worker: no deben aparecer teléfonos completos; buscar
    el warning de supresión desactivada y confirmar que no se repite en
    producción. Aplicar en ventana de baja carga y monitorear locks.
12. Revisar `npm audit --omit=dev` y confirmar que no hay dependencias nuevas
    por esta feature.
13. Obtener aprobación escrita de PO/legal/privacidad sobre el alcance y los
    riesgos residuales; registrar ticket/ADR. Sin esa aprobación, no habilitar
    el borrado en producción.

**Veredicto de esta revisión final.** Staging: **APTO CON CONDICIONES**
(aplicar `0011` y ejecutar el checklist de `supabase/README.md` §10.3).
Producción: **APTO CON CONDICIONES**, sujeto a (a) checklist completo y
evidencia, (b) mismo pepper en web/worker, `BYPASSRLS` verificado y
monitoreo/alerta del warning, (c) aceptación escrita de los riesgos residuales
C1-R1–C1-R9 y C2-R1–C2-R4, y (d) decisión del PO sobre los reintentos
`40001`/`40P01` y los snapshots históricos. C1 y C2 quedan **CERRADOS CON
RESIDUOS**; no hay un bloqueante de código conocido para el caso normal. Si no
se aceptan los residuos o no se puede garantizar pepper/alertas/`BYPASSRLS`, el
veredicto es **NO APTO** para producción.

El detalle SQL de verificación está en `supabase/README.md` §10.3.

---

## 6. Backups

- Los backups los provee **Supabase** (Point-in-Time Recovery según plan). Los
  backups heredan el **TDE en reposo** de Supabase (cifrado en disco).
- Las columnas cifradas a nivel de columna (`memoria_usuario.contenido`,
  `alertas_bienestar.mensaje`, `historia_vida.contenido`) se respaldan
  **cifradas**; la clave de Vault debe respaldarse **por separado** (gestor de
  secretos) para poder restaurar.
- Recomendación: **cifrar los backups exportados** si se generan dumps
  manuales (`pg_dump`), y nunca volcarlos al repositorio.
- **Borrado definitivo (0011)**: la RPC no elimina las copias en backups ni la
  ventana de PITR. Los datos borrados, anonimizados o redactados pueden seguir
  existiendo en una restauración; el PO debe aceptar ese riesgo y definir el
  plazo de retención de backups. Ver §5.1.

---

## 7. PII y redacción

- **PII de usuarios finales**: nombre, teléfono (E.164), edad, ciudad,
  condición médica, contenido de memoria/biografía, mensajes de alerta.
- **Redacción en logs**: el backend de voz redacta teléfonos (últimos 4
  dígitos), contenido médico/transcripciones y secretos (lista negra explícita
  de claves Twilio, ElevenLabs, Supabase) antes de persistir en `logs`. El
  worker del dashboard enmascara los teléfonos de sus advertencias con
  `maskTelefono` (`***1234`) desde la remediación 0011. Persisten como riesgo
  residual los mensajes de error de Supabase/Twilio, los logs de
  Dokploy/Next, los SIDs y cualquier otro dato correlacionable; `logs` se purga
  a las 72 h. Revisar el acceso y la retención de la plataforma (ver §5.1).
- **Redacción en UI/exportaciones**: el dashboard muestra PII solo a admins
  autenticados (nunca público). Cualquier exportación debe pasar por el mismo
  control.
- **Snapshots de auditoría**: en el borrado definitivo se redactan a `NULL`
  para las entidades ligadas; se conserva la metadata (incluida la constancia
  `eliminar/usuario`, sin PII estructurada). La excepción de esa constancia
  aplica solo a `INSERT`; un `UPDATE` posterior se redacta si el usuario ya no
  existe. Snapshots históricos sin `usuario_id` de primer nivel, anidados o de
  otras entidades pueden conservar PII (C2-R2). El `motivo` es texto libre y no
  se valida contra PII (C2-R4).

---

## 8. Secretos y gestión de claves

- Solo en variables de entorno **server-side** (Dokploy). Nunca en el bundle
  del cliente, nunca en el repo (ver `.gitignore` y `.env.example`).
- **Separación de entornos**: dev / staging / prod con secretos distintos.
- **Rotación**: al rotar una clave (Twilio/ElevenLabs/Supabase), actualizar
  Dokploy y reiniciar los servicios. La rotación de la clave de Vault se trata
  en `supabase/README.md` §9.2.
- **`ANONYMIZATION_PEPPER` (0011)**: secreto solo servidor, mínimo 32
  caracteres aleatorios (`openssl rand -base64 48`), **mismo valor en `web` y
  `worker`**, nunca en el bundle ni en logs. Sin él, la acción de borrado falla
  cerrada para teléfonos normalizables y el worker desactiva la supresión
  (fail-open de disponibilidad); alertar sobre ese warning. No rotarlo sin
  rehash de toda `public.telefonos_suprimidos` y una ventana coordinada; los
  hashes viejos dejarían de coincidir y se permitiría la reingesta de PII. Si
  el pepper se filtra, el espacio de teléfonos mexicanos permite enumeración
  offline de la tabla de hashes.

---

## 9. Reporte de vulnerabilidades / divulgación responsable

Reportar hallazgos de seguridad **en privado** (no issues públicos) al
responsable de SecDevOps. Flujo:
1. Triaje (severidad, explotabilidad).
2. Contención (bloqueo/config si aplica).
3. Corrección + test.
4. Despliegue + nota interna.
5. Auditoría post-incidente en `auditoria_admin`.

---

## 10. Nota sobre la CSP y el runtime de Next.js

La CSP se emite con un `nonce` por petición desde `src/middleware.ts` (ver
`buildCsp()`); en producción `script-src` NO incluye `unsafe-inline` ni
`unsafe-eval`. Se verificó en runtime que Next.js 14.2.35 auto-aplica el nonce
a sus scripts inline (`self.__next_f.push(...)`) y al `<script>` de tema.

> Advertencia: Next 14/15 tiene un advisory de XSS específico del uso de nonces
> en App Router (`GHSA-ffhc-5mcf-pf4q`), corregido solo en Next 16. El nonce
> endurece la CSP pero **no** elimina ese riesgo de runtime; se mitiga con el
> resto de controles (server-side only, RLS, auth dura) y se planifica la
> migración a Next 16. Ver `CLAUDE.md` §7.

## 11. Cumplimiento y pendientes

- [ ] Publicar el **aviso de privacidad** formal (texto legal) en la
      organización.
- [ ] Definir el **responsable de datos** y el canal de solicitudes ARCO.
- [x] Implementar **borrado definitivo** de `public.usuarios` (0011) con
      lista de supresión, anonimización y auditoría redactada. La habilitación
      en producción queda condicionada a la verificación en staging y a la
      aceptación escrita de los riesgos residuales de §5.1.
- [ ] Verificar `0011` en staging con el checklist de §5.1 y `supabase/README.md`
      §10.3; guardar evidencia (grants, triggers, firma de 7 parámetros,
      supresión, redacción antes/después, atomicidad y logs del worker).
- [ ] Aprobar la retención de `telefonos_suprimidos`, `llamadas` anonimizadas y
      `auditoria_admin` (§5.1).
- [ ] Definir el proceso de supresión con Twilio/ElevenLabs y revisar la
      retención de backups/PITR (§5.1, §6).
- [ ] Alertar en operación si el worker desactiva la supresión (tabla/pepper
      ausente o error de lectura) y definir el runbook de rotación/rehash del
      `ANONYMIZATION_PEPPER`.
- [x] Cerrar la ventana concurrente normal de C2 con `FOR KEY SHARE` y limitar
      la excepción de auditoría a `TG_OP='INSERT'`; documentar los reintentos
      `40001`/`40P01` y los snapshots históricos (C2-R1–C2-R2).
- [x] Alinear el copy del diálogo para el caso de teléfono no normalizable y
      las copias externas/backups (no promete borrado total ni supresión
      incondicional).
- [ ] Confirmar `BYPASSRLS` de `service_role` y owner `postgres` de las tres
      funciones en producción; guardar evidencia.
- [ ] Aceptar por escrito los riesgos C1-R1–C1-R9 y C2-R1–C2-R4 (§5.1).
- [ ] Confirmar pgsodium/Vault y aplicar `0008` en el proyecto Supabase real
      (ver `supabase/README.md` §9.3).
- [ ] Sustituir el rate limiting en memoria por **Upstash Redis** si se escala
      a multi-instancia.
- [ ] Rotar claves tras cualquier incidente o cambio de personal con acceso.
