import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { asSystem, asUser } from "../db/pool.js";
import { ctxOf, requireRole } from "../middleware.js";
import { h, paging, qs, withCount } from "../lib/route.js";
import { badRequest, notFound } from "../lib/errors.js";
import { renderFeeReceiptEmail, sendEmail } from "../email/index.js";
import { env } from "../env.js";
import { payLink } from "../lib/pay-link.js";

export const feesRouter = Router();
feesRouter.use(requireRole("admin"));
const optStr = z.string().trim().nullish().transform((v) => v || null);
const STUDENT_JSON = `json_build_object('id', s.id, 'full_name', s.full_name, 'admission_no', s.admission_no, 'phone', s.phone,
  'classes', case when c.id is null then null else json_build_object('name', c.name) end) as students`;

feesRouter.get(
  "/overview",
  h(async ({ db, inst }) => {
    const [structures, classes, obligations] = await Promise.all([
      db.q(
        `select f.id, f.name, f.fee_type, f.category, f.total_amount, f.installments, f.default_due_day, f.discount_eligible, f.status,
                case when c.id is null then null else json_build_object('name', c.name) end as classes
           from public.fee_structures f left join public.classes c on c.id = f.class_id
          where f.institute_id = $1 order by f.name`,
        [inst],
      ),
      db.q(`select id, name from public.classes where institute_id = $1 order by name`, [inst]),
      // One row per student (totals), not one per installment.
      db.q(
        `select o.student_id, o.net_amount, o.amount_paid, ${STUDENT_JSON}
           from (select student_id, sum(net_amount) as net_amount, sum(amount_paid) as amount_paid
                   from public.fee_obligations where institute_id = $1 group by student_id) o
           join public.students s on s.id = o.student_id left join public.classes c on c.id = s.class_id
          order by s.full_name, s.id`,
        [inst],
      ),
    ]);
    return { structures, classes, obligations };
  }),
);

feesRouter.get(
  "/payments",
  h(async ({ req, db, inst }) => {
    const { limit, offset } = paging(req);
    const [rows, unpaid] = await Promise.all([
      db.q<{ total_count: number }>(
      `select p.id, p.amount, p.payment_date, p.method, p.reference, p.remarks, p.status, ${STUDENT_JSON},
              (select json_build_object('receipt_no', r.receipt_no, 'snapshot', r.snapshot) from public.receipts r where r.payment_id = p.id limit 1) as receipts,
              count(*) over() as total_count
         from public.payments p join public.students s on s.id = p.student_id left join public.classes c on c.id = s.class_id
        where p.institute_id = $1 and ($2::text is null or p.method::text = $2)
        order by p.payment_date desc, p.created_at desc, p.id limit $3 offset $4`,
      [inst, qs(req, "method") ?? null, limit, offset],
    ),
      // Students with dues (totals), for the "record payment" picker.
      db.q(
        `select o.student_id, o.net_amount, o.amount_paid, ${STUDENT_JSON}
           from (select student_id, sum(net_amount) as net_amount, sum(amount_paid) as amount_paid
                   from public.fee_obligations where institute_id = $1 and status in ('unpaid', 'partially_paid') group by student_id) o
           join public.students s on s.id = o.student_id left join public.classes c on c.id = s.class_id
          order by s.full_name, s.id`,
        [inst],
      ),
    ]);
    return { ...withCount(rows), unpaid };
  }),
);

/**
 * Students with open fees that are overdue or due within `days` (default 7; 0 = overdue and due today, -1 = overdue only),
 * with their parents' phones, for sending reminders by hand on WhatsApp (click-to-chat links) and each student's UPI pay link.
 */
