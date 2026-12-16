import pg from "pg";
import { expect, it } from "vitest";
import { nativeFacts } from "./native-adapter.ts";

// Only for a new throwaway cluster. Never reuse or drop an existing database.
const port = process.env.GATEKEEPER_FRESH_PG_PORT;
it.skipIf(!port)("prepares two independent read targets for the local app", async () => {
  if (
    !port ||
    !/^\d{5}$/.test(port) ||
    Number(port) < 10240 ||
    Number(port) > 65535 ||
    port === "54329"
  )
    throw Error();
  const connect = (name: string) =>
    new pg.Client({
      connectionString: `postgres://gatekeeper_test@127.0.0.1:${port}/${name}`,
      connectionTimeoutMillis: 3000,
    });
  const first = connect("gatekeeper_test"),
    second = connect("gatekeeper_warehouse");
  try {
    await first.connect();
    await first.query("CREATE DATABASE gatekeeper_warehouse");
    await second.connect();
    await first.query("CREATE TABLE public.invoices (id int PRIMARY KEY, marker text, email text)");
    await first.query("CREATE INDEX ON public.invoices (lower(email))");
    await second.query("CREATE TABLE public.stock (id int PRIMARY KEY, marker text, company text)");
    await first.query("INSERT INTO public.invoices(id,marker) VALUES(1,'billing-only')");
    await second.query("INSERT INTO public.stock(id,marker) VALUES(1,'warehouse-only')");
    expect((await first.query("SELECT marker FROM public.invoices")).rows).toEqual([
      { marker: "billing-only" },
    ]);
    expect((await second.query("SELECT marker FROM public.stock")).rows).toEqual([
      { marker: "warehouse-only" },
    ]);
    const config = {
      host: "127.0.0.1",
      port: Number(port),
      user: "gatekeeper_test",
      database: "gatekeeper_test",
      tls: { mode: "disable" as const },
      password: "",
      connectTimeoutMs: 5000,
    };
    expect(nativeFacts(config, "invoices")).toMatchObject([
      {
        name: "invoices",
        columns: ["id", "marker", "email"],
        indexes: expect.arrayContaining([expect.objectContaining({ columns: [null] })]),
      },
    ]);
    expect(nativeFacts(config, "stock")).toEqual([]);
  } finally {
    await Promise.all([first.end(), second.end()]);
  }
});
