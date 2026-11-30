"use server"

import { createClient } from "@/lib/supabase/server"
import { createClient as createAdminClient } from "@supabase/supabase-js"
import { revalidatePath } from "next/cache"
import {
    computeAuditSummary,
    computeDailyBreakdown,
    normalizeTicketDigits,
    runFuelAuditEngine,
    toCaracasDateParts,
    type AuditFinding,
    type AuditRecordInput,
    type AuditStatus,
    type AuditSummary,
    type AuditVehicleInfo,
    type DailyAuditBreakdown,
} from "@/lib/fuel-audit"
import { inspectReceiptUrl } from "@/lib/fuel-receipt-telemetry"

const AUDIT_ALLOWED_ROLES = ["admin", "supervisor", "auditoria", "gerencia", "combustible"]

function getDbClient(fallbackSupabase: Awaited<ReturnType<typeof createClient>>) {
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!serviceRoleKey || !process.env.NEXT_PUBLIC_SUPABASE_URL) {
        return fallbackSupabase
    }
    return createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL, serviceRoleKey, {
        auth: {
            autoRefreshToken: false,
            persistSession: false,
        },
    })
}

function isMissingAuditTableError(error: any): boolean {
    const code = error?.code || ""
    const msg = String(error?.message || "")
    return (
        code === "42P01" ||
        code === "PGRST205" ||
        msg.includes("fuel_audit_results") ||
        msg.includes("fuel_reconciliations") ||
        msg.includes("fuel_daily_station_totals")
    )
}

async function requireAuditUser() {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()

    if (!user) return null

    const { data: profile } = await supabase
        .from("profiles")
        .select("roles, first_name, last_name")
        .eq("id", user.id)
        .maybeSingle()

    const roles: string[] = Array.isArray(profile?.roles) ? profile.roles : []
    const allowed = roles.some((r) => AUDIT_ALLOWED_ROLES.includes(r))
    if (!allowed) return null

    return {
        user,
        profile,
        db: getDbClient(supabase),
    }
}

export interface ReconciliationRow {
    id: string
    period_start: string
    period_end: string
    invoice_number: string | null
    invoice_liters: number
    system_liters: number
    difference_liters: number
    notes: string | null
    status: "open" | "reconciled"
    created_at: string
}

export interface AuditDashboardData {
    authorized: boolean
    migrationReady: boolean
    vehicles: AuditVehicleInfo[]
    findings: AuditFinding[]
    summary: AuditSummary
    dailyBreakdown: DailyAuditBreakdown[]
    dailyStationMap: Record<string, { station_liters: number; notes?: string | null }>
    reconciliations: ReconciliationRow[]
    error?: string
}

