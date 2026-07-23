"""Contrato OpenAI-compatible do gateway (subset chat completions, F1-T1).

Extensoes proprias sao prefixadas/documentadas: `provider` no response e
`cost_usd` dentro de usage. Campos desconhecidos no request sao ignorados
(nao repassados cegamente ao provedor). Function calling (tools/tool_calls)
adicionado na F1-T4 — formato uniforme OpenAI-style; o AnthropicAdapter
traduz para/de blocos tool_use.
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

# "tool_calls": o modelo pediu para chamar ferramenta(s) em vez de responder.
FinishReason = Literal["stop", "length", "content_filter", "error", "tool_calls"]


class FunctionCall(BaseModel):
    name: str
    # Argumentos como STRING JSON (formato OpenAI) — uniforme entre provedores;
    # o executor faz json.loads + valida contra o schema da tool.
    arguments: str


class ToolCall(BaseModel):
    id: str
    type: Literal["function"] = "function"
    function: FunctionCall


class FunctionDef(BaseModel):
    name: str
    description: str
    parameters: dict[str, Any]  # JSON Schema dos parametros


class ToolDef(BaseModel):
    type: Literal["function"] = "function"
    function: FunctionDef


class NamedToolChoice(BaseModel):
    type: Literal["function"] = "function"
    function: dict[str, str]  # {"name": "<tool>"}


# "auto" (modelo decide), "none" (proibe tools), "required" (forca alguma
# tool) ou uma tool nomeada.
ToolChoice = Literal["auto", "none", "required"] | NamedToolChoice


class ChatMessage(BaseModel):
    model_config = ConfigDict(extra="ignore")

    role: Literal["system", "user", "assistant", "tool"]
    # content e opcional: um turno de assistant que so chama tools nao tem texto.
    content: str | None = None
    # So em role="assistant": as chamadas de ferramenta pedidas pelo modelo.
    tool_calls: list[ToolCall] | None = None
    # Obrigatorio em role="tool": liga o resultado a uma tool_call anterior.
    tool_call_id: str | None = None

    @model_validator(mode="after")
    def _check_shape(self) -> "ChatMessage":
        if self.role == "tool":
            if not self.tool_call_id:
                raise ValueError("mensagem role='tool' exige tool_call_id")
            if self.content is None:
                raise ValueError("mensagem role='tool' exige content (resultado)")
        if self.tool_calls is not None and self.role != "assistant":
            raise ValueError("tool_calls so e permitido em role='assistant'")
        # content pode ser None apenas num assistant que carrega tool_calls.
        if self.content is None and not (self.role == "assistant" and self.tool_calls):
            raise ValueError("content e obrigatorio (exceto assistant com tool_calls)")
        return self


class ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    # tier ("fast"/"balanced"/"deep"), "provider/model" ou modelo do registry
    model: str
    messages: list[ChatMessage] = Field(min_length=1)
    max_tokens: int | None = Field(default=None, ge=1)
    temperature: float | None = Field(default=None, ge=0, le=2)
    top_p: float | None = Field(default=None, gt=0, le=1)
    stop: str | list[str] | None = None
    stream: bool = False
    # Function calling (F1-T4): tools disponiveis + politica de escolha.
    tools: list[ToolDef] | None = None
    tool_choice: ToolChoice | None = None


class Usage(BaseModel):
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    # Extensao do gateway (nao existe na OpenAI): custo estimado da chamada.
    cost_usd: float | None = None


class Choice(BaseModel):
    index: int = 0
    message: ChatMessage
    finish_reason: FinishReason


class ChatCompletion(BaseModel):
    id: str
    object: Literal["chat.completion"] = "chat.completion"
    created: int
    model: str
    # Extensao do gateway: qual provedor atendeu (fallback pode trocar).
    provider: str
    choices: list[Choice]
    usage: Usage


class ChunkDelta(BaseModel):
    role: Literal["assistant"] | None = None
    content: str | None = None


class ChunkChoice(BaseModel):
    index: int = 0
    delta: ChunkDelta
    finish_reason: FinishReason | None = None


class ChatCompletionChunk(BaseModel):
    id: str
    object: Literal["chat.completion.chunk"] = "chat.completion.chunk"
    created: int
    model: str
    provider: str
    choices: list[ChunkChoice]
    usage: Usage | None = None


class EmbeddingRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    model: str
    input: str | list[str] = Field(min_length=1)


class EmbeddingData(BaseModel):
    object: Literal["embedding"] = "embedding"
    index: int
    embedding: list[float]


class EmbeddingUsage(BaseModel):
    prompt_tokens: int
    total_tokens: int
    # Extensao do gateway (nao existe na OpenAI): custo estimado da chamada.
    cost_usd: float | None = None


class EmbeddingResponse(BaseModel):
    object: Literal["list"] = "list"
    data: list[EmbeddingData]
    model: str
    # Extensao do gateway: qual provedor atendeu.
    provider: str
    usage: EmbeddingUsage


class ErrorBody(BaseModel):
    message: str
    type: str
    code: str


class ErrorResponse(BaseModel):
    error: ErrorBody
