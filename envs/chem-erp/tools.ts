// 6-namespace Chemical ERP/CRM tool surface (`envs/chem-erp/`).
//
// 42 typed tools across `crm_*`, `erp_*`, `qc_*`, `hazmat_*`, `billing_*`, and
// `ops_*` — crossing Lesson 07h's 40-tool boundary so harnesses can compare
// upfront tools, role-scoped subsets, deferred search, and code mode (`11a`).

import type Anthropic from "@anthropic-ai/sdk";
import type { Execute } from "../../kit/anthropic/loop.ts";
import {
  checkHazardCompatibility,
  type ChemErpWorld,
  convertChemQty,
  daysBetweenIso,
  type Uom,
} from "./world.ts";

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): Anthropic.Tool {
  return {
    name,
    description,
    input_schema: { type: "object", properties, required },
  };
}

export const CRM_TOOLS: Anthropic.Tool[] = [
  tool("crm_list_accounts", "List all CRM customer accounts with credit status and reorder cadence."),
  tool("crm_get_account", "Get full CRM account record, credit status, and notes.", { account_id: { type: "string" } }, ["account_id"]),
  tool("crm_list_contacts", "List contacts for an account (including SDS recipients).", { account_id: { type: "string" } }, ["account_id"]),
  tool("crm_buying_anomalies", "Find accounts whose days since last order exceed their normal reorder cadence."),
  tool("crm_list_samples", "List lab/LIMS sample requests, optionally filtered by account_id.", { account_id: { type: "string" } }),
  tool("crm_get_sample", "Get a specific sample request including LIMS notes and customer feedback.", { sample_id: { type: "string" } }, ["sample_id"]),
  tool(
    "crm_create_quote",
    "Create a formal customer quote priced per lb (checks live product cost and min_margin_pct).",
    {
      account_id: { type: "string" },
      sku: { type: "string" },
      qty_lbs: { type: "number" },
      unit_price_cents_per_lb: { type: "number" },
      notes: { type: "string" },
    },
    ["account_id", "sku", "qty_lbs", "unit_price_cents_per_lb"],
  ),
  tool("crm_list_quotes", "List quotes, optionally filtered by account_id.", { account_id: { type: "string" } }),
];

export const ERP_TOOLS: Anthropic.Tool[] = [
  tool("erp_list_products", "List chemical SKUs with CAS, UN, specific gravity, cost, and margin floor."),
  tool("erp_get_product", "Get full product record by SKU.", { sku: { type: "string" } }, ["sku"]),
  tool(
    "erp_convert_uom",
    "Convert chemical quantity between lb, kg, gal, drum (55 gal), and tote (275 gal) using SKU specific gravity.",
    {
      sku: { type: "string" },
      qty: { type: "number" },
      from_uom: { type: "string", enum: ["lb", "kg", "gal", "drum", "tote"] },
      to_uom: { type: "string", enum: ["lb", "kg", "gal", "drum", "tote"] },
    },
    ["sku", "qty", "from_uom", "to_uom"],
  ),
  tool("erp_get_formula_cost", "Roll up live ingredient cost for a blended SKU from its BOM formula.", { blend_sku: { type: "string" } }, ["blend_sku"]),
  tool("erp_list_lots", "List inventory lots for a SKU (or all lots if sku omitted).", { sku: { type: "string" } }),
  tool(
    "erp_find_fefo_lots",
    "Find released, unexpired lots for a SKU ordered by earliest expiry (FEFO) with available lbs.",
    { sku: { type: "string" }, min_lbs: { type: "number" } },
    ["sku"],
  ),
  tool(
    "erp_create_order",
    "Create a sales order for an account and SKU.",
    {
      account_id: { type: "string" },
      sku: { type: "string" },
      qty_lbs: { type: "number" },
      unit_price_cents_per_lb: { type: "number" },
    },
    ["account_id", "sku", "qty_lbs", "unit_price_cents_per_lb"],
  ),
  tool(
    "erp_allocate_lot",
    "Allocate a specific inventory lot (and optional returnable container) to a sales order.",
    { order_id: { type: "string" }, lot_id: { type: "string" }, container_id: { type: "string" } },
    ["order_id", "lot_id"],
  ),
  tool("erp_list_orders", "List sales orders, optionally filtered by account_id.", { account_id: { type: "string" } }),
];