export async function getAuditDashboardData(filters?: {
    startDate?: string
    endDate?: string
    vehicleId?: string
    invoiceLiters?: number | null
}): Promise<AuditDashboardData> {
    const ctx = await requireAuditUser()
    if (!ctx) {
        return {
            authorized: false,
            migrationReady: true,
            vehicles: [],
            findings: [],
            summary: computeAuditSummary([], filters?.invoiceLiters ?? null),
            dailyBreakdown: [],
            dailyStationMap: {},
            reconciliations: [],
            error: "No autorizado para acceder al módulo de auditoría.",
        }
    }

    const { db } = ctx

    // Expand context query backwards 45 days before startDate so km/L and first-of-month deltas calculate accurately
    let contextStartIso: string | null = null
    if (filters?.startDate) {
        const dt = new Date(`${filters.startDate}T00:00:00-04:00`)
        dt.setDate(dt.getDate() - 45)
        contextStartIso = dt.toISOString()
    }
    const endIso = filters?.endDate ? new Date(`${filters.endDate}T23:59:59-04:00`).toISOString() : null

    const [{ data: vehicles }, logsRes] = await Promise.all([
        db
            .from("vehiculos")
            .select("id, codigo, placa, modelo, tipo, capacidad_tanque, odometro_averiado")
            .order("codigo", { ascending: true }),
        (() => {
            let q = db
                .from("fuel_logs")
                .select(
                    "id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, supervisor_id, ticket_url, notes, void_reason, status"
                )
                .order("fuel_date", { ascending: false })
                .limit(1200)

            if (contextStartIso) q = q.gte("fuel_date", contextStartIso)
            if (endIso) q = q.lte("fuel_date", endIso)
            if (filters?.vehicleId && filters.vehicleId !== "all") q = q.eq("vehicle_id", filters.vehicleId)
            return q
        })(),
    ])

    if (logsRes.error) {
        return {
            authorized: true,
            migrationReady: true,
            vehicles: (vehicles || []) as AuditVehicleInfo[],
            findings: [],
            summary: computeAuditSummary([], filters?.invoiceLiters ?? null),
            dailyBreakdown: [],
            dailyStationMap: {},
            reconciliations: [],
            error: logsRes.error.message,
        }
    }

    const rawLogs = logsRes.data || []
    const vehicleMap = new Map<string, AuditVehicleInfo>((vehicles || []).map((v: any) => [v.id, v]))

    // Fetch supervisor names
    const supervisorIds = Array.from(new Set(rawLogs.map((l: any) => l.supervisor_id).filter(Boolean)))
    const supervisorMap = new Map<string, string>()
    if (supervisorIds.length > 0) {
        const { data: profiles } = await db
            .from("profiles")
            .select("id, first_name, last_name")
            .in("id", supervisorIds)

        for (const p of profiles || []) {
            supervisorMap.set(p.id, `${p.first_name || ""} ${p.last_name || ""}`.trim())
        }
    }

    // Fetch existing telemetry / audit results if migrated
    let migrationReady = true
    const auditMap = new Map<string, any>()
    if (rawLogs.length > 0) {
        const ids = rawLogs.map((l: any) => l.id)
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500)
            const { data: auditRows, error: auditErr } = await db
                .from("fuel_audit_results")
                .select("*")
                .in("fuel_log_id", chunk)

            if (auditErr) {
                if (isMissingAuditTableError(auditErr)) {
                    migrationReady = false
                    break
                }
            } else {
                for (const row of auditRows || []) {
                    auditMap.set(row.fuel_log_id, row)
                }
            }
        }
    }

    // Fetch recent monthly reconciliations & saved daily station pump totals
    let reconciliations: ReconciliationRow[] = []
    const dailyStationMap: Record<string, { station_liters: number; notes?: string | null }> = {}

    if (migrationReady) {
        const [{ data: recRows, error: recErr }, { data: dailyRows, error: dailyErr }] = await Promise.all([
            db
                .from("fuel_reconciliations")
                .select("id, period_start, period_end, invoice_number, invoice_liters, system_liters, difference_liters, notes, status, created_at")
                .order("created_at", { ascending: false })
                .limit(8),
            (() => {
                let dq = db
                    .from("fuel_daily_station_totals")
                    .select("reconcile_date, station_liters, notes")
                    .order("reconcile_date", { ascending: false })
                    .limit(120)
                if (filters?.startDate) dq = dq.gte("reconcile_date", filters.startDate)
                if (filters?.endDate) dq = dq.lte("reconcile_date", filters.endDate)
                return dq
            })(),
        ])

        if ((recErr && isMissingAuditTableError(recErr)) || (dailyErr && isMissingAuditTableError(dailyErr))) {
            migrationReady = false
        } else {
            if (recRows) reconciliations = recRows as ReconciliationRow[]
            for (const dr of dailyRows || []) {
                dailyStationMap[dr.reconcile_date] = {
                    station_liters: Number(dr.station_liters),
                    notes: dr.notes,
                }
            }
        }
    }

    const auditInputs: AuditRecordInput[] = rawLogs.map((l: any) => {
        const existing = auditMap.get(l.id)
        return {
            id: l.id,
            ticket_number: l.ticket_number,
            fuel_date: l.fuel_date,
            vehicle_id: l.vehicle_id,
            talonario_vehiculo_id: l.talonario_vehiculo_id,
            driver_name: l.driver_name,
            liters: Number(l.liters) || 0,
            mileage: Number(l.mileage) || 0,
            ticket_url: l.ticket_url,
            notes: l.notes,
            void_reason: l.void_reason,
            status: l.status,
            supervisor_name: supervisorMap.get(l.supervisor_id) || "Supervisor",
            vehicle: vehicleMap.get(l.vehicle_id) || null,
            exif_taken_at: existing?.exif_taken_at || null,
            image_sha256: existing?.image_sha256 || null,
            broken_photo: Array.isArray(existing?.flags)
                ? existing.flags.some((fl: any) => fl.code === "BROKEN_PHOTO")
                : false,
            audit_status: (existing?.audit_status as AuditStatus | undefined) || null,
            resolution_note: existing?.resolution_note || null,
            audited_at: existing?.audited_at || null,
        }
    })

    const allFindings = runFuelAuditEngine(auditInputs)

    const filteredFindings = allFindings.filter((f) => {
        if (!filters?.startDate && !filters?.endDate) return true
        const parts = toCaracasDateParts(f.record.fuel_date)
        if (!parts) return true
        if (filters.startDate && parts.date < filters.startDate) return false
        if (filters.endDate && parts.date > filters.endDate) return false
        return true
    })

    filteredFindings.sort((a, b) => new Date(b.record.fuel_date).getTime() - new Date(a.record.fuel_date).getTime())

    const summary = computeAuditSummary(filteredFindings, filters?.invoiceLiters ?? null)
    const dailyBreakdown = computeDailyBreakdown(filteredFindings, dailyStationMap)

    return {
        authorized: true,
        migrationReady,
        vehicles: (vehicles || []) as AuditVehicleInfo[],
        findings: filteredFindings,
        summary,
        dailyBreakdown,
        dailyStationMap,
        reconciliations,
    }
}

