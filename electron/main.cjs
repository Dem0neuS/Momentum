'use strict';

/**
 * Momentum · десктопная обёртка (Electron).
 *
 * Приложение живёт в обычном окне без адресной строки, а данные — в
 * userData (IndexedDB через Dexie), то есть переживают перезапуск.
 *
 * Статика отдаётся встроенным HTTP-сервером на 127.0.0.1, а не через
 * file:// — иначе не работают ES-модули и origin-зависимые данные.
 * Service Worker в десктопе не нужен и при запуске снимается: обновления
 * ставит electron-updater, а закэшированный index.html мог вернуть старый CSP.
 */

const { app, BrowserWindow, Menu, shell, dialog, session, nativeTheme, ipcMain } = require('electron');
const { readCsp } = require('./csp.cjs');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');

const isDev = process.env.MOMENTUM_DEV === '1';
const DEV_URL = process.env.MOMENTUM_DEV_URL || 'http://127.0.0.1:5173/';
const DIST = path.join(__dirname, '..', 'dist');
// nativeImage понимает PNG (ICO electron не декодирует), иконку exe
// electron-builder собирает сам из этого же файла.
const ICON = path.join(DIST, 'icons', 'icon-512.png');

// CSP берём из собранного index.html: Vite уже добавил туда адрес Supabase.
// Дублирование политики здесь приводило к тому, что заголовок с connect-src
// 'self' перекрывал meta и блокировал вход/синхронизацию в .exe.
const CSP = readCsp(DIST);

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
};

/**
 * В десктопе Service Worker только мешает: раздаёт встроенный сервер, а
 * обновления приходят через electron-updater. Закэшированный index.html от
 * старой сборки мог вернуть прежний meta-CSP и заблокировать запросы к
 * Supabase. Чистим регистрацию воркера и Cache Storage; IndexedDB и
 * localStorage (данные пользователя) не трогаем.
 */
