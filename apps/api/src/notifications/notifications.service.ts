import { Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { notifications } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export type NotificationRow = typeof notifications.$inferSelect;

export interface CreateNotificationInput {
  userId: string;
  kind: string;
  title: string;
  body: string;
  automationId?: string | null;
  actionId?: string | null;
}

// Notificações in-app (F3-T6).
//
// `tenantId` EXPLÍCITO em todo método (padrão F2-T1/F3-T5): este serviço é
// chamado no request (controller passa o tenant do contexto) e no worker de
// ações (tenant vem do envelope), então nunca lê contexto ambiente.
//
// 🔒 `userId` também é sempre explícito e SEMPRE do principal autenticado — a
// RLS isola por tenant, mas "minha notificação" é recorte de aplicação (mesma
// razão da memória privada por usuário da F1-T3). Nenhum método aceita userId
// de query/body.
@Injectable()
export class NotificationsService {
  constructor(private readonly tenantDb: TenantDbService) {}

  async create(
    tenantId: string,
    input: CreateNotificationInput,
  ): Promise<NotificationRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(notifications)
        .values({
          tenantId,
          userId: input.userId,
          kind: input.kind,
          title: input.title,
          body: input.body,
          automationId: input.automationId ?? null,
          actionId: input.actionId ?? null,
        })
        .returning(),
    );
    return row;
  }

  /** Cria uma notificação por destinatário. Lista vazia = ninguém avisado. */
  async createMany(
    tenantId: string,
    userIds: readonly string[],
    input: Omit<CreateNotificationInput, 'userId'>,
  ): Promise<NotificationRow[]> {
    const created: NotificationRow[] = [];
    for (const userId of new Set(userIds)) {
      created.push(await this.create(tenantId, { ...input, userId }));
    }
    return created;
  }

  async listForUser(
    tenantId: string,
    userId: string,
    options: { unreadOnly?: boolean; limit?: number } = {},
  ): Promise<NotificationRow[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(notifications)
        .where(
          options.unreadOnly
            ? and(
                eq(notifications.userId, userId),
                isNull(notifications.readAt),
              )
            : eq(notifications.userId, userId),
        )
        .orderBy(desc(notifications.createdAt))
        .limit(limit),
    );
  }

  async unreadCount(tenantId: string, userId: string): Promise<number> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select({ count: sql<number>`count(*)::int` })
        .from(notifications)
        .where(
          and(eq(notifications.userId, userId), isNull(notifications.readAt)),
        ),
    );
    return row?.count ?? 0;
  }

  /** Marcar como lida exige ser o dono: o WHERE por `user_id` é a fronteira. */
  async markRead(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<NotificationRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(notifications)
        .set({ readAt: new Date() })
        .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
        .returning(),
    );
    if (!row) {
      throw new NotFoundException('Notificacao nao encontrada');
    }
    return row;
  }
}