export async function verifyPhotosBatchAction(params: {
    logIds: string[]
    forceReverify?: boolean
}) {
    const ctx = await requireAuditUser()
    if (!ctx) {
        return { success: false, error: "No autorizado", processed: 0, migrationMissing: false }
    }

    const { db } = ctx
    const batchIds = params.logIds.slice(0, 25)
    if (batchIds.length === 0) {
        return { success: true, processed: 0, migrationMissing: false }
    }

    const { data: targetLogs, error: fetchErr } = await db
        .from("fuel_logs")
        .select(
            "id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, supervisor_id, ticket_url, notes, void_reason, status"
        )
        .in("id", batchIds)

    if (fetchErr || !targetLogs) {
        return { success: false, error: fetchErr?.message || "No se pudieron cargar los registros", processed: 0, migrationMissing: false }
    }

    const vehicleIds = Array.from(new Set(targetLogs.map((l: any) => l.vehicle_id)))
    const [{ data: vehicles }, { data: neighborLogs }] = await Promise.all([
        db
            .from("vehiculos")
            .select("id, codigo, placa, modelo, tipo, capacidad_tanque, odometro_averiado")
            .in("id", vehicleIds),
        db
            .from("fuel_logs")
            .select(
                "id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, supervisor_id, ticket_url, notes, void_reason, status"
            )
            .in("vehicle_id", vehicleIds)
            .order("fuel_date", { ascending: false })
            .limit(400),
    ])

    const vehicleMap = new Map<string, AuditVehicleInfo>((vehicles || []).map((v: any) => [v.id, v]))

    let migrationMissing = false
    const existingAuditMap = new Map<string, any>()
    if (neighborLogs && neighborLogs.length > 0) {
        const { data: existingAudits, error: eaErr } = await db
            .from("fuel_audit_results")
            .select("*")
            .in(
                "fuel_log_id",
                neighborLogs.map((n: any) => n.id)
            )
        if (eaErr && isMissingAuditTableError(eaErr)) {
            migrationMissing = true
        } else {
            for (const ea of existingAudits || []) {
                existingAuditMap.set(ea.fuel_log_id, ea)
            }
        }
    }

    // Fast parallel EXIF + SHA-256 telemetry extraction (6 workers, no external AI calls)
    const inspectionMap = new Map<string, Awaited<ReturnType<typeof inspectReceiptUrl>>>()
    let brokenCount = 0
    let cursor = 0

    async function worker() {
        while (cursor < targetLogs!.length) {
            const idx = cursor++
            const log = targetLogs![idx]
            if (!log.ticket_url || log.ticket_url === "Sin Foto") continue

            const prevAudit = existingAuditMap.get(log.id)
            if (!params.forceReverify && prevAudit?.image_sha256) {
                continue
            }

            const inspected = await inspectReceiptUrl(log.ticket_url)
            if (inspected.brokenPhoto) brokenCount++
            inspectionMap.set(log.id, inspected)
        }
    }

    await Promise.all(Array.from({ length: Math.min(6, targetLogs.length) }, () => worker()))

    const mergedMap = new Map<string, AuditRecordInput>()
    for (const l of [...(neighborLogs || []), ...targetLogs]) {
        const ea = existingAuditMap.get(l.id)
        const insp = inspectionMap.get(l.id)
        mergedMap.set(l.id, {
            id: l.id,
            ticket_number: l.ticket_number,
            fuel_date: l.fuel_date,
            vehicle_id: l.vehicle_id,
            talonario_vehiculo_id: l.talonario_vehiculo_id,
            driver_name: l.driver_name,
            liters: Number(l.liters) || 0,
            mileage: Number(l.mileage) || 0,
            ticket_url: l.ticket_url,
            notes: l.notes,
            void_reason: l.void_reason,
            status: l.status,
            vehicle: vehicleMap.get(l.vehicle_id) || null,
            exif_taken_at: insp ? insp.telemetry?.exifTakenAt || null : ea?.exif_taken_at || null,
            image_sha256: insp ? insp.telemetry?.sha256 || null : ea?.image_sha256 || null,
            broken_photo: insp ? insp.brokenPhoto : false,
            audit_status: ea?.audit_status || null,
            resolution_note: ea?.resolution_note || null,
        })
    }

    const findings = runFuelAuditEngine(Array.from(mergedMap.values()))
    const targetFindings = findings.filter((f) => batchIds.includes(f.logId))

    if (!migrationMissing) {
        for (const f of targetFindings) {
            const insp = inspectionMap.get(f.logId)
            const ea = existingAuditMap.get(f.logId)
            const preserveResolved = f.record.audit_status === "approved" || f.record.audit_status === "corrected"

            const { error: upsertErr } = await db.from("fuel_audit_results").upsert(
                {
                    fuel_log_id: f.logId,
                    audit_status: preserveResolved ? f.record.audit_status : f.computedStatus,
                    severity_score: f.severityScore,
                    flags: f.flags,
                    suggested_liters_delta: f.suggestedLitersDelta,
                    exif_taken_at: insp?.telemetry?.exifTakenAt || ea?.exif_taken_at || null,
                    image_sha256: insp?.telemetry?.sha256 || ea?.image_sha256 || null,
                    audited_at: new Date().toISOString(),
                },
                { onConflict: "fuel_log_id" }
            )

            if (upsertErr && isMissingAuditTableError(upsertErr)) {
                migrationMissing = true
                break
            }
        }
    }

    revalidatePath("/control/combustible/auditoria")
    revalidatePath("/control/combustible")

    return {
        success: true,
        processed: targetFindings.length,
        findings: targetFindings,
        brokenCount,
        migrationMissing,
    }
}

