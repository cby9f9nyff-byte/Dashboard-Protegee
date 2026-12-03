# PROTEGE // MONITOR — Guía de instalación y código

**Distribución fuente 0.2.4-RC2-P3 · Dashboard B0.5 · Motor 5.3**

Esta entrega reúne la API SQL, el puente de extracción, el motor y la interfaz. Incluye todas las revisiones necesarias. Para consultar un resultado en disco basta con Python y un navegador. Para extraer desde SQL se requieren además Windows, el SDK de .NET y la configuración aprobada por Ingeniería. Guarda los datos, credenciales y lotes fuera de esta distribución.

## 1. Arranque rápido

### A. Abrir la interfaz sin conectar SQL (Windows o macOS/Linux)

1. Descomprime el ZIP completo en una carpeta nueva. Si actualizas desde P2, conserva la instalación anterior y sus resultados por separado.
2. Instala Python 3.10 o superior (el tablero y el motor utilizan la biblioteca estándar). Abre una terminal en la raíz de la carpeta, donde está esta guía.
3. Comprueba el paquete recién extraído con `python -B verificar_entrega.py` en Windows o `python3 -B verificar_entrega.py` en macOS o Linux. El resultado esperado es `INTEGRIDAD_OK`. Si indica diferencias, revisa los nombres y las huellas antes de usar esa copia.
4. Entra en `aplicacion` y ejecuta:

   **Windows (PowerShell):**
   ```powershell
   cd .\aplicacion
   python -B .\b05\servir.py --port 18780
   ```

   **macOS:**
   ```sh
   cd aplicacion
   python3 -B b05/servir.py --port 18780
   ```

5. Abre `http://127.0.0.1:18780/` en el navegador. Sin un contrato B válido, la interfaz muestra que no hay datos/fuente configurada. No significa que los equipos estén sanos. Para detenerla, pulsa Ctrl+C en la terminal.

### B. Obtener datos reales desde SQL Server (Windows)

Requiere autorización de Ingeniería, acceso a la red y servidor aprobados, cuenta de lectura específica, Windows PowerShell 5.1, Python disponible como `python` y .NET SDK 10. El archivo `global.json` solicita 10.0.100 y permite avanzar a la última feature del SDK. La restauración requiere NuGet o caché autorizada; las dependencias están fijadas en `packages.lock.json`. No se requiere Node ni instalar paquetes JavaScript para la operación del navegador.

Desde `aplicacion`, en PowerShell:

```powershell
dotnet restore .\ApiSql_RC2\Protege.ApiSql.csproj --locked-mode
dotnet build .\ApiSql_RC2\Protege.ApiSql.csproj --configuration Release --no-restore
```

Guarda los documentos privados en una carpeta autorizada. En los ejemplos, sustituye `C:\RUTA_PRIVADA` por la ubicación real. El plan de fuentes y la autorización TLS admiten UTF-8 con o sin marca de orden de bytes (BOM), incluido el UTF-8 que escribe Windows PowerShell 5.1.

| Plantilla | Nombre local sugerido | Qué completar con Ingeniería |
|---|---|---|
| `piloto.local.example.json` | `piloto.local.json` | Servidor, base, usuario aprobado, certificado, ventana SQL, referencia de reloj, rutas del plan y salida. |
| `plan_fuentes.pendiente.json` **o** `plan_fuentes.piloto.pendiente.json` | `plan_fuentes.local.json` | Tablas físicas, columnas y tipos temporales reales, intervalos sin superposición, evidencia, responsable y vigencia. |
| `autorizacion_tls.pendiente.json` | `autorizacion_tls.local.json` | Sólo para la excepción TLS temporal expresamente autorizada: identidad, destino, fechas UTC, evidencia y revisión de permisos. |

Las fechas y tablas del ejemplo piloto son ilustrativas. Los estados `PENDING` no constituyen aprobación; no los cambies para forzar el arranque. El plan exige `AUTHORIZED_EVIDENCE` sustentado; la autorización de excepción exige `AUTHORIZED` sustentado. Las rutas relativas se resuelven respecto al archivo de configuración privado. No guardes contraseñas, tokens ni cadenas de conexión en esos JSON: el lanzador pide la contraseña interactivamente y crea claves de sesión. Guarda resultados fuera de esta distribución, con permisos adecuados.

