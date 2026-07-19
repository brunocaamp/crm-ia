import type { Decorator, Preview } from '@storybook/react-vite';

import '../src/app/globals.css';

// Aplica os tokens (bg/foreground) e permite alternar light/dark pela toolbar,
// togglando a classe .dark que o @custom-variant do globals.css observa.
const withTheme: Decorator = (Story, context) => {
  const theme = context.globals.theme === 'dark' ? 'dark' : '';
  return (
    <div className={theme}>
      <div className="bg-background text-foreground flex min-h-24 items-center justify-center p-6">
        <Story />
      </div>
    </div>
  );
};

const preview: Preview = {
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
  globalTypes: {
    theme: {
      description: 'Tema claro/escuro',
      defaultValue: 'light',
      toolbar: {
        title: 'Tema',
        icon: 'contrast',
        items: [
          { value: 'light', title: 'Light' },
          { value: 'dark', title: 'Dark' },
        ],
        dynamicTitle: true,
      },
    },
  },
  decorators: [withTheme],
};

export default preview;