export interface UploadedExcelRowInput {
    rowIndex: number
    fecha: string
    hora?: string
    ticket: string
    vehiculo: string
    placa: string
    conductor: string
    litros: number
    kilometraje: number
    supervisor?: string
    estado?: string
    notas?: string
    ticketUrl?: string
}

export async function auditUploadedExcelRowsAction(params: {
    rows: UploadedExcelRowInput[]
    verifyPhotoTelemetry?: boolean
    invoiceLiters?: number | null
}) {
    const ctx = await requireAuditUser()
    if (!ctx) {
        return { success: false, error: "No autorizado" }
    }

    const { db } = ctx
    const { data: vehicles } = await db
        .from("vehiculos")
        .select("id, codigo, placa, modelo, tipo, capacidad_tanque, odometro_averiado")

    const vehByPlate = new Map<string, AuditVehicleInfo>()
    const vehByModel = new Map<string, AuditVehicleInfo>()
    for (const v of vehicles || []) {
        if (v.placa) vehByPlate.set(String(v.placa).replace(/[^A-Z0-9]/gi, "").toUpperCase(), v)
        if (v.modelo) vehByModel.set(String(v.modelo).trim().toUpperCase(), v)
    }

    const normalizedRows: AuditRecordInput[] = params.rows.map((r, idx) => {
        const cleanPlate = String(r.placa || "").replace(/[^A-Z0-9]/gi, "").toUpperCase()
        const cleanModel = String(r.vehiculo || "").trim().toUpperCase()
        const matchedVeh = vehByPlate.get(cleanPlate) || vehByModel.get(cleanModel) || null
        const vehicleKey = matchedVeh?.id || `${cleanModel}|${cleanPlate || idx}`

        let isoDate = new Date().toISOString()
        const rawFecha = String(r.fecha || "").trim()
        const rawHora = String(r.hora || "").trim()
        const timeMatch = rawHora.match(/^(\d{1,2}):(\d{2})/)
        const hhDefault = timeMatch ? timeMatch[1].padStart(2, "0") : "12"
        const miDefault = timeMatch ? timeMatch[2].padStart(2, "0") : "00"

        const dmy = rawFecha.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/)
        if (dmy) {
            const dd = dmy[1].padStart(2, "0")
            const mm = dmy[2].padStart(2, "0")
            const yyyy = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]
            const hh = (dmy[4] || hhDefault).padStart(2, "0")
            const mi = (dmy[5] || miDefault).padStart(2, "0")
            isoDate = `${yyyy}-${mm}-${dd}T${hh}:${mi}:00-04:00`
        } else if (/^\d{4}-\d{2}-\d{2}/.test(rawFecha)) {
            const datePart = rawFecha.slice(0, 10)
            const inlineTime = rawFecha.match(/[\sT](\d{1,2}):(\d{2})/)
            const hh = inlineTime ? inlineTime[1].padStart(2, "0") : hhDefault
            const mi = inlineTime ? inlineTime[2].padStart(2, "0") : miDefault
            isoDate = rawFecha.includes("T") ? rawFecha : `${datePart}T${hh}:${mi}:00-04:00`
        }

        const statusVal = String(r.estado || "active").trim().toLowerCase()

        return {
            id: `excel-row-${r.rowIndex}`,
            ticket_number: String(r.ticket || ""),
            fuel_date: isoDate,
            vehicle_id: vehicleKey,
            talonario_vehiculo_id: vehicleKey,
            driver_name: r.conductor || "",
            liters: Number(r.litros) || 0,
            mileage: Number(r.kilometraje) || 0,
            ticket_url: r.ticketUrl || null,
            notes: r.notas || null,
            status: statusVal === "annulled" || statusVal === "anulado" ? "annulled" : "active",
            supervisor_name: r.supervisor || "Excel",
            vehicle: matchedVeh || {
                id: vehicleKey,
                modelo: r.vehiculo,
                placa: r.placa,
            },
        }
    })

    let findings = runFuelAuditEngine(normalizedRows)

    if (params.verifyPhotoTelemetry) {
        const targets = findings
            .filter((f) => f.record.ticket_url && f.record.ticket_url !== "Sin Foto" && (f.record.status || "active") === "active")
            .slice(0, 40)

        let cursor = 0
        async function worker() {
            while (cursor < targets.length) {
                const idx = cursor++
                const rec = targets[idx].record
                if (!rec.ticket_url) continue
                const insp = await inspectReceiptUrl(rec.ticket_url)
                rec.exif_taken_at = insp.telemetry?.exifTakenAt || null
                rec.image_sha256 = insp.telemetry?.sha256 || null
                rec.broken_photo = insp.brokenPhoto
            }
        }
        await Promise.all(Array.from({ length: Math.min(6, targets.length) }, () => worker()))
        findings = runFuelAuditEngine(normalizedRows)
    }

    const summary = computeAuditSummary(findings, params.invoiceLiters ?? null)
    const dailyBreakdown = computeDailyBreakdown(findings)

    return {
        success: true,
        findings,
        summary,
        dailyBreakdown,
    }
}