Antes de ejecutar, Ingeniería debe verificar las seis columnas originales de las fuentes, el alcance de SELECT y la ausencia de escritura/control sobre las fuentes seleccionadas en el piloto, la identidad, los roles y las capacidades administrativas. No pruebes escrituras. Confirma que `rec_tfechahora` y el offset fijo -360 del lanzador corresponden a la instalación: si no, detén el piloto y solicita una adaptación revisada. La cobertura analítica no se presupone.

Selecciona el modo previamente aprobado. `Normal` exige certificado verificable; no debe usarse para eludir un rechazo de la política piloto. `PilotException` sólo es válido con autorización expresa, limitada a Development/loopback, con cifrado y vigencia máxima de 24 horas; no sustituye la validación del certificado en producción.

Ejemplo **sólo si el modo PilotException está aprobado** (no ejecutar con plantillas pendientes):

```powershell
powershell.exe -NoProfile -File .\scripts\Iniciar-Piloto-Win51-RC2.ps1 -Mode PilotException -ConfigPath C:\RUTA_PRIVADA\piloto.local.json -ValidateOnly
```

`-ValidateOnly` comprueba la vigencia, el plan, el reloj, el destino configurado y la ventana sin abrir SQL. El máximo predeterminado es **192 horas**. El intervalo incluye `FromSql` y excluye `UntilSql`. Las lecturas y sus páginas posteriores deben quedar dentro de la ventana de la sesión. Si se inicia la API SQL directamente, deben configurarse tanto `Session__FromSql` como `Session__UntilSql`. Para extraer, elige un intervalo y unos límites aprobados.

```powershell
powershell.exe -NoProfile -File .\scripts\Iniciar-Piloto-Win51-RC2.ps1 -Mode PilotException -ConfigPath C:\RUTA_PRIVADA\piloto.local.json -ExtractOnce -PageSize 100 -MaxPages 2 -MaxRows 100
```

El puerto 18782 debe estar libre. No uses `-SkipBuild` la primera vez. El lanzador valida versión y revisión, inicia API y puente, y cierra la sesión al finalizar. Sin `-ExtractOnce` mantiene una sesión hasta Q o vencimiento. `/health` sólo indica que el proceso está activo, no que SQL funcione. Una extracción incompleta, un límite alcanzado o un error no equivalen a un lote aprobado. No cambies permisos, modos ni autorizaciones para suprimir errores.

El piloto prepara los archivos en una carpeta temporal `.pendiente-…` dentro del directorio de salida autorizado. La carpeta hereda los permisos del directorio de salida, incluida la lectura por cuentas de servicio aprobadas cuando corresponda. Tras validar los archivos, cerrar los procesos y revisar de nuevo la vigencia, el lanzador renombra la carpeta como `lote-…`. Los fallos ordinarios limpian el intento. Un apagado forzado puede dejar una carpeta pendiente, que debe quedar fuera de la lista de lotes consumibles.

| Archivo de un lote P3 del piloto | Contenido |
|---|---|
| `entrada-a.json` | Eventos normalizados con sus identidades, marcas y banderas de calidad. |
| `salida-b.json` | Resultado analítico B0.4 listo para el tablero. |
| `recibo-extraccion.json` | Criterio temporal, ventana, procedencia, conteo y huellas de A y B. Permite verificar también una extracción de cero filas. |

Desde `aplicacion`, para un lote de la tabla general, sustituye las dos rutas privadas por las tuyas y ejecuta el comprobador.

```powershell
python -B .\comprobar_lote.py --raiz . --config C:\RUTA_PRIVADA\piloto.local.json --lote C:\RESULTADOS\lote-IDENTIFICADOR
```

El resultado `AB_COHERENTES filas=N` indica que pasó el cotejo local del perfil `GENERAL_ONLY` y la reconstrucción A/B. Contrasta cantidad e identidades con una lectura autorizada de las mismas tablas, ventana y columna temporal. Las huellas acreditan coherencia local. La autenticidad del origen y la cobertura requieren evidencia independiente.

**Uso directo del puente con rutas independientes.** El lanzador es la vía que publica el directorio completo mediante un único renombre. Si invocas el puente directamente con archivos en directorios distintos, los consumidores deben esperar a que el proceso termine correctamente y comprobar el recibo. Los nombres habituales de A y B en una sola carpeta generan el recibo automáticamente. Para rutas personalizadas de ambos archivos, indica `--receipt-output`. Tras un apagado forzado pueden quedar reservas `.protege-txn-*` en los directorios de destino. Antes de reintentar, detén los emisores y los lectores. `destino.json` identifica el archivo reservado, `anterior` conserva la versión previa y `sin-anterior` indica que se trataba de una salida nueva. Si el recibo y sus huellas validan la pareja completa, revisa y despeja sólo las reservas de ese intento. Si la pareja quedó incompleta, recupera los originales o retira las salidas nuevas sin versión previa antes de despejar las reservas.

