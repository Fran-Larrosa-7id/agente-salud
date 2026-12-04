# Inventario técnico de datos y privacidad — Portal de Pacientes

**Qué es:** una descripción de qué datos maneja el Portal, dónde los guarda, cuánto tiempo y quién más interviene. Todo sale de leer el código de la rama `feature/login-invisible-laboratorios` (último commit revisado: `1ec7f5c`, 3 de diciembre de 2026).

**Para qué sirve:** es el insumo técnico para redactar la política de privacidad y las condiciones del servicio, que después tiene que revisar un abogado.

**Qué no es:** no es un texto legal, no es una auditoría de seguridad y no certifica que se cumpla ninguna norma. Cuando algo no se puede verificar desde el código, el documento lo dice.

## Cómo leer este documento

Cada afirmación lleva una de estas etiquetas:

| Etiqueta | Significado |
|---|---|
| **[IMPLEMENTADO]** | Lo hace el código, sin depender de la configuración. |
| **[ENTORNO]** | Depende de variables de entorno, de Docker o de cómo se despliegue. El valor indicado es el de la configuración revisada (`compose.yaml` + `google-local.env.example`). |
| **[PENDIENTE]** | No existe en el código. Hay que construirlo o decidirlo antes de recibir pacientes reales. |

Las referencias tienen la forma `archivo` → `función` (líneas aproximadas). `src/` es `portal-pacientes-agent/src/` y `js/` es `portal-pacientes/js/`.

### Modos de funcionamiento

El Portal tiene dos modos, y el resultado de varios puntos cambia según cuál esté activo:

| Modo | Variables | Dónde quedan los estudios | Uso actual |
|---|---|---|---|
| **Google** | `AUTH_MODE=google`, `STORAGE_PROVIDER=google_drive` | En el Google Drive del paciente | El que se va a publicar (contenedor en el puerto 8888). |
| **Piloto** | `AUTH_MODE=pilot`, `STORAGE_PROVIDER=local` | En el navegador del paciente (IndexedDB) | Pruebas internas con usuario y contraseña compartidos. |

`src/config.ts` → `loadConfig()` (líneas 112–138). **Salvo aclaración, este documento describe el modo Google.** Las secciones 5.1 y 5.2 describen cambios experimentales no desplegados.

---

## 1. Datos personales recopilados

| Dato | Origen | Dónde se guarda | Etiqueta | Referencia |
|---|---|---|---|---|
| Identificador de Google (`sub`) | ID token de Google al ingresar | SQLite, tabla `users.google_sub` | [IMPLEMENTADO] | `src/storage/database.ts` → `upsertUser()` (102–107) |
| Correo electrónico | ID token de Google | SQLite, `users.email`; se actualiza en cada ingreso | [IMPLEMENTADO] | ídem |
| Nombre visible | ID token de Google (claim `name`, recortado a 160 caracteres) | SQLite, `users.display_name` | [IMPLEMENTADO] | `src/server/google-oauth.ts` → `verifyIdentity()` (85) |
| Identificador interno del paciente | SHA-256 de `'portal-google:' + sub` | SQLite (`users.id`) y metadatos de Drive (`pp_owner`) | [IMPLEMENTADO] | `database.ts` → `upsertUser()` (104) |
| Correo de la última cuenta usada en el dispositivo | Se copia al ingresar | Cookie `portal_account` (httpOnly, 1 año, solo se envía a `/api/auth/google/start`) | [IMPLEMENTADO] | `src/server/portal-auth.ts` → callback (141) y `rememberedAccount()` (29–33) |
| Usuario/DNI y contraseña del laboratorio | Ingreso manual o escaneo local con revisión | **Solo en memoria por defecto**; guardado cifrado voluntario experimental (§5.1) | [IMPLEMENTADO] | `src/jobs/login-credentials.ts` → `OneUseLogin` |
| Dirección IP | Conexión HTTP | En memoria, para limitar intentos de ingreso (máximo 256 entradas, ventana de 60 s). No se registra en logs. | [IMPLEMENTADO] | `portal-auth.ts` → `rateLimited()` (52–58) |
| Lista de correos o `sub` autorizados | Variables `GOOGLE_ALLOWED_EMAILS` y `GOOGLE_ALLOWED_SUBS` | Configuración del servidor | [ENTORNO] | `config.ts` (137); `google-oauth.ts` → `verifyIdentity()` (83–84) |

**No se piden** fecha de nacimiento, domicilio, teléfono ni obra social. El perfil del frontend tiene campos de contacto (`contact.email`, `contact.phone`), pero quedan solo en el navegador (§4). `js/data.js` → `seed()` (19).

## 2. Datos médicos procesados

### 2.1 Durante una importación (servidor, transitorio)

- **[IMPLEMENTADO] Lista de estudios leída del portal del laboratorio:** fecha, fecha de entrega, protocolo, estado, título, tipo y modalidad. Vive en memoria mientras dura la importación y llega al navegador del paciente por eventos SSE.
  - `src/jobs/job.ts` → `ExternalStudy` (6–18).
  - `src/server/app.ts` → `GET /api/imports/:jobId/studies` y `/events` (212–229).
- **[IMPLEMENTADO] Archivos del estudio:** informes PDF (hasta 40 MiB) e imágenes DICOM en ZIP (hasta 512 MiB). Se validan por su firma de bytes y se guardan como archivos temporales (§9).
  - `src/jobs/file-store.ts` → `JobFileStore.saveOne()`.
  - `src/jobs/pdf.ts`.
  - `src/jobs/medical-archive.ts` → `validateMedicalArchive()`.
- **[IMPLEMENTADO] Pantalla del laboratorio:** cuando hace falta que el paciente intervenga (captcha, segundo factor), ve la página del laboratorio en vivo por noVNC. La imagen se transmite y no se graba (§10).

### 2.2 Persistido en el servidor (catálogo)

**[IMPLEMENTADO]** Por cada estudio guardado queda un registro en `studies.record` (JSON) con estos campos:

- institución (`providerId`)
- fecha del estudio y título tal como lo publica el laboratorio (`date`, `title`; por ejemplo, el nombre de la práctica)
- tipo de archivo, tamaño y tipo MIME
- huellas SHA-256 y MD5 del archivo
- identificadores del archivo y de la carpeta en Drive
- fecha de alta, estado (`stored` o `remote_missing`) y motivo si no está disponible

También se guarda la preferencia "oculto" en `study_preferences`.

- `src/storage/database.ts` → `StoredStudy` (9–20), `writeStudy()` (242–274) y `setHidden()` (217–221).
- `src/storage/google-drive.ts` → `uploadOne()` (384–386).

**[IMPLEMENTADO] Lo que no se guarda en el servidor de forma permanente:** el contenido del PDF o del ZIP. El comentario de la clase lo dice explícitamente: *"Private catalog only: never stores medical document bytes"*. `database.ts` → `PortalDatabase` (46). La única excepción es la copia temporal para reintentos (§9).

**[IMPLEMENTADO] Identificador del estudio en el laboratorio:** se guarda como hash SHA-256 (`sourceStudyKey`). El protocolo o el ID original no quedan en texto plano.

- `src/providers/percamb/source-key.ts` → `percambSourceKey()`.
- `src/providers/rdcchacabuco/source-key.ts` → `rdcChacabucoSourceKey()`.
- `src/providers/centrodm/source-key.ts`.

> Observación: el **título** del estudio sí se guarda en texto plano en SQLite y puede revelar la práctica médica (por ejemplo, "Ecografía"). La **fecha** también queda en texto plano.

### 2.3 Datos de salud cargados por el paciente

**[IMPLEMENTADO]** La pantalla "Mi salud" (alergias, condiciones, medicamentos y vacunas) se quitó de la interfaz. Ninguna función carga esos datos. El almacenamiento local conserva los campos, vacíos; no se envían al servidor ni a Drive.

- `js/data.js` → `seed()` (19–20).
- `docs/google-drive-alpha.md` (línea 95).

## 3. Información persistida en SQLite

**Archivo:** `DATABASE_PATH`. En Docker es `/var/lib/portal-data/portal.sqlite`, sobre el volumen persistente `portal-data`. **[ENTORNO]**

- Permisos: carpeta `0700`, archivo `0600`. Se crean con `umask 077`. **[IMPLEMENTADO]** `database.ts` → constructor (52–59); `src/server/index.ts` (19).
- **El archivo SQLite no está cifrado.** Solo se cifran los valores marcados abajo.

| Tabla | Contenido | ¿Cifrado? | Cuándo se borra | Referencia |
|---|---|---|---|---|
| `users` | id interno, `google_sub`, email, nombre | No | **Nunca** (no hay borrado de cuenta) | `upsertUser()` |
| `sessions` | hash HMAC del token de sesión, dueño, vencimiento | El token no se guarda, solo su HMAC | Al cerrar sesión; las vencidas, cuando se crea otra sesión | `createSession()`, `revokeSession()` (112–120) |
| `oauth_states` | Intento de ingreso en curso (nonce, verificador PKCE, propósito) | **Sí** (AES-256-GCM) | Al usarse o al vencer (10 min; limpieza perezosa) | `putOAuth()`, `takeOAuth()` (121–129) |
| `google_drive_connections` | Tokens OAuth, estado de Drive, carpeta raíz | **Sí**, los tokens | Los tokens se borran al desconectar Drive; la fila queda | `saveCredentials()`, `disconnect()` (138–192) |
| `file_uploads` | Subida en curso: id remoto, URL de sesión resumible, estado, job | La URL de sesión, **sí** | La URL se borra al terminar o desconectar; la fila queda | `saveUpload()`, `upload()` (193–202) |
| `studies` | Catálogo de estudios (§2.2) | No | **Nunca**. Si el archivo se borra de Drive, queda marcado `remote_missing` | `writeStudy()`, `markTrashed()` |
| `study_preferences` | Estudio oculto o visible | No | Nunca | `setHidden()` |
| `study_originals` | Versiones anteriores del registro cuando se reemplaza un archivo | No | Nunca | `writeStudy()` (259–266) |
| `drive_folders`, `upload_folders` | IDs de carpetas de Drive por paciente | No | Si la carpeta deja de ser válida | `reserveFolder()`, `forgetFolder()` |
| `drive_move_plans` | Plan de reorganización de carpetas (IDs, hashes, tamaños) | No | Vence a las 24 h; limpieza perezosa | `saveMovePlan()` (165–170) |
| `schema_migrations` | Versión del esquema | — | — | constructor |

### Cifrado de campos

**[IMPLEMENTADO]** Se usa AES-256-GCM con un IV aleatorio de 12 bytes. El valor va ligado a su contexto (`drive:<usuario>`, `oauth:<hash>`, `upload:<usuario>:<clave>`) como dato autenticado: un valor copiado a la fila de otro paciente no se puede descifrar. `database.ts` → `TokenCipher` (26–44).

**[ENTORNO] Clave:** `TOKEN_ENCRYPTION_KEY` (32 bytes en base64) vive en el archivo de entorno del servidor y no en la base. `config.ts` (129).

**[IMPLEMENTADO] Rotación de clave:** existe un script manual, sin conexión, que vuelve a cifrar todo con una clave nueva. `scripts/rotate-token-key.ts`.

## 4. Información almacenada en el navegador del paciente

