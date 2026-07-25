import { ChevronDown } from 'lucide-react';
import * as React from 'react';

import { cn } from '@/lib/utils';

const selectClass =
  'h-9 w-full min-w-0 appearance-none rounded-lg border border-input bg-background pr-9 pl-3 text-sm text-foreground shadow-xs transition-colors outline-none hover:border-ring/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/25';

/**
 * Select estilizado. Native `<select>` (controle de formulario) com os mesmos
 * tokens do Input + chevron sobreposto — zero hardcoded. Escolha deliberada por
 * native em vez de portal/floating-ui: acessibilidade nativa do SO e
 * comportamento deterministico (sem popup em portal), o que mantem o controle
 * testavel em jsdom. Usar dentro de SelectField para rotulo/erro associados.
 */
function Select({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <div className="relative w-full">
      <select data-slot="select" className={cn(selectClass, className)} {...props}>
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
    </div>
  );
}

type SelectFieldProps = Omit<React.ComponentProps<'select'>, 'id'> & {
  label: string;
  id?: string;
  description?: string;
  error?: string;
  invalid?: boolean;
  fieldClassName?: string;
};

/** Campo completo: <label> associado + select + descricao/erro (aria-describedby). */
function SelectField({
  label,
  id,
  description,
  error,
  invalid,
  className,
  fieldClassName,
  children,
  ...props
}: SelectFieldProps) {
  const generatedId = React.useId();
  const selectId = id ?? generatedId;
  const descriptionId = `${selectId}-description`;
  const errorId = `${selectId}-error`;
  const isInvalid = invalid ?? Boolean(error);
  const describedBy = error ? errorId : description ? descriptionId : undefined;

  return (
    <div className={cn('grid gap-1.5', fieldClassName)}>
      <label htmlFor={selectId} className="text-sm font-medium text-foreground">
        {label}
      </label>
      <Select
        id={selectId}
        aria-invalid={isInvalid || undefined}
        aria-describedby={describedBy}
        className={className}
        {...props}
      >
        {children}
      </Select>
      {description && !error ? (
        <p id={descriptionId} className="text-sm text-muted-foreground">
          {description}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export { Select, SelectField };
