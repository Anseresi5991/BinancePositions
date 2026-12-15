# BTCUSDC · SMA multi-temporalidad

Gráfico de velas de BTCUSDC (Binance Spot) en React con SMAs de distintas temporalidades
superpuestas sobre el gráfico activo. Se actualiza cada minuto.

## Correr

```bash
npm install
npm run dev
```

Abre http://localhost:5173

## Cómo funciona

- **Temporalidad del gráfico**: 1m, 5m, 15m, 1H, 4H, 1D.
- **SMA**: periodo configurable (100 por defecto). Activas las temporalidades que quieras ver
  (ej. estás en 5m y prendes 5m y 1H → ves la SMA100 de 5m y la SMA100 de 1H sobre el mismo gráfico).
- Las SMAs de temporalidad mayor se pintan **en escalones**: cada vela de 5m toma el valor de la
  SMA de la vela de 1H que la contiene. La vela de 1H en curso usa su cierre actual, así que el
  último escalón se mueve en vivo (igual que `request.security` en TradingView).
- No se pueden activar SMAs de temporalidad menor a la del gráfico (salen deshabilitadas).
- **RSI**: panel debajo del gráfico, periodo configurable (14 por defecto), escala fija 0–100 con
  niveles 70/30. Mismo cálculo que `ta.rsi` de TradingView (suavizado de Wilder). Funciona igual que
  las SMAs: activas las temporalidades que quieras y las mayores se pintan en escalones. El panel se
  oculta si no hay ningún RSI activo.
- El panel RSI sigue al gráfico de velas: el zoom y el desplazamiento se hacen sobre las velas, y el
  crosshair se refleja en ambos.
- **Backtest** (botón a la derecha de la barra): short al cierre de la vela que toca la SMA
  desde abajo y/o long al cierre de la que la toca desde arriba, si desde su último toque el precio
  se alejó un % mínimo (por debajo para el short, por encima para el long) y lleva N velas sin
  tocarla. Se elige operar solo short, solo long o los dos, y cuántas posiciones puede haber
  abiertas: una en total, una por lado o varias a la vez (con un máximo). Tras un SL se espera un
  número de días; con los dos lados, la espera bloquea ambos lados o solo el del SL.
  Cada operación usa un margen con apalancamiento (margen aislado): si la liquidación llega
  antes que el SL, se pierde el margen. Todo es configurable (por defecto short y long, una en
  total, la espera bloquea ambos lados, velas de 5m, filtro de 15m con SMA60, SMA10, 1%, 12
  velas, sin espera, TP 5%, SL 10%, capital $200 + $50 por mes con margen del 10% del saldo antes
  de cada operación y mínimo $20, 10x, comisión 0.05%, 1095 días).
  - **Historial**: los últimos N días hasta hoy, como mucho desde el 15/12/2018, cuando BTCUSDC
    empezó a cotizar en Binance (el atajo "desde 2018" pone el máximo; vale también para la pestaña
    SuperTrend y el optimizador). Todo el historial son ~850 descargas de velas de 5m (1 a 2
    minutos; después las dos pestañas y el optimizador reutilizan esas velas) y los cálculos tardan
    más. Al principio del historial no hay velas previas para calentar las SMAs: las primeras
    operaciones llegan cuando ya tienen sus velas (el resumen lo avisa).
  - **Temporalidad principal**: 5m, 15m, 1h o 4h. Siempre se descargan velas de 5m y se agrupan
    en la temporalidad elegida (las velas agrupadas coinciden con las de Binance).
  - **Filtros de tendencia** de 15m, 1h, 4h y 1d (SMA60 por defecto, periodo configurable): con
    el filtro activo, un short solo entra si el precio está por debajo de la SMA de esa
    temporalidad y un long solo si está por encima. Se puede activar más de uno (deben cumplirse
    todos). La SMA del filtro es la "en vivo": las últimas n−1 velas cerradas de esa temporalidad
    más el precio actual, igual que la SMA de temporalidad mayor del gráfico. Solo se pueden
    activar temporalidades mayores a la principal.
  - Además del historial pedido, se descargan las velas previas necesarias para que las SMAs (la
    principal y las de los filtros) ya estén calculadas el primer día; en ese tramo previo no se
    abren operaciones.
  - **Margen según el saldo de la cuenta**: el saldo arranca en el capital inicial, suma el
    depósito mensual al empezar cada mes calendario siguiente y la ganancia o pérdida de cada
    operación al cerrarse. El margen es un % del saldo (10% por defecto), nunca menos del margen
    mínimo. Ej. con 10% y mínimo $20: saldo $200 → margen $20; $1,000 → $100; si baja a $900 →
    $90; con menos de $200 → $20. **Recalcular el margen**:
    - **antes de cada operación** (por defecto): cada entrada usa el % del saldo de ese momento,
      con lo ganado o perdido en las anteriores (interés compuesto operación a operación);
    - **al empezar cada mes**: se calcula una vez, después del depósito, y vale todo el mes.

    El primer mes no tiene depósito (arranca con el capital inicial). Con 0% el margen es siempre
    el mínimo (margen fijo). Las posiciones abiertas no cuentan para el saldo hasta que cierran;
    cada operación conserva el margen con que abrió y la tabla de operaciones lo muestra debajo
    del neto. El resumen muestra el saldo final (y cuánto se depositó), el saldo más bajo y el
    margen de la primera y la última operación. Si el saldo bajó del margen mínimo, avisa: en la
    realidad no se habría podido seguir operando sin depositar más. El optimizador usa la misma
    cuenta.
  - **Métricas por año y por mes** (calendario, hora local): operaciones, acierto, neto, saldo al
    terminar (o el neto acumulado, sin capital ni depósitos), peor caída dentro del periodo, meses
    con ganancia / pérdida por año y, si el margen se recalcula cada mes, el de cada mes (pasando
    el mouse se ve el cálculo). Cada operación cuenta en el mes en que se cerró; las abiertas al final no
    cuentan. Aparecen también los meses sin operaciones; el primero y el último suelen ser
    incompletos (marcados con *).
  - Descarga las velas una vez y recalcula al instante al cambiar las reglas. El capital
    necesario cuenta el margen de las posiciones que llegaron a estar abiertas a la vez. Las
    operaciones dentro de las velas cargadas se marcan en el gráfico (short en amarillo arriba,
    long en azul abajo). Supuestos en `src/lib/backtest.js` y `src/lib/strategy.js`.