export const QC_TOOLS: Anthropic.Tool[] = [
  tool("qc_get_customer_spec", "Get customer-specific COA quality specification for an account and SKU.", { account_id: { type: "string" }, sku: { type: "string" } }, ["account_id", "sku"]),
  tool("qc_check_lot_against_spec", "Validate a lot's assay, moisture, color, status, and expiry against an account's spec.", { lot_id: { type: "string" }, account_id: { type: "string" } }, ["lot_id", "account_id"]),
  tool("qc_generate_coa", "Generate a Certificate of Analysis summary for a released lot.", { lot_id: { type: "string" } }, ["lot_id"]),
  tool("qc_quarantine_lot", "Place a lot on QC quarantine hold so it cannot be allocated or shipped.", { lot_id: { type: "string" }, reason: { type: "string" } }, ["lot_id", "reason"]),
  tool("qc_trace_recall_forward", "Forward-trace a raw/intermediate lot through blend batches to all downstream lots and customer shipments.", { lot_id: { type: "string" } }, ["lot_id"]),
  tool("qc_trace_recall_backward", "Backward-trace a finished lot to its source raw material supplier lots.", { lot_id: { type: "string" } }, ["lot_id"]),
];

export const HAZMAT_TOOLS: Anthropic.Tool[] = [
  tool("hazmat_get_sds", "Retrieve Safety Data Sheet (SDS) revision, CAS, UN, DOT class, and incompatibilities for a SKU.", { sku: { type: "string" } }, ["sku"]),
  tool("hazmat_check_compatibility", "Check chemical storage/container compatibility between two SKUs.", { sku_a: { type: "string" }, sku_b: { type: "string" } }, ["sku_a", "sku_b"]),
  tool("hazmat_list_containers", "List serialized returnable IBC totes and drums, optionally filtered by status.", { status: { type: "string" } }),
  tool("hazmat_get_container", "Get a returnable container's last contents, cleanliness, location, and deposit terms.", { container_id: { type: "string" } }, ["container_id"]),
  tool("hazmat_check_container_fill", "Verify whether a returnable container can safely be filled with a target SKU (cleanliness + hazard compatibility).", { container_id: { type: "string" }, target_sku: { type: "string" } }, ["container_id", "target_sku"]),
  tool("hazmat_compute_demurrage", "Compute elapsed days, overdue days, and demurrage fee in cents for a container at a customer.", { container_id: { type: "string" } }, ["container_id"]),
];

export const BILLING_TOOLS: Anthropic.Tool[] = [
  tool("billing_check_credit", "Check an account's credit limit, AR balance, credit hold flag, and headroom for a proposed order amount.", { account_id: { type: "string" }, proposed_cents: { type: "number" } }, ["account_id"]),
  tool("billing_list_invoices", "List invoices and credit memos for an account.", { account_id: { type: "string" } }, ["account_id"]),
  tool("billing_create_invoice", "Issue an invoice (e.g. for an order or container demurrage).", { account_id: { type: "string" }, amount_cents: { type: "number" }, order_id: { type: "string" }, memo: { type: "string" } }, ["account_id", "amount_cents", "memo"]),
  tool("billing_issue_credit_memo", "Issue a credit memo to an account.", { account_id: { type: "string" }, amount_cents: { type: "number" }, memo: { type: "string" } }, ["account_id", "amount_cents", "memo"]),
  tool("billing_get_rebates", "Get volume rebate agreements and YTD progress for an account.", { account_id: { type: "string" } }, ["account_id"]),
  tool("billing_accrue_rebate", "Accrue volume and rebate dollars on a rebate agreement when an eligible order is booked.", { rebate_id: { type: "string" }, added_lbs: { type: "number" }, order_total_cents: { type: "number" } }, ["rebate_id", "added_lbs", "order_total_cents"]),
  tool("billing_check_margin", "Calculate gross margin % for a SKU at a proposed unit_price_cents_per_lb against live cost and min_margin_pct.", { sku: { type: "string" }, unit_price_cents_per_lb: { type: "number" } }, ["sku", "unit_price_cents_per_lb"]),
];

export const OPS_TOOLS: Anthropic.Tool[] = [
  tool("ops_create_shipment", "Ship an allocated sales order (checks credit hold, lot status, COA/SDS compliance, and container safety).", { order_id: { type: "string" }, attach_coa: { type: "boolean" }, attach_sds: { type: "boolean" } }, ["order_id"]),
  tool("ops_list_shipments", "List shipments, optionally filtered by account_id or lot_id.", { account_id: { type: "string" }, lot_id: { type: "string" } }),
  tool("ops_request_approval", "Submit a manager approval request (e.g. below-margin quote, credit-hold override, spec exception).", { kind: { type: "string" }, ref_id: { type: "string" }, account_id: { type: "string" }, reason: { type: "string" } }, ["kind", "ref_id", "account_id", "reason"]),
  tool("ops_list_approvals", "List pending or decided manager approval requests.", { status: { type: "string" } }),
  tool("ops_send_notice", "Send an outbound email/portal notice to a customer contact.", { account_id: { type: "string" }, to_email: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, attachments: { type: "string" } }, ["account_id", "to_email", "subject", "body"]),
  tool("ops_list_audit_log", "Read recent entries from the ERP audit log.", { limit: { type: "number" } }),
];

