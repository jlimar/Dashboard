"use server"

import { createClient } from "@/lib/supabase/server"
import { revalidatePath } from "next/cache"
import { format } from "date-fns"
import { getMileageSource, correctMileage } from "@/app/admin/vehiculos/actions"
import { inspectReceiptUrl } from "@/lib/fuel-receipt-telemetry"
import {
    diffCalendarDays,
    runFuelAuditEngine,
    toCaracasDateParts,
    type AuditFlag,
    type AuditRecordInput,
} from "@/lib/fuel-audit"

export interface FuelAuditClientPayload {
    exifTakenAt?: string | null
    imageSha256?: string | null
    brokenPhoto?: boolean
}

export interface FuelLogData {
    ticket_number: string
    fuel_date: Date
    vehicle_id: string
    driver_name: string
    liters: number
    mileage: number
    ticket_url?: string
    notes?: string
    forceCorrection?: boolean 
    is_skipped?: boolean // [NEW] Flag if user is skipping a number
    talonario_vehiculo_id?: string // [NEW] ID of the vehicle whose pad is being used
    auditPayload?: FuelAuditClientPayload | null
    forceAuditBypass?: boolean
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

export async function inspectTicketPhotoAction(params: {
    ticketUrl: string
    typedDate?: string
}) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) {
        return {
            success: false,
            brokenPhoto: false,
            exifTakenAt: null,
            imageSha256: null,
            duplicateImageLog: null,
            warnings: [] as AuditFlag[],
            error: "No autenticado",
        }
    }

    const inspection = await inspectReceiptUrl(params.ticketUrl)
    const warnings: AuditFlag[] = []
    let duplicateImageLog: { id: string; ticket_number: string } | null = null

    if (inspection.brokenPhoto) {
        warnings.push({
            code: "BROKEN_PHOTO",
            severity: "warning",
            title: "Foto inaccesible",
            detail: inspection.error || "No se pudo leer la imagen desde Storage.",
        })
    }

    // Check duplicate image hash against stored audit telemetry (graceful if migration pending)
    if (inspection.telemetry?.sha256) {
        try {
            const { data: dupSha, error: shaErr } = await supabase
                .from("fuel_audit_results")
                .select("fuel_log_id")
                .eq("image_sha256", inspection.telemetry.sha256)
                .limit(1)
                .maybeSingle()

            if (!shaErr && dupSha?.fuel_log_id) {
                const { data: dupLog } = await supabase
                    .from("fuel_logs")
                    .select("id, ticket_number, status")
                    .eq("id", dupSha.fuel_log_id)
                    .eq("status", "active")
                    .maybeSingle()

                if (dupLog) {
                    duplicateImageLog = { id: dupLog.id, ticket_number: dupLog.ticket_number }
                    warnings.push({
                        code: "DUPLICATE_IMAGE_HASH",
                        severity: "critical",
                        title: "Foto duplicada",
                        detail: `Esta misma imagen ya está asociada al ticket #${dupLog.ticket_number}.`,
                    })
                }
            }
        } catch {
            // Audit table may not be migrated yet
        }
    }

    if (inspection.telemetry?.exifTakenAt && params.typedDate) {
        const exifParts = toCaracasDateParts(inspection.telemetry.exifTakenAt)
        const typedParts = toCaracasDateParts(params.typedDate)
        if (exifParts && typedParts) {
            const dDays = diffCalendarDays(exifParts.date, typedParts.date)
            if (dDays >= 1) {
                warnings.push({
                    code: "EXIF_DATE_MISMATCH",
                    severity: dDays >= 2 ? "critical" : "warning",
                    title: "Fecha EXIF de foto distinta",
                    detail: `La foto fue tomada el ${exifParts.date} ${exifParts.time}, distinto al ${typedParts.date} seleccionado.`,
                    expectedValue: exifParts.date,
                    actualValue: typedParts.date,
                })
            }
        }
    }

    return {
        success: inspection.ok,
        brokenPhoto: inspection.brokenPhoto,
        exifTakenAt: inspection.telemetry?.exifTakenAt || null,
        imageSha256: inspection.telemetry?.sha256 || null,
        duplicateImageLog,
        warnings,
        error: inspection.error,
    }
}

