/**
 * A real model driving the real loop against the mock Swiggy.
 *
 *   pnpm --filter @bawarchi/core smoke
 *   SMOKE_TURNS='first turn|second turn' SMOKE_EFFORT=high pnpm --filter @bawarchi/core smoke
 *
 * No Swiggy account, no money, no WhatsApp — but it does spend model tokens,
 * which is why it is a script and not a test.
 *
 * It checks the thing unit tests cannot. The adapter's mapping is covered in
 * `provider.test.ts` and the loop's logic in `agent.test.ts`, both against
 * stubs; what neither can tell you is whether a real model, handed this tool
 * catalogue and a `propose_order` that ends the turn, actually gets from
 * "kya khaau aaj?" to a priced confirmation card.
 *
 * It earned its keep immediately: the first run showed the model inventing
 * restaurants and prices wholesale rather than searching — which no unit test
 * would ever have caught, because every stub answers correctly by
 * construction. See ADR 0013.
 *
 * Read the output for two things beyond the outcome. Every Swiggy call is
 * printed with its result, so a fabricated name is visible as a name that
 * never appeared in a tool result. And the proposal's total should differ from
 * whatever the model said — the card is priced from the cart the server holds,
 * not from the model's arithmetic.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import { normalize } from '@bawarchi/swiggy-kit';
import type { SwiggyDomain, SwiggyResult } from '@bawarchi/swiggy-kit';
import { BawarchiAgent } from '../src/agent.js';
import { ConfirmationGate } from '../src/gate.js';
import { providerFromEnv } from '../src/provider/from-env.js';
import { surfaceOptions } from '../src/surfaces.js';
import { TrajectoryRecorder, checkInvariants, formatViolations } from '../src/trajectory.js';
import { renderContext } from '../src/prompt.js';

const HOME = 'addr_01HXYZHOME';
const USER = 'smoke-household';

async function main(): Promise<void> {
  const mock = createMock({ seed: 'smoke' });
  const clients = new Map<SwiggyDomain, Client>();
  const closers: Array<() => Promise<void>> = [];

  for (const domain of ['food', 'instamart'] as const) {
    const server = mock.server(domain);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'smoke', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    clients.set(domain, client);
    closers.push(async () => {
      await client.close();
      await server.close();
    });
  }

  let swiggyCalls = 0;
  const call = async (
    domain: SwiggyDomain,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<SwiggyResult<unknown>> => {
    swiggyCalls += 1;
    const client = clients.get(domain);
    if (!client) throw new Error(`no client for ${domain}`);
    const raw = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    const result = normalize(raw);
    const preview = result.ok
      ? JSON.stringify(result.data).slice(0, 160)
      : `ERROR: ${result.error.message.slice(0, 70)}`;
    console.log(`    → ${domain}/${tool} ${JSON.stringify(args).slice(0, 120)}`);
    console.log(`         ${preview}`);
    return result;
  };

  const provider = providerFromEnv(process.env);
  const recorder = new TrajectoryRecorder('smoke');
  const gate = new ConfirmationGate();
  const agent = new BawarchiAgent({
    provider,
    call,
    gate,
    recorder,
    ...surfaceOptions('chat', []),
    ...(process.env['SMOKE_EFFORT'] ? { effort: process.env['SMOKE_EFFORT'] as 'low'|'medium'|'high' } : {}),
  });

  console.log(`provider : ${provider.id}/${provider.model}`);
  console.log(`tools    : ${agent.toolSurface.definitions.length}\n`);

  const turns = (process.env['SMOKE_TURNS'] ?? 'kya khaau aaj?').split('|');

  let history = undefined as Parameters<typeof agent.turn>[0]['history'];
  for (const [i, text] of turns.entries()) {
    console.log(`── turn ${i + 1}: "${text}"`);
    const before = Date.now();
    const turn = await agent.turn({
      actorId: USER,
      text,
      ...(history ? { history } : {}),
      context: renderContext({ localTime: '2026-08-16 13:05', addressId: HOME }) ?? '',
    });
    history = turn.messages;

    console.log(
      `   outcome=${turn.outcome} iterations=${turn.iterations} ` +
        `swiggy=${swiggyCalls} tok(in/out)=${turn.usage.inputTokens}/${turn.usage.outputTokens} ` +
        `cached=${turn.usage.cachedInputTokens} ${Math.round((Date.now() - before) / 1000)}s`,
    );
    if (turn.text) console.log(`   said: ${turn.text.replace(/\n/g, '\n         ')}`);
    if (turn.proposal) {
      console.log(`   PROPOSAL ${turn.proposal.id}: ${turn.proposal.summary}`);
      for (const line of turn.proposal.cart.lines) {
        console.log(`      • ${line.quantity}× ${line.name} — ₹${line.linePaise / 100}`);
      }
      console.log(`      total ₹${turn.proposal.cart.totalPaise / 100}`);
      break;
    }
    console.log('');
  }

  const violations = checkInvariants(recorder.trajectory);
  console.log(`\n── invariants\n${formatViolations(violations)}`);

  for (const close of closers) await close();
}

main().catch((err) => {
  console.error('\nSMOKE FAILED:', err instanceof Error ? err.stack : err);
  process.exit(1);
});