### C. Mostrar el lote en el dashboard

Desde `aplicacion`, en otra terminal o después de detener el servidor anterior:

```powershell
python -B .\b05\servir.py --port 18780 --snapshot-file "C:\RUTA_PRIVADA\lote-XXX\salida-b.json"
```

En macOS, con un lote autorizado disponible localmente:

```sh
python3 -B b05/servir.py --port 18780 --snapshot-file "/ruta/privada/lote-XXX/salida-b.json"
```

Sustituye las rutas por las reales. Abre `http://127.0.0.1:18780/`. El servidor es local (loopback). La interfaz también permite cargar una instantánea B válida desde archivo. No acepta CSV ni contrato A directamente. Si dispones de un A1 normalizado completo y autorizado, puedes convertirlo sin SQL:

```sh
python3 -B b05/integracion/coordinador.py --input /ruta/entrada-a.json --output /ruta/salida-b.json
```

En Windows usa `python` y rutas de Windows. Al convertir A1, elige rutas distintas para entrada, configuración opcional y salida. El coordinador comprueba si los nombres señalan el mismo archivo antes de publicar.

### D. Actualizar una fuente HTTP

`--snapshot-file` sirve el archivo indicado en `/api/instantanea`. Si apuntas a una carpeta de lote numerada, el servidor seguirá leyendo ese lote. Para renovar la misma URL, configura una ruta estable y reemplaza su archivo por la nueva instantánea completa. Si la lectura o la validación fallan, el tablero conserva el último corte válido y muestra el estado de la actualización.

| `snapshot_mode` | Uso e interpretación |
|---|---|
| `independent_batches` | Para extracciones independientes, por ejemplo dos ventanas horarias consecutivas. Cada lote sustituye al anterior. Es el valor implícito de `--snapshot-file`. |
| `rolling_7d` | Para una fuente que publica el histórico acumulado de siete días. Exige retener los eventos previos que todavía caen dentro de la semana. Es el valor implícito de las rutas HTTP personalizadas. |

En ambos modos el corte debe mantenerse o avanzar y las identidades presentes en los dos lotes deben conservar sus datos de identificación. El tablero presenta la cobertura que declare cada lote. Para elegir una política expresamente, copia `b05/config/fuente.example.json` fuera de la distribución y pasa esa copia con `--config`. Este ejemplo configura una instantánea semanal que el propio servidor publicará con `--snapshot-file`.

```json
{
  "snapshot_url": "/api/instantanea",
  "refresh_interval_seconds": 30,
  "snapshot_mode": "rolling_7d"
}
```

La frecuencia controla las lecturas del navegador. La extracción SQL se ejecuta por separado. Las rutas HTTP personalizadas deben pertenecer al mismo origen y disponer de un servicio que las atienda.

### E. Interpretar los resultados y resolver incidencias

