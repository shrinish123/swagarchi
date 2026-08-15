import { z } from 'zod';
import { currentActor } from '../actor-scope.js';
import type { ManagedHouseholdRow } from '../db/schema.js';
import type { LocalTool } from '../tools.js';

/**
 * Ordering for someone else's house.
 *
 * The feature is a daughter in Bangalore keeping her parents in Chennai fed:
 * she asks, she approves, she pays, and the food arrives at their door. What
 * makes it safe is what it deliberately is not — there is no second account, no
 * second identity, and no way for the dependent to authorise anything.
 *
 * Concretely: a proposal for a managed household is bound to the **caregiver's**
 * `actorId`, exactly like any other proposal. So `ConfirmationGate.confirm`
 * already refuses anybody else's yes, `OrderExecutor` already charges the
 * caregiver's payment method, and the audit trail already records who
 * authorised it. Elder-care needed a table of addresses, not a permission
 * model — the permission model was already right.
 *
 * The one genuinely new risk is a **misdirected order**: the right food to the
 * wrong house. That is an addressing mistake, and it is caught by making the
 * destination impossible to miss. The label travels into the proposal summary,
 * so it is on the confirmation card, above the total, before anyone taps.
 */

export interface CareStore {
  linkHousehold(
    caregiverId: string,
    household: { label: string; addressId: string; note?: string | undefined },
  ): void;
  managedHouseholds(caregiverId: string): ManagedHouseholdRow[];
  managedHousehold(caregiverId: string, label: string): ManagedHouseholdRow | undefined;
  unlinkHousehold(caregiverId: string, label: string): boolean;
}

const linkSchema = z.object({
  label: z.string().min(1).max(40),
  addressId: z.string().min(1).max(120),
  note: z.string().max(200).optional(),
});

export function careTools(store: CareStore): LocalTool[] {
  const actor = (): string => {
    const userId = currentActor();
    if (!userId) throw new Error('care tools called with no actor in scope');
    return userId;
  };

  return [
    {
      definition: {
        name: 'household_link',
        description:
          'Record another household this person orders for — elderly parents, a child ' +
          'living away. Give it the name they use for it. The address must be one of ' +
          "their OWN saved addresses from get_addresses; add it in the Swiggy app first " +
          'if it is not there. They stay the one who confirms and pays.',
        input_schema: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'What they call it: "amma", "mum and dad".' },
            addressId: { type: 'string', description: 'An id from get_addresses. Never invent one.' },
            note: {
              type: 'string',
              description: 'Standing instructions — "no chilli", "call on arrival".',
            },
          },
          required: ['label', 'addressId'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = linkSchema.safeParse(raw);
        if (!parsed.success) return 'Rejected: a label and an addressId are both required.';
        store.linkHousehold(actor(), parsed.data);
        return (
          `Linked "${parsed.data.label}" to addressId ${parsed.data.addressId}. ` +
          'When ordering for them, say so on the confirmation card — the summary you pass ' +
          'to propose_order must name the household, so it is impossible to confirm the ' +
          'wrong destination by accident.'
        );
      },
    },

    {
      definition: {
        name: 'household_list',
        description:
          'List the other households this person orders for, with the address id and any ' +
          'standing instructions. Read this before ordering "for amma" so you use the ' +
          'right address rather than their own.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: () => {
        const rows = store.managedHouseholds(actor());
        if (rows.length === 0) {
          return 'No other households are linked. Use household_link to add one.';
        }
        return rows
          .map(
            (row) =>
              `- ${row.label}: addressId ${row.addressId}${row.note ? ` — ${row.note}` : ''}`,
          )
          .join('\n');
      },
    },

    {
      definition: {
        name: 'household_unlink',
        description: 'Stop tracking another household.',
        input_schema: {
          type: 'object',
          properties: { label: { type: 'string' } },
          required: ['label'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = z.object({ label: z.string().min(1).max(40) }).safeParse(raw);
        if (!parsed.success) return 'Rejected: label is required.';
        return store.unlinkHousehold(actor(), parsed.data.label)
          ? `Unlinked "${parsed.data.label}".`
          : `No household called "${parsed.data.label}".`;
      },
    },
  ];
}
