import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { isRole, Role } from '../authz/role';
import { memberships, roles, users } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import type { LoginDto } from './dto/login.dto';
import type { LogoutDto } from './dto/logout.dto';
import type { RefreshDto } from './dto/refresh.dto';
import type { SignupDto } from './dto/signup.dto';
import { PasswordService } from './password.service';
import { RateLimitService } from './rate-limit.service';
import { TokenService } from './token.service';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
}

const UNIQUE_VIOLATION = '23505';

// Drizzle envolve erros do driver pg (DrizzleQueryError → cause). Anda a
// cadeia de causes procurando um SQLSTATE, sem usar `any`.
function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

@Injectable()
export class AuthService {
  // Hash fixo calculado uma vez, usado quando o usuario nao existe — mantem
  // o tempo de resposta do login parecido com o caso "senha errada", para
  // nao vazar via timing se o e-mail existe ou nao (mitigacao de enumeracao).
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly rateLimitService: RateLimitService,
  ) {}

  async signup(dto: SignupDto): Promise<SessionTokens> {
    const passwordHash = await this.passwordService.hash(dto.password);
    // UUID gerado no app (nao via RETURNING do INSERT): logo apos criado, o
    // novo user ainda nao tem membership, entao a politica de SELECT de
    // `users` reprova a linha — e Postgres trata "INSERT ... RETURNING"
    // reprovado pelo SELECT policy como erro, nao como retorno vazio.
    const userId = randomUUID();

    await this.tenantDb.withTenant(dto.tenantId, async (tx) => {
      try {
        await tx.insert(users).values({
          id: userId,
          email: dto.email,
          name: dto.name,
          passwordHash,
        });
      } catch (error) {
        if (pgErrorCode(error) === UNIQUE_VIOLATION) {
          throw new ConflictException('E-mail ja cadastrado');
        }
        throw error;
      }

      // Self-signup sempre entra como 'user' (papel mais baixo) — a policy
      // memberships_insert_self_service so aceita esse role_id de qualquer forma.
      const [memberRole] = await tx
        .select({ id: roles.id })
        .from(roles)
        .where(eq(roles.slug, Role.USER));
      await tx.insert(memberships).values({
        tenantId: dto.tenantId,
        userId,
        roleId: memberRole.id,
      });
    });

    return this.issueSession(userId, dto.tenantId, Role.USER);
  }

  async login(dto: LoginDto): Promise<SessionTokens> {
    const rateLimitKey = `login_attempts:${dto.tenantId}:${dto.email}`;
    await this.rateLimitService.checkAndConsume(rateLimitKey);

    // RLS ja garante que a linha so aparece se o usuario tem membership no
    // tenant informado — e-mail inexistente, senha errada e tenant errado
    // caem todos no mesmo 401 generico abaixo (evita enumeracao de contas).
    const user = await this.tenantDb.withTenant(dto.tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(users)
        .where(eq(users.email, dto.email));
      return row;
    });

    const passwordHash = user?.passwordHash ?? (await this.getDummyHash());
    const passwordOk = await this.passwordService.verify(
      passwordHash,
      dto.password,
    );
    if (!user || !passwordOk) {
      throw new UnauthorizedException('Credenciais invalidas');
    }

    await this.rateLimitService.reset(rateLimitKey);
    const role = await this.resolveRole(dto.tenantId, user.id);
    return this.issueSession(user.id, dto.tenantId, role);
  }

  async refresh(dto: RefreshDto): Promise<SessionTokens> {
    const { userId, tenantId } = await this.tokenService.consumeRefreshToken(
      dto.refreshToken,
    );
    // Papel re-resolvido do banco a cada refresh: uma mudanca de papel se
    // propaga no maximo em um ciclo de refresh (TTL do access token).
    const role = await this.resolveRole(tenantId, userId);
    return this.issueSession(userId, tenantId, role);
  }

  async logout(dto: LogoutDto): Promise<void> {
    await this.tokenService.revokeRefreshToken(dto.refreshToken);
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= this.passwordService.hash(
      'dummy-password-for-timing-safety',
    );
    return this.dummyHash;
  }

  // Papel do usuario no tenant, lido do banco (fonte de verdade). Roda sob
  // withTenant (RLS): so ve a membership do proprio tenant.
  private async resolveRole(tenantId: string, userId: string): Promise<Role> {
    const slug = await this.tenantDb.withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .select({ slug: roles.slug })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(
            eq(memberships.tenantId, tenantId),
            eq(memberships.userId, userId),
          ),
        );
      return row?.slug;
    });
    if (!isRole(slug)) {
      throw new UnauthorizedException('Usuario sem papel valido neste tenant');
    }
    return slug;
  }

  private async issueSession(
    userId: string,
    tenantId: string,
    role: Role,
  ): Promise<SessionTokens> {
    const [accessToken, refreshToken] = await Promise.all([
      this.tokenService.signAccessToken({ sub: userId, tenantId, role }),
      this.tokenService.issueRefreshToken(userId, tenantId),
    ]);
    return { accessToken, refreshToken };
  }
}
