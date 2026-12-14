import { afterAll, describe, expect, it } from "vitest";
import { demoCurrency, demoToday } from "@/config";
import { appPool, closePools, readonlyPool, writerPool } from "@/db/client";
import { generateSeedData, ORDER_COUNT } from "@/db/generateSeed";

afterAll(() => closePools());

describe("seed generator", () => {
  it("is deterministic", () => {
    const a = generateSeedData("2026-11-15", "USD");
    const b = generateSeedData("2026-11-15", "USD");
    expect(JSON.stringify(a)).toEqual(JSON.stringify(b));
  });

  it("produces the required shape", () => {
    const d = generateSeedData("2026-11-15", "USD");
    expect(d.suppliers).toHaveLength(20);
    expect(d.orders).toHaveLength(ORDER_COUNT);
    const names = d.suppliers.map((s) => s.name);
    for (const n of ["ABC Traders Pvt Ltd", "ABC Metals", "ABC Packaging", "Shree Ganesh Steel", "Ganesh Industries"]) {
      expect(names).toContain(n);
    }
    // PO number year matches the order date year.
    for (const o of d.orders) expect(o.poNumber.slice(3, 7)).toBe(o.orderDate.slice(0, 4));
  });
});

describe("seeded database", () => {
  it("order totals equal the sum of their items", async () => {
    const { rows } = await appPool().query(`
      SELECT count(*)::int AS mismatches FROM purchase_orders po
      JOIN (SELECT po_id, sum(quantity * unit_price_cents) AS s FROM po_items GROUP BY po_id) i ON i.po_id = po.id
      WHERE i.s <> po.total_amount_cents`);
    expect(rows[0].mismatches).toBe(0);
  });

  it("contains overdue payments and late deliveries", async () => {
    const today = demoToday();
    const overdue = await appPool().query(
      "SELECT count(*)::int AS n FROM payments WHERE status <> 'paid' AND due_date < $1",
      [today],
    );
    const late = await appPool().query(
      "SELECT count(*)::int AS n FROM purchase_orders WHERE delivered_date > expected_delivery_date",
    );
    expect(overdue.rows[0].n).toBeGreaterThan(0);
    expect(late.rows[0].n).toBeGreaterThan(0);
  });

  it("uses a single currency", async () => {
    const { rows } = await appPool().query("SELECT DISTINCT currency FROM purchase_orders");
    expect(rows).toEqual([{ currency: demoCurrency() }]);
  });
});

describe("agent_readonly role", () => {
  it("can read the four ERP tables", async () => {
    for (const t of ["suppliers", "purchase_orders", "po_items", "payments"]) {
      const { rows } = await readonlyPool().query(`SELECT count(*)::int AS n FROM ${t}`);
      expect(rows[0].n).toBeGreaterThan(0);
    }
  });

  it("can use pg_trgm similarity", async () => {
    const { rows } = await readonlyPool().query(
      "SELECT name FROM suppliers ORDER BY similarity(name, $1) DESC LIMIT 1",
      ["Shree Ganesh Stel"],
    );
    expect(rows[0].name).toBe("Shree Ganesh Steel");
  });

  it("cannot write", async () => {
    await expect(readonlyPool().query("UPDATE suppliers SET city = 'X' WHERE id = 1")).rejects.toThrow();
    await expect(
      readonlyPool().query("INSERT INTO suppliers (name, code, city, country, category) VALUES ('x','x','x','x','x')"),
    ).rejects.toThrow();
  });

  it("cannot read app tables", async () => {
    for (const t of ["conversations", "messages", "traces", "pending_actions", "audit_log"]) {
      await expect(readonlyPool().query(`SELECT 1 FROM ${t} LIMIT 1`)).rejects.toThrow(/permission denied/);
    }
  });

  it("runs transactions read-only by default", async () => {
    const { rows } = await readonlyPool().query("SHOW default_transaction_read_only");
    expect(rows[0].default_transaction_read_only).toBe("on");
  });
});

describe("agent_readonly role and write actions", () => {
  it("cannot change a delivery date, even in a transaction it makes read-write", async () => {
    const client = await readonlyPool().connect();
    try {
      await client.query("BEGIN READ WRITE");
      await expect(
        client.query("UPDATE purchase_orders SET expected_delivery_date = expected_delivery_date WHERE id = 1"),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("po_writer role", () => {
  // WHERE false: a wrongly granted privilege would make these resolve, without changing data.
  const denied = (sql: string) => expect(writerPool().query(sql), sql).rejects.toThrow(/permission denied/);

  it("can update expected_delivery_date", async () => {
    await writerPool().query("UPDATE purchase_orders SET expected_delivery_date = '2026-12-01' WHERE false");
  });

  it("cannot update any other purchase_orders column", async () => {
    const { rows } = await appPool().query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name <> 'expected_delivery_date'`,
    );
    expect(rows.length).toBeGreaterThan(5);
    for (const { column_name: c } of rows) await denied(`UPDATE purchase_orders SET ${c} = NULL WHERE false`);
  });

  it("cannot insert or delete orders, or touch other ERP and app tables", async () => {
    await denied("DELETE FROM purchase_orders WHERE false");
    await denied("INSERT INTO purchase_orders (po_number) VALUES ('x')");
    for (const t of ["suppliers", "po_items", "payments", "messages", "traces"]) {
      await denied(`UPDATE ${t} SET id = id WHERE false`);
      await denied(`DELETE FROM ${t} WHERE false`);
      await denied(`SELECT 1 FROM ${t} LIMIT 1`);
    }
  });

  it("cannot read order amounts", async () => {
    await denied("SELECT total_amount_cents FROM purchase_orders LIMIT 1");
  });

  it("can decide a pending action but not create one or edit what it proposes", async () => {
    await writerPool().query("UPDATE pending_actions SET status = 'cancelled', decided_at = now() WHERE false");
    await denied("UPDATE pending_actions SET new_value = '2030-01-01' WHERE false");
    await denied("UPDATE pending_actions SET expires_at = now() WHERE false");
    await denied("INSERT INTO pending_actions (po_number) VALUES ('x')");
    await denied("DELETE FROM pending_actions WHERE false");
  });

  it("cannot read, change or delete audit rows", async () => {
    await denied("SELECT 1 FROM audit_log LIMIT 1");
    await denied("UPDATE audit_log SET new_value = 'x' WHERE false");
    await denied("DELETE FROM audit_log WHERE false");
  });

  it("has a statement timeout", async () => {
    const { rows } = await writerPool().query("SHOW statement_timeout");
    expect(rows[0].statement_timeout).toBe("3s");
  });
});