function cleanTicketNumber(ticket: string): string {
    // Remove non-digits and parse as integer to handle leading zeros safely
    const digits = ticket.replace(/\D/g, '');
    if (!digits) return '';
    return parseInt(digits, 10).toString();
}

export async function getVehicles() {
    const supabase = await createClient()
    const [{ data: vehicles }, { data: mileageData }] = await Promise.all([
        supabase
            .from("vehiculos")
            .select(`
                id, placa, modelo, codigo, tipo, capacidad_tanque, odometro_averiado,
                assigned_driver_id,
                driver:profiles!assigned_driver_id(first_name, last_name)
            `)
            .order("codigo", { ascending: true }),
        supabase
            .from("vista_ultimos_kilometrajes")
            .select("vehiculo_id, ultimo_kilometraje")
    ])

    if (!vehicles) return []

    // Merge
    return vehicles.map(v => ({
        ...v,
        kilometraje: mileageData?.find(m => m.vehiculo_id === v.id)?.ultimo_kilometraje || 0
    }))
}

export async function createFuelLog(data: FuelLogData) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
        return { success: false, error: "No autenticado" }
    }

    const cleanTicket = cleanTicketNumber(data.ticket_number);
    if (!cleanTicket) return { success: false, error: "Número de ticket inválido" };

    // [NEW] Validate Liters limit to prevent typing errors
    const MAX_LITERS = 1000; // Reasonable upper limit for heavy trucks
    if (data.liters <= 0) return { success: false, error: "La cantidad de litros debe ser mayor a 0." };
    if (data.liters > MAX_LITERS) return { success: false, error: `La cantidad de litros (${data.liters}) excede el límite máximo permitido por carga (${MAX_LITERS}L).` };

    try {
        const padVehicleId = data.talonario_vehiculo_id || data.vehicle_id;

        // [NEW] Validate Sequence (Per vehicle, by numerically highest ticket, respecting pad_reset)
        const { data: resetLog } = await supabase
            .from("fuel_logs")
            .select("ticket_number, created_at")
            // Use fallback logic: Check both vehicle_id and talonario_vehiculo_id for backwards compatibility
            // but ideally talonario_vehiculo_id is strictly used after migration
            .or(`talonario_vehiculo_id.eq.${padVehicleId},and(talonario_vehiculo_id.is.null,vehicle_id.eq.${padVehicleId})`)
            .eq("status", "pad_reset")
            .order("created_at", { ascending: false })
            .limit(1)
            .single();

        let query = supabase
            .from("fuel_logs")
            .select("ticket_number")
            .or(`talonario_vehiculo_id.eq.${padVehicleId},and(talonario_vehiculo_id.is.null,vehicle_id.eq.${padVehicleId})`)
            .neq("status", "pad_reset");

        if (resetLog) {
            query = query.gte("created_at", resetLog.created_at);
        }

        const { data: activeLogs } = await query;

        let maxNum = -1;

        if (resetLog) {
            maxNum = parseInt(resetLog.ticket_number.replace(/\D/g, ''), 10);
            if (isNaN(maxNum)) maxNum = -1;
        }

        if (activeLogs && activeLogs.length > 0) {
            for (const log of activeLogs) {
                const num = parseInt(log.ticket_number.replace(/\D/g, ''), 10);
                if (!isNaN(num) && num > maxNum) {
                    maxNum = num;
                }
            }
        }

        if (maxNum !== -1) {
            const lastNum = maxNum;
            const currentNum = parseInt(cleanTicket);

            if (currentNum <= lastNum) {
                return { success: false, error: `El número de ticket (${currentNum}) ya existe o es menor al último registrado (${lastNum}) para este vehículo.` };
            }

            if (currentNum > lastNum + 1 && !data.is_skipped) {
                return { 
                    success: false, 
                    error: `El número de ticket (${currentNum}) no es el siguiente en la secuencia (+1 de ${lastNum}).`,
                    requiresSequenceBypass: true,
                    lastTicket: lastNum
                };
            }
        }
        // [NEW] Validate Mileage
        const { data: vehicleMileage, error: mileageError } = await supabase
            .from("vista_ultimos_kilometrajes")
            .select("ultimo_kilometraje")
            .eq("vehiculo_id", data.vehicle_id)
            .single()

        // If no mileage record exists, we assume 0 or allow the entry (it might be the first one)
        const currentKm = vehicleMileage?.ultimo_kilometraje || 0

        // [NEW] Validate absurd mileage jumps to prevent typing errors (e.g., adding an extra 0)
        // Set a reasonable max jump per refuel, e.g., 3000 km. Adjust if necessary.
        const MAX_REASONABLE_KM_JUMP = 3000;
        if (data.mileage > currentKm + MAX_REASONABLE_KM_JUMP && currentKm > 0 && !data.forceCorrection) {
             return {
                success: false,
                error: `El kilometraje (${data.mileage}) representa un salto inusualmente alto (+${data.mileage - currentKm} km) desde la última carga (${currentKm}). Revisa si tipeaste mal.`,
                requiresCorrection: true,
                currentSystemKm: currentKm
            }
        }


        if (data.mileage <= currentKm) {
            // [NEW] Check if correction is requested
            if (data.forceCorrection) {
                // 1. Find the BAD record preventing this
                // We assume 'data.mileage' IS the correct current value, so any record > data.mileage is wrong.
                // We need to find the specific record that is setting 'currentKm'.
                const source = await getMileageSource(data.vehicle_id, currentKm)

                if (source) {
                    // 2. Correct it to be consistent (e.g. slightly less than new mileage or equal)
                    // Strategy: Set the BAD record to be equal to Previous Valid Record? 
                    // Or just set it to current entered mileage - 1?
                    // To be safe, let's set it to the new mileage.

                    const { success, error } = await correctMileage(source, data.mileage)
                    if (!success) {
                        return { success: false, error: `Error al corregir registro previo: ${error}` }
                    }
                    // Continue to insert...
                } else {
                    return { success: false, error: "No se pudo encontrar el registro erróneo para corregirlo automáticamente." }
                }

            } else {
                // Standard Error
                return {
                    success: false,
                    error: `El kilometraje (${data.mileage}) es menor al actual del sistema (${currentKm}).`,
                    requiresCorrection: true, // Signal UI to show option
                    currentSystemKm: currentKm
                }
            }
        }

        const fuelDateIso = data.fuel_date
            ? (data.fuel_date instanceof Date ? data.fuel_date.toISOString() : new Date(data.fuel_date).toISOString())
            : new Date().toISOString()

        // Ensure photo telemetry exists if ticket_url was uploaded without pre-inspection
        let auditPayload = data.auditPayload || null
        if (data.ticket_url && data.ticket_url !== "Sin Foto" && !auditPayload) {
            try {
                const inspected = await inspectReceiptUrl(data.ticket_url)
                auditPayload = {
                    exifTakenAt: inspected.telemetry?.exifTakenAt || null,
                    imageSha256: inspected.telemetry?.sha256 || null,
                    brokenPhoto: inspected.brokenPhoto,
                }
            } catch {
                // Non-fatal fallback
            }
        }

        // Gather vehicle & recent history for real-time audit rules
        const [{ data: vehicleMeta }, { data: recentVehicleLogs }] = await Promise.all([
            supabase
                .from("vehiculos")
                .select("id, codigo, placa, modelo, tipo, capacidad_tanque, odometro_averiado")
                .eq("id", data.vehicle_id)
                .maybeSingle(),
            supabase
                .from("fuel_logs")
                .select("id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, ticket_url, notes, status")
                .eq("vehicle_id", data.vehicle_id)
                .eq("status", "active")
                .order("fuel_date", { ascending: false })
                .limit(25),
        ])

        const padLogsExtra: any[] = []
        if (padVehicleId !== data.vehicle_id) {
            const { data: padRows } = await supabase
                .from("fuel_logs")
                .select("id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, ticket_url, notes, status")
                .or(`talonario_vehiculo_id.eq.${padVehicleId},and(talonario_vehiculo_id.is.null,vehicle_id.eq.${padVehicleId})`)
                .eq("status", "active")
                .order("fuel_date", { ascending: false })
                .limit(100)
            if (padRows) padLogsExtra.push(...padRows)
        }

        // Check existing image SHA-256 duplicates across all logs if audit table exists
        let dupShaLog: any = null
        if (auditPayload?.imageSha256) {
            try {
                const { data: shaMatch, error: shaErr } = await supabase
                    .from("fuel_audit_results")
                    .select("fuel_log_id")
                    .eq("image_sha256", auditPayload.imageSha256)
                    .limit(1)
                    .maybeSingle()

                if (!shaErr && shaMatch?.fuel_log_id) {
                    const { data: matchedLog } = await supabase
                        .from("fuel_logs")
                        .select("id, ticket_number, fuel_date, vehicle_id, talonario_vehiculo_id, driver_name, liters, mileage, ticket_url, notes, status")
                        .eq("id", shaMatch.fuel_log_id)
                        .eq("status", "active")
                        .maybeSingle()
                    if (matchedLog) dupShaLog = matchedLog
                }
            } catch {
                // Table may not exist yet
            }
        }

        const contextMap = new Map<string, AuditRecordInput>()
        for (const r of [...(recentVehicleLogs || []), ...padLogsExtra]) {
            contextMap.set(r.id, {
                id: r.id,
                ticket_number: r.ticket_number,
                fuel_date: r.fuel_date,
                vehicle_id: r.vehicle_id,
                talonario_vehiculo_id: r.talonario_vehiculo_id,
                driver_name: r.driver_name,
                liters: Number(r.liters) || 0,
                mileage: Number(r.mileage) || 0,
                ticket_url: r.ticket_url,
                notes: r.notes,
                status: r.status,
                vehicle: r.vehicle_id === data.vehicle_id ? vehicleMeta : null,
            })
        }
        if (dupShaLog) {
            const existing = contextMap.get(dupShaLog.id)
            if (existing) {
                existing.image_sha256 = auditPayload?.imageSha256 || null
            } else {
                contextMap.set(dupShaLog.id, {
                    id: dupShaLog.id,
                    ticket_number: dupShaLog.ticket_number,
                    fuel_date: dupShaLog.fuel_date,
                    vehicle_id: dupShaLog.vehicle_id,
                    talonario_vehiculo_id: dupShaLog.talonario_vehiculo_id,
                    driver_name: dupShaLog.driver_name,
                    liters: Number(dupShaLog.liters) || 0,
                    mileage: Number(dupShaLog.mileage) || 0,
                    ticket_url: dupShaLog.ticket_url,
                    notes: dupShaLog.notes,
                    status: dupShaLog.status,
                    image_sha256: auditPayload?.imageSha256 || null,
                })
            }
        }

        const candidateId = "__candidate__"
        const candidateRecord: AuditRecordInput = {
            id: candidateId,
            ticket_number: cleanTicket,
            fuel_date: fuelDateIso,
            vehicle_id: data.vehicle_id,
            talonario_vehiculo_id: padVehicleId,
            driver_name: data.driver_name,
            liters: Number(data.liters) || 0,
            mileage: Number(data.mileage) || 0,
            ticket_url: data.ticket_url || null,
            notes: data.notes || null,
            status: "active",
            vehicle: vehicleMeta || null,
            exif_taken_at: auditPayload?.exifTakenAt || null,
            image_sha256: auditPayload?.imageSha256 || null,
            broken_photo: Boolean(auditPayload?.brokenPhoto),
        }

        const findings = runFuelAuditEngine([...Array.from(contextMap.values()), candidateRecord])
        const candidateFinding = findings.find((f) => f.logId === candidateId)
        const criticalFlags = (candidateFinding?.flags || []).filter((fl) => fl.severity === "critical")

        if (criticalFlags.length > 0 && !data.forceAuditBypass) {
            return {
                success: false,
                error: criticalFlags[0].title,
                requiresAuditBypass: true,
                auditWarnings: candidateFinding?.flags || criticalFlags,
            }
        }

        if (criticalFlags.length > 0 && data.forceAuditBypass && (!data.notes || data.notes.trim().length < 5)) {
            return {
                success: false,
                error: "Debes indicar una observación de al menos 5 caracteres para justificar el guardado con alertas críticas.",
                requiresAuditBypass: true,
                auditWarnings: candidateFinding?.flags || criticalFlags,
            }
        }

        const { data: insertedLog, error } = await supabase
            .from("fuel_logs")
            .insert({
                ticket_number: cleanTicket,
                fuel_date: fuelDateIso, // Use provided date (UI ensures current time)
                vehicle_id: data.vehicle_id,
                talonario_vehiculo_id: padVehicleId,
                driver_name: data.driver_name,
                liters: data.liters,
                mileage: data.mileage,
                supervisor_id: user.id,
                ticket_url: data.ticket_url,
                notes: data.notes,
                status: 'active'
            })
            .select("id")
            .single()

        if (error) throw error

        // Persist initial audit telemetry & rule result (graceful if migration not yet applied)
        if (insertedLog?.id && candidateFinding) {
            try {
                const { error: auditErr } = await supabase.from("fuel_audit_results").upsert({
                    fuel_log_id: insertedLog.id,
                    audit_status: candidateFinding.computedStatus,
                    severity_score: candidateFinding.severityScore,
                    flags: candidateFinding.flags,
                    suggested_liters_delta: candidateFinding.suggestedLitersDelta,
                    exif_taken_at: auditPayload?.exifTakenAt || null,
                    image_sha256: auditPayload?.imageSha256 || null,
                    audited_at: new Date().toISOString(),
                    resolution_note: data.forceAuditBypass && data.notes ? `Bypass supervisor: ${data.notes.trim()}` : null,
                }, { onConflict: "fuel_log_id" })

                if (auditErr && !isMissingAuditTableError(auditErr)) {
                    console.error("Save Fuel Audit Result Error:", auditErr)
                }
            } catch {
                // Ignore if migration hasn't been executed yet
            }
        }

        revalidatePath("/control/combustible")
        revalidatePath("/control/combustible/auditoria")
        revalidatePath("/gerencia")
        revalidatePath("/transporte")

        // [NEW] Auto-reset vehicle fuel to 100% (Full) on refuel AND update Mileage (Write-Through)
        const { error: updateError } = await supabase.from("vehiculos").update({
            current_fuel_level: 100,
            kilometraje: data.mileage, // [CRITICAL] Sync Master Record
            last_fuel_update: new Date().toISOString()
        }).eq("id", data.vehicle_id)

        if (updateError) throw updateError

        return { success: true }
    } catch (error: any) {
        console.error("Create Fuel Log Error:", error)
        return { success: false, error: error.message }
    }
}