async function clearDesktopCaches(origin) {
  try {
    await session.defaultSession.clearStorageData({
      origin,
      storages: ['serviceworkers', 'cachestorage'],
    });
  } catch (error) {
    console.warn('[momentum] не удалось очистить кэш Service Worker', error);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** Защита от выхода за пределы dist при раздаче файлов. */
function resolveAsset(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  const target = path.normalize(path.join(DIST, clean));
  if (!target.startsWith(DIST)) return null;
  return target;
}

async function statFile(file) {
  try {
    const s = await fsp.stat(file);
    return s.isFile() ? s : null;
  } catch {
    return null;
  }
}

/**
 * Порт — часть origin, а origin определяет, где лежат данные (IndexedDB и
 * localStorage). Пока порт выбирался случайно при каждом запуске
 * (`listen(0)`), каждая новая сессия открывала пустую базу: данные прошлого
 * запуска оставались в origin со старым портом и становились недоступны.
 *
 * Поэтому порт выбирается один раз и запоминается в userData. Сменить его
 * можно только вручную через MOMENTUM_PORT (отладка).
 */
const portFile = () => path.join(app.getPath('userData'), 'server-port.json');

function readSavedPort() {
  try {
    const port = Number(JSON.parse(fs.readFileSync(portFile(), 'utf8'))?.port);
    return Number.isInteger(port) && port > 1024 && port < 65536 ? port : 0;
  } catch {
    return 0;
  }
}

function savePort(port) {
  try {
    fs.writeFileSync(portFile(), JSON.stringify({ port }), 'utf8');
  } catch {
    /* не смогли запомнить порт — данные текущей сессии всё равно на месте */
  }
}

/**
 * Все origin, под которыми когда-либо работало приложение. До исправления
 * порт выбирался случайно при каждом запуске, и каждая сессия оставляла базу
 * в отдельном origin. Список нужен восстановлению старых данных.
 */
function listOriginPorts() {
  try {
    const root = path.join(app.getPath('userData'), 'IndexedDB');
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const match = /^http_127\.0\.0\.1_(\d+)\.indexeddb\.leveldb$/.exec(entry.name);
        if (!match) return null;
        const port = Number(match[1]);
        if (!Number.isInteger(port) || port <= 1024 || port >= 65536) return null;
        const stats = fs.statSync(path.join(root, entry.name));
        return { port, at: stats.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/**
 * Порт последней сессии до этого исправления. Нужен ровно один раз: при
 * первом запуске новой версии, чтобы база прошлого запуска не осталась
 * в осиротевшем origin. Дальше порт берётся из server-port.json.
 */
function lastOriginPort() {
  return listOriginPorts()[0]?.port ?? 0;
}

function createServer() {
  return http.createServer(async (req, res) => {
    if (!req.url) {
      res.writeHead(400).end();
      return;
    }
    const requested = resolveAsset(req.url);
    if (!requested) {
      res.writeHead(403).end();
      return;
    }
    let file = requested;
    let stats = await statFile(file);
    if (!stats) {
      // SPA-роутинг: любые неизвестные пути отдают index.html
      file = path.join(DIST, 'index.html');
      stats = await statFile(file);
      if (!stats) {
        res.writeHead(404).end('Сборка не найдена. Выполните npm run build.');
        return;
      }
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS };
    // Service Worker должен иметь корень на /
    if (path.basename(file) === 'sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startServer() {
  const forced = Number(process.env.MOMENTUM_PORT) || 0;
  if (forced) return listenOnce(createServer(), forced);

  const saved = readSavedPort();

  // Сохранённый порт может быть занят, пока закрывается прошлый экземпляр.
  // Нескольких попыток хватает; сохранённый порт при этом не трогаем, иначе
  // вместе с ним «потеряется» и адрес базы данных.
  for (let attempt = 0; saved && attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, 400));
    const server = createServer();
    try {
      return await listenOnce(server, saved);
    } catch (error) {
      server.close();
      if (error?.code !== 'EADDRINUSE') break;
    }
  }

  // Первый запуск новой версии: подхватываем origin последней сессии, чтобы
  // не потерять уже созданные данные. Если порт занят — выбираем новый.
  if (!saved) {
    const previous = lastOriginPort();
    if (previous) {
      const server = createServer();
      try {
        await listenOnce(server, previous);
        savePort(previous);
        return server;
      } catch {
        server.close();
      }
    }
  }

  // Первый запуск: берём порт из диапазона ниже эфемерного (Windows выдаёт
  // 49152+ сторонним программам) и сразу запоминаем его.
  if (!saved) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = 45000 + Math.floor(Math.random() * 1000);
      const server = createServer();
      try {
        await listenOnce(server, candidate);
        savePort(candidate);
        return server;
      } catch (error) {
        server.close();
        if (error?.code !== 'EADDRINUSE') break;
      }
    }
  }

  // Сохранённый порт занят чужим процессом: работаем на случайном, но
  // сохранённый не перезаписываем — при следующем запуске попробуем снова.
  const server = createServer();
  await listenOnce(server, 0);
  if (!saved) savePort(server.address().port);
  return server;
}

/* --- Восстановление данных из прошлых origin ---------------------------- */

/**
 * Старая копия уже не открывается приложением: мы поднимаем на её порту
 * крошечный сервер и читаем IndexedDB из скрытого окна. Origin (схема, хост
 * и порт) должен совпасть байт в байт — иначе Chromium откроет другую базу.
 */
const RECOVERY_HTML = '<!doctype html><meta charset="utf-8"><title>Momentum</title>';

const RECOVERY_READER = `(async () => {
  const names = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
  if (names && !names.some((d) => d.name === 'momentum')) {
    return JSON.stringify({ exists: false, version: 0, tables: {} });
  }
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('momentum');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
  const version = db.version;
  const tables = {};
  for (const name of Array.from(db.objectStoreNames)) {
    tables[name] = await new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const req = tx.objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  db.close();
  return JSON.stringify({ exists: true, version, tables });
})()`;

function recoveryServer() {
  return http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(RECOVERY_HTML);
  });
}

/** Прочитать одну базу по порту её origin. Только чтение. */
async function readOldOrigin(port) {
  const temp = recoveryServer();
  try {
    await listenOnce(temp, port);
  } catch (error) {
    temp.close();
    return {
      port,
      error:
        error?.code === 'EADDRINUSE'
          ? 'Порт занят другой программой'
          : 'Не удалось открыть старую копию',
    };
  }

  let win = null;
  try {
    // Старый Service Worker мог бы отдать закэшированное приложение вместо
    // пустой страницы — и оно бы открыло базу и, возможно, изменило её.
    // Снимаем только регистрацию worker'а для этого origin; IndexedDB цел.
    await session.defaultSession.clearStorageData({
      origin: `http://127.0.0.1:${port}`,
      storages: ['serviceworkers'],
    });

    win = new BrowserWindow({
      show: false,
      width: 360,
      height: 240,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    let loaded = false;
    win.webContents.on('will-navigate', (event) => {
      if (loaded) event.preventDefault();
    });

    await win.loadURL(`http://127.0.0.1:${port}/__momentum_recovery__?t=${Date.now()}`);
    loaded = true;

    const raw = await Promise.race([
      win.webContents.executeJavaScript(RECOVERY_READER, true),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
    ]);
    const payload = JSON.parse(String(raw));
    const tables = payload?.tables && typeof payload.tables === 'object' ? payload.tables : {};
    const counts = {};
    let total = 0;
    for (const [name, rows] of Object.entries(tables)) {
      if (!Array.isArray(rows)) continue;
      counts[name] = rows.length;
      if (name !== 'settings') total += rows.length;
    }
    const settingsRows = Array.isArray(tables.settings) ? tables.settings : [];
    const settings = settingsRows.find((row) => row && row.key === 'app')?.value ?? null;

    return {
      port,
      version: Number(payload?.version) || 0,
      tables,
      counts,
      total,
      settings,
    };
  } catch (error) {
    return {
      port,
      error:
        error?.message === 'timeout'
          ? 'Старая копия не ответила'
          : 'Не удалось прочитать старую копию',
    };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    temp.close();
    temp.closeAllConnections?.();
  }
}

/** Проверить все старые origin, кроме текущего. */
async function scanOldOrigins() {
  const currentPort = server?.address()?.port ?? 0;
  const origins = [];
  for (const item of listOriginPorts()) {
    if (item.port === currentPort) continue;
    const read = await readOldOrigin(item.port);
    origins.push({ ...item, ...read });
  }
  return { currentPort, origins };
}

/* --- Сохранение размера и позиции окна ---------------------------------- */

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(win) {
  try {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const bounds = win.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }));
  } catch {
    /* состояние окна — необязательно */
  }
}

/* --- Окно ---------------------------------------------------------------- */

let mainWindow = null;
let server = null;
let appUrl = '';

function createWindow() {
  const state = readState();
  mainWindow = new BrowserWindow({
    width: state.width ?? 1180,
    height: state.height ?? 820,
    x: state.x,
    y: state.y,
    minWidth: 420,
    minHeight: 560,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0A0C12' : '#F5F6FA',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    title: 'Momentum',
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // В песочнице preload не видит app, поэтому версию передаём аргументом.
      additionalArguments: [`--momentum-version=${app.getVersion()}`],
    },
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  const persist = () => writeState(mainWindow);
  mainWindow.on('close', persist);
  mainWindow.on('resize', persist);
  mainWindow.on('move', persist);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Внешние ссылки открываем в системном браузере, а не внутри окна.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(appUrl)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) void shell.openExternal(url);
    }
  });

  void mainWindow.loadURL(appUrl);
}

