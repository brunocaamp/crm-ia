import type { Meta, StoryObj } from '@storybook/react-vite';

import { SelectField } from './select';

const meta = {
  title: 'UI/SelectField',
  component: SelectField,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: { label: 'Modelo' },
} satisfies Meta<typeof SelectField>;

export default meta;
type Story = StoryObj<typeof meta>;

const options = (
  <>
    <option value="fast">Rapido</option>
    <option value="balanced">Equilibrado</option>
    <option value="deep">Profundo</option>
  </>
);

export const Default: Story = { args: { children: options } };

export const WithDescription: Story = {
  args: { label: 'Modelo', description: 'Escolha o nivel de capacidade.', children: options },
};

export const WithError: Story = {
  args: { label: 'Modelo', error: 'Selecione um modelo.', children: options },
};

export const Disabled: Story = {
  args: { label: 'Modelo', disabled: true, defaultValue: 'fast', children: options },
};
