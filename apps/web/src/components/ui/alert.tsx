import { cva, type VariantProps } from 'class-variance-authority';
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import * as React from 'react';

import { cn } from '@/lib/utils';

const alertVariants = cva(
  'relative flex w-full items-start gap-3 rounded-lg border px-4 py-3 text-sm text-foreground [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0',
  {
    variants: {
      variant: {
        info: 'border-info/20 bg-info/10 [&>svg]:text-info',
        success: 'border-success/25 bg-success/10 [&>svg]:text-success',
        warning: 'border-warning/30 bg-warning/10 [&>svg]:text-warning',
        error: 'border-destructive/25 bg-destructive/10 [&>svg]:text-destructive',
      },
    },
    defaultVariants: {
      variant: 'info',
    },
  },
);

const variantIcon = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleAlert,
} as const;

type AlertVariant = NonNullable<VariantProps<typeof alertVariants>['variant']>;

type AlertProps = Omit<React.ComponentProps<'div'>, 'title'> & {
  variant?: AlertVariant;
  title?: React.ReactNode;
  /** Substitui o icone padrao da variante. */
  icon?: React.ComponentType<{ className?: string }>;
};

/**
 * Banner inline. error/warning usam role="alert" (assertivo); info/success
 * role="status" (polido). Titulo em text-foreground e descricao em muted —
 * contraste sempre legivel, a cor da variante fica no icone/borda.
 */
function Alert({
  className,
  variant = 'info',
  title,
  icon,
  children,
  ...props
}: AlertProps) {
  const Icon = icon ?? variantIcon[variant];
  const role = variant === 'error' || variant === 'warning' ? 'alert' : 'status';

  return (
    <div
      role={role}
      data-slot="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    >
      <Icon aria-hidden="true" />
      <div className="flex min-w-0 flex-col gap-1">
        {title ? <p className="font-medium leading-none">{title}</p> : null}
        {children ? <div className="text-muted-foreground">{children}</div> : null}
      </div>
    </div>
  );
}

export { Alert, alertVariants };