| Almacenamiento | Contenido | Etiqueta | Referencia |
|---|---|---|---|
| `localStorage['portal_pacientes_google_<id>']` | Copia del catálogo (títulos, fechas, institución, tamaños, hashes), estudios nuevos o leídos, preferencias de lectura, historial de actividad y contacto. Navegadores que usaron versiones anteriores pueden conservar registros de "compartir" simulados, que ya no se muestran. | [IMPLEMENTADO] | `js/data.js` → `load()`, `P.save()` y `applyIdentity()`; `js/cloud.js` → `loadCloudCatalog()` |
| `localStorage['pp_auth_changed']` | Marca de tiempo para avisar a otras pestañas que cambió la sesión | [IMPLEMENTADO] | `js/app.js` (211, 225) |
| IndexedDB `portal_pacientes_files_<id>` | **Solo en modo piloto:** los PDF y ZIP completos | [IMPLEMENTADO] | `js/agent.js` → `P.files` (119–166); `js/traer.js` → `storeLiveFile()` (1177) |
| Cookie `portal_session` | Token aleatorio de sesión (httpOnly, SameSite=Lax, Secure si el origen es HTTPS, 8 h) | [IMPLEMENTADO] | `portal-auth.ts` → `sessionCookie()` (51) y callback (139–140) |
| Cookie `portal_oauth` | Vinculador del intento de ingreso (httpOnly, 10 min, solo para el callback) | [IMPLEMENTADO] | `portal-auth.ts` → `begin()` (95) |
| Cookie `portal_account` | Email de la última cuenta (httpOnly, 1 año, solo para `/api/auth/google/start`) | [IMPLEMENTADO] | `portal-auth.ts` (141) |
| Cookie `portal_remote` | Token de la pantalla remota (httpOnly, SameSite=Strict, dura lo que el login del laboratorio) | [IMPLEMENTADO] | `src/server/app.ts` (115) |

- **[IMPLEMENTADO]** En modo Google los PDF no se guardan en el navegador. El visor los pide al servidor con `cache: 'no-store'`. `js/cloud.js` → `P.readCloudPdf()` (129–131).
- **[IMPLEMENTADO]** Cada cuenta usa claves de almacenamiento distintas, derivadas del id interno. `js/data.js` → `applyIdentity()` (45–57).

## 5. Credenciales temporales de los laboratorios

| Aspecto | Comportamiento | Etiqueta | Referencia |
|---|---|---|---|
| Cómo llegan | Por POST a `/api/imports/:provider` con `credentials.username` y `credentials.password`. Se exige consentimiento explícito (`consent: true`) y, para RDC Chacabuco, aceptar sus términos (`providerTermsAccepted`). | [IMPLEMENTADO] | `src/server/app.ts` (162–197) |
| Transporte | Se rechazan si el origen no es HTTPS, salvo `localhost` | [IMPLEMENTADO] | `app.ts` (170–173) |
| Bloqueo con depuración | Se rechazan si el proceso corre con `PWDEBUG` o `DEBUG=pw:*` | [IMPLEMENTADO] | `app.ts` (174–176) |
| Dónde viven | En un campo privado de `OneUseLogin`, fuera del objeto del job, de sus eventos y de los checkpoints de Drive | [IMPLEMENTADO] | `src/jobs/login-credentials.ts` |
| Uso | Se leen **una sola vez** (`take()` las borra) para completar el formulario del laboratorio. Después se vacían los campos de la página. | [IMPLEMENTADO] | `src/browser/provider-login.ts` → `submitProviderLogin()` (94–109) |
| Revocación | Se descartan al terminar, cancelar o abortar el job | [IMPLEMENTADO] | `src/jobs/job-manager.ts` → `create()` (110–116) |
| Persistencia | No se escriben en SQLite, disco ni logs. No se restauran después de un reinicio. | [IMPLEMENTADO] | `job-manager.ts` → `restorePending()` (75) |
| Depuración | Los jobs con credenciales se marcan como sensibles: no se graba traza de Playwright ni se imprimen errores internos | [IMPLEMENTADO] | `src/browser/browser-host.ts` → `newContext()` (100); `src/jobs/agent-runner.ts` (82, 688) |
| Sesión del laboratorio | Cookies y almacenamiento quedan en un contexto de navegador aislado que se cierra al terminar | [IMPLEMENTADO] | `browser-host.ts` → `newContext()` (84–114) |

- **[PENDIENTE]** El texto que se le muestra al paciente para dar el consentimiento (`consent`) no está revisado legalmente.
- **[PENDIENTE]** No hay un acuerdo documentado con los laboratorios que autorice el acceso automatizado con las credenciales del paciente.


### 5.1 Guardado experimental y voluntario (solo entorno de prueba)

- **[IMPLEMENTADO]** Desactivado por defecto. El ensayo exige `NODE_ENV=test` exacto, modo Google, runner agent, HTTP directo en una interfaz loopback y depuración desactivada. La autorización para usar credenciales se pide para cada búsqueda, incluidos los términos de RDC. En los tres proveedores actuales el uso es transitorio y la casilla de guardado no se ofrece.
- **[IMPLEMENTADO]** SQLite `lab_credentials`: dueño, institución, generación aleatoria, identificador de clave y un fragmento enmascarado (como máximo dos caracteres finales para usuarios suficientemente largos). Usuario completo y contraseña se cifran juntos con AES-256-GCM, IV aleatorio de 12 bytes y datos autenticados que incluyen dueño, proveedor y generación. La clave no vive en SQLite.
- **[IMPLEMENTADO]** El servidor solo entrega al dueño autenticado la opción habilitada y el usuario enmascarado. Los endpoints tienen controles de origen, no habilitan CORS para Google, y las respuestas son `no-store`. El valor se descifra solamente al pedir una búsqueda autorizada y pasa al runner en `OneUseLogin`; no se devuelve al navegador ni se añade a jobs, SSE, checkpoints o trazas. Los resultados de pruebas no deben incluir secretos.
- **[IMPLEMENTADO]** El runner de Pérez Cambet, Centro DM y RDC Chacabuco conserva el login invisible y la intervención manual. Los tres tienen señales para encontrar la sesión y continuar la búsqueda, pero ninguna atribuye inequívocamente la aceptación a los campos exactos del intento, junto con una comprobación final de rechazo, términos y segundo factor. El runner no persiste credenciales en esos flujos. Un laboratorio sintético inyectado en pruebas permite comprobar el guardado tras consentimiento y aceptación explícita del intento.
- **[IMPLEMENTADO]** La API del ensayo permite consultar, usar con consentimiento y olvidar las entradas preexistentes. La interfaz actual oculta los controles del vault cuando el proveedor no admite guardado. La generación evita que una operación iniciada antes de «Olvidar mis datos» vuelva a guardar una entrada. Olvidar deja una marca técnica sin usuario ni contraseña para bloquear esa carrera. No cancela una conexión ya autorizada y en ejecución.
- **[PENDIENTE]** No hay un vencimiento automático; en la base activa la entrada permanece hasta actualizarla u olvidarla. Borrar en la app no borra copias anteriores de SQLite/WAL. Excluir el vault de backups siempre que sea viable; si no, cifrar, limitar acceso y retención, mantener clave separada y no restaurar las tablas del vault sobre el estado activo. Antes de restaurar un snapshot de pruebas, excluir o vaciar el vault sin habilitarlo. Antes de uso real se necesita política de retención, restauración y borrado documentada y revisada. Cerrar sesión no equivale a «Olvidar».
- **[PENDIENTE]** Revisar el riesgo de acceso al servidor con memoria y clave, pérdida de la clave, compromiso de cuenta, acuerdo con proveedores, respuesta ante incidentes y borrado integral de cuenta. El cifrado no protege contra un servidor que tenga acceso a la clave y esté comprometido.

