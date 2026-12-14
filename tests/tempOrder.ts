import { appPool } from "@/db/client";

/**
 * Purchase orders created just for a test, so write tests never touch seeded
 * rows. PO-9999-* can't collide with the seed. Call `remove` in afterAll.
 */
export interface TempOrder {
  id: number;
  po_number: string;
}

const created: number[] = [];
// The suffix keeps numbers unique within a run; leftovers from a crashed run are removed first.
let counter = 0;

export async function tempOrder(
  fields: { status?: string; orderDate?: string; expected?: string } = {},
): Promise<TempOrder> {
  const { status = "approved", orderDate = "2026-11-01", expected = "2026-12-01" } = fields;
  if (counter === 0) await appPool().query("DELETE FROM purchase_orders WHERE po_number LIKE 'PO-9999-%'");
  const poNumber = `PO-9999-${String(++counter).padStart(4, "0")}`;
  const { rows } = await appPool().query<TempOrder>(
    `INSERT INTO purchase_orders
       (po_number, supplier_id, status, order_date, expected_delivery_date, total_amount_cents, currency, created_by)
     VALUES ($1, (SELECT min(id) FROM suppliers), $2, $3, $4, 0, 'USD', 'test') RETURNING id, po_number`,
    [poNumber, status, orderDate, expected],
  );
  created.push(rows[0]!.id);
  return rows[0]!;
}

export async function expectedDate(id: number): Promise<string> {
  const { rows } = await appPool().query("SELECT expected_delivery_date AS d FROM purchase_orders WHERE id = $1", [id]);
  return rows[0].d;
}

/** Fingerprint of every order row: equal before and after means nothing was written. */
export async function ordersFingerprint(): Promise<string> {
  const { rows } = await appPool().query(
    "SELECT md5(string_agg(po::text, '|' ORDER BY id)) AS h FROM purchase_orders po",
  );
  return rows[0].h;
}

export async function removeTempOrders(): Promise<void> {
  await appPool().query("DELETE FROM purchase_orders WHERE id = ANY($1)", [created]);
}
