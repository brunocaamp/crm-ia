import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { Alert } from './alert';

describe('Alert', () => {
  it('uses role status for info/success and role alert for warning/error', () => {
    const { rerender } = render(
      <Alert variant="info" title="Info">
        Mensagem
      </Alert>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Info');

    rerender(
      <Alert variant="error" title="Erro">
        Mensagem
      </Alert>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Erro');
  });

  it('has no accessibility violations across variants', async () => {
    const { container } = render(
      <div>
        <Alert variant="info" title="Info">
          Detalhe
        </Alert>
        <Alert variant="success" title="Sucesso">
          Detalhe
        </Alert>
        <Alert variant="warning" title="Atencao">
          Detalhe
        </Alert>
        <Alert variant="error" title="Erro">
          Detalhe
        </Alert>
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
