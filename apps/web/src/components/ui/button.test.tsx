import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { Button } from './button';

describe('Button', () => {
  it('renders as a button with its label', () => {
    render(<Button>Salvar</Button>);
    expect(screen.getByRole('button', { name: 'Salvar' })).toBeInTheDocument();
  });

  it('marks aria-busy and disables interaction while loading', () => {
    render(<Button loading>Salvar</Button>);
    const button = screen.getByRole('button', { name: 'Salvar' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
  });

  it('reflects the error state via aria-invalid', () => {
    render(<Button aria-invalid>Falhou</Button>);
    expect(screen.getByRole('button', { name: 'Falhou' })).toHaveAttribute('aria-invalid', 'true');
  });

  it('has no accessibility violations across variants', async () => {
    const { container } = render(
      <div>
        <Button>Default</Button>
        <Button variant="outline">Outline</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="destructive">Destructive</Button>
        <Button variant="link">Link</Button>
        <Button disabled>Disabled</Button>
        <Button loading>Loading</Button>
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
