import { BadRequestException } from '@nestjs/common';
import {
  AutomationSpecError,
  validateAutomationSpec,
  type AutomationSpec,
} from './automation-spec';

/**
 * Ponte entre o validador PURO (`automation-spec.ts`) e a camada HTTP.
 *
 * Fica separado do validador porque aquele módulo é a fronteira de segurança e
 * não conhece NestJS (é testado sem subir nada). Compartilhado por quem cria/
 * edita (F3-T3) e pelo sandbox (F3-T7): as duas portas de entrada de spec
 * recusam com a MESMA lista de erros, e uma spec que o preview aceitou é uma
 * spec que o create aceitaria.
 */
export function validateSpecOrBadRequest(input: unknown): AutomationSpec {
  try {
    return validateAutomationSpec(input);
  } catch (error) {
    if (error instanceof AutomationSpecError) {
      throw new BadRequestException({
        message: 'spec de automacao invalida',
        errors: error.errors,
      });
    }
    throw error;
  }
}
