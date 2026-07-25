import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { TextareaField } from './textarea';

describe('TextareaField', () => {
  it('associates the label with the textarea', () => {
    render(<TextareaField label="Mensagem" placeholder="Escreva..." />);
    expect(screen.getByLabelText('Mensagem')).toBeInTheDocument();
  });

  it('exposes the error state via aria-invalid and role alert', () => {
    render(<TextareaField label="Mensagem" error="Nao pode ficar vazia" />);
    const textarea = screen.getByLabelText('Mensagem');
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Nao pode ficar vazia');
  });

  it('links the description via aria-describedby', () => {
    render(<TextareaField label="Prompt" description="Descreva o pedido" />);
    const textarea = screen.getByLabelText('Prompt');
    const describedBy = textarea.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent('Descreva o pedido');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <div>
        <TextareaField label="Mensagem" placeholder="Escreva..." />
        <TextareaField label="Prompt" error="Obrigatorio" />
        <TextareaField label="Notas" description="Opcional" disabled />
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