- **Optimizar…** (en el panel de backtest): prueba todas las combinaciones de:
  - rangos (desde, hasta, paso) de las 6 reglas —SMA, recorrido, velas sin tocar, espera, TP y SL—,
    del máximo de posiciones abiertas (con "varias a la vez") y del periodo de la SMA de los
    filtros;
  - las opciones marcadas de lados, posiciones abiertas, alcance de la espera, temporalidad
    principal y cada filtro (sin filtro / a favor).

  Margen (y la cuenta: capital, depósitos, % del saldo), apalancamiento, comisión e historial se toman del formulario. Las configuraciones
  equivalentes se prueban una sola vez (por ejemplo, "solo short" con "una por lado" es lo mismo
  que con "una en total", y un filtro de 15m no aplica con velas principales de 15m o mayores).
  No hay límite de combinaciones: el único tope es la memoria del navegador (≈52 bytes por
  combinación; la ventana muestra la estimación). Corre en segundo plano con Web Workers y muestra
  el avance con el tiempo restante estimado; se puede cerrar la ventana y el cálculo sigue (el
  botón muestra el %). Cancelar deja ver las mejores de lo calculado hasta ese momento.
  En el equipo de pruebas (i7 de 4 núcleos), la grilla por defecto (460.800 combinaciones) con
  1095 días tardó ~1,3 min; depende de cuánta CPU tengan libre el equipo y el navegador.

  El motor no recorre todas las velas en cada combinación: guarda una vez, por cada periodo de
  SMA, qué velas la tocan (con cuántas velas sin tocarla y cuánto recorrido), recorre solo esas
  señales y busca la salida de cada operación desde su entrada, saltando de a 64 velas los tramos
  que no llegan ni al TP ni al stop. Da exactamente lo mismo que recorrer vela por vela.
  Muestra las 100 mejores, ordenadas por neto, neto/capital, profit factor o peor tercio del
  historial, con un mínimo de operaciones. "Usar" copia la configuración completa al formulario;
  luego se ejecuta con "Ejecutar". La columna "Por tercio" ayuda a descartar configuraciones que
  solo ganaron en un tramo: con cientos de miles de combinaciones, la mejor del pasado casi
  seguro está sobreajustada y no será la mejor del futuro.
