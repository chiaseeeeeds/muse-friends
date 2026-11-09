-- 024_gst_service_charge.sql — Expenses GST + service charge enhancement
-- (7 Nov 2026). Five nullable columns on `expenses`, all set together
-- or all null: the pre-tax subtotal, the service-charge rate + amount,
-- and the GST rate + amount. The server computes the total from the
-- subtotal (SC on the subtotal, GST on subtotal + SC, each rounded
-- once half-up in integer cents); the split runs on that total.
-- No new table, no RLS change (expenses keeps its member-read policy,
-- writes go through board-proxy only, migration 019). The CHECK
-- enforces all-or-none, SGD-only tax, and rates in 0–100.
alter table public.expenses
  add column if not exists pre_tax_subtotal numeric(12,2),
  add column if not exists service_charge_rate numeric(5,2),
  add column if not exists service_charge_amount numeric(12,2),
  add column if not exists gst_rate numeric(5,2),
  add column if not exists gst_amount numeric(12,2);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'expenses_tax_all_or_none') then
    alter table public.expenses add constraint expenses_tax_all_or_none check (
      (pre_tax_subtotal is null and service_charge_rate is null and service_charge_amount is null and gst_rate is null and gst_amount is null)
      or (pre_tax_subtotal is not null and service_charge_rate is not null and service_charge_amount is not null and gst_rate is not null and gst_amount is not null
          and currency = 'SGD'
          and pre_tax_subtotal > 0 and service_charge_amount >= 0 and gst_amount >= 0
          and service_charge_rate >= 0 and service_charge_rate <= 100
          and gst_rate >= 0 and gst_rate <= 100)
    );
  end if;
end $$;
