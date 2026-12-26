import { expect, it } from "vitest";
import { checkValuesPg } from "./checks";

// Definitions as pg_get_constraintdef writes them on PostgreSQL 16.
it.each<[string, string[]]>([
  ["(status = ANY (ARRAY['new'::text, 'paid'::text]))", ["new", "paid"]],
  [
    "((s = 'new'::text) OR (s = 'paid'::text) OR (s = ANY (ARRAY['x'::text, 'y'::text])))",
    ["new", "paid", "x", "y"],
  ],
  [
    "((s)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))",
    ["a", "b"],
  ],
  ["(((s)::text = 'a'::text) OR ((s)::text = 'b'::text))", ["a", "b"]],
  ["(c = ANY (ARRAY['a'::bpchar, ''::bpchar]))", ["a", ""]],
  ["(n = ANY (ARRAY[0, 1, '-3'::integer]))", ["0", "1", "-3"]],
  ["(n = ANY (ARRAY[(1)::numeric, 2.50, '-0.5'::numeric]))", ["1", "2.50", "-0.5"]],
  ["(n = ANY (ARRAY['9999999999'::bigint, ('-1'::integer)::bigint]))", ["9999999999", "-1"]],
  [`("A ""b""" = ANY (ARRAY['it''s'::text, 'back\\slash'::text]))`, ["it's", "back\\slash"]],
  ["(VALUE = ANY (ARRAY['a'::text, 'b'::text]))", ["a", "b"]],
])("reads the list of %s", (check, values) => {
  expect(checkValuesPg(`CHECK (${check})`)).toEqual(values);
  expect(checkValuesPg(`CHECK (${check}) NO INHERIT`)).toEqual(values);
});

it.each([
  ["one value", "(id = 1)"],
  ["one value twice", "((s = 'a'::text) OR (s = 'a'::text))"],
  ["NULL, which accepts anything", "(s = ANY (ARRAY['a'::text, 'b'::text, NULL::text]))"],
  ["a part that is no list", "((s = ANY (ARRAY['a'::text, 'b'::text])) OR (s ~~ 'x%'::text))"],
  ["a second rule", "((s = ANY (ARRAY['a'::text, 'b'::text])) AND (s <> 'a'::text))"],
  ["an element that is no constant", "(s = ANY (ARRAY[lower('A'::text), 'b'::text, 'c'::text]))"],
  ["the opposite", "(s <> ALL (ARRAY['a'::text, 'b'::text]))"],
  ["every value at once", "(s = ALL (ARRAY['a'::text, 'b'::text]))"],
  ["a range", "((n >= 1) AND (n <= 3))"],
  ["a function", "(lower(s) = ANY (ARRAY['a'::text, 'b'::text]))"],
  ["a cast that merges values", "((n)::integer = ANY (ARRAY[1, 2]))"],
  ["an added operator", "(s OPERATOR(public.=) ANY (ARRAY['a'::text, 'b'::text]))"],
  ["a list inside one constant", "(s = ANY ('{a,b}'::text[]))"],
  ["text the grammar refuses", "(s = "],
])("leaves out %s", (_, check) => {
  expect(checkValuesPg(`CHECK (${check})`)).toBeNull();
});
