import type { StorybookConfig } from '@storybook/react-vite';
import tsconfigPaths from 'vite-tsconfig-paths';
import { mergeConfig } from 'vite';

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  addons: ['@storybook/addon-a11y', '@storybook/addon-docs'],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  // Resolve o alias "@/..." (mesmo do tsconfig/Next) dentro do builder Vite
  // do Storybook. O postcss.config.mjs (Tailwind v4) e pego automaticamente.
  viteFinal: (viteConfig) => mergeConfig(viteConfig, { plugins: [tsconfigPaths()] }),
};

export default config;
