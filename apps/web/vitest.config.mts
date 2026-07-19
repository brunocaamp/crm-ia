import react from '@vitejs/plugin-react';
import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

// Testes de componente rodam em jsdom com @testing-library/react + vitest-axe.
// tsconfigPaths resolve o alias "@/..." (mesmo do Next). Storybook usa seu
// proprio builder Vite — esta config e so dos testes.
export default defineConfig({
  plugins: [tsconfigPaths(), react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
});
