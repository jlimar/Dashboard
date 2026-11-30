-- Fuel Audit System, Telemetry & Daily/Monthly Station Reconciliations (No external AI required)
-- Stores image SHA-256 hashes, EXIF capture timestamps, deterministic rule flags,
-- daily pump totals, and monthly invoice reconciliations with RLS enabled.

CREATE TABLE IF NOT EXISTS public.fuel_audit_results (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fuel_log_id uuid NOT NULL UNIQUE REFERENCES public.fuel_logs(id) ON DELETE CASCADE,
    audit_status text NOT NULL DEFAULT 'pending'
        CHECK (audit_status IN ('pending', 'passed', 'warning', 'critical', 'approved', 'corrected', 'annulled')),
    severity_score integer NOT NULL DEFAULT 0,
    flags jsonb NOT NULL DEFAULT '[]'::jsonb,
    suggested_liters_delta numeric NOT NULL DEFAULT 0,
    exif_taken_at timestamp with time zone,
    image_sha256 text,
    audited_at timestamp with time zone NOT NULL DEFAULT now(),
    reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    reviewed_at timestamp with time zone,
    resolution_note text,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fuel_audit_results_status_idx
    ON public.fuel_audit_results (audit_status);

CREATE INDEX IF NOT EXISTS fuel_audit_results_sha256_idx
    ON public.fuel_audit_results (image_sha256)
    WHERE image_sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS fuel_audit_results_reviewed_by_idx
    ON public.fuel_audit_results (reviewed_by)
    WHERE reviewed_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS fuel_audit_results_audited_at_idx
    ON public.fuel_audit_results (audited_at DESC);

ALTER TABLE public.fuel_audit_results ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fuel_audit_results_select_staff" ON public.fuel_audit_results;
CREATE POLICY "fuel_audit_results_select_staff"
    ON public.fuel_audit_results
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'gerencia', 'combustible']::text[]
        )
    );

DROP POLICY IF EXISTS "fuel_audit_results_insert_staff" ON public.fuel_audit_results;
CREATE POLICY "fuel_audit_results_insert_staff"
    ON public.fuel_audit_results
    FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    );

DROP POLICY IF EXISTS "fuel_audit_results_update_staff" ON public.fuel_audit_results;
CREATE POLICY "fuel_audit_results_update_staff"
    ON public.fuel_audit_results
    FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    );

CREATE TABLE IF NOT EXISTS public.fuel_reconciliations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    period_start date NOT NULL,
    period_end date NOT NULL,
    invoice_number text,
    invoice_liters numeric NOT NULL,
    system_liters numeric NOT NULL,
    difference_liters numeric NOT NULL,
    notes text,
    status text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'reconciled')),
    created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fuel_reconciliations_period_idx
    ON public.fuel_reconciliations (period_start DESC, period_end DESC);

CREATE INDEX IF NOT EXISTS fuel_reconciliations_created_by_idx
    ON public.fuel_reconciliations (created_by)
    WHERE created_by IS NOT NULL;

ALTER TABLE public.fuel_reconciliations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fuel_reconciliations_select_staff" ON public.fuel_reconciliations;
CREATE POLICY "fuel_reconciliations_select_staff"
    ON public.fuel_reconciliations
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'gerencia', 'combustible']::text[]
        )
    );

DROP POLICY IF EXISTS "fuel_reconciliations_insert_staff" ON public.fuel_reconciliations;
CREATE POLICY "fuel_reconciliations_insert_staff"
    ON public.fuel_reconciliations
    FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    );

DROP POLICY IF EXISTS "fuel_reconciliations_update_staff" ON public.fuel_reconciliations;
CREATE POLICY "fuel_reconciliations_update_staff"
    ON public.fuel_reconciliations
    FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    );

CREATE TABLE IF NOT EXISTS public.fuel_daily_station_totals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reconcile_date date NOT NULL UNIQUE,
    station_liters numeric NOT NULL,
    notes text,
    updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fuel_daily_station_totals_date_idx
    ON public.fuel_daily_station_totals (reconcile_date DESC);

CREATE INDEX IF NOT EXISTS fuel_daily_station_totals_updated_by_idx
    ON public.fuel_daily_station_totals (updated_by)
    WHERE updated_by IS NOT NULL;

ALTER TABLE public.fuel_daily_station_totals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fuel_daily_station_totals_select_staff" ON public.fuel_daily_station_totals;
CREATE POLICY "fuel_daily_station_totals_select_staff"
    ON public.fuel_daily_station_totals
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'gerencia', 'combustible']::text[]
        )
    );

DROP POLICY IF EXISTS "fuel_daily_station_totals_write_staff" ON public.fuel_daily_station_totals;
CREATE POLICY "fuel_daily_station_totals_write_staff"
    ON public.fuel_daily_station_totals
    FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin', 'supervisor', 'auditoria', 'combustible']::text[]
        )
    );