feesRouter.get(
  "/whatsapp-reminders",
  h(async ({ req, ctx, db, inst }) => {
    const days = Math.min(365, Math.max(-1, Math.trunc(Number(qs(req, "days") ?? 7)) || 0));
    const [info, rows] = await Promise.all([
      db.one<{ name: string; code: string; phone: string | null; today: string; upi: boolean }>(
        `select i.name, i.code, i.phone, to_char((now() at time zone $2)::date, 'YYYY-MM-DD') as today, st.upi_id is not null as upi
           from public.institutes i join public.institute_settings st on st.institute_id = i.id where i.id = $1`,
        [inst, ctx.timezone],
      ),
      db.q<{ id: string }>(
        `with today as (select (now() at time zone $2)::date as d)
         select s.id, s.full_name, s.admission_no, s.phone,
                case when c.id is null then null else json_build_object('name', c.name) end as classes,
                sum(o.net_amount - o.amount_paid) as balance,
                min(o.due_date) as oldest_due,
                json_agg(json_build_object('id', o.id, 'description', o.description, 'due_date', o.due_date, 'balance', o.net_amount - o.amount_paid)
                         order by o.due_date, o.id) as items,
                (select coalesce(json_agg(json_build_object('full_name', g.full_name, 'phone', g.phone, 'alt_phone', g.alt_phone,
                                                            'relationship', ps.relationship, 'is_primary', ps.is_primary)
                                          order by ps.is_primary desc, g.full_name), '[]'::json)
                   from public.parent_students ps join public.guardians g on g.id = ps.guardian_id where ps.student_id = s.id) as guardians
           from public.fee_obligations o
           join public.students s on s.id = o.student_id and s.status = 'active'
           left join public.classes c on c.id = s.class_id
          cross join today
          where o.institute_id = $1 and o.status in ('unpaid', 'partially_paid') and o.net_amount > o.amount_paid
            and o.due_date <= today.d + $3::int
          group by s.id, c.id
          order by min(o.due_date), s.full_name, s.id`,
        [inst, ctx.timezone, days],
      ),
    ]);
    return {
      institute: { name: info?.name ?? "", phone: info?.phone ?? null },
      today: info?.today,
      portalLink: `${env.siteUrl}/login?code=${encodeURIComponent(info?.code ?? "")}`,
      // With a UPI ID set, each student gets a pay link (pay page with UPI button + QR); otherwise the portal link is used.
      rows: rows.map((r) => ({ ...r, pay_link: info?.upi ? payLink(r.id) : null })),
    };
  }),
);