#### Cómo habilitar en pruebas aisladas

Mantener `LAB_CREDENTIALS_ENABLED=false` fuera del ensayo. Usar `NODE_ENV=test`, `HOST=127.0.0.1` o `HOST=::1`, y `PUBLIC_BASE_URL` como `http://127.0.0.1:8787`, `http://localhost:8787` o `http://[::1]:8787` con el mismo `PORT` y la familia IP del listener. Las solicitudes HTTP y conexiones noVNC requieren un socket loopback directo, la autoridad configurada y ausencia de cabeceras de proxy reconocidas. Ejecutar el ensayo sin túnel ni proxy local. Un proceso local que retransmite solicitudes idénticas a las de un cliente local es indistinguible para el servidor.

El vault experimental no está disponible mediante ngrok en Ryzen. Para ensayar, usar un SQLite separado, modo `AUTH_MODE=google` con autenticación simulada y `runner=agent` con fixtures de laboratorio y sin Drive real. Definir `LAB_CREDENTIALS_ENABLED=true` y una `LAB_CREDENTIALS_ENCRYPTION_KEY` sintética (32 bytes base64, distinta de `TOKEN_ENCRYPTION_KEY`).

Por ejemplo, en PowerShell, asignar al proceso sin imprimir el valor: `$env:LAB_CREDENTIALS_ENCRYPTION_KEY = (node -p "require('node:crypto').randomBytes(32).toString('base64')")`. Para probar reinicios, reutilizar ese valor desde el almacén de secretos del entorno de pruebas, no regenerarlo en cada arranque. Para rotar, detener el ensayo, sustituir la clave y eliminar las entradas antiguas y copias según retención; las entradas anteriores no se descifran con la clave nueva y hay que volver a ingresarlas. No hay migración automática de credenciales entre claves.

### 5.2 OCR de comprobantes ejecutado en el navegador

- **[IMPLEMENTADO]** La foto se selecciona mediante la cámara o el selector nativo. La imagen se procesa en workers locales con Tesseract.js, sin APIs externas, subida al servidor ni persistencia deliberada de la foto o del texto. El usuario revisa y puede corregir los datos en memoria; siempre puede escribirlos y se exige autorización explícita antes de enviarlos para iniciar sesión. Cancelar o salir descarta el resultado y termina el worker. El navegador/sistema operativo controla si conserva una fotografía hecha con su cámara.
- **[IMPLEMENTADO]** Tesseract.js 7.0.0, core 7.0.0 LSTM en WASM y modelo español de @tesseract.js-data/spa 1.0.0; archivos servidos por el propio portal, con licencias en `portal-pacientes/js/ocr-vendor`. El motor se carga al elegir una imagen; la variante elegida y el modelo suman ~6,2 MB brutos en frío. Los tres núcleos alternativos no se descargan juntos.
- **[PENDIENTE]** Validar formatos reales con ejemplos anonimizados, permisos nativos, Safari/iPhone y rendimiento en equipos de gama baja. Los patrones se basan en fixtures sintéticos; no corregimos automáticamente credenciales dudosas ni adivinamos valores faltantes.

#### Cambios a revisar en la política de privacidad (no aplicados)

Describir separadamente el acceso temporal, el guardado voluntario, el tratamiento local del comprobante, cómo actualizar u olvidar credenciales, los plazos y límites de borrado de copias, las finalidades y la gestión de incidentes. Revisar qué acuerdos se requieren con los proveedores del laboratorio antes de cualquier piloto real.

## 6. Tokens OAuth y mecanismos de cifrado

| Elemento | Detalle | Etiqueta | Referencia |
|---|---|---|---|
| Flujo | Código de autorización del lado del servidor con PKCE S256, `state` de 32 bytes y `nonce`. El `state` se vincula al navegador con la cookie `portal_oauth`. | [IMPLEMENTADO] | `google-oauth.ts` → `authorization()`; `portal-auth.ts` → `begin()` |
| Validación del ID token | Firma RS256 contra las claves públicas de Google (mínimo 2048 bits), emisor, audiencia, vencimiento, `nonce` y `email_verified=true` | [IMPLEMENTADO] | `google-oauth.ts` → `verifyIdentity()` (56–87) |
| Tokens guardados | Access token, refresh token, vencimiento y scope, cifrados (§3) | [IMPLEMENTADO] | `database.ts` → `saveCredentials()` |
| ID token | Se valida y se descarta; no se guarda | [IMPLEMENTADO] | `portal-auth.ts` → callback (117) |
| Renovación | Con el refresh token, contra el endpoint fijo de Google | [IMPLEMENTADO] | `google-drive.ts` → `accessToken()` (44–63) |
| Destinos de red | Solo endpoints fijos de Google: OAuth, token, revoke, certs y Drive API v3. Cualquier otro destino se rechaza. | [IMPLEMENTADO] | `google-oauth.ts` (10–11, 53); `google-drive.ts` → `request()` (66) |
| Sesión del Portal | Token aleatorio de 32 bytes. En la base solo queda su HMAC-SHA256 con `SESSION_SECRET`. | [IMPLEMENTADO] | `portal-auth.ts` (43–44, 139) |
| Secretos | `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET` y `TOKEN_ENCRYPTION_KEY` viven en el archivo de entorno | [ENTORNO] | `config.ts` (126–129) |
| Protección CSRF | En modo Google, toda mutación exige el encabezado `Origin` exacto | [IMPLEMENTADO] | `portal-auth.ts` (59–66) |

