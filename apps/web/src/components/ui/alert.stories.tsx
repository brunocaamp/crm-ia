import type { Meta, StoryObj } from '@storybook/react-vite';

import { Alert } from './alert';

const meta = {
  title: 'UI/Alert',
  component: Alert,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
  args: { title: 'Titulo do alerta', children: 'Texto de apoio com mais detalhes.' },
} satisfies Meta<typeof Alert>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Info: Story = { args: { variant: 'info' } };
export const Success: Story = { args: { variant: 'success' } };
export const Warning: Story = { args: { variant: 'warning' } };
export const ErrorVariant: Story = { name: 'Error', args: { variant: 'error' } };

export const AllVariants: Story = {
  render: () => (
    <div className="flex w-[32rem] max-w-full flex-col gap-3">
      <Alert variant="info" title="Sincronizacao iniciada">
        Seus dados de campanha estao sendo atualizados.
      </Alert>
      <Alert variant="success" title="Publicado com sucesso">
        A automacao esta ativa e rodando.
      </Alert>
      <Alert variant="warning" title="Limite proximo">
        Voce usou 90% da cota de mensagens do plano.
      </Alert>
      <Alert variant="error" title="Falha na integracao">
        Nao foi possivel conectar ao provedor. Tente novamente.
      </Alert>
    </div>
  ),
};
