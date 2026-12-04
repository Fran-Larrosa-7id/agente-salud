# Diagnóstico local del login automático de Pérez Cambet

El diagnóstico es un observador interno y pasivo, apagado salvo que la composición del runner le entregue un receptor. Reutiliza el click, las respuestas y las comprobaciones que ya hace el login de Pérez Cambet. Se suscribe a los eventos del contexto y del frame para distinguir las solicitudes de navegación y el commit del documento. Los demás laboratorios y los ingresos manuales sin credenciales no lo ejecutan.

## Repetición sintética

Desde `portal-pacientes-agent`, usá Chromium ya disponible en un entorno aislado con loopback y sin salida a Internet. La prueba inyecta el receptor en `JobManager` mediante `agentRunnerFactory` y consume el resultado en memoria con aserciones.

```powershell
$env:SYNTHETIC_ONLY='1'
node --import tsx --test --test-concurrency=1 test/unit/percamb-login-diagnostic.test.ts test/e2e/percamb-login-diagnostic.test.ts
```

La prueba no carga `.env`. Con la infraestructura Linux de noVNC ya disponible, `SYNTHETIC_ONLY=1 npm run test:remote` incluye la intervención real sobre el Chromium del fixture. Los fixtures verifican los criterios del instrumento. La aceptación efectiva del portal de Pérez Cambet requiere una futura comprobación autorizada.

## Activación y lectura futura autorizadas

Para una sesión local autorizada, usar una composición aislada en el mismo proceso y habilitar la opción solamente para el intento a observar. En la composición del agente, el punto de inyección es la llamada a `agentRunnerFactory` de `src/server/index.ts`. El receptor se lee desde el código local que controla el intento, una vez que concluyó el login automático o su fallback. La opción es una dependencia de TypeScript. El arranque normal la omite y no hay variable de entorno para activarla.

```ts
import { createPercambDiagnosticInbox } from './browser/percamb-login-diagnostic.js';
import { agentRunnerFactory } from './jobs/agent-runner.js';

const inbox = createPercambDiagnosticInbox();
const runnerFactory = agentRunnerFactory({
  host, createModel: () => createModel(config.llm),
  percambLoginDiagnostic: inbox.receive,
});
// Pasar runnerFactory al JobManager de la sesión local aislada.
// Al concluir el tramo de autenticación en el propio proceso:
const summary = inbox.take();
```

Los imports del ejemplo son relativos a `src`; desde `src/server/index.ts` se usa `../browser/` y `../jobs/`. `take()` devuelve `undefined` hasta que llega un resultado y vacía el receptor al leerlo. Usar un receptor para un único intento y retirar la inyección al finalizar. Mantener la lectura en memoria en ese proceso local. La entrega no espera al receptor y sus errores no afectan el login.

## Interpretación

| Campo | Evidencia |
| --- | --- |
| `contexto_nuevo` | El contexto del job era nuevo y la lectura existente previa al click identificó un formulario principal sin sesión autenticada. |
| `envio_unico` | Después de armar la observación en el click se vio un único POST candidato en el frame principal, al origen y acción esperados. |
| `respuesta_correlacionada` | El POST y las redirecciones observadas se enlazaron por identidad de `Request`, con sus respuestas y un commit sin navegación competidora en ese frame. |
| `resultados_confirmados` | La comprobación existente confirmó los resultados y la lectura del frame principal aportó evidencia propia, como el encabezado reconocido o el mensaje de lista vacía acompañado por la acción de cerrar sesión. El indicador puede ser verdadero aunque no se pueda atribuir la navegación al POST. |
| `sin_fallback` | El runner no pasó el control al paciente durante ese intento. |

`compatible_con_aceptacion` exige las cinco señales y la confirmación limpia del documento correlacionado, sin rechazo, términos pendientes, desafío ni una navegación posterior. Una coincidencia de URL carece de valor por sí sola. Un envío desde iframe, una respuesta fuera de orden o una redirección faltante dejan el intento inconcluso cuando el vínculo no puede comprobarse. El diagnóstico indica compatibilidad con la aceptación del intento, sin inferir una identidad ni verificar el contenido del formulario.

`rechazo` requiere que la lectura del frame principal muestre la señal de rechazo en el documento del POST correlacionado, incluso con HTTP 200. Una alerta o una señal exclusiva de un iframe quedan sin atribución en el diagnóstico. Un MFA, CAPTCHA o modal de seguridad se marca `desafio` si el intento termina en autenticación posterior o vence el plazo tras haberse observado el desafío. La cancelación, el fallo genérico y el timeout sin desafío observado dan `inconcluso`. La sesión previa y la evidencia ambigua no permiten informar aceptación compatible.

El receptor recibe solo los cinco booleanos y el veredicto. Las identidades de objetos y las comparaciones de navegación quedan dentro del observador hasta que termina el intento. No se inspeccionan cuerpos, campos, cabeceras ni cookies para hacer el diagnóstico. No hay salida por logs, HTTP, SSE, base de datos, HAR, captura ni traza. El diagnóstico no participa en el guardado de credenciales.
