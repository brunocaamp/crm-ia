// A auto-instrumentacao do OTel (require-in-the-middle, usada pelo
// auto-instrumentations-node para patchear express/http/axios) NAO funciona
// dentro do registro de modulos isolado por arquivo do Jest — so funciona
// num processo Node de verdade. Por isso este teste sobe o apps/api real
// como processo filho, em vez de usar Test.createTestingModule como os
// outros e2e desta base. Precisa ser via ts-node (compilador TS real, com
// emitDecoratorMetadata correto) — tsx (esbuild) nao emite metadata de tipo
// completa para DI em certas posicoes de parametro (mesmo problema visto
// com scripts/debug via tsx na F0-T3), quebrando a resolucao de providers.
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

const JAEGER_URL = process.env.JAEGER_URL ?? 'http://localhost:16686';
const TEST_PORT = 3055;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;

// Sobe apps/api real via ts-node (compilacao TS a frio) — o tempo de boot
// cresce com o numero de arquivos-fonte do projeto e com a contencao de CPU
// quando a suite roda em paralelo. Timeout com folga deliberada (nao ajustar
// para baixo so porque passou uma vez rapido).
jest.setTimeout(120000);

interface TraceCorrelationResponse {
  apiTraceId: string | null;
  aiTraceId: string | null;
  aiStatus: string;
}

interface JaegerTracesResponse {
  data: Array<{
    traceID: string;
    processes: Record<string, { serviceName: string }>;
    spans: Array<{ processID: string }>;
  }>;
}

function killProcessTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // processo pode ja ter saido sozinho (ex.: falhou ao subir) — nao e
    // motivo pra derrubar a suite no afterAll.
  }
}

async function waitForHealth(timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // app ainda nao esta escutando — tenta de novo
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(
    `apps/api nao ficou pronto em ${timeoutMs}ms (${BASE_URL}/health)`,
  );
}

async function fetchJaegerTrace(
  traceId: string,
): Promise<JaegerTracesResponse> {
  const res = await fetch(`${JAEGER_URL}/api/traces/${traceId}`);
  return (await res.json()) as JaegerTracesResponse;
}

function servicesInTrace(
  payload: JaegerTracesResponse,
  traceId: string,
): Set<string> {
  const trace = payload.data.find((t) => t.traceID === traceId);
  if (!trace) {
    return new Set();
  }
  return new Set(
    trace.spans.map((s) => trace.processes[s.processID].serviceName),
  );
}

describe('Trace correlation api<->ai (e2e)', () => {
  let child: ChildProcess;

  beforeAll(async () => {
    const apiRoot = join(__dirname, '..');
    const isWindows = process.platform === 'win32';
    const runnerArgs = [
      'ts-node',
      '-r',
      'tsconfig-paths/register',
      'src/main.ts',
    ];
    // No Windows, npx.cmd e um batch script — so e executavel via shell, e
    // shell:true com um array de args gera o aviso de deprecacao do Node
    // (concatenacao sem escape). Passando o comando inteiro como 1 string
    // evita as duas coisas.
    child = isWindows
      ? spawn(`npx.cmd ${runnerArgs.join(' ')}`, {
          cwd: apiRoot,
          env: { ...process.env, PORT: String(TEST_PORT) },
          stdio: 'ignore',
          shell: true,
        })
      : spawn('npx', runnerArgs, {
          cwd: apiRoot,
          env: { ...process.env, PORT: String(TEST_PORT) },
          stdio: 'ignore',
          detached: true,
        });
    await waitForHealth(90000);
  });

  afterAll(() => {
    if (child.pid) {
      killProcessTree(child.pid);
    }
  });

  it('a single request produces one trace_id shared by api and ai', async () => {
    const res = await fetch(`${BASE_URL}/diagnostics/trace`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TraceCorrelationResponse;

    expect(body.aiStatus).toBe('ok');
    expect(body.apiTraceId).toMatch(TRACE_ID_RE);
    expect(body.aiTraceId).toMatch(TRACE_ID_RE);
    expect(body.apiTraceId).toBe(body.aiTraceId);
  });

  it('the same trace is visible in Jaeger with spans from both services', async () => {
    const res = await fetch(`${BASE_URL}/diagnostics/trace`);
    const { apiTraceId } = (await res.json()) as TraceCorrelationResponse;
    if (!apiTraceId) {
      throw new Error(
        'apiTraceId ausente na resposta — nao da pra consultar o Jaeger',
      );
    }

    // O BatchSpanProcessor exporta em lote (delay default ~5s) — espera o
    // suficiente para as spans chegarem no Jaeger antes de consultar.
    await new Promise((resolve) => setTimeout(resolve, 7000));

    const payload = await fetchJaegerTrace(apiTraceId);
    const services = servicesInTrace(payload, apiTraceId);

    expect(services).toContain('crm-ia-api');
    expect(services).toContain('crm-ia-ai');
  });
});
