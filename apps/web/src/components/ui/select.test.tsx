import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import { SelectField } from './select';

const options = (
  <>
    <option value="fast">Rapido</option>
    <option value="balanced">Equilibrado</option>
    <option value="deep">Profundo</option>
  </>
);

describe('SelectField', () => {
  it('associates the label with the select', () => {
    render(<SelectField label="Modelo">{options}</SelectField>);
    expect(screen.getByLabelText('Modelo')).toBeInTheDocument();
  });

  it('fires onChange with the selected value', () => {
    const onChange = vi.fn();
    render(
      <SelectField label="Modelo" defaultValue="fast" onChange={onChange}>
        {options}
      </SelectField>,
    );
    fireEvent.change(screen.getByLabelText('Modelo'), { target: { value: 'deep' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Modelo') as HTMLSelectElement).value).toBe('deep');
  });

  it('exposes the error state via aria-invalid and role alert', () => {
    render(
      <SelectField label="Modelo" error="Selecione um modelo">
        {options}
      </SelectField>,
    );
    expect(screen.getByLabelText('Modelo')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Selecione um modelo');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <div>
        <SelectField label="Modelo" description="Escolha um nivel">
          {options}
        </SelectField>
        <SelectField label="Tier" error="Obrigatorio">
          {options}
        </SelectField>
      </div>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