export async function registerVoidedTicket(data: { ticket_number: string, vehicle_id: string, notes: string }) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return { success: false, error: "No autenticado" }

    const cleanTicket = cleanTicketNumber(data.ticket_number);
    if (!cleanTicket) return { success: false, error: "Número de ticket inválido" };

    const { error } = await supabase.from("fuel_logs").insert({
        ticket_number: cleanTicket,
        fuel_date: new Date().toISOString(),
        vehicle_id: data.vehicle_id,
        driver_name: 'ANULADO',
        liters: 0,
        mileage: 0,
        supervisor_id: user.id,
        notes: data.notes,
        void_reason: data.notes,
        status: 'annulled',
        voided_at: new Date().toISOString(),
        voided_by: user.id
    })

    if (error) {
        console.error("Register Voided Ticket Error:", error)
        return { success: false, error: error.message }
    }

    revalidatePath("/control/combustible")
    return { success: true }
}

export async function getFuelLogs(filters?: { startDate?: string, endDate?: string, vehicleId?: string }) {
    const supabase = await createClient()

    let query = supabase
        .from("fuel_logs")
        .select(`
            *,
            vehicle:vehiculos!vehicle_id(placa, modelo, codigo),
            supervisor:profiles(first_name, last_name)
        `) // Assuming explicit FK relation or simple join. We might need to check profile relation name.
        // If 'supervisor_id' references auth.users, we join on profiles via id usually.
        // Let's assume 'profiles' has a FK to users, or is the user table extension. 
        // If supervisor_id is auth.users.id, and profiles.id is auth.users.id:
        .order("fuel_date", { ascending: false })

    if (filters?.startDate) {
        // Use local start of day adjusted to UTC (assuming VET -04:00)
        const start = new Date(`${filters.startDate}T00:00:00-04:00`).toISOString()
        query = query.gte("fuel_date", start)
    }
    if (filters?.endDate) {
        // Use local end of day adjusted to UTC (assuming VET -04:00)
        const end = new Date(`${filters.endDate}T23:59:59-04:00`).toISOString()
        query = query.lte("fuel_date", end)
    }
    if (filters?.vehicleId && filters.vehicleId !== "all") {
        query = query.eq("vehicle_id", filters.vehicleId)
    }

    const { data, error } = await query

    if (error) {
        console.error("Get Fuel Logs Error:", error)
        return []
    }

    const rows = data || []
    if (rows.length > 0) {
        try {
            const ids = rows.map((r: any) => r.id)
            const { data: auditRows, error: auditErr } = await supabase
                .from("fuel_audit_results")
                .select("fuel_log_id, audit_status, suggested_liters_delta, flags")
                .in("fuel_log_id", ids)

            if (!auditErr && auditRows) {
                const auditMap = new Map(auditRows.map((a: any) => [a.fuel_log_id, a]))
                return rows.map((row: any) => ({
                    ...row,
                    audit: auditMap.get(row.id) || null,
                }))
            }
        } catch {
            // Audit table may not exist before migration
        }
    }

    return rows
}

