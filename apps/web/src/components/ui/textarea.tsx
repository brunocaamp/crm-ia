import * as React from 'react';

import { cn } from '@/lib/utils';

const textareaClass =
  'flex min-h-16 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground shadow-xs transition-colors outline-none placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground hover:border-ring/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/25 field-sizing-content resize-none';

/**
 * Textarea estilizada. Native `<textarea>` (base-ui nao expoe um) com os mesmos
 * tokens do Input — zero hardcoded. `field-sizing-content` cresce com o texto.
 * Usar dentro de TextareaField para rotulo/erro associados.
 */
function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea data-slot="textarea" className={cn(textareaClass, className)} {...props} />
  );
}

type TextareaFieldProps = Omit<React.ComponentProps<'textarea'>, 'id'> & {
  label: string;
  id?: string;
  description?: string;
  /** Mensagem de erro; quando presente marca aria-invalid e exibe role="alert". */
  error?: string;
  invalid?: boolean;
  fieldClassName?: string;
};

/** Campo completo: <label> associado + textarea + descricao/erro (aria-describedby). */
function TextareaField({
  label,
  id,
  description,
  error,
  invalid,
  className,
  fieldClassName,
  ...props
}: TextareaFieldProps) {
  const generatedId = React.useId();
  const textareaId = id ?? generatedId;
  const descriptionId = `${textareaId}-description`;
  const errorId = `${textareaId}-error`;
  const isInvalid = invalid ?? Boolean(error);
  const describedBy = error ? errorId : description ? descriptionId : undefined;

  return (
    <div className={cn('grid gap-1.5', fieldClassName)}>
      <label htmlFor={textareaId} className="text-sm font-medium text-foreground">
        {label}
      </label>
      <Textarea
        id={textareaId}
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

export { Textarea, TextareaField };
