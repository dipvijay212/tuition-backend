import { Router } from "express";
import { z } from "zod";
import { sys } from "../db/pool.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { readPayToken } from "../lib/pay-link.js";
import { createThrottle } from "../lib/throttle.js";

/**
 * Public pay page for parents (no login): /pay/<signed token>.
 * Shows the student's pending fees and the institute's UPI details, and takes "I have paid" claims (UTR),
 * which an admin approves before anything is recorded. Called only by the Next.js server (internal key).
 */
export const payRouter = Router();

/** 10 claims per pay link per hour. */
const claimThrottle = createThrottle(10, 60 * 60 * 1000);

type Ctx = {
  student_id: string;
  institute_id: string;
  student_name: string;
  admission_no: string | null;
  class_name: string | null;
  institute_name: string;
  institute_phone: string | null;
  upi_id: string | null;
  upi_payee_name: string | null;
  today: string;
};

async function load(token: string): Promise<Ctx> {
  const studentId = readPayToken(token);
  if (!studentId) throw notFound("यह पेमेंट लिंक गलत है या पुराना हो गया है। कृपया संस्थान से नया लिंक माँगें।");
  const c = await sys.one<Ctx>(
    `select s.id as student_id, s.institute_id, s.full_name as student_name, s.admission_no, c.name as class_name,
            i.name as institute_name, i.phone as institute_phone, st.upi_id, coalesce(nullif(st.upi_payee_name, ''), i.name) as upi_payee_name,
            to_char((now() at time zone st.timezone)::date, 'YYYY-MM-DD') as today
       from public.students s
       join public.institutes i on i.id = s.institute_id
       join public.institute_settings st on st.institute_id = s.institute_id
       join public.institute_access a on a.institute_id = s.institute_id and a.access in ('trial', 'active', 'grace')
       left join public.classes c on c.id = s.class_id
      where s.id = $1 and s.status = 'active'`,
    [studentId],
  );
  if (!c) throw notFound("यह पेमेंट लिंक अब चालू नहीं है। कृपया संस्थान से संपर्क करें।");
  return c;
}

const openFees = (studentId: string) =>
  sys.q<{ id: string; description: string; due_date: string; balance: number }>(
    `select id, description, due_date, net_amount - amount_paid as balance
       from public.fee_obligations
      where student_id = $1 and status in ('unpaid', 'partially_paid') and net_amount > amount_paid
      order by due_date, id`,
    [studentId],
  );

payRouter.get("/:token", async (req, res) => {
  const c = await load(req.params.token);
  const [items, claims] = await Promise.all([
    openFees(c.student_id),
    sys.q(
      `select amount, utr, status, review_note, created_at from public.upi_payment_claims
        where student_id = $1 and created_at > now() - interval '60 days' order by created_at desc limit 5`,
      [c.student_id],
    ),
  ]);
  res.json({
    institute: { name: c.institute_name, phone: c.institute_phone },
    upi: c.upi_id ? { id: c.upi_id, payee: c.upi_payee_name } : null,
    student: { name: c.student_name, admission_no: c.admission_no, class_name: c.class_name },
    today: c.today,
    items,
    total: items.reduce((s, i) => s + Number(i.balance), 0),
    claims,
  });
});

payRouter.post("/:token/claims", async (req, res) => {
  const token = req.params.token;
  claimThrottle.check(token);
  const c = await load(token);
  const v = z
    .object({
      amount: z.number().positive("भेजी गई राशि लिखें").multipleOf(0.01),
      utr: z
        .string()
        .transform((s) => s.replace(/[\s-]/g, "").toUpperCase())
        .pipe(z.string().regex(/^[A-Z0-9]{6,35}$/, "UPI ऐप में दिखा सही Transaction ID / UTR लिखें")),
      payer_name: z.string().trim().max(100).nullish().transform((s) => s || null),
    })
    .parse(req.body);
  claimThrottle.fail(token);

  const total = (await openFees(c.student_id)).reduce((s, i) => s + Number(i.balance), 0);
  if (total <= 0) throw badRequest("इस छात्र की कोई फीस बाकी नहीं है।");
  if (v.amount > total + 0.001) throw badRequest(`राशि बाकी फीस (₹${total}) से ज़्यादा नहीं हो सकती।`);

  const claim = await sys
    .one<{ id: string }>(
      `insert into public.upi_payment_claims (institute_id, student_id, amount, utr, payer_name) values ($1, $2, $3, $4, $5) returning id`,
      [c.institute_id, c.student_id, v.amount, v.utr, v.payer_name],
    )
    .catch((e: { code?: string }) => {
      if (e.code === "23505") throw new HttpError(409, "यह Transaction ID पहले ही भेजा जा चुका है। संस्थान जल्दी ही इसकी जाँच करेगा।");
      throw e;
    });

  // Tell the institute's admins (in-app).
  await sys.q(
    `select public.notify_user_in($1, r.user_id, 'upi_payment_claim', 'UPI payment to confirm',
            $2 || ' paid ₹' || to_char($3::numeric, 'FM99,99,99,990.00') || ' (UTR ' || $4 || '). Please check and confirm.',
            '/admin/payments/upi', 'upi-claim:' || $5)
       from public.user_roles r
       join public.memberships m on m.user_id = r.user_id and m.institute_id = r.institute_id and m.status = 'active'
      where r.institute_id = $1 and r.role = 'admin'`,
    [c.institute_id, c.student_name, v.amount, v.utr, claim!.id],
  );
  res.json({ message: "धन्यवाद! आपकी पेमेंट की जानकारी मिल गई है। संस्थान जाँच करके रसीद भेज देगा।" });
});
