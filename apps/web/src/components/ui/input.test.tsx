import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { InputField } from './input';

describe('InputField', () => {
  it('associates the label with the input', () => {
    render(<InputField label="Email" placeholder="voce@exemplo.com" />);
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('exposes the error state via aria-invalid and role alert', () => {
    render(<InputField label="Email" error="Email invalido" />);
    const input = screen.getByLabelText('Email');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Email invalido');
  });

  it('links the description via aria-describedby', () => {
    render(<InputField label="Senha" description="Minimo 8 caracteres" />);
    const input = screen.getByLabelText('Senha');
    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent('Minimo 8 caracteres');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <div>
        <InputField label="Nome" placeholder="Seu nome" />
        <InputField label="Email" error="Obrigatorio" />
        <InputField label="Bio" description="Opcional" disabled />
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
