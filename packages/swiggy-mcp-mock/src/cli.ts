#!/usr/bin/env node
import { createMock, startMockServer, SCENARIOS, systemClock } from './index.js';

interface Args {
  port: number;
  seed: string;
  scenario: string | undefined;
  realClock: boolean;
  help: boolean;
  listScenarios: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    port: 5100,
    seed: 'bawarchi-default-seed',
    scenario: undefined,
    realClock: false,
    help: false,
    listScenarios: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case '--port':
      case '-p':
        args.port = Number(next());
        break;
      case '--seed':
        args.seed = next();
        break;
      case '--scenario':
        args.scenario = next();
        break;
      case '--real-clock':
        args.realClock = true;
        break;
      case '--list-scenarios':
        args.listScenarios = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown flag ${arg}`);
    }
  }
  return args;
}

const HELP = `swiggy-mcp-mock — localhost mock of Swiggy's MCP servers

Usage:
  swiggy-mcp-mock [options]

Options:
  -p, --port <n>        Port to listen on (default 5100)
      --seed <s>        Deterministic seed (default "bawarchi-default-seed")
      --scenario <n>    Arm a fault scenario at startup
      --real-clock      Use the system clock instead of the fixed test epoch
      --list-scenarios  Print available scenarios and exit
  -h, --help            Show this help

Endpoints:
  POST /food            Swiggy Food MCP server
  POST /im              Swiggy Instamart MCP server
  POST /_mock/scenario  {"scenario":"<name>"} or {"clear":true}
  GET  /_mock/state     Current scenario + cart state
`;

async function main(): Promise<void> {
  // `swiggy-mcp-mock --list-scenarios | head` closes the pipe early; without
  // this the process dies on an unhandled EPIPE instead of exiting quietly.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });

  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    process.exitCode = 1;
    return;
  }

  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  if (args.listScenarios) {
    for (const scenario of Object.values(SCENARIOS)) {
      process.stdout.write(`${scenario.name.padEnd(34)} ${scenario.description}\n`);
    }
    return;
  }

  const mock = createMock({
    seed: args.seed,
    // A long-running server wants wall-clock time; the fixed epoch is for tests.
    ...(args.realClock ? { clock: systemClock() } : {}),
    onToolCall: (event) => {
      // The log shape Swiggy's observability guidance asks for.
      process.stdout.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: event.status === 'ok' ? 'info' : 'warn',
          event: 'mcp_tool_call',
          tool: event.tool,
          session_id: event.sessionId,
          duration_ms: event.durationMs,
          status: event.status,
          ...(event.faultInjected === undefined ? {} : { fault_injected: event.faultInjected }),
        })}\n`,
      );
    },
  });

  if (args.scenario) mock.scenario(args.scenario);

  const handle = await startMockServer({ mock, port: args.port });
  process.stdout.write(
    `swiggy-mcp-mock listening on ${handle.url}\n` +
      `  Food:      ${handle.endpoint('food')}\n` +
      `  Instamart: ${handle.endpoint('instamart')}\n` +
      `  seed=${args.seed}${args.scenario ? ` scenario=${args.scenario}` : ''}\n`,
  );

  const shutdown = (): void => {
    void handle.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