**[ENTORNO]** El cifrado en tránsito entre el navegador y el Portal depende del proxy o túnel que esté delante (§11). La aplicación no termina TLS por sí misma. En modo Google, `PUBLIC_BASE_URL` tiene que ser HTTPS; la única excepción es `localhost` fuera de producción. `config.ts` (122–124).

## 7. Permisos solicitados a Google

| Scope | Para qué | Referencia |
|---|---|---|
| `openid`, `email`, `profile` | Identificar al paciente | `google-oauth.ts` → `authorization()` (24) |
| `https://www.googleapis.com/auth/drive.file` | Crear y leer **solo** los archivos y carpetas que crea el propio Portal. No da acceso al resto del Drive. | `google-oauth.ts` (6, 24) |

Otros parámetros del pedido, todos **[IMPLEMENTADO]**:

- `access_type=offline`: pide un refresh token, para subir aunque el paciente no esté mirando.
- `include_granted_scopes=true`.
- `hl=es-419`.
- `prompt=consent` solo al reconectar Drive; `prompt=select_account` solo en "Cambiar de cuenta".
- `login_hint` con la cuenta recordada.

Referencia: `google-oauth.ts` (27–34).

**[IMPLEMENTADO] El Portal nunca recorre el Drive completo.** Todas las búsquedas filtran por `appProperties` `pp_app=portal-pacientes-v1` y `pp_owner=<id interno>`. `google-drive.ts` → `reconcileCatalog()` (515–520) y `findFolder()` (134).

**[ENTORNO]** El proyecto de Google Cloud está en modo **Prueba**. En ese modo Google limita los usuarios a la lista de prueba y puede invalidar el refresh token a los 7 días (`docs/google-drive-alpha.md`, línea 36). Publicar la app requiere URLs de política de privacidad y página principal: es el motivo de este inventario.

## 8. Archivos almacenados en Google Drive

| Aspecto | Detalle | Etiqueta | Referencia |
|---|---|---|---|
| Ubicación | `Portal Pacientes/<Institución>/` en el Drive del paciente (por ejemplo, `Portal Pacientes/Pérez Cambet/`) | [IMPLEMENTADO] | `google-drive.ts` → `folder()` (139–172); `src/storage/drive-organization.ts` (2) |
| Nombre del archivo | `AAAA-MM-DD - Institución - Tipo - Informe.pdf` o `... - Imágenes DICOM.zip`. El tipo sale de una lista cerrada; nunca se copia texto libre del laboratorio. Si el nombre ya existe, se agrega parte del hash. | [IMPLEMENTADO] | `src/storage/drive-filename.ts` → `driveFilenameBase()` y `driveFilenameCandidates()` |
| Metadatos invisibles (`appProperties`) | `pp_app`, `pp_owner` (id interno, no el email), `pp_sha256`, `pp_md5`, `pp_kind`, `pp_provider`, `pp_source` (hash) | [IMPLEMENTADO] | `google-drive.ts` → `uploadOne()` (331–333) |
| Integridad | Antes de subir se verifican tamaño y SHA-256. Después de subir se comparan tamaño, MIME, dueño, hash y MD5 con lo que informa Drive. | [IMPLEMENTADO] | `google-drive.ts` → `uploadOne()` (296–300) y `verifyRemote()` (187–192) |
| Compartir | El Portal no cambia permisos de Drive. Si un archivo aparece compartido, no se lo trata como propio. | [IMPLEMENTADO] | `drive-organization.ts` → `privateAppFile()` (11–14) |
| Borrado | "Eliminar" manda el archivo **a la papelera** de Drive (`trashed: true`); no lo borra definitivamente. El catálogo queda como `remote_missing`. | [IMPLEMENTADO] | `google-drive.ts` → `trash()` (431–435); `app.ts` → `DELETE /api/studies/:id` (354–357) |
| Abrir en Drive | Redirige a `https://drive.google.com/file/d/<id>/view`, sujeto a los permisos del propio Drive | [IMPLEMENTADO] | `google-drive.ts` → `open()` (425) |
| Descarga | El servidor transmite el archivo desde Drive sin guardarlo. Corta si la sesión se cierra durante la descarga. | [IMPLEMENTADO] | `app.ts` → `GET /api/studies/:id/download` (343–353) |
| Espacio | Usa la cuota del paciente. Si se llena, el estado pasa a `storage_full`. | [IMPLEMENTADO] | `google-drive.ts` → `request()` (91) |

## 9. Archivos temporales y períodos de retención

### 9.1 Archivos temporales