export async function getDailyReports() {
    const supabase = await createClient()
    
    // Simplificamos la consulta para evitar problemas de RLS con el join de perfiles inicialmente
    const { data, error } = await supabase
        .from("fuel_daily_reports")
        .select(`
            id,
            report_date,
            total_liters,
            details,
            supervisor_id,
            generated_at
        `)
        .order("report_date", { ascending: false })

    if (error) {
        console.error("DEBUG - Get Daily Reports Error:", error)
        return []
    }

    if (!data || data.length === 0) {
        console.log("DEBUG - No reports found in database")
        return []
    }

    // Intentamos cargar los nombres de los supervisores por separado para evitar fallos de join
    const supervisorIds = Array.from(new Set(data.map(r => r.supervisor_id)))
    const { data: profiles } = await supabase
        .from("profiles")
        .select("id, first_name, last_name")
        .in("id", supervisorIds)

    const reportsWithSupervisor = data.map(report => ({
        ...report,
        supervisor: profiles?.find(p => p.id === report.supervisor_id) || { first_name: "Supervisor", last_name: "" }
    }))

    return reportsWithSupervisor
}

export async function getTodayStats(clientDate?: string) {
    const supabase = await createClient()
    
    // Use provided client date or fallback to today
    const dateString = clientDate || format(new Date(), "yyyy-MM-dd")
    
    // Adjust range to GMT-4 (Venezuela)
    const startDate = new Date(`${dateString}T00:00:00-04:00`).toISOString()
    const endDate = new Date(`${dateString}T23:59:59-04:00`).toISOString()

    const { data, error } = await supabase
        .from("fuel_logs")
        .select("liters")
        .eq("status", "active")
        .gte("fuel_date", startDate)
        .lte("fuel_date", endDate)

    if (error) {
        console.error("Error fetching stats:", error)
        return { totalLiters: 0, count: 0 }
    }

    const totalLiters = data.reduce((sum, log) => sum + (Number(log.liters) || 0), 0)

    return {
        totalLiters,
        count: data.length
    }
}

