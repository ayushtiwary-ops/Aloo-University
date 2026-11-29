import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  build: {
    outDir: 'dist',
  },
  test: {
    // Client tests only. The backend smoke tests in backend/test need a live
    // server and database and run with `npm run test:smoke` in backend/.
    include: ['src/**/*.test.js'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/tests/setup.js'],
  },
});