| Ubicación | Contenido | Cuándo se borra | Etiqueta | Referencia |
|---|---|---|---|---|
| `TMP_DIR/<jobId>/<uuid>.pdf\|.zip`. En Docker es `/var/lib/portal/import-jobs`, un `tmpfs` en RAM de 1 GB. | Archivo descargado del laboratorio | Al terminar la subida y la entrega; al cancelar, fallar o vencer el job; a los `FILE_RETENTION_MINUTES` (5) si terminó bien; al apagar el servidor; al iniciar el servidor, si quedaron restos | [IMPLEMENTADO] + [ENTORNO] | `file-store.ts` → `cleanup()`; `job-manager.ts` → `onTerminal()` (305–339); `index.ts` (26–27, 146); `compose.yaml` (`tmpfs`) |
| `<carpeta de DATABASE_PATH>/pending-imports/<jobId>/`. En Docker queda **en el volumen persistente**. | Copia del archivo más un `manifest.json` con la lista de estudios elegidos (título, fecha, protocolo, etc.) y el id interno del dueño. **Sin tokens ni credenciales.** | Al terminar el job o, como máximo, a los `JOB_TTL_MINUTES` (20) desde su creación. Un barrido corre cada 60 s. | [IMPLEMENTADO] + [ENTORNO] | `src/storage/pending-imports.ts`; `job-manager.ts` (62, 234, 331–333) |

**Para qué existe la copia en `pending-imports`:** si el servidor se reinicia a mitad de una subida a Drive, permite terminarla sin volver a entrar al laboratorio. Se restaura sin navegador ni credenciales. `job-manager.ts` → `restorePending()` (65–83).

**Nombres de archivo:** son UUID; nunca llevan DNI, nombre ni protocolo. Permisos `0600`, carpetas `0700`. `file-store.ts` (23–27, 56–61).

### 9.2 Resumen de retención

| Dato | Retención | Etiqueta |
|---|---|---|
| Credenciales del laboratorio | Por defecto hasta su único uso o fin del job; si se opta por guardarlas en el experimento, hasta actualizarlas u olvidarlas (§5.1) | [IMPLEMENTADO] |
| Job en memoria (lista de estudios, estado) | `JOB_RETENTION_MINUTES` (2) después de terminar, o 5 si terminó bien; máximo `JOB_TTL_MINUTES` (20) | [ENTORNO] (`config.ts` 160–162) |
| Archivo temporal | Ver §9.1 | [IMPLEMENTADO] + [ENTORNO] |
| Sesión del Portal | 8 h | [IMPLEMENTADO] (`portal-auth.ts` 47) |
| Intento OAuth | 10 min | [IMPLEMENTADO] |
| Plan de reorganización de Drive | 24 h | [IMPLEMENTADO] |
| Cookie `portal_account` | 1 año | [IMPLEMENTADO] |
| Usuario, catálogo y preferencias en SQLite | **Indefinida** | [PENDIENTE] definir política |
| Tokens de Drive | Hasta desconectar Drive (o hasta que Google los invalide) | [IMPLEMENTADO] |
| `localStorage` del navegador | Indefinida, hasta que el paciente borre los datos del navegador | [PENDIENTE] |
| Logs de Docker | Rotación de 3 archivos de 10 MB | [ENTORNO] (`compose.yaml` → `logging`) |

## 10. Logs y mecanismos de depuración

| Mecanismo | Comportamiento | Etiqueta | Referencia |
|---|---|---|---|
| Logger de la aplicación | Lista blanca de campos operativos: estado, código de error, contadores, duración y proveedor. Cualquier otro campo se descarta. Los textos que no tienen forma de identificador simple se reemplazan por `[redacted]`. Del id de job solo se registran 8 caracteres. Sale por la salida estándar. | [IMPLEMENTADO] | `src/security/logger.ts` → `formatLine()` y `createLogger()` |
| Qué no registra | Emails, nombres, IP, tokens, URLs del laboratorio ni contenido de páginas. *Verificado por diseño de la lista blanca, no por auditoría de cada llamada.* | [IMPLEMENTADO] | ídem |
| Nivel | `LOG_LEVEL`: `silent`, `info` o `debug` | [ENTORNO] | `config.ts` (194) |
| Destino de logs | Driver `json-file` de Docker, en el host | [ENTORNO] | `compose.yaml` |
| Traza de Playwright (capturas y DOM) | Solo con `PLAYWRIGHT_DEBUG_ARTIFACTS=true`. Se guarda en `portal-pacientes-agent/debug-artifacts/`. Nunca para jobs con credenciales. **Prohibida en modo Google y en producción:** el servidor no arranca si está activa. | [IMPLEMENTADO] | `browser-host.ts` (100–108); `config.ts` (134, 142); `index.ts` (29–35) |
| Errores internos completos | Solo con `AGENT_DEBUG_ERRORS=true` y nunca en jobs sensibles. Prohibido en modo Google y en producción. | [IMPLEMENTADO] | `agent-runner.ts` (688); `config.ts` (134, 142) |
| Estructura del proveedor | `PROVIDER_DEBUG_STRUCTURE`: solo contadores y tipos de página | [ENTORNO] | `config.ts` (179) |
| Retención extendida del visor (Pixeon/RDC) | Mantiene abierta la ventana del laboratorio hasta 120 s después de un error. Solo fuera de producción. | [ENTORNO] | `config.ts` (174–177); `job-manager.ts` (308–325) |
| Pantalla remota (noVNC) | `x11vnc` escucha solo en `localhost`; se accede con un token aleatorio por job en una cookie, comparado en tiempo constante. **No se graba.** | [IMPLEMENTADO] | `src/server/remote-desktop.ts` (118–124, 163–167) |
| Errores HTTP | Respuesta genérica con un código, sin detalles internos | [IMPLEMENTADO] | `app.ts` (368–370) |

## 11. Intervención de terceros