export async function getVehicleDetailsAction(vehicleId: string) {
    const supabase = await createClient()

    // 1. Get Vehicle & Driver Info
    const { data: vehicle, error: vError } = await supabase
        .from("vehiculos")
        .select(`
            *,
            driver:profiles!assigned_driver_id(first_name, last_name)
        `) // Assuming relation name or using strict join on assigned_driver_id
        .eq("id", vehicleId)
        .single()

    if (vError || !vehicle) {
        console.error("Error fetching vehicle details:", vError)
        return null
    }

    // 2. Get Last Fuel Log (based on highest ticket number after latest pad_reset)
    const { data: resetLog } = await supabase
        .from("fuel_logs")
        .select("ticket_number, created_at")
        .or(`talonario_vehiculo_id.eq.${vehicleId},and(talonario_vehiculo_id.is.null,vehicle_id.eq.${vehicleId})`)
        .eq("status", "pad_reset")
        .order("created_at", { ascending: false })
        .limit(1)
        .single();

    let logsQuery = supabase
        .from("fuel_logs")
        .select("ticket_number, fuel_date, liters, mileage")
        .or(`talonario_vehiculo_id.eq.${vehicleId},and(talonario_vehiculo_id.is.null,vehicle_id.eq.${vehicleId})`)
        .eq("status", "active");
        
    if (resetLog) {
        logsQuery = logsQuery.gte("created_at", resetLog.created_at);
    }
    
    const { data: logs } = await logsQuery;

    let lastFuel = null;
    let maxNum = -1;
    
    if (resetLog) {
        maxNum = parseInt(resetLog.ticket_number.replace(/\D/g, ''), 10);
        if (!isNaN(maxNum)) {
            lastFuel = { ticket_number: resetLog.ticket_number };
        } else {
            maxNum = -1;
        }
    }

    if (logs && logs.length > 0) {
        for (const log of logs) {
            const num = parseInt(log.ticket_number.replace(/\D/g, ''), 10);
            if (!isNaN(num) && num > maxNum) {
                maxNum = num;
                lastFuel = log;
            }
        }
    }

    return {
        ...vehicle,
        last_fuel: lastFuel || null
    }
}

