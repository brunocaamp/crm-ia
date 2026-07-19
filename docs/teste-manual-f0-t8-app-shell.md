# Teste manual — F0-T8 (App shell navegável)

Passo a passo para validar, de ponta a ponta e no navegador, o fluxo real da
F0-T8: **login → shell** (sidebar por módulo + command palette ⌘K), com o
**tenant correto** e o **RBAC** escondendo itens sem permissão.

> ⚠️ **Gotcha nº 1 — porta:** a API (NestJS) e o web (Next) usam **3000** por
> padrão. Como o web precisa falar com a API em `localhost:3000`, deixe a
> **API na 3000** e o **web na 3001**.

Os comandos abaixo assumem **PowerShell** rodando na **raiz do repositório**.

---

## Pré-requisito: infra no ar

```powershell
docker compose ps
```

Tem que aparecer `postgres`, `redis` (e `ai`, `jaeger`) como **healthy**.
Se não estiver de pé:

```powershell
docker compose up -d
```

As migrations já vêm aplicadas (o e2e roda contra elas), então **não precisa**
migrar de novo.

---

## Passo 1 — Suba a API (Terminal 1)

```powershell
pnpm --filter @crm-ia/api start:dev
```

Espere o log indicando a porta **3000**. Deixe o terminal rodando.
_(Se reclamar de `@crm-ia/shared`, rode uma vez `pnpm --filter @crm-ia/shared build` e tente de novo.)_

## Passo 2 — Suba o web na porta 3001 (Terminal 2)

```powershell
pnpm --filter @crm-ia/web exec next dev -p 3001
```

O app fica em **http://localhost:3001**. Deixe rodando.

---

## Passo 3 — Crie um tenant (operação de owner)

O `app_user` não pode inserir tenants (RLS). Use o owner via `psql` dentro do
container:

```powershell
docker compose exec postgres psql -U crm_ia -d crm_ia -c "INSERT INTO tenants (name, slug) VALUES ('Acme', 'acme') RETURNING id;"
```

Vai imprimir o **UUID** do tenant. **Copie esse UUID** — usado no signup e no login.

## Passo 4 — Crie um usuário (signup via API)

Cole o UUID e rode:

```powershell
$tenantId = "COLE-O-UUID-DO-PASSO-3-AQUI"
$body = @{ tenantId = $tenantId; email = "voce@acme.com"; name = "Voce"; password = "senha-forte-123" } | ConvertTo-Json
Invoke-RestMethod -Uri "http://localhost:3000/auth/signup" -Method Post -ContentType "application/json" -Body $body
```

Se voltar um objeto com `accessToken`/`refreshToken`, o usuário foi criado
(entra sempre como papel **`user`**). A senha precisa ter **≥ 8 caracteres**.

---

## Passo 5 — Faça login no navegador

1. Abra **http://localhost:3001** → o `proxy.ts` te redireciona pra **`/login`** (sem sessão).
2. Preencha:
   - **ID do tenant** → o UUID do Passo 3
   - **E-mail** → `voce@acme.com`
   - **Senha** → `senha-forte-123`
3. Clique **Entrar**.

✅ Você cai no **shell**, e no topo aparece **"Acme"** (nome real do tenant, via
`GET /tenants/current`) + o badge **user**.

## Passo 6 — Explore (o que observar)

- **Sidebar (papel `user`):** aparecem **Dashboard, IA, Dados, Kanban**.
  **Não aparecem Automações nem Admin** — o RBAC nem renderiza esses itens.
- **Navegação:** clique nos módulos → placeholders abrem e o item ativo fica
  destacado na sidebar.
- **Command palette:** aperte **Ctrl + K** → busque "kanban", navegue com ↑/↓ e
  **Enter**. **Admin/Automações também não aparecem** na paleta.
- **Proteção de rota:** tente abrir `http://localhost:3001/admin` direto na URL —
  o shell carrega, mas o item continua fora da nav (o gate real de dados fica nos
  `@Roles` do backend).

---

## Passo 7 — Veja o RBAC mudando (promova o papel)

Para ver **Automações/Admin aparecerem**, promova o usuário e **relogue** (o
papel é gravado no token no login):

```powershell
docker compose exec postgres psql -U crm_ia -d crm_ia -c "UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug='admin') WHERE user_id = (SELECT id FROM users WHERE email='voce@acme.com');"
```

No navegador clique em **Sair** e faça login de novo → a sidebar e o ⌘K passam a
mostrar **Automações e Admin**.

> 💡 Quer o meio-termo? Troque `slug='admin'` por `slug='operator'`: aí aparece
> **Automações** mas **não** Admin.

## Passo 8 — Logout

Botão **Sair** (topo direito) → revoga o refresh token no Redis, limpa os cookies
e volta pra `/login`.

---

## Resumo — o que cada passo prova

| Passo | Critério de aceite                                         |
| ----- | ---------------------------------------------------------- |
| 5     | logar → shell com **o tenant correto**                     |
| 6     | **navegação** entre placeholders + command palette ⌘K      |
| 6–7   | **RBAC esconde** item sem permissão (e revela ao promover) |
| 8     | sessão encerrada de verdade (refresh revogado)             |

## Limitações assumidas no v0

- **Sem refresh proativo:** o access token expira em ~15 min → volta pra
  `/login`. O refresh token existe e é revogado no logout, mas ainda não é usado
  pra renovar automaticamente.
- **Tenant é digitado como UUID** no login (o `/auth/login` exige UUID e não há
  resolução `slug → id` sem autenticação).

## Troubleshooting

- **Porta 3000/3001 ocupada:** feche processos antigos de `nest`/`next` ou troque
  a porta do web (`-p 3002`, etc.).
- **Login dá 401:** confira se o UUID do tenant e a senha (≥ 8 chars) batem com o
  signup; e-mail/tenant/senha errados caem todos no mesmo 401 genérico (proposital).
- **Cookie não "cola" / volta pro login:** garanta que o web roda em
  `next dev` (NODE_ENV=development → cookie `secure=false`, necessário em `http://`).
- **API não sobe (erro `@crm-ia/shared`):** `pnpm --filter @crm-ia/shared build`.