/* --- Меню ---------------------------------------------------------------- */

function buildMenu() {
  const isMac = process.platform === 'darwin';
  /** @type {import('electron').MenuItemConstructorOptions[]} */
  const template = [
    ...(isMac
      ? [
          {
            label: 'Momentum',
            submenu: [
              { role: 'about', label: 'О программе' },
              { type: 'separator' },
              { role: 'hide', label: 'Скрыть Momentum' },
              { role: 'hideOthers', label: 'Скрыть остальные' },
              { type: 'separator' },
              { role: 'quit', label: 'Выход' },
            ],
          },
        ]
      : []),
    {
      label: 'Приложение',
      submenu: [
        {
          label: 'О программе',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'О программе',
              message: 'Momentum',
              detail: `Версия ${app.getVersion()}\nПривычки, тренировки, таблицы и план 3-2-1.\n\nДанные хранятся локально на этом компьютере.`,
              buttons: ['Закрыть'],
            }),
        },
        { type: 'separator' },
        {
          label: 'Проверить обновления',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.webContents.send('momentum:update-check-requested');
          },
        },
        {
          label: 'Перезапустить и обновить',
          // Активен, только когда новая версия уже скачана.
          enabled: updateState.phase === 'downloaded',
          click: () => {
            quitAndInstall();
          },
        },
        { type: 'separator' },
        {
          label: 'Папка данных',
          click: () => void shell.openPath(app.getPath('userData')),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Выход' },
      ],
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Копировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выделить всё' },
      ],
    },
    {
      label: 'Вид',
      submenu: [
        // Переименовано из «Обновить», чтобы не путать с обновлением программы
        // из меню «Momentum» — здесь перезагружается только окно.
        { role: 'reload', label: 'Перезагрузить окно' },
        { role: 'forceReload', label: 'Перезагрузить без кэша' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Масштаб 100%' },
        { role: 'zoomIn', label: 'Увеличить' },
        { role: 'zoomOut', label: 'Уменьшить' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Полный экран' },
        { role: 'toggleDevTools', label: 'Инструменты разработчика' },
      ],
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize', label: 'Свернуть' },
        { role: 'zoom', label: 'Развернуть' },
        { type: 'separator' },
        { role: 'close', label: 'Закрыть' },
      ],
    },
    {
      label: 'Помощь',
      submenu: [
        {
          label: 'Горячие клавиши',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'Горячие клавиши',
              message: 'Основные сочетания',
              detail:
                'Ctrl/⌘ + Z — отменить последнее действие\n' +
                'Ctrl/⌘ + R — обновить приложение\n' +
                'Ctrl/⌘ + Shift + I — инструменты разработчика\n' +
                'F11 — полный экран\n' +
                'Alt — показать меню',
              buttons: ['Закрыть'],
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* --- Жизненный цикл ------------------------------------------------------ */

app.whenReady().then(async () => {
  if (isDev) {
    appUrl = DEV_URL;
  } else {
    server = await startServer();
    const { port } = server.address();
    appUrl = `http://127.0.0.1:${port}/`;
  }
  console.log(`[momentum] ${appUrl}`);

  if (!isDev) {
    // Убираем старую регистрацию и закэшированный index.html до открытия окна:
    // иначе воркер может отдать прежний CSP и снова сломать вход в кабинет.
    await clearDesktopCaches(appUrl.replace(/\/$/, ''));
    session.defaultSession.setUserAgent(
      `${session.defaultSession.getUserAgent()} Momentum/${app.getVersion()}`,
    );
  }

  buildMenu();
  createWindow();

  // Автообновление: первая проверка вскоре после старта, дальше по расписанию.
  // Скачивание автоматическое, установка — при выходе или по кнопке «Обновить».
  if (!isDev) {
    setTimeout(() => {
      const updater = getAutoUpdater();
      if (updater) void updater.checkForUpdates().catch(() => {});
    }, 8000);
    setInterval(() => {
      const updater = getAutoUpdater();
      if (updater) void updater.checkForUpdates().catch(() => {});
    }, UPDATE_POLL_MS);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/* --- Мост из preload ----------------------------------------------------- */

ipcMain.on('momentum:open-external', (_event, url) => {
  if (typeof url === 'string' && /^https?:/i.test(url)) void shell.openExternal(url);
});

ipcMain.on('momentum:full-screen', (_event, value) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setFullScreen(Boolean(value));
});

function fromMainWindow(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
}

ipcMain.handle('momentum:old-data-scan', async (event) => {
  if (!fromMainWindow(event)) return { currentPort: 0, origins: [] };
  return scanOldOrigins();
});

ipcMain.handle('momentum:old-data-read', async (event, port) => {
  const value = Number(port);
  if (!fromMainWindow(event)) return { port: value, error: 'Нет доступа' };
  if (!Number.isInteger(value) || value <= 1024 || value >= 65536) {
    return { port: value, error: 'Неверный порт' };
  }
  if (server?.address()?.port === value) {
    return { port: value, error: 'Это текущие данные' };
  }
  if (!listOriginPorts().some((item) => item.port === value)) {
    return { port: value, error: 'Старая копия не найдена' };
  }
  return readOldOrigin(value);
});

/* --- Автообновление -------------------------------------------------------
 *
 * electron-updater проверяет GitHub Releases и ставит NSIS-обновление поверх
 * текущей версии. Режим автоматический: новая версия сама скачивается в фоне,
 * а устанавливается при закрытии программы. Кнопка «Обновить» в настройках и
 * пункт в меню «Приложение» позволяют не ждать выхода.
 */

/** Как часто перепроверять GitHub Releases, пока приложение открыто. */
const UPDATE_POLL_MS = 6 * 60 * 60 * 1000;

let autoUpdater;
/** null — ещё не брали, false — недоступно (dev-режим или нет electron-updater). */
let updaterError = null;

/**
 * Состояние обновления живёт в main, а не в окне: окно можно перезагрузить
 * (Ctrl+R), и тогда события скачивания оно пропустит. Поэтому ответ на
 * «проверить» всегда содержит и накопленное состояние.
 */
const updateState = { phase: 'idle', version: null, percent: 0, transferred: 0, total: 0 };

/** Сравнение версий: includes() путал 1.0.10 с 1.0.1 и «прятал» обновление. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function sendUpdateEvent(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('momentum:update-event', payload);
}

/** Запомнить состояние и сообщить окну одним и тем же объектом. */
function setUpdateState(patch) {
  Object.assign(updateState, patch);
  sendUpdateEvent({ ...updateState });
}

/** Перезапуск с установкой уже скачанного обновления. */
function quitAndInstall() {
  const updater = getAutoUpdater();
  if (!updater) return false;
  setUpdateState({ phase: 'installing' });
  // Данные лежат в userData и переживают замену файлов программы.
  setImmediate(() => updater.quitAndInstall(false, true));
  return true;
}

function getAutoUpdater() {
  if (autoUpdater !== undefined) return autoUpdater;
  if (!app.isPackaged) {
    autoUpdater = false;
    return false;
  }
  try {
    const { autoUpdater: updater } = require('electron-updater');
    // Автоматика: скачивание само, установка — при выходе из программы.
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.logger = null;
    updater.on('error', (error) => {
      updaterError = error?.message ?? String(error);
      setUpdateState({ phase: 'error', message: updaterError });
    });
    updater.on('checking-for-update', () => setUpdateState({ phase: 'checking', message: null }));
    updater.on('update-available', (info) => {
      setUpdateState({ phase: 'available', version: info?.version ?? null, message: null });
    });
    updater.on('update-not-available', () => setUpdateState({ phase: 'up-to-date', version: null }));
    updater.on('download-progress', (progress) => {
      setUpdateState({
        phase: 'downloading',
        percent: Number(progress?.percent ?? 0),
        transferred: Number(progress?.transferred ?? 0),
        total: Number(progress?.total ?? 0),
      });
    });
    updater.on('update-downloaded', (info) => {
      setUpdateState({ phase: 'downloaded', version: info?.version ?? null, percent: 100 });
      // В меню становится активным пункт «Перезапустить и обновить».
      buildMenu();
    });
    autoUpdater = updater;
  } catch (error) {
    updaterError = error?.message ?? String(error);
    autoUpdater = false;
  }
  return autoUpdater;
}

ipcMain.handle('momentum:update-check', async () => {
  const updater = getAutoUpdater();
  if (!updater) {
    return { available: false, supported: false, message: updaterError ?? 'Обновление доступно только в установленной версии' };
  }
  try {
    const current = app.getVersion();
    const result = await updater.checkForUpdates();
    const version = result?.updateInfo?.version ?? null;
    return {
      available: Boolean(version) && compareVersions(version, current) > 0,
      supported: true,
      version,
      currentVersion: current,
      // Окно могло перезагрузиться и пропустить события скачивания,
      // поэтому отдаём и накопленное состояние.
      phase: updateState.phase,
      percent: updateState.percent,
      transferred: updateState.transferred,
      total: updateState.total,
    };
  } catch (error) {
    return { available: false, supported: true, message: error?.message ?? String(error) };
  }
});

ipcMain.handle('momentum:update-state', () => {
  const updater = getAutoUpdater();
  if (!updater) {
    return { supported: false, message: updaterError ?? 'Обновление доступно только в установленной версии' };
  }
  // Без обращения к сети: окно перезагружается и должно увидеть текущее
  // состояние, а main всё равно проверяет Releases по своему расписанию.
  return { supported: true, currentVersion: app.getVersion(), ...updateState };
});

ipcMain.handle('momentum:update-download', async () => {
  const updater = getAutoUpdater();
  if (!updater) return { ok: false, message: 'Обновление недоступно' };
  // Скачивание идёт автоматически, но если пользователь нажал кнопку —
  // начинаем сразу, не дожидаясь проверки по расписанию.
  if (updateState.phase === 'downloaded') return { ok: true };
  try {
    await updater.checkForUpdates();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error?.message ?? String(error) };
  }
});

ipcMain.handle('momentum:update-install', () => ({ ok: quitAndInstall() }));

app.on('before-quit', () => {
  if (mainWindow) writeState(mainWindow);
  server?.close();
});

// Второй экземпляр не нужен: переключаемся на уже открытое окно.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

void URL;