export async function getActiveDriverAction(vehicleId: string) {
    const supabase = await createClient()
    
    // Find active trip (fecha_entrada is null)
    const { data: trip, error } = await supabase
        .from('reportes')
        .select('conductor')
        .eq('vehiculo_id', vehicleId)
        .is('fecha_entrada', null)
        .order('fecha_salida', { ascending: false })
        .limit(1)
        .single()

    if (error || !trip) return null
    return trip.conductor
}

export async function annulFuelLog(logId: string, reason: string) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return { success: false, error: "No autorizado" }

    // 1. Get the ticket details first
    const { data: logToAnnul } = await supabase
        .from("fuel_logs")
        .select("vehicle_id")
        .eq("id", logId)
        .single();

    const { error } = await supabase
        .from("fuel_logs")
        .update({ 
            status: 'annulled', 
            void_reason: reason,
            voided_at: new Date().toISOString(),
            voided_by: user.id
        })
        .eq("id", logId)

    if (error) return { success: false, error: error.message }

    // 2. Re-calculate the maximum valid mileage for this vehicle
    if (logToAnnul) {
        const vehicleId = logToAnnul.vehicle_id;
        
        // Find highest mileage across active fuel logs and reportes
        const { data: activeLogs } = await supabase
            .from("fuel_logs")
            .select("mileage")
            .eq("vehicle_id", vehicleId)
            .eq("status", "active")
            .order("mileage", { ascending: false })
            .limit(1);

        const { data: activeEntryReports } = await supabase
            .from("reportes")
            .select("km_entrada")
            .eq("vehiculo_id", vehicleId)
            .order("km_entrada", { ascending: false })
            .limit(1);

        const { data: activeExitReports } = await supabase
            .from("reportes")
            .select("km_salida")
            .eq("vehiculo_id", vehicleId)
            .order("km_salida", { ascending: false })
            .limit(1);

        let maxKm = 0;
        if (activeLogs && activeLogs.length > 0) maxKm = Math.max(maxKm, activeLogs[0].mileage);
        if (activeEntryReports && activeEntryReports.length > 0) maxKm = Math.max(maxKm, activeEntryReports[0].km_entrada);
        if (activeExitReports && activeExitReports.length > 0) maxKm = Math.max(maxKm, activeExitReports[0].km_salida);

        if (maxKm > 0) {
            // Update the vehicle's master mileage
            await supabase
                .from("vehiculos")
                .update({ kilometraje: maxKm })
                .eq("id", vehicleId);
        }
    }

    revalidatePath("/control/combustible")
    return { success: true }
}

