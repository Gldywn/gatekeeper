export const dataProperties = ["personal_data", "client_data"] as const;
export type DataProperty = (typeof dataProperties)[number];
export const properties = ["always_ask", ...dataProperties] as const;
export type Property = (typeof properties)[number];
export type Target = { schema: string; table: string; column?: string };
// `excluded` is a person's No on one column. Without it, false only lifts the mark and leaves the
// column to the model, which is what every false saved before No existed keeps meaning.
export type Change = Target & { property: Property; value: boolean; excluded?: true };
export type Answer = "ask" | "yes" | "no";
export type Rules = { revision: string | null; marks: Change[] };
export type Column = Required<Target>;
// `from` is what applied when the list was read.
export type Proposed = Change & { from: Answer };
export type Recommendation = { id: string; change: Proposed & Column; count: number };
export type Proposal = {
  id: string;
  profileId: string;
  destinationRevision: string;
  revision: string | null;
} & (
  | { remember?: false; changes: Proposed[]; reason: string; agent: string; harness: string }
  | { remember: true; changes: [Proposed & Column] }
);

export function key({ schema, table, column }: Target, property: Property) {
  return JSON.stringify([schema, table, column, property]);
}

export const answerOf = ({ value, excluded }: Pick<Change, "value" | "excluded">): Answer =>
  value ? "yes" : excluded ? "no" : "ask";

export const choose = <T extends Target>(target: T, property: Property, answer: Answer) => ({
  ...target,
  property,
  value: answer === "yes",
  ...(answer === "no" && { excluded: true as const }),
});

export function answers(marks: Change[]) {
  const saved = new Map(marks.map((m) => [key(m, m.property), m]));
  return (target: Target, property: Property): Answer => {
    const mark =
      saved.get(key(target, property)) ??
      saved.get(key({ ...target, column: undefined }, property));
    return mark ? answerOf(mark) : "ask";
  };
}

export function permissions(marks: Change[]) {
  const read = answers(marks);
  return (target: Target, property: Property) => read(target, property) === "yes";
}