async function recalculateVehicleMaxKm(db: any, vehicleId: string) {
    const [{ data: activeLogs }, { data: activeEntryReports }, { data: activeExitReports }] = await Promise.all([
        db
            .from("fuel_logs")
            .select("mileage")
            .eq("vehicle_id", vehicleId)
            .eq("status", "active")
            .order("mileage", { ascending: false })
            .limit(1),
        db
            .from("reportes")
            .select("km_entrada")
            .eq("vehiculo_id", vehicleId)
            .order("km_entrada", { ascending: false })
            .limit(1),
        db
            .from("reportes")
            .select("km_salida")
            .eq("vehiculo_id", vehicleId)
            .order("km_salida", { ascending: false })
            .limit(1),
    ])

    let maxKm = 0
    if (activeLogs?.[0]) maxKm = Math.max(maxKm, Number(activeLogs[0].mileage) || 0)
    if (activeEntryReports?.[0]) maxKm = Math.max(maxKm, Number(activeEntryReports[0].km_entrada) || 0)
    if (activeExitReports?.[0]) maxKm = Math.max(maxKm, Number(activeExitReports[0].km_salida) || 0)

    if (maxKm > 0) {
        await db.from("vehiculos").update({ kilometraje: maxKm }).eq("id", vehicleId)
    }
}