export async function generateDailyReport(dateString: string) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return { success: false, error: "Usuario no autenticado" }

    // 1. Fetch Logs for DATE (Adjusted to GMT-4)
    const startDate = new Date(`${dateString}T00:00:00-04:00`).toISOString()
    const endDate = new Date(`${dateString}T23:59:59-04:00`).toISOString()

    const { data: logs, error: lError } = await supabase
        .from("fuel_logs")
        .select(`
            liters,
            mileage,
            vehicle:vehiculos!vehicle_id(modelo, placa)
        `)
        .eq("status", "active")
        .gte("fuel_date", startDate)
        .lte("fuel_date", endDate)

    if (lError) return { success: false, error: lError.message }
    if (!logs || logs.length === 0) return { success: false, error: "No hay cargas registradas en esta fecha." }

    // 2. Aggregate Data
    // We aggregate by Vehicle ID (Model + Placa)
    const vehicleMap = new Map<string, { model: string, liters: number, count: number, startKm: number, endKm: number }>()

    logs.forEach((log: any) => {
        const key = `${log.vehicle?.modelo} (${log.vehicle?.placa})`
        const current = vehicleMap.get(key) || { 
            model: key, 
            liters: 0, 
            count: 0, 
            startKm: log.mileage, 
            endKm: log.mileage 
        }
        
        current.liters += (Number(log.liters) || 0)
        current.count += 1
        current.startKm = Math.min(current.startKm, log.mileage)
        current.endKm = Math.max(current.endKm, log.mileage)
        
        vehicleMap.set(key, current)
    })

    const details = Array.from(vehicleMap.values())
    const totalLiters = logs.reduce((sum, l) => sum + (Number(l.liters) || 0), 0)

    // 3. Save Report (UPSERT logic manually or via filter)
    // Check if report for this date exists
    const { data: existingReport } = await supabase
        .from("fuel_daily_reports")
        .select("id")
        .eq("report_date", dateString)
        .maybeSingle()

    let saveError;
    if (existingReport) {
        // Update existing
        const { error } = await supabase
            .from("fuel_daily_reports")
            .update({
                supervisor_id: user.id,
                total_liters: totalLiters,
                details: details,
                generated_at: new Date().toISOString()
            })
            .eq("id", existingReport.id)
        saveError = error
    } else {
        // Insert new
        const { error } = await supabase.from("fuel_daily_reports").insert({
            report_date: dateString,
            supervisor_id: user.id,
            total_liters: totalLiters,
            details: details
        })
        saveError = error
    }

    if (saveError) return { success: false, error: "Error guardando reporte: " + saveError.message }

    // Fetch supervisor profile name
    const { data: profile } = await supabase
        .from("profiles")
        .select("first_name, last_name")
        .eq("id", user.id)
        .single()

    const supervisorName = profile
        ? `${profile.first_name || ""} ${profile.last_name || ""}`.trim()
        : "Supervisor"

    return { success: true, totalLiters, count: logs.length, details: details, supervisorName }
}
