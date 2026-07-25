"""Cliente MCP minimo via Streamable HTTP (F1-T5).

Um cliente ISOLADO por (server, token) — nao compartilha sessao entre servers
nem entre tenants. Cobre so o que os agentes precisam: initialize → tools/list →
tools/call (JSON-RPC 2.0 sobre HTTP POST). Aceita resposta `application/json` ou
`text/event-stream` (parse das linhas `data:`). Interop mais ampla fica atras
desta mesma interface (swap futuro por SDK possivel).

FRONTEIRA DE CONFIANCA: nome/descricao/resultado vindos do server sao DADO
nao-confiavel. O nome e sanitizado e namespaced (`mcp__{server}__{tool}`) — jamais
colide com `finish`/builtins; a descricao e truncada. Controle de fluxo do
executor e estrutural (nome da tool), nunca dirigido pelo texto da descricao.
"""

import json
import re
from dataclasses import dataclass
from typing import Any

import httpx

from ai.mcp.errors import McpProtocolError, McpToolError

_PROTOCOL_VERSION = "2025-06-18"
_MAX_DESCRIPTION = 1024
# 5 ("mcp__") + seg + 2 ("__") + seg <= 64  ->  seg <= 28 (nome cabe no limite
# de 64 chars de nome de tool dos provedores OpenAI/Anthropic).
_MAX_NAME_SEGMENT = 28
_SAFE_RE = re.compile(r"[^a-z0-9_-]")


@dataclass(frozen=True)
class McpTool:
    name: str  # nome cru do server (usado ao chamar tools/call)
    description: str
    input_schema: dict[str, Any]
    # Classificacao de efeito colateral. Default FALSE (fail-safe: side-effecting).
    read_only: bool


def namespaced_tool_name(server_id: str, tool_name: str) -> str:
    """Nome seguro e namespaced p/ o agente. Nunca colide com `finish`/builtins
    (prefixo fixo `mcp__`) e cabe no limite de 64 chars dos provedores."""
    safe_server = _SAFE_RE.sub("_", server_id.lower())[:_MAX_NAME_SEGMENT] or "server"
    safe_tool = _SAFE_RE.sub("_", tool_name.lower())[:_MAX_NAME_SEGMENT] or "tool"
    return f"mcp__{safe_server}__{safe_tool}"


def _classify_read_only(annotations: dict[str, Any]) -> bool:
    # So e read-only se o server AFIRMA readOnlyHint e NAO afirma destructiveHint.
    # Sem annotation → fail-safe: trata como side-effecting (read_only=False).
    return bool(annotations.get("readOnlyHint")) and not annotations.get("destructiveHint")


def _parse_sse(text: str) -> dict[str, Any]:
    """Extrai a 1a mensagem JSON-RPC de resposta das linhas `data:` de um SSE."""
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        raw = line[len("data:") :].strip()
        try:
            msg = json.loads(raw)
        except ValueError:
            continue
        if isinstance(msg, dict) and ("result" in msg or "error" in msg):
            return msg
    raise McpProtocolError("stream SSE do MCP sem resposta JSON-RPC valida")


def _text_content(result: dict[str, Any]) -> str:
    parts: list[str] = []
    for block in result.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text", "")))
    return " ".join(parts)[:500]


class McpClient:
    def __init__(
        self,
        http: httpx.AsyncClient,
        url: str,
        access_token: str,
        *,
        tenant_id: str | None = None,
    ) -> None:
        self._http = http
        self._url = url
        self._token = access_token
        # So preenchido pelo McpHost para servers auth_mode="static" (F1-T6) —
        # servers OAuth de terceiros NUNCA recebem isto (evita vazar o UUID do
        # tenant p/ fora da nossa fronteira de confianca).
        self._tenant_id = tenant_id
        self._session_id: str | None = None
        self._protocol_version = _PROTOCOL_VERSION
        self._id = 0
        self._initialized = False

    def _next_id(self) -> int:
        self._id += 1
        return self._id

    def _headers(self) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        if self._initialized:
            headers["MCP-Protocol-Version"] = self._protocol_version
        if self._tenant_id:
            headers["X-Tenant-Id"] = self._tenant_id
        return headers

    async def _post(self, payload: dict[str, Any]) -> httpx.Response:
        try:
            return await self._http.post(self._url, json=payload, headers=self._headers())
        except httpx.HTTPError as error:
            raise McpProtocolError("falha de rede ao falar com o server MCP") from error

    def _message(self, resp: httpx.Response) -> dict[str, Any]:
        if resp.status_code >= 400:
            # sanitizado: nunca ecoa corpo cru do server (nao-confiavel/segredo).
            raise McpProtocolError(f"server MCP respondeu HTTP {resp.status_code}")
        ctype = resp.headers.get("content-type", "")
        if "text/event-stream" in ctype:
            return _parse_sse(resp.text)
        try:
            body = resp.json()
        except ValueError as error:
            raise McpProtocolError("resposta do server MCP nao e JSON") from error
        if not isinstance(body, dict):
            raise McpProtocolError("resposta do server MCP com formato inesperado")
        return body

    def _result(self, resp: httpx.Response) -> dict[str, Any]:
        message = self._message(resp)
        if "error" in message:
            err = message.get("error") or {}
            raise McpProtocolError(
                f"erro JSON-RPC do server MCP (code {err.get('code')}): "
                f"{str(err.get('message'))[:200]}"
            )
        result = message.get("result")
        if not isinstance(result, dict):
            raise McpProtocolError("resposta do server MCP sem 'result'")
        return result

    async def initialize(self) -> None:
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "initialize",
            "params": {
                "protocolVersion": _PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "crm-ia-mcp-host", "version": "0.1.0"},
            },
        }
        resp = await self._post(payload)
        # session id (se houver) e ecoado nas requests seguintes.
        self._session_id = resp.headers.get("mcp-session-id") or self._session_id
        result = self._result(resp)
        self._protocol_version = str(result.get("protocolVersion") or _PROTOCOL_VERSION)
        self._initialized = True
        # notificacao (sem id): o server responde 202 sem corpo — ignoramos.
        await self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    async def list_tools(self) -> list[McpTool]:
        result = self._result(
            await self._post(
                {"jsonrpc": "2.0", "id": self._next_id(), "method": "tools/list", "params": {}}
            )
        )
        tools = result.get("tools")
        if not isinstance(tools, list):
            raise McpProtocolError("tools/list sem lista 'tools'")
        return [self._parse_tool(t) for t in tools if isinstance(t, dict)]

    def _parse_tool(self, raw: dict[str, Any]) -> McpTool:
        annotations = raw.get("annotations") if isinstance(raw.get("annotations"), dict) else {}
        schema = raw.get("inputSchema")
        if not isinstance(schema, dict) or schema.get("type") != "object":
            schema = {"type": "object"}
        return McpTool(
            name=str(raw.get("name") or ""),
            description=str(raw.get("description") or "")[:_MAX_DESCRIPTION],
            input_schema=schema,
            read_only=_classify_read_only(annotations),
        )

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        result = self._result(
            await self._post(
                {
                    "jsonrpc": "2.0",
                    "id": self._next_id(),
                    "method": "tools/call",
                    "params": {"name": name, "arguments": arguments},
                }
            )
        )
        if result.get("isError"):
            # Erro de nivel de ferramenta — volta ao chamador como McpToolError
            # (sanitizado). O host converte em dado que retorna ao agente.
            raise McpToolError(_text_content(result) or "a ferramenta MCP retornou erro")
        return result