export async function applyAuditCorrectionAction(params: {
    logId: string
    liters: number
    ticketNumber?: string
    mileage?: number
    note: string
}) {
    const ctx = await requireAuditUser()
    if (!ctx) return { success: false, error: "No autorizado" }
    const { db, user } = ctx

    if (params.liters <= 0 || params.liters > 1000) {
        return { success: false, error: "Cantidad de litros inválida." }
    }

    const { data: existingLog, error: getErr } = await db
        .from("fuel_logs")
        .select("id, vehicle_id, liters, ticket_number, mileage, notes")
        .eq("id", params.logId)
        .single()

    if (getErr || !existingLog) {
        return { success: false, error: "No se encontró el registro." }
    }

    const updates: Record<string, any> = {
        liters: params.liters,
    }
    if (params.ticketNumber && params.ticketNumber.trim()) {
        updates.ticket_number = normalizeTicketDigits(params.ticketNumber) || params.ticketNumber.trim()
    }
    if (params.mileage !== undefined && params.mileage >= 0) {
        updates.mileage = params.mileage
    }
    const auditTag = `[Auditoría ${new Date().toISOString().slice(0, 10)}: ${existingLog.liters}L → ${params.liters}L. ${params.note.trim()}]`
    updates.notes = existingLog.notes ? `${existingLog.notes} | ${auditTag}` : auditTag

    const { error: updErr } = await db.from("fuel_logs").update(updates).eq("id", params.logId)
    if (updErr) return { success: false, error: updErr.message }

    if (params.mileage !== undefined && params.mileage !== existingLog.mileage) {
        await recalculateVehicleMaxKm(db, existingLog.vehicle_id)
    }

    try {
        await db.from("fuel_audit_results").upsert(
            {
                fuel_log_id: params.logId,
                audit_status: "corrected",
                severity_score: 0,
                suggested_liters_delta: 0,
                reviewed_by: user.id,
                reviewed_at: new Date().toISOString(),
                resolution_note: params.note.trim(),
            },
            { onConflict: "fuel_log_id" }
        )
    } catch {
        // Ignore if unmigrated
    }

    revalidatePath("/control/combustible")
    revalidatePath("/control/combustible/auditoria")
    revalidatePath("/gerencia")

    return { success: true }
}

