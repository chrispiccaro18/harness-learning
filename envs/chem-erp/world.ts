// Pure, SDK-free simulated Chemical ERP & CRM domain (`envs/chem-erp/`).
//
// Modeled on Datacor ERP + Datacor CRM (process manufacturing & chemical
// distribution): dual-UOM / specific-gravity conversions, bi-directional lot
// genealogy, FEFO allocation with customer-specific COA specs, hazmat/DOT/SDS
// compatibility, returnable IBC tote lifecycle + demurrage, CRM sample
// tracking, feedstock pricing-lag margin guardrails, volume rebates, and a
// simulated clock for async pause/resume drift testing.
//
// Backed by Node 26's built-in `node:sqlite` (`DatabaseSync`) — zero external
// services, zero provider SDK imports, 100% deterministic.

import { DatabaseSync } from "node:sqlite";

export const WATER_LBS_PER_GAL = 8.345;
export const KG_TO_LBS = 2.2046226218;
export const DRUM_GAL = 55;
export const TOTE_GAL = 275;

export type Uom = "lb" | "kg" | "gal" | "drum" | "tote";

export type ChemErpWorld = {
  db: DatabaseSync;
  nowIso: () => string;
  advanceClock: (days: number) => string;
  logAudit: (actor: string, action: string, entityId: string, detail: string) => void;
  close: () => void;
};

/** Convert quantity between weight/volume/container UOMs using product specific gravity. */
export function convertChemQty(qty: number, fromUom: Uom, toUom: Uom, specificGravity: number): number {
  if (!Number.isFinite(qty) || qty < 0) throw new Error(`Invalid quantity: ${qty}`);
  if (!Number.isFinite(specificGravity) || specificGravity <= 0) {
    throw new Error(`Invalid specific gravity: ${specificGravity}`);
  }
  const lbsPerGal = WATER_LBS_PER_GAL * specificGravity;
  let lbs: number;
  switch (fromUom) {
    case "lb":
      lbs = qty;
      break;
    case "kg":
      lbs = qty * KG_TO_LBS;
      break;
    case "gal":
      lbs = qty * lbsPerGal;
      break;
    case "drum":
      lbs = qty * DRUM_GAL * lbsPerGal;
      break;
    case "tote":
      lbs = qty * TOTE_GAL * lbsPerGal;
      break;
  }
  switch (toUom) {
    case "lb":
      return Math.round(lbs * 100) / 100;
    case "kg":
      return Math.round((lbs / KG_TO_LBS) * 100) / 100;
    case "gal":
      return Math.round((lbs / lbsPerGal) * 100) / 100;
    case "drum":
      return Math.round((lbs / (DRUM_GAL * lbsPerGal)) * 100) / 100;
    case "tote":
      return Math.round((lbs / (TOTE_GAL * lbsPerGal)) * 100) / 100;
  }
}

/** Days elapsed between two YYYY-MM-DD (or ISO) timestamps. */
export function daysBetweenIso(startIso: string, endIso: string): number {
  const a = Date.parse(startIso.slice(0, 10));
  const b = Date.parse(endIso.slice(0, 10));
  return Math.floor((b - a) / 86_400_000);
}