| Tercero | Qué recibe | Etiqueta | Referencia |
|---|---|---|---|
| **Google (identidad)** | Pedido de ingreso con `login_hint` (email recordado); intercambio de código; validación de tokens | [IMPLEMENTADO] | `google-oauth.ts` |
| **Google Drive** | Los archivos médicos completos, sus nombres y `appProperties`. Quedan en la cuenta del paciente, bajo las condiciones de Google. | [IMPLEMENTADO] | `google-drive.ts` |
| **Google Fonts** | El frontend carga la fuente Inter desde `fonts.googleapis.com` y `fonts.gstatic.com`, así que Google ve la IP y el user-agent del paciente. Las páginas de Pérez Cambet y Centro DM también pueden cargar fuentes de Google dentro del navegador del servidor. | [IMPLEMENTADO] | `portal-pacientes/index.html` (10–12); `src/providers/*/…provider.ts` (`staticHosts`) |
| **Laboratorios** (Pérez Cambet en `biodatasa.com.ar`; Centro DM en `estudios.centrodm.com.ar` y `curie.centrodm.com.ar:8090`; RDC Chacabuco en `rdcchacabuco.from-ar.com`) | Las credenciales del paciente y la navegación automatizada desde la IP del servidor | [IMPLEMENTADO] | `src/providers/*/…provider.ts`; `src/security/domain-policy.ts` |
| Lista de dominios permitidos | El navegador automatizado solo carga los dominios declarados para cada laboratorio; el resto se bloquea | [IMPLEMENTADO] | `domain-policy.ts`; `src/browser/session.ts` → `install()` |
| **ngrok** | No aparece en el código. Lo usa el operador como túnel público hacia el contenedor (`docs/google-drive-alpha.md`, líneas 16, 31 y 47). Por cómo funciona ngrok, el TLS de `*.ngrok-free.dev` termina en su infraestructura, que ve el tráfico descifrado, incluidos archivos y credenciales en tránsito. **Hay que confirmarlo con la configuración real del túnel.** | [ENTORNO] | — |
| **Modelos de IA externos** (Anthropic, OpenAI) | **No se usan en modo Google:** el servidor exige `LLM_PROVIDER=rules` y no arranca de otra forma. En modo piloto podrían recibir una versión enmascarada de la estructura de la página. | [IMPLEMENTADO] + [ENTORNO] | `config.ts` (134); `src/security/sanitize.ts` |
| Ollama | Solo local; un host remoto requiere habilitarlo de forma explícita | [ENTORNO] | `config.ts` (103–106) |
| WhatsApp / teléfono | No se usan: el Portal no ofrece ayuda humana por teléfono ni WhatsApp. | [IMPLEMENTADO] | — |

## 12. Qué sucede al cerrar sesión

`POST /api/auth/logout` → `portal-auth.ts` (150–156) y `js/app.js` → `P.actions.logout`.

| Efecto | Etiqueta |
|---|---|
| Se borra la sesión de SQLite y la cookie `portal_session` | [IMPLEMENTADO] |
| Se cancelan las importaciones en curso del paciente, lo que borra los temporales y descarta las credenciales | [IMPLEMENTADO] |
| El frontend deja de usar el almacenamiento de esa cuenta | [IMPLEMENTADO] |
| **No** se borra el `localStorage` de la cuenta: la copia del catálogo, los datos de salud propios y la actividad quedan en el navegador | Comportamiento actual |
| **No** se borra la cookie `portal_account` (email recordado, 1 año) | Comportamiento actual |
| **No** se revocan los tokens de Drive: el Drive sigue conectado para el próximo ingreso | Comportamiento actual |

> En una computadora compartida, la próxima persona que use ese navegador no puede entrar al Portal sin ingresar con Google. Sin embargo, los datos de `localStorage` siguen físicamente en el equipo, y el ingreso le sugiere a Google la última cuenta usada. **[PENDIENTE]** Ofrecer "Cerrar sesión y borrar datos de este dispositivo".

## 13. Qué sucede al desconectar Google Drive

`POST /api/drive/disconnect` → `app.ts` (311–320).

| Efecto | Etiqueta | Referencia |
|---|---|---|
| Se cancelan las importaciones en curso | [IMPLEMENTADO] | `app.ts` (313) |
| Se invalida cualquier renovación de token en curso | [IMPLEMENTADO] | `google-drive.ts` → `forgetAuthorization()` |
| Se borran de SQLite los tokens y las URLs de subida, y el estado pasa a `disconnected` | [IMPLEMENTADO] | `database.ts` → `disconnect()` (185–192) |
| Se pide a Google que revoque el token. La respuesta informa `revocationConfirmed: false` si falla. | [IMPLEMENTADO] | `app.ts` (317–319) |
| **No** se borran los archivos del Drive del paciente: siguen siendo suyos | [IMPLEMENTADO] |  |
| **No** se borra el catálogo (`studies`) ni el usuario en SQLite | Comportamiento actual |  |
| Un ingreso posterior **no** reconecta Drive en silencio: hace falta un consentimiento nuevo que entregue un refresh token | [IMPLEMENTADO] | `portal-auth.ts` → callback (133–136); test "never reconnects a disconnected Drive" |

## 14. Mecanismos de eliminación de cuenta y datos

| Acción disponible hoy | Alcance | Etiqueta |
|---|---|---|
| Ocultar un estudio | Solo cambia su visibilidad; no borra nada | [IMPLEMENTADO] (`setHidden()`) |
| Eliminar un estudio | Lo manda a la papelera de Drive; el registro queda en SQLite como `remote_missing` | [IMPLEMENTADO] (`trash()`) |
| Desconectar Drive | Borra los tokens; conserva usuario y catálogo | [IMPLEMENTADO] |
| Borrar los datos del navegador | Lo hace el paciente desde la configuración del navegador | Fuera del Portal |

**[PENDIENTE]** Hoy no existe:

- borrar la cuenta (no hay ningún `DELETE` sobre `users`, `studies`, `study_preferences`, `study_originals` ni `file_uploads`);
- exportar o acceder a los datos que guarda el servidor (más allá de verlos en la app);
- borrar de forma definitiva, desde el Portal, los archivos de Drive (hoy quedan en la papelera);
- purgar automáticamente las sesiones vencidas sin depender de un ingreso nuevo.

## 15. Medidas de aislamiento entre pacientes