feesRouter.post(
  "/structures",
  h(async ({ req, db, inst }) => {
    const v = z
      .object({
        id: z.string().nullish().transform((x) => x || null),
        name: z.string().trim().min(1).max(100),
        class_id: z.string().nullish().transform((x) => x || null),
        fee_type: z.enum(["monthly", "quarterly", "half_yearly", "yearly", "course", "custom"]),
        category: z.enum(["tuition", "admission", "registration", "study_material", "other"]).default("tuition"),
        total_amount: z.number().nonnegative(),
        installments: z.number().int().min(1).max(60).default(1),
        default_due_day: z.number().int().min(1).max(28).default(5),
        discount_eligible: z.boolean().default(false),
        late_fee_applicable: z.boolean().default(false),
        description: optStr,
      })
      .parse(req.body);
    const vals = [inst, v.name, v.class_id, v.fee_type, v.category, v.total_amount, v.installments, v.default_due_day, v.discount_eligible, v.late_fee_applicable, v.description];
    if (v.id) {
      const r = await db.q(
        `update public.fee_structures set name = $2, class_id = $3, fee_type = $4, category = $5, total_amount = $6, installments = $7,
                default_due_day = $8, discount_eligible = $9, late_fee_applicable = $10, description = $11
          where id = $12 and institute_id = $1 returning id`,
        [...vals, v.id],
      );
      if (!r.length) throw notFound("Fee structure not found.");
    } else {
      await db.q(
        `insert into public.fee_structures (institute_id, name, class_id, fee_type, category, total_amount, installments, default_due_day, discount_eligible, late_fee_applicable, description)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        vals,
      );
    }
    return { message: "Fee structure saved" };
  }),
);

type Snapshot = {
  institute?: { name?: string };
  student?: { name?: string; admission_no?: string };
  payment_date?: string;
  amount?: number;
  method?: string;
  reference?: string;
  remaining_balance?: number;
  items?: Array<{ description: string; amount: number }>;
};

feesRouter.post("/payments", async (req, res) => {
  const ctx = ctxOf(req);
  const v = z
    .object({
      student_id: z.uuid("Select a student"),
      amount: z.number().positive("Amount must be greater than zero"),
      payment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      method: z.enum(["cash", "upi", "bank_transfer", "cheque", "online", "other"]),
      reference: optStr,
      remarks: optStr,
      obligation_ids: z.array(z.uuid()).default([]),
      idempotency_key: z.string().min(8).max(100).optional(),
    })
    .parse(req.body);
  if (["upi", "bank_transfer", "cheque", "online"].includes(v.method) && !v.reference) throw badRequest("Transaction reference is required for electronic payments");

  // record_payment checks admin rights, allocates oldest-first and issues the receipt.
  const result = await asUser(ctx, async (db) => {
    const r = await db.one<{ r: { payment_id: string; receipt_no: string; duplicate?: boolean } }>(
      `select public.record_payment($1, $2, $3, $4, $5, $6, $7, $8) as r`,
      [v.student_id, v.amount, v.payment_date, v.method, v.reference ?? "", v.remarks ?? "", v.obligation_ids.length ? v.obligation_ids : null, v.idempotency_key ?? randomUUID()],
    );
    return r!.r;
  });
  res.json({ message: `Payment of ₹${v.amount} recorded! Receipt: ${result.receipt_no ?? ""}`, ...result });

  // Receipt email (best effort, after responding).
  if (!result.duplicate) emailReceipt(result.payment_id, result.receipt_no, v.student_id, { payment_date: v.payment_date, amount: v.amount, method: v.method, reference: v.reference });
});

/** Emails the receipt to the student and linked parents. Best effort; never throws. */
function emailReceipt(paymentId: string, receiptNo: string, studentId: string, fallback: { payment_date: string; amount: number; method: string; reference?: string | null }) {
  void (async () => {
    const info = await asSystem((db) =>
      db.one<{ snapshot: Snapshot; institute_id: string; emails: string[] | null }>(
        `select r.snapshot, r.institute_id,
                (select array_agg(distinct e) from (
                   select s.email as e from public.students s where s.id = $2 and s.email is not null
                   union select g.email from public.parent_students ps join public.guardians g on g.id = ps.guardian_id where ps.student_id = $2 and g.email is not null) x) as emails
           from public.receipts r where r.payment_id = $1`,
        [paymentId, studentId],
      ),
    );
    if (!info?.emails?.length) return;
    const snap = info.snapshot ?? {};
    const tpl = renderFeeReceiptEmail({
      instituteName: snap.institute?.name,
      studentName: snap.student?.name ?? "Student",
      admissionNo: snap.student?.admission_no ?? "",
      receiptNo,
      paymentDate: snap.payment_date ?? fallback.payment_date,
      amount: snap.amount ?? fallback.amount,
      paymentMethod: snap.method ?? fallback.method,
      reference: snap.reference ?? fallback.reference ?? undefined,
      remainingBalance: snap.remaining_balance,
      items: snap.items,
    });
    await sendEmail({ to: info.emails, subject: tpl.subject, html: tpl.html, text: tpl.text, instituteId: info.institute_id });
  })().catch((e) => console.error("[fees] receipt email failed", e));
}

// ---------- UPI payments sent by parents from the pay link (see routes/pay.ts) ----------

feesRouter.get(
  "/upi-claims",
  h(async ({ req, db, inst }) => {
    const { limit, offset } = paging(req);
    const status = z.enum(["pending", "approved", "rejected", "all"]).catch("pending").parse(qs(req, "status") ?? "pending");
    const rows = await db.q<{ total_count: number }>(
      `select u.id, u.amount, u.utr, u.payer_name, u.status, u.review_note, u.created_at, u.reviewed_at,
              (select json_build_object('receipt_no', r.receipt_no) from public.receipts r where r.payment_id = u.payment_id limit 1) as receipt,
              (select coalesce(sum(o.net_amount - o.amount_paid), 0) from public.fee_obligations o
                where o.student_id = u.student_id and o.status in ('unpaid', 'partially_paid')) as outstanding,
              ${STUDENT_JSON}, count(*) over() as total_count
         from public.upi_payment_claims u
         join public.students s on s.id = u.student_id left join public.classes c on c.id = s.class_id
        where u.institute_id = $1 and ($2 = 'all' or u.status = $2)
        order by (u.status = 'pending') desc, u.created_at desc, u.id limit $3 offset $4`,
      [inst, status, limit, offset],
    );
    const pending = await db.one<{ n: number }>(`select count(*)::int as n from public.upi_payment_claims where institute_id = $1 and status = 'pending'`, [inst]);
    return { ...withCount(rows), pending: pending?.n ?? 0 };
  }),
);

/** Approve: records the payment (method UPI, reference = UTR), issues the receipt and emails it. */
feesRouter.post("/upi-claims/:id/approve", async (req, res) => {
  const ctx = ctxOf(req);
  const id = z.uuid().parse(req.params.id);
  const result = await asUser(ctx, async (db) => {
    const claim = await db.one<{ student_id: string; amount: number; utr: string; status: string; payer_name: string | null; paid_on: string }>(
      `select student_id, amount, utr, status, payer_name,
              to_char((created_at at time zone $2)::date, 'YYYY-MM-DD') as paid_on
         from public.upi_payment_claims where id = $1 and institute_id = $3 for update`,
      [id, ctx.timezone, ctx.institute.id],
    );
    if (!claim) throw notFound("Payment not found.");
    if (claim.status !== "pending") throw badRequest(`This payment was already ${claim.status}.`);
    const r = await db.one<{ r: { payment_id: string; receipt_no: string; duplicate?: boolean } }>(
      `select public.record_payment($1, $2, $3, 'upi', $4, $5, null, $6) as r`,
      [claim.student_id, claim.amount, claim.paid_on, claim.utr, `Paid by parent via UPI pay link${claim.payer_name ? ` (${claim.payer_name})` : ""}`, `upi-claim:${id}`],
    );
    await db.q(
      `update public.upi_payment_claims set status = 'approved', payment_id = $2, reviewed_by = $3, reviewed_at = now() where id = $1`,
      [id, r!.r.payment_id, ctx.userId],
    );
    return { ...r!.r, student_id: claim.student_id, amount: claim.amount, utr: claim.utr, paid_on: claim.paid_on };
  });
  res.json({ message: `Payment of ₹${result.amount} confirmed. Receipt: ${result.receipt_no}`, payment_id: result.payment_id, receipt_no: result.receipt_no });
  if (!result.duplicate) emailReceipt(result.payment_id, result.receipt_no, result.student_id, { payment_date: result.paid_on, amount: result.amount, method: "upi", reference: result.utr });
});

feesRouter.post(
  "/upi-claims/:id/reject",
  h(async ({ req, ctx, db, inst }) => {
    const id = z.uuid().parse(req.params.id);
    const { note } = z.object({ note: z.string().trim().min(1, "Write a short reason").max(300) }).parse(req.body);
    const r = await db.q(
      `update public.upi_payment_claims set status = 'rejected', review_note = $3, reviewed_by = $4, reviewed_at = now()
        where id = $1 and institute_id = $2 and status = 'pending' returning id`,
      [id, inst, note, ctx.userId],
    );
    if (!r.length) throw badRequest("This payment is not waiting for confirmation.");
    return { message: "Payment marked as not received" };
  }),
);