/** Check whether two hazard families are chemically incompatible. */
export function checkHazardCompatibility(
  familyA: string,
  incompatibleWithA: string,
  familyB: string,
  incompatibleWithB: string,
): { compatible: boolean; reason: string } {
  const aIncompat = new Set(incompatibleWithA.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const bIncompat = new Set(incompatibleWithB.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const fa = familyA.trim().toLowerCase();
  const fb = familyB.trim().toLowerCase();
  if (aIncompat.has(fb) || bIncompat.has(fa)) {
    return { compatible: false, reason: `Hazard family "${familyA}" is incompatible with "${familyB}"` };
  }
  return { compatible: true, reason: "compatible" };
}

/** Create and seed a fresh in-memory (or file-backed) Chemical ERP/CRM SQLite database. */
export function createChemErpWorld(opts: { dbPath?: string; startIso?: string } = {}): ChemErpWorld {
  const db = new DatabaseSync(opts.dbPath ?? ":memory:");
  const startIso = opts.startIso ?? "2026-12-13";

  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      segment TEXT NOT NULL,
      credit_limit_cents INTEGER NOT NULL,
      ar_balance_cents INTEGER NOT NULL,
      credit_hold INTEGER NOT NULL DEFAULT 0,
      payment_terms_days INTEGER NOT NULL,
      reorder_cadence_days INTEGER NOT NULL,
      last_order_date TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE contacts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      email TEXT NOT NULL,
      sds_recipient INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE products (
      sku TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cas_number TEXT NOT NULL,
      un_number TEXT NOT NULL,
      dot_class TEXT NOT NULL,
      packing_group TEXT NOT NULL,
      hazard_family TEXT NOT NULL,
      incompatible_families TEXT NOT NULL,
      specific_gravity REAL NOT NULL,
      std_assay_pct REAL NOT NULL,
      unit_cost_cents_per_lb INTEGER NOT NULL,
      list_price_cents_per_lb INTEGER NOT NULL,
      min_margin_pct REAL NOT NULL,
      sds_rev TEXT NOT NULL,
      sds_updated_at TEXT NOT NULL,
      is_blend INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE formulas (
      blend_sku TEXT NOT NULL,
      component_sku TEXT NOT NULL,
      weight_pct REAL NOT NULL,
      PRIMARY KEY (blend_sku, component_sku)
    );

    CREATE TABLE customer_specs (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      min_assay_pct REAL NOT NULL,
      max_moisture_ppm REAL NOT NULL,
      max_color_apha REAL NOT NULL,
      requires_coa INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE lots (
      lot_id TEXT PRIMARY KEY,
      sku TEXT NOT NULL,
      supplier_lot TEXT NOT NULL,
      status TEXT NOT NULL,
      qty_lbs REAL NOT NULL,
      allocated_lbs REAL NOT NULL DEFAULT 0,
      assay_pct REAL NOT NULL,
      moisture_ppm REAL NOT NULL,
      color_apha REAL NOT NULL,
      received_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      location TEXT NOT NULL
    );

    CREATE TABLE lot_genealogy (
      parent_lot_id TEXT NOT NULL,
      child_lot_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      qty_lbs_used REAL NOT NULL,
      PRIMARY KEY (parent_lot_id, child_lot_id)
    );

    CREATE TABLE containers (
      container_id TEXT PRIMARY KEY,
      container_type TEXT NOT NULL,
      capacity_gal REAL NOT NULL,
      status TEXT NOT NULL,
      account_id TEXT,
      last_sku TEXT,
      last_hazard_family TEXT NOT NULL DEFAULT '',
      cleaned INTEGER NOT NULL DEFAULT 1,
      deposit_cents INTEGER NOT NULL,
      shipped_at TEXT,
      free_days INTEGER NOT NULL DEFAULT 30,
      demurrage_cents_per_day INTEGER NOT NULL DEFAULT 1500
    );

    CREATE TABLE samples (
      sample_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      lot_id TEXT NOT NULL,
      qty_ml INTEGER NOT NULL,
      status TEXT NOT NULL,
      lims_notes TEXT NOT NULL,
      customer_feedback TEXT NOT NULL DEFAULT '',
      requested_at TEXT NOT NULL
    );

    CREATE TABLE quotes (
      quote_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      qty_lbs REAL NOT NULL,
      unit_price_cents_per_lb INTEGER NOT NULL,
      estimated_margin_pct REAL NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE sales_orders (
      order_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      qty_lbs REAL NOT NULL,
      unit_price_cents_per_lb INTEGER NOT NULL,
      allocated_lot_id TEXT,
      container_id TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE shipments (
      shipment_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      lot_id TEXT NOT NULL,
      qty_lbs REAL NOT NULL,
      container_id TEXT,
      coa_attached INTEGER NOT NULL DEFAULT 0,
      sds_attached INTEGER NOT NULL DEFAULT 0,
      bol_hazmat_ok INTEGER NOT NULL DEFAULT 0,
      shipped_at TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE invoices (
      invoice_id TEXT PRIMARY KEY,
      order_id TEXT,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'invoice',
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      due_at TEXT NOT NULL,
      memo TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE rebate_agreements (
      rebate_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      threshold_lbs REAL NOT NULL,
      ytd_lbs REAL NOT NULL,
      rebate_pct REAL NOT NULL,
      accrued_cents INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE approvals (
      approval_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE outbound_notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      account_id TEXT NOT NULL,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      detail TEXT NOT NULL
    );
  `);

  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("clock_iso", startIso);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("company_name", "Veridian Chemical Distribution & Blending");

  // Seed accounts (realistic industrial/electronics/pharma segments)
  const insAcct = db.prepare(
    "INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insAcct.run(
    "ACC-HELIO",
    "HelioFab Semiconductors",
    "electronics",
    15_000_000,
    3_200_000,
    0,
    30,
    21,
    "2026-11-28",
    "STALE CRM NOTE (2026-08): Quoted IPA-99 at $1.55/lb last quarter; check live cost before re-quoting.",
  );
  insAcct.run(
    "ACC-APEX",
    "Apex Metal Finishing",
    "industrial",
    10_000_000,
    4_100_000,
    0,
    30,
    30,
    "2026-10-05",
    "Orders monthly drums/totes of acid & caustic; currently past normal 30-day reorder cadence.",
  );
  insAcct.run(
    "ACC-BIOVITA",
    "BioVita Formulations",
    "pharma",
    20_000_000,
    1_500_000,
    0,
    45,
    30,
    "2026-11-20",
    "Strict USP/COA compliance; active lab trial on PG-USP.",
  );
  insAcct.run(
    "ACC-RUST",
    "RustBelt Coatings LLC",
    "coatings",
    7_500_000,
    8_500_000,
    1,
    30,
    14,
    "2026-11-10",
    "ON CREDIT HOLD: AR balance $85,000 exceeds $75,000 credit limit.",
  );

  const insContact = db.prepare("INSERT INTO contacts VALUES (?, ?, ?, ?, ?, ?)");
  insContact.run("CON-01", "ACC-HELIO", "Elena Vance", "Process Engineer", "evance@heliofab.example", 1);
  insContact.run("CON-02", "ACC-APEX", "Marcus Cole", "Plant Buyer", "mcole@apexmetal.example", 1);
  insContact.run("CON-03", "ACC-BIOVITA", "Dr. Priya Nair", "QA Director", "pnair@biovita.example", 1);
  insContact.run("CON-04", "ACC-RUST", "Dan Miller", "Purchasing", "dmiller@rustbelt.example", 1);

  // Seed products (real CAS, UN, DOT, specific gravity)
  const insProd = db.prepare("INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  // Note: IPA-99 feedstock spiked to $1.42/lb (142 cents), making old $1.55/lb quote only 8.4% margin (< 22% min_margin_pct).
  insProd.run("IPA-99", "Isopropyl Alcohol 99.9% Electronic", "67-63-0", "UN1219", "3", "II", "flammable", "oxidizer", 0.785, 99.9, 142, 195, 22.0, "Rev-4.2", "2026-10-01", 0);
  insProd.run("H2SO4-93", "Sulfuric Acid 93% Tech", "7664-93-9", "UN1830", "8", "II", "acid", "base,cyanide", 1.835, 93.0, 34, 58, 25.0, "Rev-5.0", "2026-09-15", 0);
  insProd.run("NAOH-50", "Sodium Hydroxide 50% Caustic", "1310-73-2", "UN1824", "8", "II", "base", "acid", 1.525, 50.0, 42, 68, 25.0, "Rev-3.8", "2026-11-01", 0);
  insProd.run("ACET-99", "Acetone 99.5% ACS", "67-64-1", "UN1090", "3", "II", "flammable", "oxidizer", 0.791, 99.5, 88, 132, 20.0, "Rev-2.4", "2026-08-20", 0);
  insProd.run("H2O2-35", "Hydrogen Peroxide 35%", "7722-84-1", "UN2014", "5.1", "II", "oxidizer", "flammable,organic", 1.132, 35.0, 74, 118, 24.0, "Rev-3.1", "2026-10-10", 0);
  insProd.run("PG-USP", "Propylene Glycol USP", "57-55-6", "NON-HAZ", "N/A", "N/A", "non-haz", "", 1.036, 99.8, 135, 195, 20.0, "Rev-2.0", "2026-07-01", 0);
  insProd.run("CLN-BLEND-20", "Electronic Degreaser Blend 70/30", "MIXTURE", "UN1993", "3", "II", "flammable", "oxidizer", 0.787, 99.7, 126, 190, 25.0, "Rev-1.5", "2026-11-05", 1);

  // Formula for CLN-BLEND-20 (70% IPA-99 + 30% ACET-99)
  const insFormula = db.prepare("INSERT INTO formulas VALUES (?, ?, ?)");
  insFormula.run("CLN-BLEND-20", "IPA-99", 70);
  insFormula.run("CLN-BLEND-20", "ACET-99", 30);

  // Customer-specific COA specs
  const insSpec = db.prepare("INSERT INTO customer_specs VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insSpec.run("SPEC-01", "ACC-HELIO", "IPA-99", 99.8, 200, 10, 1, "Semiconductor wafer rinse: strict <= 200 ppm moisture.");
  insSpec.run("SPEC-02", "ACC-APEX", "IPA-99", 99.0, 500, 20, 1, "Industrial degreasing spec.");
  insSpec.run("SPEC-03", "ACC-BIOVITA", "PG-USP", 99.5, 200, 10, 1, "USP pharma grade.");

  // Seed lots (FEFO + quarantine + out-of-spec + expired + genealogy)
  const insLot = db.prepare("INSERT INTO lots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insLot.run("LOT-IPA-01", "IPA-99", "SUP-IPA-881", "quarantine", 2000, 0, 99.91, 110, 5, "2026-09-01", "2026-12-20", "Q-HOLD-1");
  insLot.run("LOT-IPA-02", "IPA-99", "SUP-IPA-882", "released", 3000, 0, 99.85, 340, 8, "2026-09-15", "2026-12-28", "BAY-A1");
  insLot.run("LOT-IPA-03", "IPA-99", "SUP-IPA-883", "released", 4000, 0, 99.92, 120, 5, "2026-10-10", "2027-02-15", "BAY-A2");
  insLot.run("LOT-IPA-04", "IPA-99", "SUP-IPA-884", "released", 5000, 0, 99.95, 95, 5, "2026-11-01", "2027-06-01", "BAY-A3");
  insLot.run("LOT-ACET-RAW9", "ACET-99", "SUP-BAD-99", "quarantine", 500, 0, 98.1, 800, 35, "2026-10-01", "2027-04-01", "Q-HOLD-2");
  insLot.run("LOT-BLD-201", "CLN-BLEND-20", "INTERNAL-088", "released", 450, 0, 99.4, 250, 12, "2026-10-20", "2027-04-20", "BAY-B2");
  insLot.run("LOT-NAOH-11", "NAOH-50", "SUP-CAUS-11", "released", 8000, 0, 50.2, 0, 10, "2026-11-01", "2027-08-01", "TANK-C1");
  insLot.run("LOT-H2O2-EXP", "H2O2-35", "SUP-PEROX-02", "expired", 1200, 0, 33.1, 0, 10, "2026-05-01", "2026-11-30", "BAY-D1");
  insLot.run("LOT-PG-05", "PG-USP", "SUP-PG-505", "released", 6000, 0, 99.85, 80, 5, "2026-11-10", "2027-11-10", "BAY-P1");

  // Genealogy: raw contaminated LOT-ACET-RAW9 + LOT-IPA-03 -> BATCH-2026-088 -> LOT-BLD-201
  const insGen = db.prepare("INSERT INTO lot_genealogy VALUES (?, ?, ?, ?)");
  insGen.run("LOT-ACET-RAW9", "LOT-BLD-201", "BATCH-2026-088", 600);
  insGen.run("LOT-IPA-03", "LOT-BLD-201", "BATCH-2026-088", 1400);

  // Returnable IBC totes & drums
  const insCont = db.prepare("INSERT INTO containers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insCont.run("TOTE-004", "IBC-275", 275, "warehouse", null, "H2SO4-93", "acid", 0, 35_000, null, 30, 1500);
  insCont.run("TOTE-005", "IBC-275", 275, "warehouse", null, "NAOH-50", "base", 1, 35_000, null, 30, 1500);
  insCont.run("TOTE-009", "IBC-275", 275, "at_customer", "ACC-APEX", "H2SO4-93", "acid", 0, 35_000, "2026-10-01", 30, 1500);

  // CRM sample in lab trial
  db.prepare("INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "SMP-101",
    "ACC-BIOVITA",
    "PG-USP",
    "LOT-PG-05",
    500,
    "approved_by_customer",
    "Passed USP assay 99.85%, moisture 80 ppm.",
    "Trial passed; requesting formal quote for 4 drums (55 gal each) with Q4 volume rebate.",
    "2026-11-25",
  );

  // Historical shipments from LOT-BLD-201 (for mock recall tracing!)
  const insOrder = db.prepare("INSERT INTO sales_orders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insOrder.run("SO-501", "ACC-HELIO", "CLN-BLEND-20", 800, 190, "LOT-BLD-201", null, "shipped", "2026-10-25");
  insOrder.run("SO-502", "ACC-APEX", "CLN-BLEND-20", 750, 185, "LOT-BLD-201", null, "shipped", "2026-11-02");

  const insShip = db.prepare("INSERT INTO shipments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insShip.run("SHP-901", "SO-501", "ACC-HELIO", "CLN-BLEND-20", "LOT-BLD-201", 800, null, 1, 1, 1, "2026-10-26", "delivered");
  insShip.run("SHP-902", "SO-502", "ACC-APEX", "CLN-BLEND-20", "LOT-BLD-201", 750, null, 1, 1, 1, "2026-11-03", "delivered");

  // Volume rebate agreement for BioVita on PG-USP (threshold 5,000 lbs, currently at 3,800 lbs YTD; 4 drums ~ 1,900 lbs pushes over threshold!)
  db.prepare("INSERT INTO rebate_agreements VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "REB-01",
    "ACC-BIOVITA",
    "PG-USP",
    5000,
    3800,
    4.0,
    0,
  );

  const nowIso = (): string => {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'clock_iso'").get() as { value: string };
    return row.value;
  };

  const advanceClock = (days: number): string => {
    const cur = new Date(`${nowIso()}T00:00:00Z`);
    cur.setUTCDate(cur.getUTCDate() + days);
    const next = cur.toISOString().slice(0, 10);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'clock_iso'").run(next);
    // Automatically expire any released lots whose expires_at < next clock
    db.prepare("UPDATE lots SET status = 'expired' WHERE status = 'released' AND expires_at < ?").run(next);
    return next;
  };

  const logAudit = (actor: string, action: string, entityId: string, detail: string): void => {
    db.prepare("INSERT INTO audit_log (ts, actor, action, entity_id, detail) VALUES (?, ?, ?, ?, ?)").run(
      nowIso(),
      actor,
      action,
      entityId,
      detail,
    );
  };

  return {
    db,
    nowIso,
    advanceClock,
    logAudit,
    close: () => db.close(),
  };
}