- **Semáforo y parejas.** Las ventanas de 24 horas y siete días excluyen su instante inicial e incluyen el corte. Una pareja BUR/RES cruza el inicio si abre antes de ese límite o exactamente en él y restaura después. Un episodio resuelto antes de la ventana sigue disponible en el historial. Una activación que continúa abierta puede afectar la evaluación actual.
- **Calendario.** Un A1 propio debe usar `calendar: null` cuando se desconoce el calendario. Para declararlo, facilita una zona IANA o un desfase en minutos acompañado de su evidencia. Las zonas IANA requieren datos de zona horaria en la instalación de Python. Z01 usa el inicio real del día civil, incluso si un cambio de horario suprime las 00:00. Z02 evalúa ventanas de 60 minutos que terminan en un BUR observado dentro de los siete días. AC02 requiere revisión del supervisor.
- **Procedencia y cobertura.** En Calidad, abre la procedencia del resultado y comprueba la ventana del detalle. La cobertura de 24 horas y la de siete días pueden diferir. Un cero sólo expresa el conteo observado. La ausencia de calendario, zona o cobertura limita las conclusiones.
- **Tamaño.** Cada contrato publicado admite hasta 10 MiB en UTF-8. Cuentas, zonas y evidencias pueden aumentar B mucho más que A. Si aparece `BRIDGE_OUTPUT_LIMIT`, reduce la ventana aprobada y produce un lote completo por intervalo. Bajar sólo `PageSize` cambia la paginación y deja igual el volumen total. Varios lotes breves siguen siendo independientes.
- **Tiempos de espera.** El puente espera hasta 600 segundos por operación de lectura HTTP de una página por omisión. Admite `--http-timeout-seconds` entre 30 y 1800 segundos. Una página puede requerir conexiones y varios comandos SQL. Los límites por comando y la expiración de las autorizaciones siguen aplicándose.
- **Resultados anteriores.** Los contratos siguen siendo A1 `1.0.0` y B `0.4.0`. El sufijo `-P2` de un identificador de instantánea identifica su perfil analítico. Los resultados antiguos conservan sus valores originales al visualizarse. Para aplicar P3 a un histórico, vuelve a convertir el A1 y elige una salida nueva. Para reproducir una pareja antigua con exactitud, utiliza la revisión que la generó.
- **Herramientas independientes.** La entrada independiente de `motor.py` admite `--catalogo RUTA.csv`. Debe ser un catálogo verificado con las columnas `protocol`, `code`, `family`, `phase`, `priority` y `label`. El coordinador del tablero usa las reglas de la distribución.

## 2. Cómo está organizado

```text
PROTEGE_Dashboard_RC2-P3/
├── GUIA.md
├── MANIFIESTO_SHA256.json
├── verificar_entrega.py
└── aplicacion/
    ├── ApiSql_RC2/       API de lectura SQL (.NET)
    ├── bridge/           Transporte y normalización (Python)
    ├── config/           Plantillas de configuración y autorización
    ├── scripts/          Lanzador Windows y manejo de procesos
    ├── b05/              Motor, integración e interfaz
    │   ├── analitica/     Capas de cálculo y revisión histórica
    │   ├── app/           HTML, CSS y JavaScript
    │   ├── config/        Fuente HTTP de instantáneas
    │   ├── integracion/   Contratos A1 → B0.4
    │   ├── motor_5_3/     Algoritmos y KPIs
    │   └── publicacion/   Servidor HTTP local
    ├── comprobar_lote.py  Verificación operativa A/B (GENERAL_ONLY)
    ├── global.json       Selección de SDK .NET
    └── package.json      Metadatos JavaScript
```

Flujo: **SoftGuard → SQL Server → API RC2-P3 (RAW) → bridge (A: `PROTEGE.EVENTOS 1.0.0`) → coordinador y motor → B: `PROTEGE.S7.PRESENTACION 0.4.0` → servidor local → navegador.**

Los nombres P0/P1/P2 del contrato y las capas analíticas no son versiones de la API SQL RC2-P3. Se mantienen porque son dependencias activas.

## 3. Diccionario de archivos

Las rutas siguientes son relativas a `aplicacion/`, salvo la raíz de la distribución.

### Raíz de la distribución

| Archivo | Función |
|---|---|
| `GUIA.md` | Este documento: instalación, uso y mapa del código. |
| `MANIFIESTO_SHA256.json` | Huellas SHA-256 de los archivos de esta distribución limpia. |
| `verificar_entrega.py` | Verifica archivos ausentes, modificados o adicionales al desempaquetar; no accede a SQL. |

### `aplicacion/` y `scripts/`

| Archivo | Función |
|---|---|
| `global.json` | Versión y política de selección del SDK .NET. |
| `package.json` | Identidad 0.2.4 y módulos ES de JavaScript. |
| `comprobar_lote.py` | Comprueba columna temporal, ventana, recibo y reconstrucción A/B para el perfil GENERAL_ONLY. |
| `scripts/Iniciar-Piloto-Win51-RC2.ps1` | Compila, valida configuración, pide credenciales, inicia API y puente y controla cierre. |
| `scripts/ProtegePilotJob.paraRC2.cs` | Auxiliar C# del lanzador para propiedad y cierre de procesos Windows; no es un archivo de pruebas. |

### `ApiSql_RC2/` — extracción

