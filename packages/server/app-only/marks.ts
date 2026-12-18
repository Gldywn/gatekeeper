export const properties = ["always_ask", "personal_data", "client_data"] as const;
export type Property = (typeof properties)[number];
export type Target = { schema: string; table: string; column?: string };
export type Change = Target & { property: Property; value: boolean };
export type Rules = { revision: string | null; marks: Change[] };
export type Column = Required<Target>;
export type Recommendation = { id: string; change: Change & Column; count: number };
export type Proposal = {
  id: string;
  profileId: string;
  destinationRevision: string;
  revision: string | null;
  changes: Change[];
} & (
  | { remember?: false; reason: string; agent: string; harness: string }
  | { remember: true; changes: [Change & Column] }
);

export function key({ schema, table, column }: Target, property: Property) {
  return JSON.stringify([schema, table, column, property]);
}

export function permissions(marks: Change[]) {
  const values = new Map(marks.map((m) => [key(m, m.property), m.value]));
  return (target: Target, property: Property) =>
    values.get(key(target, property)) ??
    values.get(key({ ...target, column: undefined }, property)) ??
    false;
}