- **Backtest de SuperTrend** (pestaña "SuperTrend" del panel de backtest): otra estrategia, con
  las mismas velas de 5m descargadas:
  - SuperTrend como el de TradingView (línea a multiplicador × ATR del precio medio, ATR como
    RMA) en 1h, 4h o diario. Entra al cierre de la vela en que se da vuelta: long si pasa a
    alcista, short si pasa a bajista.
  - Filtro opcional: el SuperTrend de una temporalidad mayor, en su última vela ya cerrada, tiene
    que apuntar al mismo lado.
  - Salida: stop en la línea (al cierre de cada vela se acerca al precio, nunca se aleja; se
    ejecuta dentro de la vela en cuanto el precio la toca) o al cierre de la vela en que se da
    vuelta. TP opcional (0 = sin TP). Una operación a la vez.
  - Margen, cuenta, apalancamiento, comisión y liquidación como el otro backtest. Los mismos
    supuestos: salidas revisadas en velas de 5m, hueco a la apertura, TP y stop en la misma vela
    = stop, y si la línea está más lejos que la liquidación, manda la liquidación.
  - Por defecto, la configuración estudiada: SuperTrend(20, 3) de 4h con filtro SuperTrend(10, 3)
    diario, stop en la línea, sin TP, $20 a 10x.
  - Resultado: operaciones por tipo de salida y por lado, acierto (operaciones con ganancia neta),
    ganancia y pérdida media, distancia del stop inicial, comisiones, profit factor, caída, meses,
    capital necesario, las mismas tablas por año y por mes, y las operaciones. El funding no
    entra en el resultado: se muestra aparte una estimación (0.01% cada 8 h, longs pagan y shorts
    cobran).
  - En el gráfico: la línea del SuperTrend (continua) y la del filtro (punteada), verdes en
    tendencia alcista y rojas en bajista, con un hueco donde se da vuelta, más las entradas y
    salidas. Cada pestaña muestra en el gráfico solo su propio resultado.
  - El bot en vivo puede operar esta estrategia con salida al darse vuelta (ver "Bot de
    SuperTrend 4h"). Motor en `src/lib/supertrend.js`.
- **Backtest de 15 combos** (pestaña "15 combos"): el indicador de TradingView «15 Combos
  Supertrend Multi-Estrategia» (Pine v5, pensado para 15m), con las mismas velas de 5m:
  - Cada combo es un SuperTrend(periodo, multiplicador), calculado como `ta.supertrend` de Pine,
    con tres filtros opcionales en la vela en que se da vuelta (0 = sin filtro): volatilidad
    (ATR ≤ Vol. × su promedio de N velas), RSI (long con RSI ≤ valor; short con RSI ≥ 100 − valor)
    y cuerpo de la vela (|cierre − apertura| ≥ Cuerpo × rango). Opcional: sin señales en las velas
    que abren en domingo (UTC).
  - Al cierre de la vela, el primer combo de la lista que da señal abre, con su TP y SL fijos (%
    del precio). Una operación a la vez: mientras está abierta no se miran las señales.
  - Los 15 combos del script vienen cargados y se pueden editar o apagar uno por uno
    ("valores del script" los restaura).
  - A diferencia del script: TP y SL revisados en velas de 5m (si una toca los dos, cuenta el
    SL), comisión por lado y el dinero de una cuenta, con liquidación, como los otros backtests.
  - Resultado: el mismo resumen que SuperTrend, una tabla por combo (operaciones, acierto, el
    acierto mínimo para no perder con su TP y SL, neto), las tablas por año y por mes y las
    operaciones con el combo que abrió. En el gráfico, las entradas dicen el combo ("Long C4").
  - El bot en vivo no opera esta estrategia. Motor en `src/lib/combos.js`.
- **Actualización**: al cambiar cada minuto (+1.5 s) pide las últimas velas del gráfico y de cada
  temporalidad activa, actualiza la vela en formación y recalcula las SMAs y el RSI. Si la pestaña
  estuvo dormida, pide las velas que falten.
- Horas mostradas en tu zona horaria local.

## Operar en Binance Futuros (botón "Operar")

Abre y cierra posiciones de **BTCUSDC perpetuo** (futuros USDⓈ-M) desde la app, a mano o con el
bot en vivo (más abajo).

**Conectar:**
1. Crea una API key:
   - **Demo** (dinero ficticio, precios reales, recomendado para empezar): demo.binance.com →
     Futuros → API Management.
   - **Real**: binance.com → API Management, con permiso de **Futuros**, **sin retiros** y
     restringida a la IP de tu equipo.
2. Copia `.env.example` como `.env.local` y pon ahí la key y el secret. `.env.local` no se sube a
   git; no pegues las keys en un chat ni en el código.
3. `npm run dev`, botón "Operar". `BINANCE_ENV=demo` (por defecto) o `BINANCE_ENV=live` en
   `.env.local` elige el entorno; el panel muestra DEMO o DINERO REAL.

**Qué hace:**
- Una posición a la vez, a mercado, con margen **aislado** y el apalancamiento del formulario
  (se configuran en Binance antes de cada orden). La cantidad sale de margen × apalancamiento,
  redondeada hacia abajo al paso de Binance (0.001 BTC); Binance pide un mínimo por orden (50 USDC
  en real, 100 en demo).
- TP y SL de **cierre total** a un % del precio real de entrada, sobre el último precio (como el
  backtest). Desde dic-2025 Binance solo acepta estas órdenes por su API de órdenes "algo"
  (`/fapi/v1/algoOrder`). Si no se pueden poner, la posición queda abierta y el panel lo avisa
  en rojo con un botón para ponerlos.
- Cada orden se revisa y se confirma antes de enviarse. "Cerrar a mercado" cierra con una orden
  de solo reducción y después cancela los TP/SL (si el cierre falla, la posición sigue protegida).
- Muestra saldo, posición (entrada, ganancia, liquidación, margen), TP/SL y un registro de lo
  enviado en la sesión. Se actualiza cada 10 s mientras el panel está abierto.

**Seguridad:** las keys solo las lee el servidor local de Vite (`server/futures/`), que firma las
peticiones; nunca llegan al navegador ni al bundle. La API local solo responde a este equipo y a
esta app, no envía dos órdenes a la vez, y rechaza órdenes que pasen los topes de
`BINANCE_MAX_MARGIN_USD` (50 por defecto) y `BINANCE_MAX_LEVERAGE` (20). Con un modo
multi-activos activo (solo margen cruzado) no abre posiciones.

Las órdenes requieren `npm run dev` o `npm run preview`: un build estático no tiene la API local.

### Bot en vivo

En el panel "Operar" se elige la estrategia del bot: **SMA** (la estrategia por defecto) o
**SuperTrend 4h**. Corre una sola a la vez: con un bot encendido el selector se bloquea y la API
local rechaza encender el otro (Binance tiene una sola posición por símbolo). La elección se
recuerda en el navegador.

**Encender bot** (pide confirmación) con la SMA corre la estrategia por defecto del backtest
(`DEFAULT_STRATEGY`) en el servidor local:

- **Cuándo:** 5 s antes del cierre de cada vela de 5m, con la hora de Binance. Toma las últimas
  1500 velas de 5m de **futuros** del entorno activo (demo o real), trata la vela en formación
  como si ya hubiera cerrado y le pasa todo al mismo motor del backtest, que decide si hay señal.
  Si en esos 5 s la vela se mueve y la señal desaparece al cierre, la operación ya está abierta:
  la tabla lo marca como "al cerrar la vela: sin señal".
- **Qué abre:** si hay señal y no hay posición abierta, abre a mercado con margen aislado, el
  apalancamiento de la estrategia y TP/SL de cierre total. Margen = el % del saldo de la
  estrategia (10% del saldo de la billetera de futuros), con su mínimo ($20) y sin pasar
  `BINANCE_MAX_MARGIN_USD`.
- **Una operación a la vez** (la estrategia usa "una en total"; si se cambia a otro modo, el bot
  no enciende). La posición se lee de Binance al encender y en cada evaluación, no de la memoria
  del bot: si lo apagas con una posición abierta y lo vuelves a encender, la retoma (el panel la
  muestra como "retomada al encender") y no abre otra hasta que se cierre, aunque haya señal. Lo
  mismo con una posición abierta a mano, de cualquier lado.
- **Protecciones:** si la posición queda sin TP o sin SL, los vuelve a poner (también al
  encender, sin esperar a la próxima vela). Antes de abrir, cancela los TP/SL que quedaron sueltos de una posición ya cerrada. Abre
  como máximo `BINANCE_BOT_MAX_TRADES_PER_DAY` operaciones por día (3 por defecto; se cuentan
  también las del registro, así que reiniciar no lo resetea). No envía al mismo tiempo que el
  panel manual. Si la evaluación llega tarde (menos de 1 s para el cierre, p. ej. porque el equipo
  estuvo suspendido), no opera esa vela.
- **Registro:** cada evaluación (precio, SMA, condiciones, decisión, orden) se guarda en
  `logs/live-AAAA-MM.jsonl`, que no se sube a git.
- **Vista previa:** sin encender nada, el panel muestra qué haría el bot si la vela en formación
  cerrara ahora y qué condiciones se cumplen.

El bot vive dentro de `npm run dev`. Si lo cierras, el bot se apaga (la posición abierta conserva
su TP/SL en Binance) y no se vuelve a encender solo. `cooldownDays` no se aplica en vivo (la
estrategia por defecto usa 0). Pruébalo primero en demo.

#### Bot de SuperTrend 4h

La configuración de la pestaña SuperTrend con salida al darse vuelta (`SUPERTREND_BOT` en
`src/lib/stLive.js`): short y long, SuperTrend(20, 3) de 4h, filtro SuperTrend(10, 3) diario,
sin TP, 10x aislado, margen 10% del saldo al empezar cada mes (mín. $20).

- **Cuándo:** 3 s después del cierre de cada vela de 4h (00, 04, 08, 12, 16 y 20 h UTC, hora de
  Binance), con las últimas 1500 velas de 4h y 500 diarias **cerradas** de futuros. No mira la
  vela en formación: la decisión es la de la vela ya cerrada, como en el backtest.
- **Entrada:** en la vela en que el SuperTrend se da vuelta, si el filtro diario (su última vela
  cerrada a esa hora; la que cierra a las 00:00 UTC cuenta) apunta al mismo lado. La señal es la
  del backtest: con ventanas de 1500 velas da exactamente las mismas entradas que `runSuperTrend`
  desde 2019.
- **Al encenderlo no entra a mitad de tendencia:** espera el próximo giro.
- **Salida:** si hay una posición y el SuperTrend apunta al otro lado, la cierra a mercado
  (aunque la evaluación llegue tarde). Si en esa vela el filtro acompaña al nuevo lado, abre el
  contrario; con esta configuración, en el historial eso nunca pasó (dos giros seguidos con el
  diario a favor de los dos).
- **Stop de seguridad:** cada posición lleva un STOP_MARKET de cierre total al 9% en contra,
  antes de la liquidación (~9.6% con 10x). El backtest no lo tiene; según el backtest, desde
  2018 no corta ninguna operación que se hubiera recuperado. Si falta (también al encender), lo
  repone. No pone TP.
- **Margen:** 10% del saldo de la billetera de futuros que ve el bot la primera vez en el mes
  (queda en el registro, así que reiniciar no lo cambia), con mínimo de $20 y sin pasar
  `BINANCE_MAX_MARGIN_USD`. La cantidad se calcula con el precio de marca.
- **Posición abierta al encender** (de antes o a mano): la retoma, le pone el stop si le falta y
  la cierra cuando el SuperTrend apunte al otro lado. Si ya apunta al otro lado, la cierra en la
  próxima evaluación (el panel lo avisa).
- **Tarde, fallas y topes:** pasados 15 min del cierre ya no abre (sí cierra). Si una evaluación
  falla (datos o red), la repite al minuto, hasta 10 veces. Un solo intento de apertura por vela.
  Mismo tope de operaciones por día y mismo candado con el panel manual que el bot de la SMA.
- **Registro:** `logs/supertrend-AAAA-MM.jsonl` (saldo base del mes, encendidos, evaluaciones,
  aperturas y cierres).
- **Vista previa:** el SuperTrend y el filtro de la última vela de 4h cerrada, y qué haría si la
  que está en formación cerrara ahora.
- Con este bot encendido, el panel de cuenta no ofrece el TP/SL del formulario para la posición:
  solo "Poner stop de 9%" si le falta el stop.
- Usa velas de futuros y el backtest las de spot: algún giro puede diferir por poco.

## Estructura

```
src/
  api/binance.js         descarga de velas (api.binance.com con respaldo data-api.binance.vision)
  lib/indicators.js      SMA, RSI y proyección de temporalidad mayor → gráfico
  lib/backtest.js        motor del backtest (entradas, salidas, posiciones) y métricas
  lib/strategy.js        temporalidad principal, filtros de tendencia y velas previas
  lib/periods.js         métricas por mes y por año
  lib/supertrend.js      backtest de SuperTrend con filtro de temporalidad mayor
  lib/combos.js          backtest de los 15 combos de SuperTrend (indicador de TradingView)
  lib/form.js            campos comunes y validación de los formularios de backtest
  lib/format.js          formatos de dinero, fechas y duraciones
  lib/optimizer.js       rangos, combinaciones y ranking del optimizador
  lib/optimizerPool.js   reparte las combinaciones entre Web Workers (optimizer.worker.js)
  lib/timeframes.js      temporalidades
  components/Chart.jsx   gráfico de velas + panel RSI (lightweight-charts) + refresco por minuto
  components/BacktestPanel.jsx  pestañas, descarga del historial y backtest de la SMA
  components/SuperTrendBacktest.jsx  pestaña SuperTrend: parámetros y resultados
  components/CombosBacktest.jsx  pestaña 15 combos: editor de combos, parámetros y resultados
  components/StrategyParts.jsx  resumen, operaciones y textos de posición de SuperTrend y combos
  components/FormField.jsx  un campo de los formularios de backtest (lista, número o casilla)
  components/PeriodTables.jsx  tablas por año y por mes de los backtests
  components/OptimizerDialog.jsx  rangos, progreso y tabla de las mejores combinaciones
  components/TradingPanel.jsx  panel "Operar": cuenta, posición, nueva orden y registro
  components/LiveBot.jsx elegir la estrategia del bot, encender/apagar, vista previa y evaluaciones
  api/futures.js         llamadas del panel a la API local
  lib/futures.js         cantidad, redondeos a los pasos de Binance y precios de TP/SL
  lib/live.js            cuándo evaluar, señal de la vela en formación y margen del bot
  lib/stLive.js          bot de SuperTrend: configuración, cuándo evaluar y señal de la vela cerrada
  App.jsx                barra superior y controles
server/futures/
  client.js              cliente REST firmado de Binance Futuros (solo servidor)
  service.js             abrir, cerrar, cancelar, poner TP/SL y estado de la cuenta
  bot.js                 bot en vivo de la SMA: temporizador, evaluación, órdenes y registro
  stBot.js               bot en vivo de SuperTrend 4h: cierres de 4h, giros, stop de seguridad y registro
  lock.js                una orden a la vez entre el bot y el panel
  middleware.js          API local /api/futures/* (elige el bot; nunca dos a la vez) y plugin de Vite
.env.example             variables para .env.local (keys, entorno, topes)
logs/                    registro del bot (se crea al encenderlo; no se sube a git)
```

Para cambiar el par, edita `SYMBOL` en `src/App.jsx`.