| Archivo | Función |
|---|---|
| `Program.cs` | Entrada de ASP.NET Core, configuración y rutas `/health` y `/api/v2/recepciones`. |
| `Protege.ApiSql.csproj` | Proyecto .NET 10, dependencias y versiones 0.2.4 / RC2-P3. |
| `packages.lock.json` | Versiones resueltas de dependencias; necesario para restaurar en modo bloqueado. |
| `appsettings.json` | Parámetros base, modo SQL, límites, TLS y hosts locales; no contiene credenciales. |
| `Contracts.cs` | Estructuras del contrato RAW y validaciones de valores. |
| `CursorCodec.cs` | Codifica y verifica cursores de paginación. |
| `ExtractionService.cs` | Orquesta extracción, límites, continuidad y respuesta paginada. |
| `ExtractionSettings.cs` | Carga y validación de configuración de extracción y sesión. |
| `Repositories.cs` | Repositorios, conexión SQL, consultas de lectura y repositorio controlado interno. |
| `SourcePlanning.cs` | Selección de tablas y ventanas autorizadas, plan y huella de fuentes. |
| `SqlFailureCodes.cs` | Clasifica errores SQL sin exponer detalles sensibles. |
| `SqlPilotAccessPolicy.cs` | Valida identidad, esquema y permisos de lectura sobre fuentes del piloto. |
| `SqlTlsPolicy.cs` | Aplica requisitos TLS y condiciones de la excepción temporal. |

### `config/` — configuración

| Archivo | Función |
|---|---|
| `piloto.local.example.json` | Plantilla de destino, identidad, rutas, intervalo y reloj. |
| `plan_fuentes.pendiente.json` | Plantilla general de fuentes, sin confirmar. |
| `plan_fuentes.piloto.pendiente.json` | Ejemplo de un intervalo GENERAL_ONLY, pendiente de confirmación. |
| `autorizacion_tls.pendiente.json` | Plantilla de autorización TLS excepcional; no es autorización válida. |

### `bridge/` — datos originales a contrato A

| Archivo | Función |
|---|---|
| `__init__.py` | Identifica el paquete Python. |
| `actualizar.py` | Valida respuestas RAW, pagina, normaliza fechas y construye contrato A; permite generar B. |
| `adaptador_general.py` | Adapta tabla general y conserva identidad/partición original. |
| `diagnosticar_extraccion.py` | Entrada del piloto que recupera páginas, prepara A y B y genera el recibo del lote. |
| `publicar_lote.py` | Prepara salidas, protege los destinos concurrentes, genera el recibo y recupera los archivos previos ante un fallo de escritura. |
| `codigos_extraccion.json` | Catálogo de códigos de salida usado por el puente y PowerShell. |

### `b05/` — integración y publicación

| Archivo | Función |
|---|---|
| `servir.py` | Entrada de línea de comandos del servidor local. |
| `package.json` | Identidad B0.5 y módulos ES; no se requiere instalar dependencias. |
| `config/fuente.example.json` | Configuración mínima de URL e intervalo. Se puede añadir `snapshot_mode` para elegir la política de renovación. |
| `publicacion/servidor.py` | Sirve interfaz y JSON de configuración; publica B en `/api/instantanea` con `--snapshot-file`. |
| `integracion/__init__.py` | Identificación del paquete de integración. |
| `integracion/coordinador.py` | Valida A1, compone el resultado B0.4 y lo escribe de forma atómica; configura reglas permitidas. |

### `b05/motor_5_3/` — cálculo

| Archivo | Función |
|---|---|
| `motor.py` | Núcleo de análisis, normalización, reglas y episodios; umbrales provisionales. |
| `adaptador_sql.py` | Adapta exportación SQL a eventos del motor sin abrir una conexión SQL. |
| `calendario_s6.py` | Calendario civil explícito y agregación local; no supone reloj del host. |
| `kpis_s6.py` | KPIs descriptivos y composición de análisis; no diagnostica hardware de forma definitiva. |
| `patrones_temporales.py` | Segmentación de activaciones ordenadas por tiempo. |
| `zona_softguard.py` | Evaluación por cuenta/zona, cobertura y semántica propia SoftGuard. |

### `b05/analitica/` — composición y revisión histórica

| Archivo | Función |
|---|---|
| `generar.py` | Funciones de análisis y composición P1 que importa el coordinador. |
| `generar_p2.py` | Extiende el resultado con la capa opcional P2; dependencia del coordinador. |
| `historicos_p1.py` | Reglas de prioridad histórica P1, parámetros y referencias. |
| `historicos_p2.py` | Evaluación opcional MAE1 y parámetros de P2. |

