import type { Meta, StoryObj } from '@storybook/react-vite';

import { InputField } from './input';

const meta = {
  title: 'UI/InputField',
  component: InputField,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: { label: 'Email', placeholder: 'voce@exemplo.com' },
} satisfies Meta<typeof InputField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithDescription: Story = {
  args: { label: 'Senha', type: 'password', description: 'Minimo de 8 caracteres.' },
};

export const WithError: Story = {
  args: { label: 'Email', defaultValue: 'invalido', error: 'Informe um email valido.' },
};

export const Disabled: Story = {
  args: { label: 'Workspace', defaultValue: 'acme', disabled: true },
};

export const States: Story = {
  render: () => (
    <div className="flex w-80 flex-col gap-5">
      <InputField label="Padrao" placeholder="Digite algo" />
      <InputField label="Com descricao" description="Texto de apoio." placeholder="Digite algo" />
      <InputField label="Com erro" defaultValue="x" error="Campo obrigatorio." />
      <InputField label="Desabilitado" defaultValue="acme" disabled />
    </div>
  ),
};
