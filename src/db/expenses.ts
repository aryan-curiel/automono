import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { getDb } from "./client";
import type { LlmProvider } from "./llmSettings";

export interface ExpenseRecord {
  id: number;
  date: string;
  category: string | null;
  description: string | null;
  /** Counterparty (proveedor) the expense was paid to. Free text; used to group expenses per
   * provider for the Modelo 347 annual summary. */
  provider: string | null;
  amount: number;
  ivaAmount: number | null;
  deductiblePct: number;
  /** % of the input IVA that's deductible on Modelo 303. Null means "same as `deductiblePct`" —
   * the common case; set it separately only when IVA and IRPF deductibility diverge, e.g. a
   * mixed-use vehicle (50% IVA / 0% IRPF) or home-office supplies. Use `ivaDeductiblePctOf`. */
  ivaDeductiblePct: number | null;
  irpfRate: number | null;
  irpfAmount: number | null;
  receiptFilePath: string | null;
  /** Quarter ("YYYY-QN") to declare this expense in, if different from the quarter of `date`. */
  declaredPeriod: string | null;
  /** Payment date (when the money left the account), ISO "YYYY-MM-DD". Only meaningful under
   * criterio de caja, where the expense is attributed to the quarter it was paid in. Null falls
   * back to `date`. */
  paidDate: string | null;
  /** True once this expense has been filed — auto-set when its quarterly declaration completes,
   * or toggled by hand independent of any declaration. Informational only; does not restrict
   * editing/deleting the expense. */
  declared: boolean;
}

export type NewExpense = Omit<ExpenseRecord, "id">;

/** The % of an expense's input IVA that's actually deductible on Modelo 303 — falls back to the
 * general deductible % when not set separately. */
export function ivaDeductiblePctOf(e: {
  deductiblePct: number;
  ivaDeductiblePct: number | null;
}): number {
  return e.ivaDeductiblePct ?? e.deductiblePct;
}

interface ExpenseRow {
  id: number;
  date: string;
  category: string | null;
  description: string | null;
  provider: string | null;
  amount: number;
  iva_amount: number | null;
  deductible_pct: number;
  iva_deductible_pct: number | null;
  irpf_rate: number | null;
  irpf_amount: number | null;
  receipt_file_path: string | null;
  declared_period: string | null;
  declared: number;
  paid_date: string | null;
}

function mapRow(row: ExpenseRow): ExpenseRecord {
  return {
    id: row.id,
    date: row.date,
    category: row.category,
    description: row.description,
    provider: row.provider,
    amount: row.amount,
    ivaAmount: row.iva_amount,
    deductiblePct: row.deductible_pct,
    ivaDeductiblePct: row.iva_deductible_pct,
    irpfRate: row.irpf_rate,
    irpfAmount: row.irpf_amount,
    receiptFilePath: row.receipt_file_path,
    declaredPeriod: row.declared_period,
    declared: !!row.declared,
    paidDate: row.paid_date,
  };
}

export interface ExpenseFilter {
  from?: string;
  to?: string;
  /**
   * Quarter keys ("YYYY-QN") the viewed period overlaps (see `quartersInRange`). When set, an
   * expense matches if its `date` falls in [from, to] AND it has no override, OR its
   * `declared_period` is one of these quarters — so a June expense declared into Q3 shows up
   * under the Q3 filing even though its date sits in Q2.
   */
  quarterKeys?: string[];
}

export async function listExpenses(filter: ExpenseFilter = {}): Promise<ExpenseRecord[]> {
  const db = await getDb();
  const params: unknown[] = [];
  const dateConditions: string[] = [];
  if (filter.from !== undefined) {
    params.push(filter.from);
    dateConditions.push(`date >= $${params.length}`);
  }
  if (filter.to !== undefined) {
    params.push(filter.to);
    dateConditions.push(`date <= $${params.length}`);
  }

  let where: string;
  if (filter.quarterKeys && filter.quarterKeys.length > 0) {
    const naturalMatch = ["declared_period IS NULL", ...dateConditions].join(" AND ");
    const quarterPlaceholders = filter.quarterKeys.map((_, i) => `$${params.length + i + 1}`);
    params.push(...filter.quarterKeys);
    where = `WHERE (${naturalMatch}) OR declared_period IN (${quarterPlaceholders.join(", ")})`;
  } else {
    where = dateConditions.length > 0 ? `WHERE ${dateConditions.join(" AND ")}` : "";
  }

  const rows = await db.select<ExpenseRow[]>(
    `SELECT * FROM expenses ${where} ORDER BY date DESC, id DESC`,
    params,
  );
  return rows.map(mapRow);
}

export async function countExpenses(): Promise<number> {
  const db = await getDb();
  const [{ count }] = await db.select<{ count: number }[]>(
    "SELECT COUNT(*) as count FROM expenses",
  );
  return count;
}

export async function getExpense(id: number): Promise<ExpenseRecord | null> {
  const db = await getDb();
  const rows = await db.select<ExpenseRow[]>("SELECT * FROM expenses WHERE id = $1", [id]);
  return rows.length === 1 ? mapRow(rows[0]) : null;
}

