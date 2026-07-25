import type { Meta, StoryObj } from '@storybook/react-vite';

import { TextareaField } from './textarea';

const meta = {
  title: 'UI/TextareaField',
  component: TextareaField,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: { label: 'Mensagem', placeholder: 'Escreva sua mensagem...' },
} satisfies Meta<typeof TextareaField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithDescription: Story = {
  args: { label: 'Prompt', description: 'Descreva o que voce precisa da IA.' },
};

export const WithError: Story = {
  args: { label: 'Mensagem', defaultValue: '', error: 'A mensagem nao pode ficar vazia.' },
};

export const Disabled: Story = {
  args: { label: 'Mensagem', defaultValue: 'Somente leitura', disabled: true },
};
