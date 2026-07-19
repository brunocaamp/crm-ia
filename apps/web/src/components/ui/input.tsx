import { Input as InputPrimitive } from '@base-ui/react/input';
import * as React from 'react';

import { cn } from '@/lib/utils';

const inputClass =
  'flex h-9 w-full min-w-0 rounded-lg border border-input bg-background px-3 py-1 text-sm text-foreground shadow-xs transition-colors outline-none placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground hover:border-ring/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/25 data-[invalid]:border-destructive';

/** Input estilizado (base-ui). Usar dentro de InputField para rotulo/erro. */
function Input({ className, ...props }: InputPrimitive.Props) {
  return (
    <InputPrimitive data-slot="input" className={cn(inputClass, className)} {...props} />
  );
}

type InputFieldProps = Omit<InputPrimitive.Props, 'id'> & {
  label: string;
  id?: string;
  description?: string;
  /** Mensagem de erro; quando presente marca aria-invalid e exibe role="alert". */
  error?: string;
  invalid?: boolean;
  fieldClassName?: string;
};

/**
 * Campo completo: <label> associado + input + descricao/erro com
 * aria-describedby. Estado de erro liga aria-invalid (anel destructive).
 */
function InputField({
  label,
  id,
  description,
  error,
  invalid,
  className,
  fieldClassName,
  ...props
}: InputFieldProps) {
  const generatedId = React.useId();
  const inputId = id ?? generatedId;
  const descriptionId = `${inputId}-description`;
  const errorId = `${inputId}-error`;
  const isInvalid = invalid ?? Boolean(error);
  const describedBy = error ? errorId : description ? descriptionId : undefined;

  return (
    <div className={cn('grid gap-1.5', fieldClassName)}>
      <label htmlFor={inputId} className="text-sm font-medium text-foreground">
        {label}
      </label>
      <Input
        id={inputId}
        aria-invalid={isInvalid || undefined}
        aria-describedby={describedBy}
        className={className}
        {...props}
      />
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

export { Input, InputField };
