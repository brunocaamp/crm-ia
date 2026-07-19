'use client';

import { useActionState } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { InputField } from '@/components/ui/input';
import { loginAction, type LoginState } from '@/lib/auth-actions';

const INITIAL_STATE: LoginState = {};

export function LoginForm() {
  const [state, action, pending] = useActionState(loginAction, INITIAL_STATE);

  return (
    <form action={action} className="flex flex-col gap-4">
      {state.error ? (
        <Alert variant="error" title="Nao foi possivel entrar">
          {state.error}
        </Alert>
      ) : null}
      <InputField
        label="ID do tenant"
        name="tenantId"
        placeholder="UUID do tenant"
        autoComplete="off"
        spellCheck={false}
      />
      <InputField
        label="E-mail"
        name="email"
        type="email"
        placeholder="voce@exemplo.com"
        autoComplete="email"
      />
      <InputField label="Senha" name="password" type="password" autoComplete="current-password" />
      <Button type="submit" loading={pending} className="w-full">
        Entrar
      </Button>
    </form>
  );
}