| Medida | Etiqueta | Referencia |
|---|---|---|
| Todas las consultas a SQLite filtran por `owner_id` | [IMPLEMENTADO] | `database.ts` (todas las consultas) |
| Los tokens cifrados van ligados al usuario: no se pueden mover a otra fila | [IMPLEMENTADO] | `TokenCipher`; contextos `drive:<id>` |
| Un job solo es visible para su dueño (API, SSE, archivos y escritorio remoto). Se vuelve a verificar durante los streams. | [IMPLEMENTADO] | `job-manager.ts` → `getForOwner()`; `app.ts` (72–77, 212–219, 350) |
| En Drive solo cuentan archivos con `pp_owner` del paciente, propios y no compartidos | [IMPLEMENTADO] | `drive-organization.ts` → `privateAppFile()` |
| Un contexto de navegador aislado por job: cookies, almacenamiento y caché no se comparten, y los service workers están bloqueados | [IMPLEMENTADO] | `browser-host.ts` → `newContext()` |
| Una sola importación a la vez en todo el servidor | [ENTORNO] (`MAX_CONCURRENT_JOBS=1`, obligatorio en modo Google) | `config.ts` (121) |
| Escritorio remoto protegido con token por job y cookie con ruta propia | [IMPLEMENTADO] | `remote-desktop.ts` (163–167) |
| Al cambiar de cuenta en el mismo navegador se cancelan los jobs de la cuenta anterior | [IMPLEMENTADO] | `portal-auth.ts` → callback (138) |
| En el navegador, almacenamiento separado por cuenta | [IMPLEMENTADO] | `js/data.js` → `applyIdentity()`; `js/agent.js` → `setScope()` |
| Contenedor con sistema de archivos de solo lectura, sin capabilities, `no-new-privileges`, perfil seccomp propio y usuario 1000 | [ENTORNO] | `compose.yaml` |

## 16. Copias de seguridad

- **[PENDIENTE] El código no hace copias de seguridad automáticas.** No hay tareas programadas, exportación ni replicación de SQLite.
- **[ENTORNO]** Hay un procedimiento manual documentado para el operador, a correr antes de actualizar. Copia `/var/lib/portal-data` a `$HOME/portal-backups/...` con permisos `700` y advierte que esa copia *"contiene datos de pacientes y tokens cifrados"*. `docs/drive-instituciones.md` (líneas 55, 72–88).
- **[IMPLEMENTADO] Recuperación parcial por diseño:**
  - el id interno del paciente es determinístico;
  - los archivos de Drive llevan `appProperties`.
  
  Por eso, si se pierde la base, "Actualizar mis estudios" puede reconstruir el catálogo desde el Drive del paciente. Los títulos originales no se recuperan. `database.ts` → `upsertUser()` (103); `google-drive.ts` → `reconcileCatalog()`.
- **[PENDIENTE]** Falta definir:
  - frecuencia de backup;
  - cifrado de las copias;
  - dónde se guardan;
  - cuánto tiempo se conservan;
  - cómo se aplica una baja de cuenta a las copias existentes.

## 17. Limitaciones actuales y funciones de privacidad no implementadas

### Alcance de la interfaz

El Portal solo trae, muestra y descarga estudios. Se quitaron tres funciones que prometían algo que el sistema no hace:

- **Compartir estudios**: era una simulación local. Se borró `js/share.js`.
- **Mi salud**: una ficha de salud que nada completaba.
- **Mi perfil → Privacidad**: listaba "instituciones autorizadas" a enviar información. En realidad, las credenciales se usan una sola vez.

También se corrigieron los textos de Ayuda y del flujo "Traer" que decían que el Portal no recibe la contraseña del laboratorio.

### Limitaciones técnicas

1. La base SQLite no está cifrada como archivo. Solo se cifran los tokens y las sesiones OAuth (§3).
2. El título y la fecha de cada estudio quedan en texto plano en SQLite (§2.2).
3. El TLS depende del túnel o proxy (§6, §11). Con ngrok, un tercero procesa el tráfico descifrado.
4. Las importaciones dependen de la IP y del navegador del servidor. Los laboratorios ven los accesos como si vinieran del Portal.
5. Mientras el proyecto de Google esté en modo Prueba, puede vencer el acceso a Drive a los 7 días.
6. Cerrar sesión no borra los datos del dispositivo ni la cuenta recordada (§12).
7. "Eliminar" un estudio lo manda a la papelera de Drive y no lo borra definitivamente (§8).
8. No hay registro de auditoría de accesos por paciente: los logs son operativos y no identifican a la persona.
9. La lista blanca del logger reduce el riesgo, pero no se auditó cada llamada.

### Pendientes de privacidad, para decidir o construir

| # | Pendiente |
|---|---|
| P1 | Página pública de política de privacidad y página principal (las exige Google para publicar). |
| P2 | Condiciones del servicio. |
| P3 | Texto del consentimiento para usar las credenciales del laboratorio, y base para el acceso automatizado. |
| P4 | Borrar la cuenta y todos sus datos del servidor (y decidir qué pasa con Drive). |
| P5 | Exportar o acceder a los datos del servidor. |
| P6 | "Cerrar sesión y borrar este dispositivo", que limpie `localStorage` y la cookie `portal_account`. |
| P7 | Política de retención del catálogo y del usuario en SQLite. |
| P8 | Backups: frecuencia, cifrado, ubicación y retención. |
| P9 | Definir el proxy o hosting HTTPS definitivo y si sigue ngrok. |
| P10 | Servir la fuente Inter desde el propio Portal, para no exponer la IP a Google Fonts. |
| P11 | ~~Quitar "Compartir"~~: hecho. |
| P12 | Revisión legal sobre datos de salud como datos sensibles (Ley 25.326) e inscripción de la base ante la AAIP, **a confirmar por un abogado**. |
| P13 | Canal de contacto real para consultas de privacidad (correo del responsable). |
| P14 | Registro de auditoría de accesos, si el abogado lo considera necesario. |

---

*Para mantener este documento:* si cambia algún archivo citado, hay que revisar la sección correspondiente. Las líneas son aproximadas; lo que sirve como referencia estable es el nombre de la función.
