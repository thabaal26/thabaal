import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";

describe("Customer Bulk & Single Delete (Soft-Archive) Tenant Security", () => {
  let clientA: { id: string };
  let clientB: { id: string };
  let managerA: { id: string };
  let managerB: { id: string };
  let staffA: { id: string };
  let custAIds: string[] = [];
  let custBId = "";

  let createSession: (userId: string) => Promise<string>;
  let setTestSessionToken: (token: string | null) => void;
  let deleteCustomers: (ids: string[], reason?: string) => Promise<{ ok: boolean; deletedCount?: number; message?: string }>;
  let restoreCustomers: (ids: string[]) => Promise<{ ok: boolean; restoredCount?: number; message?: string }>;
  let deleteCustomer: (id: string, reason?: string) => Promise<{ ok: boolean; message?: string }>;
  let customersData: (clientId: string, opts?: { archivedOnly?: boolean }) => Promise<{ customers: { id: string }[] }>;

  before(async () => {
    const session = await import("../../src/lib/session");
    createSession = session.createSession;
    setTestSessionToken = session.setTestSessionToken;

    const actions = await import("../../src/app/(portal)/dashboard/actions/customers");
    deleteCustomers = actions.deleteCustomers;
    restoreCustomers = actions.restoreCustomers;
    deleteCustomer = actions.deleteCustomer;

    const dataMod = await import("../../src/lib/customers-data");
    customersData = dataMod.customersData;

    const ts = Date.now();
    clientA = await db.client.create({ data: { name: `DelTest Client A ${ts}` } });
    clientB = await db.client.create({ data: { name: `DelTest Client B ${ts}` } });

    managerA = await db.user.create({
      data: { email: `del_mgr_a_${ts}@test.local`, name: "Mgr A", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientA.id },
    });
    managerB = await db.user.create({
      data: { email: `del_mgr_b_${ts}@test.local`, name: "Mgr B", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientB.id },
    });
    staffA = await db.user.create({
      data: { email: `del_staff_a_${ts}@test.local`, name: "Staff A", passwordHash: "h", role: "CLIENT", access: "STAFF", clientId: clientA.id },
    });

    const createdA = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        db.customer.create({
          data: {
            clientId: clientA.id,
            name: `Cust A${i + 1}`,
            phone: `9197777000${String(i + 1).padStart(2, "0")}`,
            optedOut: i === 0,
            optInSource: "Store POS",
          },
          select: { id: true },
        }),
      ),
    );
    custAIds = createdA.map((c) => c.id);

    const createdB = await db.customer.create({
      data: { clientId: clientB.id, name: "Cust B1", phone: "919777799901", optInSource: "Store POS" },
      select: { id: true },
    });
    custBId = createdB.id;
  });

  after(async () => {
    setTestSessionToken(null);
    await db.customer.deleteMany({ where: { clientId: { in: [clientA.id, clientB.id] } } }).catch(() => {});
    await db.user.deleteMany({ where: { clientId: { in: [clientA.id, clientB.id] } } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: [clientA.id, clientB.id] } } }).catch(() => {});
  });

  test("denies STAFF user from bulk deleting customers", async () => {
    setTestSessionToken(await createSession(staffA.id));
    const res = await deleteCustomers(custAIds);
    assert.equal(res.ok, false);

    const active = await customersData(clientA.id);
    assert.equal(active.customers.length, 4);
  });

  test("tenant B manager cannot delete tenant A customers", async () => {
    setTestSessionToken(await createSession(managerB.id));
    const res = await deleteCustomers(custAIds);
    assert.equal(res.ok, false);

    const stillActiveA = await db.customer.count({ where: { clientId: clientA.id, deletedAt: null } });
    assert.equal(stillActiveA, 4);
  });

  test("manager deletes multiple selected customers, excludes them from active directory, and restores preserving optedOut", async () => {
    setTestSessionToken(await createSession(managerA.id));

    // Delete 3 of 4 customers in bulk (plus duplicate id and cross-tenant id ignored cleanly)
    const targetIds = [custAIds[0], custAIds[1], custAIds[2], custAIds[0], custBId];
    const delRes = await deleteCustomers(targetIds);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deletedCount, 3);

    const activeAfterDelete = await customersData(clientA.id);
    assert.deepEqual(
      activeAfterDelete.customers.map((c) => c.id),
      [custAIds[3]],
    );

    const archivedList = await customersData(clientA.id, { archivedOnly: true });
    assert.equal(archivedList.customers.length, 3);

    // Tenant B untouched
    const activeB = await customersData(clientB.id);
    assert.deepEqual(activeB.customers.map((c) => c.id), [custBId]);

    // Single delete on remaining active customer A4
    const singleRes = await deleteCustomer(custAIds[3]);
    assert.equal(singleRes.ok, true);
    assert.equal((await customersData(clientA.id)).customers.length, 0);

    // Bulk restore preserves optedOut = true on Cust A1
    const restoreRes = await restoreCustomers([custAIds[0], custAIds[1]]);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restoredCount, 2);

    const restoredA1 = await db.customer.findUniqueOrThrow({ where: { id: custAIds[0] } });
    assert.equal(restoredA1.deletedAt, null);
    assert.equal(restoredA1.optedOut, true, "optedOut consent flag must remain preserved on restore");
  });
});