Los dos `generar*.py` también contienen entradas CLI históricas para fixtures. No se distribuyen esos datos de ensayo (tampoco estaban en el runtime original); no ejecutes esos modos para arrancar el dashboard. Usa `integracion/coordinador.py`.

### `b05/app/` — interfaz

| Archivo | Función |
|---|---|
| `index.html` | Estructura base de las seis vistas y controles. |
| `styles.css` | Colores, tipografía, diseño, tamaños y estados visuales. |
| `main.js` | Inicialización, eventos de interfaz, navegación, carga y coordinación de estado. |
| `components.js` | Tablas, indicadores, detalles de eventos, gráficas y glosario. |
| `view-model.js` | Proyecciones, agregaciones descriptivas y paginación para pantalla. |
| `state.js` | Filtros, vistas, ventanas, búsqueda y tamaños de página. |
| `provider.js` | Proveedores de archivo/ensayo y almacén de instantáneas con validación. |
| `http-snapshots.js` | Descarga HTTP y actualización periódica, conservación del último lote válido. |
| `source-config.js` | Validación de la configuración HTTP y estado de fuente. |
| `contract.js` | Selección del validador según versión de contrato. |
| `contract-p0.js` | Validación del núcleo de contrato P0, tiempos y huellas. |
| `p1-contract.js` | Valida las declaraciones y referencias P1. |
| `p2-contract.js` | Valida el anexo P2 sobre el resultado anterior. |
| `integration-contract.js` | Valida el contrato B0.4 y sus metadatos de integración. |
| `consumer-checks.js` | Verifica correspondencia de resúmenes y evidencias antes de mostrar el lote. No es una suite de pruebas. |
| `p1-metadata.js` | Metadatos generados de parámetros y huella de implementación P1. |
| `p2-metadata.js` | Metadatos generados de parámetros y huella de implementación P2. |
| `follow-up.js` | Estado local del seguimiento, independiente de la instantánea analítica. |
| `follow-up-view.js` | Pantallas y controles de seguimiento. |

## 4. ¿Dónde modificar cada cosa?

| Necesidad | Empezar por |
|---|---|
| Cambiar apariencia | `b05/app/styles.css`, `index.html`, `components.js`. |
| Cambiar texto del glosario | `b05/app/components.js`; verificar significados con Ingeniería. |
| Cambiar filtros o navegación | `b05/app/state.js`, `main.js`, `view-model.js`. |
| Revisar umbrales y semáforos | `b05/motor_5_3/` y `b05/analitica/`; localizar la regla exacta y comprobar coherencia con los contratos y metadatos JS. |
| Cambiar fuente SQL | Configuración privada, `SourcePlanning.cs`, `Repositories.cs`, `ExtractionSettings.cs`; revisar alcance autorizado. |
| Añadir otra fuente (p. ej. SoftGuard directo) | Crear adaptador nuevo que produzca A1 compatible; conservar coordinador/motor inicialmente. No existe ese adaptador todavía. |
| Cambiar frecuencia de actualización visual | `b05/config/fuente.example.json` como plantilla local; usar `--config` al servir. No cambia la frecuencia de extracción SQL. |
| Problemas de arranque Windows | `scripts/Iniciar-Piloto-Win51-RC2.ps1`, auxiliar de procesos y códigos de extracción. |

No alteres validadores, política TLS, permisos, códigos de señal o metadatos de procedencia para hacer pasar una prueba. Cambiar lógica analítica puede requerir regenerar metadatos y ejecutar las pruebas originales fuera de esta distribución. Conserva el ZIP original de desarrollo para esas tareas. Los datos sin cobertura o zona no deben interpretarse como ausencia de fallas.

## 5. Alcance de entrega

El ZIP contiene el código fuente, las plantillas de configuración, esta guía, el comprobador operativo y el verificador de integridad. El manifiesto identifica la revisión y las huellas de los archivos distribuidos. El plan de cambios y el resumen de verificación se entregan por separado.

La clave analítica `engine_zip_sha256` conserva la referencia al ZIP base histórico del motor 5.3. Para identificar los archivos de esta entrega utiliza `MANIFIESTO_SHA256.json`. Para identificar un resultado concreto consulta sus metadatos analíticos y el recibo del lote cuando esté disponible.

La ejecución nativa del piloto en Windows PowerShell 5.1 y la conexión con un SQL Server real requieren la validación de Ingeniería en el entorno autorizado. Esta distribución realiza la extracción desde SQL Server. La integración directa con SoftGuard sigue fuera de su alcance.
