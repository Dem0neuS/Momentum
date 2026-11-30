import { registerSW } from 'virtual:pwa-register';

/**
 * Регистрация Service Worker и ручное обновление PWA.
 *
 * registerType: 'autoUpdate' (см. vite.config.ts) — новая версия подхватывается
 * сама при следующей загрузке. Возвращаемая им функция позволяет применить
 * обновление не дожидаясь следующего открытия; ею пользуется карточка
 * «Обновление» в настройках.
 *
 * В веб/PWA модуль регистрирует воркер при импорте, поэтому main.tsx подключает
 * его ради побочного эффекта. В Electron регистрация пропускается — там кэш
 * мешает обновлениям и может вернуть старый CSP.
 */
const isDesktop =
  typeof window !== 'undefined' &&
  Boolean(
    (window as unknown as { momentumDesktop?: { isElectron?: boolean } })
      .momentumDesktop?.isElectron,
  );

// В Electron Service Worker не нужен: статика локальная, обновления ставит
// electron-updater. Регистрация остаётся только для веб/PWA.
const updateServiceWorker = isDesktop ? null : registerSW({ immediate: true });

/** Активировать свежего воркера и перезагрузить страницу. */
export async function applyPwaUpdate(): Promise<void> {
  await updateServiceWorker?.(true);
}

/** PWA без Service Worker и без Electron: обновлять нечем. */
export function isPwaUpdateSupported(): boolean {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  return !isDesktop;
}