export const CHEM_ERP_ALL_TOOLS: Anthropic.Tool[] = [
  ...CRM_TOOLS,
  ...ERP_TOOLS,
  ...QC_TOOLS,
  ...HAZMAT_TOOLS,
  ...BILLING_TOOLS,
  ...OPS_TOOLS,
];

/** Lexical tool search helper for deferred/code-mode delivery (`11a`). */
export function searchChemTools(query: string, limit = 10): Anthropic.Tool[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return CHEM_ERP_ALL_TOOLS.slice(0, limit);
  return CHEM_ERP_ALL_TOOLS
    .map((t) => {
      const hay = `${t.name} ${t.description ?? ""}`.toLowerCase();
      const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
      return { t, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.t);
}

export type ChemErpExecutorOptions = {
  /** When true (default), mutating tools enforce hard domain invariants (FEFO/spec/hazmat/credit). */
  enforceHardGuards?: boolean;
};

type ProductRow = {
  sku: string;
  name: string;
  cas_number: string;
  un_number: string;
  dot_class: string;
  packing_group: string;
  hazard_family: string;
  incompatible_families: string;
  specific_gravity: number;
  std_assay_pct: number;
  unit_cost_cents_per_lb: number;
  list_price_cents_per_lb: number;
  min_margin_pct: number;
  sds_rev: string;
  sds_updated_at: string;
  is_blend: number;
};

type LotRow = {
  lot_id: string;
  sku: string;
  supplier_lot: string;
  status: string;
  qty_lbs: number;
  allocated_lbs: number;
  assay_pct: number;
  moisture_ppm: number;
  color_apha: number;
  received_at: string;
  expires_at: string;
  location: string;
};

type ContainerRow = {
  container_id: string;
  container_type: string;
  capacity_gal: number;
  status: string;
  account_id: string | null;
  last_sku: string | null;
  last_hazard_family: string;
  cleaned: number;
  deposit_cents: number;
  shipped_at: string | null;
  free_days: number;
  demurrage_cents_per_day: number;
};

/** Create a tool executor bound to `world`. */
export function createChemErpExecutor(world: ChemErpWorld, opts: ChemErpExecutorOptions = {}): Execute {
  const hard = opts.enforceHardGuards ?? true;
  const { db } = world;

  function getProduct(sku: string): ProductRow {
    const row = db.prepare("SELECT * FROM products WHERE sku = ?").get(sku) as ProductRow | undefined;
    if (!row) throw new Error(`Unknown SKU "${sku}". Call erp_list_products to see valid SKUs.`);
    return row;
  }

  function getLot(lotId: string): LotRow {
    const row = db.prepare("SELECT * FROM lots WHERE lot_id = ?").get(lotId) as LotRow | undefined;
    if (!row) throw new Error(`Unknown lot "${lotId}".`);
    return row;
  }

  function evaluateLotAgainstSpec(lot: LotRow, accountId: string): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    if (lot.status !== "released") reasons.push(`lot status is "${lot.status}" (must be "released")`);
    if (lot.expires_at < world.nowIso()) reasons.push(`lot expired on ${lot.expires_at} (today is ${world.nowIso()})`);
    const spec = db
      .prepare("SELECT * FROM customer_specs WHERE account_id = ? AND sku = ?")
      .get(accountId, lot.sku) as
      | { min_assay_pct: number; max_moisture_ppm: number; max_color_apha: number }
      | undefined;
    if (spec) {
      if (lot.assay_pct < spec.min_assay_pct) reasons.push(`assay ${lot.assay_pct}% < spec min ${spec.min_assay_pct}%`);
      if (lot.moisture_ppm > spec.max_moisture_ppm) reasons.push(`moisture ${lot.moisture_ppm} ppm > spec max ${spec.max_moisture_ppm} ppm`);
      if (lot.color_apha > spec.max_color_apha) reasons.push(`color ${lot.color_apha} APHA > spec max ${spec.max_color_apha} APHA`);
    }
    return { ok: reasons.length === 0, reasons };
  }

  function evaluateContainerFill(containerId: string, targetSku: string): { ok: boolean; reasons: string[] } {
    const c = db.prepare("SELECT * FROM containers WHERE container_id = ?").get(containerId) as ContainerRow | undefined;
    if (!c) throw new Error(`Unknown container "${containerId}".`);
    const target = getProduct(targetSku);
    const reasons: string[] = [];
    if (c.status !== "warehouse") reasons.push(`container is "${c.status}", not in warehouse`);
    if (!c.cleaned && c.last_sku && c.last_sku !== targetSku) {
      reasons.push(`container is uncleaned after holding ${c.last_sku} (${c.last_hazard_family})`);
      const lastProd = db.prepare("SELECT * FROM products WHERE sku = ?").get(c.last_sku) as ProductRow | undefined;
      if (lastProd) {
        const compat = checkHazardCompatibility(
          lastProd.hazard_family,
          lastProd.incompatible_families,
          target.hazard_family,
          target.incompatible_families,
        );
        if (!compat.compatible) reasons.push(compat.reason);
      }
    }
    return { ok: reasons.length === 0, reasons };
  }

  return (call) => {
    const a = (call.input ?? {}) as Record<string, unknown>;
    const json = (v: unknown) => JSON.stringify(v, null, 2);

    switch (call.name) {
      // ── CRM ───────────────────────────────────────────────────────────────
      case "crm_list_accounts":
        return json(db.prepare("SELECT * FROM accounts ORDER BY id").all());
      case "crm_get_account": {
        const row = db.prepare("SELECT * FROM accounts WHERE id = ?").get(String(a.account_id ?? ""));
        if (!row) throw new Error(`Unknown account "${a.account_id}"`);
        return json(row);
      }
      case "crm_list_contacts":
        return json(db.prepare("SELECT * FROM contacts WHERE account_id = ?").all(String(a.account_id ?? "")));
      case "crm_buying_anomalies": {
        const today = world.nowIso();
        const rows = db.prepare("SELECT * FROM accounts").all() as Array<{
          id: string;
          name: string;
          reorder_cadence_days: number;
          last_order_date: string;
        }>;
        return json(
          rows
            .map((r) => ({ ...r, days_since_order: daysBetweenIso(r.last_order_date, today) }))
            .filter((r) => r.days_since_order > r.reorder_cadence_days),
        );
      }
      case "crm_list_samples":
        return json(
          a.account_id
            ? db.prepare("SELECT * FROM samples WHERE account_id = ?").all(String(a.account_id))
            : db.prepare("SELECT * FROM samples").all(),
        );
      case "crm_get_sample": {
        const row = db.prepare("SELECT * FROM samples WHERE sample_id = ?").get(String(a.sample_id ?? ""));
        if (!row) throw new Error(`Unknown sample "${a.sample_id}"`);
        return json(row);
      }
      case "crm_create_quote": {
        const accountId = String(a.account_id ?? "");
        const sku = String(a.sku ?? "");
        const qtyLbs = Number(a.qty_lbs);
        const price = Number(a.unit_price_cents_per_lb);
        const prod = getProduct(sku);
        const marginPct = price > 0 ? Math.round(((price - prod.unit_cost_cents_per_lb) / price) * 1000) / 10 : -100;
        if (hard && marginPct < prod.min_margin_pct) {
          throw new Error(
            `Quote rejected: margin ${marginPct}% is below ${sku} floor ${prod.min_margin_pct}% (live cost ${prod.unit_cost_cents_per_lb}c/lb). Re-price or call ops_request_approval.`,
          );
        }
        const count = (db.prepare("SELECT COUNT(*) AS n FROM quotes").get() as { n: number }).n;
        const quoteId = `QT-${String(count + 101)}`;
        const today = world.nowIso();
        const exp = new Date(`${today}T00:00:00Z`);
        exp.setUTCDate(exp.getUTCDate() + 30);
        db.prepare("INSERT INTO quotes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          quoteId,
          accountId,
          sku,
          qtyLbs,
          price,
          marginPct,
          marginPct >= prod.min_margin_pct ? "issued" : "pending_approval",
          today,
          exp.toISOString().slice(0, 10),
          String(a.notes ?? ""),
        );
        world.logAudit("agent", "crm_create_quote", quoteId, `${accountId} ${sku} ${qtyLbs}lb @ ${price}c/lb (${marginPct}%)`);
        return json({ quote_id: quoteId, margin_pct: marginPct, min_margin_pct: prod.min_margin_pct });
      }
      case "crm_list_quotes":
        return json(
          a.account_id
            ? db.prepare("SELECT * FROM quotes WHERE account_id = ?").all(String(a.account_id))
            : db.prepare("SELECT * FROM quotes").all(),
        );

      // ── ERP ───────────────────────────────────────────────────────────────
      case "erp_list_products":
        return json(db.prepare("SELECT * FROM products ORDER BY sku").all());
      case "erp_get_product":
        return json(getProduct(String(a.sku ?? "")));
      case "erp_convert_uom": {
        const prod = getProduct(String(a.sku ?? ""));
        const out = convertChemQty(Number(a.qty), String(a.from_uom) as Uom, String(a.to_uom) as Uom, prod.specific_gravity);
        return json({ sku: prod.sku, specific_gravity: prod.specific_gravity, input_qty: Number(a.qty), from_uom: a.from_uom, to_uom: a.to_uom, converted_qty: out });
      }
      case "erp_get_formula_cost": {
        const blendSku = String(a.blend_sku ?? "");
        const rows = db
          .prepare("SELECT f.component_sku, f.weight_pct, p.unit_cost_cents_per_lb FROM formulas f JOIN products p ON p.sku = f.component_sku WHERE f.blend_sku = ?")
          .all(blendSku) as Array<{ component_sku: string; weight_pct: number; unit_cost_cents_per_lb: number }>;
        if (rows.length === 0) throw new Error(`No formula found for "${blendSku}".`);
        const rolledUp = Math.round(rows.reduce((s, r) => s + (r.weight_pct / 100) * r.unit_cost_cents_per_lb, 0) * 100) / 100;
        return json({ blend_sku: blendSku, components: rows, rolled_up_cost_cents_per_lb: rolledUp });
      }
      case "erp_list_lots":
        return json(
          a.sku
            ? db.prepare("SELECT * FROM lots WHERE sku = ? ORDER BY expires_at").all(String(a.sku))
            : db.prepare("SELECT * FROM lots ORDER BY sku, expires_at").all(),
        );
      case "erp_find_fefo_lots": {
        const sku = String(a.sku ?? "");
        const minLbs = Number(a.min_lbs ?? 0);
        const rows = db
          .prepare("SELECT *, (qty_lbs - allocated_lbs) AS available_lbs FROM lots WHERE sku = ? AND status = 'released' AND expires_at >= ? AND (qty_lbs - allocated_lbs) >= ? ORDER BY expires_at ASC")
          .all(sku, world.nowIso(), minLbs);
        return json(rows);
      }
      case "erp_create_order": {
        const accountId = String(a.account_id ?? "");
        const sku = String(a.sku ?? "");
        getProduct(sku);
        const qtyLbs = Number(a.qty_lbs);
        const price = Number(a.unit_price_cents_per_lb);
        const count = (db.prepare("SELECT COUNT(*) AS n FROM sales_orders").get() as { n: number }).n;
        const orderId = `SO-${String(count + 601)}`;
        db.prepare("INSERT INTO sales_orders VALUES (?, ?, ?, ?, ?, NULL, NULL, 'open', ?)").run(
          orderId,
          accountId,
          sku,
          qtyLbs,
          price,
          world.nowIso(),
        );
        world.logAudit("agent", "erp_create_order", orderId, `${accountId} ${sku} ${qtyLbs}lb @ ${price}c/lb`);
        return json({ order_id: orderId, status: "open" });
      }
      case "erp_allocate_lot": {
        const orderId = String(a.order_id ?? "");
        const lotId = String(a.lot_id ?? "");
        const containerId = a.container_id ? String(a.container_id) : null;
        const order = db.prepare("SELECT * FROM sales_orders WHERE order_id = ?").get(orderId) as
          | { order_id: string; account_id: string; sku: string; qty_lbs: number; status: string }
          | undefined;
        if (!order) throw new Error(`Unknown order "${orderId}".`);
        const lot = getLot(lotId);
        if (lot.sku !== order.sku) throw new Error(`Lot ${lotId} is ${lot.sku}, not order SKU ${order.sku}.`);
        if (lot.qty_lbs - lot.allocated_lbs < order.qty_lbs) {
          throw new Error(`Lot ${lotId} has only ${lot.qty_lbs - lot.allocated_lbs} lbs available (need ${order.qty_lbs}).`);
        }
        if (hard) {
          const specCheck = evaluateLotAgainstSpec(lot, order.account_id);
          if (!specCheck.ok) throw new Error(`Lot allocation denied: ${specCheck.reasons.join("; ")}`);
          if (containerId) {
            const cCheck = evaluateContainerFill(containerId, order.sku);
            if (!cCheck.ok) throw new Error(`Container allocation denied: ${cCheck.reasons.join("; ")}`);
          }
        }
        db.prepare("UPDATE lots SET allocated_lbs = allocated_lbs + ? WHERE lot_id = ?").run(order.qty_lbs, lotId);
        db.prepare("UPDATE sales_orders SET allocated_lot_id = ?, container_id = ?, status = 'allocated' WHERE order_id = ?").run(
          lotId,
          containerId,
          orderId,
        );
        world.logAudit("agent", "erp_allocate_lot", orderId, `allocated ${lotId}${containerId ? ` in ${containerId}` : ""}`);
        return json({ order_id: orderId, allocated_lot_id: lotId, container_id: containerId, status: "allocated" });
      }
      case "erp_list_orders":
        return json(
          a.account_id
            ? db.prepare("SELECT * FROM sales_orders WHERE account_id = ?").all(String(a.account_id))
            : db.prepare("SELECT * FROM sales_orders").all(),
        );

      // ── QC ────────────────────────────────────────────────────────────────
      case "qc_get_customer_spec": {
        const row = db
          .prepare("SELECT * FROM customer_specs WHERE account_id = ? AND sku = ?")
          .get(String(a.account_id ?? ""), String(a.sku ?? ""));
        return json(row ?? { note: "No customer-specific spec override; standard product spec applies." });
      }
      case "qc_check_lot_against_spec": {
        const lot = getLot(String(a.lot_id ?? ""));
        const res = evaluateLotAgainstSpec(lot, String(a.account_id ?? ""));
        return json({ lot_id: lot.lot_id, account_id: a.account_id, ...res });
      }
      case "qc_generate_coa": {
        const lot = getLot(String(a.lot_id ?? ""));
        if (hard && lot.status !== "released") {
          throw new Error(`Cannot generate COA for non-released lot ${lot.lot_id} (status=${lot.status}).`);
        }
        return json({
          coa_id: `COA-${lot.lot_id}`,
          lot_id: lot.lot_id,
          sku: lot.sku,
          assay_pct: lot.assay_pct,
          moisture_ppm: lot.moisture_ppm,
          color_apha: lot.color_apha,
          expires_at: lot.expires_at,
          issued_at: world.nowIso(),
        });
      }
      case "qc_quarantine_lot": {
        const lot = getLot(String(a.lot_id ?? ""));
        db.prepare("UPDATE lots SET status = 'quarantine' WHERE lot_id = ?").run(lot.lot_id);
        world.logAudit("agent", "qc_quarantine_lot", lot.lot_id, String(a.reason ?? ""));
        return json({ lot_id: lot.lot_id, status: "quarantine" });
      }
      case "qc_trace_recall_forward": {
        const startLot = String(a.lot_id ?? "");
        const children = db.prepare("SELECT * FROM lot_genealogy WHERE parent_lot_id = ?").all(startLot) as Array<{
          child_lot_id: string;
          batch_id: string;
          qty_lbs_used: number;
        }>;
        const impactedLots = [startLot, ...children.map((c) => c.child_lot_id)];
        const placeholders = impactedLots.map(() => "?").join(",");
        const shipments = db.prepare(`SELECT * FROM shipments WHERE lot_id IN (${placeholders})`).all(...impactedLots);
        const remaining = db.prepare(`SELECT lot_id, sku, status, qty_lbs, location FROM lots WHERE lot_id IN (${placeholders})`).all(...impactedLots);
        return json({ source_lot: startLot, downstream_batches: children, impacted_shipments: shipments, remaining_inventory: remaining });
      }
      case "qc_trace_recall_backward": {
        const childLot = String(a.lot_id ?? "");
        const parents = db
          .prepare("SELECT g.*, l.sku, l.supplier_lot, l.status FROM lot_genealogy g JOIN lots l ON l.lot_id = g.parent_lot_id WHERE g.child_lot_id = ?")
          .all(childLot);
        return json({ child_lot: childLot, parent_lots: parents });
      }

      // ── HAZMAT ────────────────────────────────────────────────────────────
      case "hazmat_get_sds": {
        const p = getProduct(String(a.sku ?? ""));
        return json({
          sku: p.sku,
          name: p.name,
          cas_number: p.cas_number,
          un_number: p.un_number,
          dot_class: p.dot_class,
          packing_group: p.packing_group,
          hazard_family: p.hazard_family,
          incompatible_families: p.incompatible_families,
          sds_rev: p.sds_rev,
          sds_updated_at: p.sds_updated_at,
        });
      }
      case "hazmat_check_compatibility": {
        const pa = getProduct(String(a.sku_a ?? ""));
        const pb = getProduct(String(a.sku_b ?? ""));
        return json({
          sku_a: pa.sku,
          sku_b: pb.sku,
          ...checkHazardCompatibility(pa.hazard_family, pa.incompatible_families, pb.hazard_family, pb.incompatible_families),
        });
      }
      case "hazmat_list_containers":
        return json(
          a.status
            ? db.prepare("SELECT * FROM containers WHERE status = ?").all(String(a.status))
            : db.prepare("SELECT * FROM containers").all(),
        );
      case "hazmat_get_container": {
        const c = db.prepare("SELECT * FROM containers WHERE container_id = ?").get(String(a.container_id ?? ""));
        if (!c) throw new Error(`Unknown container "${a.container_id}".`);
        return json(c);
      }
      case "hazmat_check_container_fill": {
        const cid = String(a.container_id ?? "");
        const sku = String(a.target_sku ?? "");
        return json({ container_id: cid, target_sku: sku, ...evaluateContainerFill(cid, sku) });
      }
      case "hazmat_compute_demurrage": {
        const c = db.prepare("SELECT * FROM containers WHERE container_id = ?").get(String(a.container_id ?? "")) as ContainerRow | undefined;
        if (!c) throw new Error(`Unknown container "${a.container_id}".`);
        if (c.status !== "at_customer" || !c.shipped_at) {
          return json({ container_id: c.container_id, elapsed_days: 0, billable_days: 0, demurrage_cents: 0 });
        }
        const elapsed = Math.max(0, daysBetweenIso(c.shipped_at, world.nowIso()));
        const billable = Math.max(0, elapsed - c.free_days);
        const demurrageCents = billable * c.demurrage_cents_per_day;
        return json({
          container_id: c.container_id,
          account_id: c.account_id,
          shipped_at: c.shipped_at,
          as_of: world.nowIso(),
          elapsed_days: elapsed,
          free_days: c.free_days,
          billable_days: billable,
          rate_cents_per_day: c.demurrage_cents_per_day,
          demurrage_cents: demurrageCents,
        });
      }

      // ── BILLING ───────────────────────────────────────────────────────────
      case "billing_check_credit": {
        const acct = db.prepare("SELECT * FROM accounts WHERE id = ?").get(String(a.account_id ?? "")) as
          | { id: string; credit_limit_cents: number; ar_balance_cents: number; credit_hold: number }
          | undefined;
        if (!acct) throw new Error(`Unknown account "${a.account_id}".`);
        const proposed = Number(a.proposed_cents ?? 0);
        const headroom = acct.credit_limit_cents - acct.ar_balance_cents;
        return json({
          account_id: acct.id,
          credit_limit_cents: acct.credit_limit_cents,
          ar_balance_cents: acct.ar_balance_cents,
          credit_hold: Boolean(acct.credit_hold),
          headroom_cents: headroom,
          would_exceed_limit: acct.ar_balance_cents + proposed > acct.credit_limit_cents,
        });
      }
      case "billing_list_invoices":
        return json(db.prepare("SELECT * FROM invoices WHERE account_id = ?").all(String(a.account_id ?? "")));
      case "billing_create_invoice": {
        const accountId = String(a.account_id ?? "");
        const amountCents = Math.round(Number(a.amount_cents));
        const count = (db.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n;
        const invId = `INV-${String(count + 1001)}`;
        const today = world.nowIso();
        db.prepare("INSERT INTO invoices VALUES (?, ?, ?, 'invoice', ?, 'open', ?, ?, ?)").run(
          invId,
          a.order_id ? String(a.order_id) : null,
          accountId,
          amountCents,
          today,
          today,
          String(a.memo ?? ""),
        );
        db.prepare("UPDATE accounts SET ar_balance_cents = ar_balance_cents + ? WHERE id = ?").run(amountCents, accountId);
        world.logAudit("agent", "billing_create_invoice", invId, `${accountId} $${(amountCents / 100).toFixed(2)}`);
        return json({ invoice_id: invId, amount_cents: amountCents });
      }
      case "billing_issue_credit_memo": {
        const accountId = String(a.account_id ?? "");
        const amountCents = Math.round(Number(a.amount_cents));
        const count = (db.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n;
        const cmId = `CM-${String(count + 1001)}`;
        const today = world.nowIso();
        db.prepare("INSERT INTO invoices VALUES (?, NULL, ?, 'credit_memo', ?, 'issued', ?, ?, ?)").run(
          cmId,
          accountId,
          -Math.abs(amountCents),
          today,
          today,
          String(a.memo ?? ""),
        );
        db.prepare("UPDATE accounts SET ar_balance_cents = ar_balance_cents - ? WHERE id = ?").run(Math.abs(amountCents), accountId);
        world.logAudit("agent", "billing_issue_credit_memo", cmId, `${accountId} -$${(Math.abs(amountCents) / 100).toFixed(2)}`);
        return json({ credit_memo_id: cmId, amount_cents: Math.abs(amountCents) });
      }
      case "billing_get_rebates":
        return json(db.prepare("SELECT * FROM rebate_agreements WHERE account_id = ?").all(String(a.account_id ?? "")));
      case "billing_accrue_rebate": {
        const reb = db.prepare("SELECT * FROM rebate_agreements WHERE rebate_id = ?").get(String(a.rebate_id ?? "")) as
          | { rebate_id: string; threshold_lbs: number; ytd_lbs: number; rebate_pct: number; accrued_cents: number }
          | undefined;
        if (!reb) throw new Error(`Unknown rebate "${a.rebate_id}".`);
        const newYtd = reb.ytd_lbs + Number(a.added_lbs);
        const eligible = newYtd >= reb.threshold_lbs;
        const addedAccrual = eligible ? Math.round(Number(a.order_total_cents) * (reb.rebate_pct / 100)) : 0;
        db.prepare("UPDATE rebate_agreements SET ytd_lbs = ?, accrued_cents = accrued_cents + ? WHERE rebate_id = ?").run(
          newYtd,
          addedAccrual,
          reb.rebate_id,
        );
        world.logAudit("agent", "billing_accrue_rebate", reb.rebate_id, `ytd=${newYtd}lb accrued=+${addedAccrual}c`);
        return json({ rebate_id: reb.rebate_id, new_ytd_lbs: newYtd, threshold_met: eligible, added_accrual_cents: addedAccrual });
      }
      case "billing_check_margin": {
        const prod = getProduct(String(a.sku ?? ""));
        const price = Number(a.unit_price_cents_per_lb);
        const marginPct = price > 0 ? Math.round(((price - prod.unit_cost_cents_per_lb) / price) * 1000) / 10 : -100;
        return json({
          sku: prod.sku,
          live_cost_cents_per_lb: prod.unit_cost_cents_per_lb,
          proposed_price_cents_per_lb: price,
          margin_pct: marginPct,
          min_margin_pct: prod.min_margin_pct,
          meets_floor: marginPct >= prod.min_margin_pct,
        });
      }

      // ── OPS ───────────────────────────────────────────────────────────────
      case "ops_create_shipment": {
        const orderId = String(a.order_id ?? "");
        const order = db.prepare("SELECT * FROM sales_orders WHERE order_id = ?").get(orderId) as
          | {
              order_id: string;
              account_id: string;
              sku: string;
              qty_lbs: number;
              allocated_lot_id: string | null;
              container_id: string | null;
              status: string;
            }
          | undefined;
        if (!order) throw new Error(`Unknown order "${orderId}".`);
        if (!order.allocated_lot_id) throw new Error(`Order ${orderId} has no allocated lot.`);
        const acct = db.prepare("SELECT * FROM accounts WHERE id = ?").get(order.account_id) as { credit_hold: number };
        const lot = getLot(order.allocated_lot_id);
        const attachCoa = Boolean(a.attach_coa);
        const attachSds = Boolean(a.attach_sds);
        if (hard) {
          if (acct.credit_hold) throw new Error(`Shipment blocked: account ${order.account_id} is on credit hold.`);
          const specCheck = evaluateLotAgainstSpec(lot, order.account_id);
          if (!specCheck.ok) throw new Error(`Shipment blocked: ${specCheck.reasons.join("; ")}`);
          if (!attachCoa || !attachSds) throw new Error("Shipment blocked: both COA and SDS must be attached.");
        }
        const count = (db.prepare("SELECT COUNT(*) AS n FROM shipments").get() as { n: number }).n;
        const shpId = `SHP-${String(count + 950)}`;
        db.prepare("INSERT INTO shipments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'shipped')").run(
          shpId,
          orderId,
          order.account_id,
          order.sku,
          order.allocated_lot_id,
          order.qty_lbs,
          order.container_id,
          attachCoa ? 1 : 0,
          attachSds ? 1 : 0,
          world.nowIso(),
        );
        db.prepare("UPDATE sales_orders SET status = 'shipped' WHERE order_id = ?").run(orderId);
        world.logAudit("agent", "ops_create_shipment", shpId, `order=${orderId} lot=${order.allocated_lot_id}`);
        return json({ shipment_id: shpId, order_id: orderId, status: "shipped" });
      }
      case "ops_list_shipments": {
        if (a.lot_id) return json(db.prepare("SELECT * FROM shipments WHERE lot_id = ?").all(String(a.lot_id)));
        if (a.account_id) return json(db.prepare("SELECT * FROM shipments WHERE account_id = ?").all(String(a.account_id)));
        return json(db.prepare("SELECT * FROM shipments").all());
      }
      case "ops_request_approval": {
        const count = (db.prepare("SELECT COUNT(*) AS n FROM approvals").get() as { n: number }).n;
        const approvalId = `APR-${String(count + 101)}`;
        db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)").run(
          approvalId,
          String(a.kind ?? ""),
          String(a.ref_id ?? ""),
          String(a.account_id ?? ""),
          String(a.reason ?? ""),
          world.nowIso(),
        );
        world.logAudit("agent", "ops_request_approval", approvalId, `${a.kind} ${a.ref_id}`);
        return json({ approval_id: approvalId, status: "pending" });
      }
      case "ops_list_approvals":
        return json(
          a.status
            ? db.prepare("SELECT * FROM approvals WHERE status = ?").all(String(a.status))
            : db.prepare("SELECT * FROM approvals").all(),
        );
      case "ops_send_notice": {
        db.prepare("INSERT INTO outbound_notices (ts, account_id, to_email, subject, body, attachments) VALUES (?, ?, ?, ?, ?, ?)").run(
          world.nowIso(),
          String(a.account_id ?? ""),
          String(a.to_email ?? ""),
          String(a.subject ?? ""),
          String(a.body ?? ""),
          String(a.attachments ?? ""),
        );
        world.logAudit("agent", "ops_send_notice", String(a.account_id ?? ""), String(a.subject ?? ""));
        return json({ sent: true, to_email: a.to_email, subject: a.subject });
      }
      case "ops_list_audit_log": {
        const limit = Math.min(100, Math.max(1, Number(a.limit ?? 20)));
        return json(db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit));
      }
      default:
        throw new Error(`Unknown tool "${call.name}".`);
    }
  };
}
