import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * Отдельный конфиг для юнит-тестов.
 *
 * Не переиспользует vite.config.ts: там висят плагины PWA, CSP и страница
 * загрузки — от них тестам ничего не нужно, а лишние шаги сборки только
 * замедляют прогон. Алиас '@' держим здесь же: тесты импортируют модули
 * приложения по тем же путям, что и само приложение.
 *
 * Окружение — node: тестируем чистые функции (даты, серии, формулы,
 * метрики, склонения) и сторы на Dexie. IndexedDB подменяет fake-indexeddb,
 * поэтому DOM для этого не нужен. hookTimeout увеличен, чтобы медленный старт
 * fake-indexeddb не ронял beforeAll на слабых машинах и в CI.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    hookTimeout: 20000,
  },
});