export async function resolveAuditStatusAction(params: {
    logId: string
    auditStatus: "approved" | "annulled"
    note: string
}) {
    const ctx = await requireAuditUser()
    if (!ctx) return { success: false, error: "No autorizado" }
    const { db, user } = ctx

    const { data: logRow } = await db
        .from("fuel_logs")
        .select("id, vehicle_id")
        .eq("id", params.logId)
        .single()

    if (!logRow) return { success: false, error: "Registro no encontrado" }

    if (params.auditStatus === "annulled") {
        const { error: voidErr } = await db
            .from("fuel_logs")
            .update({
                status: "annulled",
                void_reason: params.note.trim() || "Anulado por auditoría",
                voided_at: new Date().toISOString(),
                voided_by: user.id,
            })
            .eq("id", params.logId)

        if (voidErr) return { success: false, error: voidErr.message }
        await recalculateVehicleMaxKm(db, logRow.vehicle_id)
    }

    try {
        await db.from("fuel_audit_results").upsert(
            {
                fuel_log_id: params.logId,
                audit_status: params.auditStatus,
                severity_score: 0,
                suggested_liters_delta: 0,
                reviewed_by: user.id,
                reviewed_at: new Date().toISOString(),
                resolution_note: params.note.trim(),
            },
            { onConflict: "fuel_log_id" }
        )
    } catch {
        // Ignore if unmigrated
    }

    revalidatePath("/control/combustible")
    revalidatePath("/control/combustible/auditoria")
    revalidatePath("/gerencia")

    return { success: true }
}

export async function saveDailyStationTotalAction(params: {
    reconcileDate: string
    stationLiters: number
    notes?: string
}) {
    const ctx = await requireAuditUser()
    if (!ctx) return { success: false, error: "No autorizado" }
    const { db, user } = ctx

    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.reconcileDate)) {
        return { success: false, error: "Fecha inválida" }
    }
    if (!Number.isFinite(params.stationLiters) || params.stationLiters < 0) {
        return { success: false, error: "Cantidad de litros inválida" }
    }

    const { error } = await db.from("fuel_daily_station_totals").upsert(
        {
            reconcile_date: params.reconcileDate,
            station_liters: params.stationLiters,
            notes: params.notes?.trim() || null,
            updated_by: user.id,
            updated_at: new Date().toISOString(),
        },
        { onConflict: "reconcile_date" }
    )

    if (error) {
        if (isMissingAuditTableError(error)) {
            return {
                success: false,
                migrationMissing: true,
                error: "Ejecuta la migración SQL en Supabase para guardar cierres diarios en base de datos.",
            }
        }
        return { success: false, error: error.message }
    }

    revalidatePath("/control/combustible/auditoria")
    return { success: true }
}

export async function saveReconciliationAction(params: {
    periodStart: string
    periodEnd: string
    invoiceNumber?: string
    invoiceLiters: number
    systemLiters: number
    notes?: string
    status?: "open" | "reconciled"
}) {
    const ctx = await requireAuditUser()
    if (!ctx) return { success: false, error: "No autorizado" }
    const { db, user } = ctx

    const diff = Number((params.systemLiters - params.invoiceLiters).toFixed(2))
    const { error } = await db.from("fuel_reconciliations").insert({
        period_start: params.periodStart,
        period_end: params.periodEnd,
        invoice_number: params.invoiceNumber?.trim() || null,
        invoice_liters: params.invoiceLiters,
        system_liters: params.systemLiters,
        difference_liters: diff,
        notes: params.notes?.trim() || null,
        status: params.status || (Math.abs(diff) < 0.01 ? "reconciled" : "open"),
        created_by: user.id,
    })

    if (error) {
        if (isMissingAuditTableError(error)) {
            return {
                success: false,
                error: "Ejecuta la migración SQL de auditoría en Supabase para guardar cierres mensuales.",
            }
        }
        return { success: false, error: error.message }
    }

    revalidatePath("/control/combustible/auditoria")
    return { success: true }
}
