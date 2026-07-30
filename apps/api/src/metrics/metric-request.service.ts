import { BadRequestException, Injectable } from '@nestjs/common';
import type { MetricQueryBaseDto } from './dto/metric-query.dto';
import type { QueryOptions } from './metric-query.service';
import { ProjectScopeService } from './project-scope.service';
import { MetricQueryError } from './query/metric-plan';

// O que TODO chamador HTTP da camada semantica precisa fazer antes e depois de
// consultar (F2-T7, extraido na F2-T10 quando surgiu o segundo controller):
// resolver o escopo do projeto e traduzir pedido invalido em 400.
//
// Existe para nao haver um segundo caminho ate o numero: o controller publico
// (/metrics, JWT) e o interno (/internal/metrics, consumido pelo server MCP)
// tem auth diferente e resultado IDENTICO. Se um deles resolvesse escopo de um
// jeito proprio, a mesma pergunta responderia dois numeros — que e exatamente o
// problema que a F2-T7 veio fechar.
//
// O DashboardQueryService (F2-T8) NAO usa este servico de proposito: a
// memoizacao do escopo por projectId dentro do lote e o contrato "erro por
// painel, nunca por lote" sao responsabilidades dele.
@Injectable()
export class MetricRequestService {
  constructor(private readonly scopes: ProjectScopeService) {}

  // `undefined` = tenant inteiro; lista vazia = projeto sem vinculo, e ai o
  // resultado e vazio (fail-closed) — nunca "sem escopo, entao tudo".
  async scopeFor(
    tenantId: string,
    dto: MetricQueryBaseDto,
  ): Promise<QueryOptions> {
    if (!dto.projectId) {
      return {};
    }
    return { scope: await this.scopes.resolve(tenantId, dto.projectId) };
  }

  // Pedido invalido (metrica inexistente, dimensao que nao vale, `level` sem
  // fixar) e erro do chamador: 400 com o motivo, nunca 500. A MENSAGEM importa
  // — e ela que ensina o agente a corrigir o argumento e tentar de novo.
  async run<T>(execute: () => Promise<T>): Promise<T> {
    try {
      return await execute();
    } catch (error) {
      if (error instanceof MetricQueryError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}