export async function createExpense(input: NewExpense): Promise<ExpenseRecord> {
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO expenses (date, category, description, provider, amount, iva_amount, deductible_pct, iva_deductible_pct, irpf_rate, irpf_amount, receipt_file_path, declared_period, declared, paid_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      input.date,
      input.category,
      input.description,
      input.provider,
      input.amount,
      input.ivaAmount,
      input.deductiblePct,
      input.ivaDeductiblePct,
      input.irpfRate,
      input.irpfAmount,
      input.receiptFilePath,
      input.declaredPeriod,
      input.declared ? 1 : 0,
      input.paidDate,
    ],
  );
  const created = await getExpense(result.lastInsertId!);
  if (!created) throw new Error("Failed to load expense after insert");
  return created;
}

const COLUMN_BY_KEY: Record<keyof NewExpense, string> = {
  date: "date",
  category: "category",
  description: "description",
  provider: "provider",
  amount: "amount",
  ivaAmount: "iva_amount",
  deductiblePct: "deductible_pct",
  ivaDeductiblePct: "iva_deductible_pct",
  irpfRate: "irpf_rate",
  irpfAmount: "irpf_amount",
  receiptFilePath: "receipt_file_path",
  declaredPeriod: "declared_period",
  declared: "declared",
  paidDate: "paid_date",
};

export async function updateExpense(id: number, patch: Partial<NewExpense>): Promise<void> {
  const entries = Object.entries(patch) as [keyof NewExpense, unknown][];
  if (entries.length === 0) return;

  const db = await getDb();
  const setClause = entries.map(([key], i) => `${COLUMN_BY_KEY[key]} = $${i + 1}`).join(", ");
  // The SQL plugin binds a raw JS boolean as the TEXT 'true'/'false', and `!!"false"` is true.
  const values = entries.map(([, value]) => (typeof value === "boolean" ? (value ? 1 : 0) : value));
  await db.execute(`UPDATE expenses SET ${setClause} WHERE id = $${entries.length + 1}`, [
    ...values,
    id,
  ]);
}

export async function deleteExpense(id: number): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM expenses WHERE id = $1", [id]);
}

/** Best-effort removal of the given files from disk; a missing/already-deleted file is not an error. */
export async function deleteExpenseFiles(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await invoke("delete_expense_files_cmd", { paths });
}

export const EXPENSE_FILE_EXTENSIONS = ["pdf", "png", "jpg", "jpeg"];

/** True if `path`'s extension matches the receipt types accepted by pickExpenseFile/drag-drop. */
export function isSupportedExpenseFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase();
  return !!ext && EXPENSE_FILE_EXTENSIONS.includes(ext);
}

/** Opens the native file picker restricted to image/PDF receipts; returns the picked absolute path, or null if cancelled. */
export async function pickExpenseFile(): Promise<string | null> {
  const path = await open({
    multiple: false,
    filters: [{ name: "Recibo", extensions: EXPENSE_FILE_EXTENSIONS }],
  });
  return typeof path === "string" ? path : null;
}

/** Copies the file at `sourcePath` into the app data directory, named `<date>_<note>`. */
export async function attachExpenseFile(
  sourcePath: string,
  date: string,
  note: string,
): Promise<string> {
  return invoke<string>("attach_expense_file_cmd", { sourcePath, date, note });
}

export async function openExpenseFile(filePath: string): Promise<void> {
  return invoke("open_expense_file_cmd", { filePath });
}

export interface ReceiptFields {
  date: string | null;
  amount: number | null;
  ivaAmount: number | null;
  irpfRate: number | null;
  irpfAmount: number | null;
  vendorGuess: string | null;
}

interface ReceiptFieldsRow {
  date: string | null;
  amount: number | null;
  iva_amount: number | null;
  irpf_rate: number | null;
  irpf_amount: number | null;
  vendor_guess: string | null;
}

/** Best-effort field extraction from a PDF receipt's text layer; every field may be null. */
export async function extractReceiptFields(filePath: string): Promise<ReceiptFields> {
  const row = await invoke<ReceiptFieldsRow>("extract_receipt_fields_cmd", { filePath });
  return {
    date: row.date,
    amount: row.amount,
    ivaAmount: row.iva_amount,
    irpfRate: row.irpf_rate,
    irpfAmount: row.irpf_amount,
    vendorGuess: row.vendor_guess,
  };
}

export interface ReceiptFieldsLlm extends ReceiptFields {
  category: string | null;
}

interface ReceiptFieldsLlmRow extends ReceiptFieldsRow {
  category: string | null;
}

/**
 * LLM-based field extraction — works for PDF and image receipts alike across any configured
 * provider (Anthropic, OpenAI, OpenRouter), and additionally matches the receipt against
 * `categories` (the user's real category list). Throws if the API key is invalid, `model` is
 * required but missing (OpenRouter), or the request fails; callers should fall back to
 * `extractReceiptFields` for PDFs.
 */
export async function extractReceiptFieldsLlm(
  filePath: string,
  provider: LlmProvider,
  apiKey: string,
  model: string | null,
  categories: string[],
): Promise<ReceiptFieldsLlm> {
  const row = await invoke<ReceiptFieldsLlmRow>("extract_receipt_fields_llm_cmd", {
    filePath,
    provider,
    apiKey,
    model,
    categories,
  });
  return {
    date: row.date,
    amount: row.amount,
    ivaAmount: row.iva_amount,
    irpfRate: row.irpf_rate,
    irpfAmount: row.irpf_amount,
    vendorGuess: row.vendor_guess,
    category: row.category,
  };
}
